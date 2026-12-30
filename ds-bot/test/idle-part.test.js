// Coming back to a Bot after a long quiet (#122): a message about something new opens a
// fresh part, with the note written while the conversation was still warm. Runs on the
// real DSH loop, token meter and compaction engine.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { format } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { createRuntime } from '../index.js'
import { SOURCE_KIND } from '../src/host/constants.js'
import { returnRequest, parseDecision } from '../src/host/steward.js'

const NOTE = [
  '## Goals', '- Finish the quarterly report',
  '## Constraints and preferences', '- (none)',
  '## Progress', '- Done: the report\n- In progress: none\n- Blocked: none',
  '## Decisions', '- (none)',
  '## Facts to keep', '- NOTE-MARK',
  '## Open threads', '- (none)',
  '## Next step', '- (none)',
  '## Where to look', '- report.md',
].join('\n')
const LONG = 'The quarterly report covers sales, costs and staffing. '.repeat(5_000)
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
const waitFor = async (check, label, ms = 8_000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error(`waitFor timed out: ${label}`)
    await pause(10)
  }
}
const textOf = message => (message?.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('')

// `prefs.restHours` is a sliver of an hour here, so that the quiet is real but short.
const SOON = 100 / 3_600_000

async function boot(t, { prefs = { restHours: SOON }, noteDelay = 5, steward = () => 'new', note = () => NOTE, group = false, first = LONG, unreadable = false, window = 1_000_000, inputTokens = 70_000, config = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-idle-part-'))
  const root = new Context()
  await mountAgentLoopTestDependencies(root)
  await root.plugin(TokenMeter)
  await root.plugin(BasicCompactionEngine)
  const calls = []
  let rt
  let made = 0
  class Adapter extends LlmAdapter {
    providerInfo() { return { id: 'mock', name: 'mock' } }
    async listModels() { return [{ provider: 'mock', id: 'm', name: 'm', inputModalities: ['text'] }] }
    async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: window }, defaultMaxTokens: 8_000 } }
    async *stream(req) {
      const sessionId = String(rt?.originalSessionId?.(req) ?? req.sessionId)
      const since = req.messages.findLastIndex(message => message.role === 'assistant') + 1
      const asked = req.messages.slice(since).filter(message => message.role === 'user').map(textOf).join('\n')
      const kind = req.purpose === 'steward' ? 'steward' : req.purpose === 'handoff' ? 'note' : 'turn'
      const call = { kind, sessionId, asked, signal: req.signal, system: req.system }
      calls.push(call)
      const text = kind === 'steward' ? JSON.stringify({ action: await steward(asked), reason: 'r' })
        : kind === 'note' ? await note(call)
          : calls.filter(entry => entry.kind === 'turn').length === 1 ? first : 'Done.'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      if (kind === 'turn') yield { type: 'usage', usage: { inputTokens, outputTokens: 50 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  root.llm.registerAdapter(['mock'], new Adapter())
  await mountAgentLoopTestHarness(root)
  const { agents } = await new Promise(resolve => root.inject(['agents', 'tokenMeter'], resolve))
  const workspace = { id: 'ws-1', rootPath: home }
  root.provide('sessionTitle', { setTitle: async () => {}, rename: async () => {} })
  root.provide('workspaceRegistry', { archiveSession: async () => {}, unarchiveSession: async () => {}, resolveByPath: async () => workspace, create: async () => workspace, get: async () => workspace, listAll: async () => [workspace] })
  root.provide('connection', { fetch: { register: () => () => {} } })
  root.provide('sessionController', {
    resolveAgent: async id => ({ agent: agents.get(id) }),
    selectModel: async () => {},
    page: async ({ address: { sessionId } }) => {
      const session = unreadable ? undefined : agents.get(sessionId)?.session
      return { records: Array.from({ length: session?.seq ?? 0 }, (_, seq) => ({ event: session.eventAt(seq) })), hasMore: false }
    },
    create: async ({ cwd }) => {
      const id = `part-${made += 1}`
      const created = await agents.create({ sessionId: id, agentOptions: { provider: 'mock', model: 'm', maxTokens: 8_000 }, meta: { cwd } })
      return { sessionId: id, agent: created.agent }
    },
  })
  await new Promise(resolve => root.inject(['sessionTitle', 'workspaceRegistry', 'connection', 'sessionController'], resolve))
  const firstId = group ? 'g1-m1' : 'm1'
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, mainBotIds: ['m1'], revision: 1, prefs,
    bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief', instructions: '', createdAt: 1, model: 'mock/m' } },
    rooms: group ? { r1: { id: 'r1', name: 'Team Room', sessionId: 'r1-self', members: ['m1'], sessions: { m1: 'g1-m1' }, segments: { m1: [] }, seen: {}, seq: 0, createdAt: 1 } } : {},
    exchanges: [], exchangeTurns: {}, questions: {},
  }))
  const warnings = []
  rt = createRuntime(root, { home, checkRatio: 0.8, restNoteDelayMs: noteDelay, ...config })
  rt.warn = (...args) => warnings.push(format(...args))
  await rt.load()
  await agents.create({ sessionId: firstId, agentOptions: { provider: 'mock', model: 'm', maxTokens: 8_000 }, meta: { cwd: home } })
  t.after(async () => {
    await root.fiber.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const current = () => (group ? rt.roomOf('r1').sessions.m1 : rt.chatOf('m1'))
  const count = kind => calls.filter(call => call.kind === kind).length
  const send = (text, source = { kind: 'user' }) => {
    agents.get(current()).followup(createUserMessage({ content: [{ type: 'text', text }], source }))
  }
  const answered = text => calls.some(call => call.kind === 'turn' && call.asked.includes(text))
  // Sends, and waits until the model has read it and every part is quiet again.
  const say = async (text, source) => {
    send(text, source)
    await waitFor(() => answered(text) && agents.get(current()).status === 'idle' && [...rt.switchJobs()].length === 0, `an answer to ${text}`)
  }
  const noted = () => waitFor(() => existsSync(join(home, 'segment-notes')) && readdirSync(join(home, 'segment-notes')).some(name => name.endsWith('.md')), 'the note written ahead')
  return { root, rt, agents, calls, warnings, home, current, count, send, say, answered, noted }
}

test('something new after a long quiet opens a fresh part with the note written beforehand', async (t) => {
  const bot = await boot(t)
  await bot.say('Write the quarterly report.')
  await bot.noted()
  assert.equal(bot.count('note'), 1, 'the note is written while the conversation is quiet')
  await pause(150)
  await bot.say('Plan a trip to Kyoto.')
  assert.equal(bot.current(), 'part-1')
  assert.equal(bot.count('note'), 1, 'nothing is written while the user waits')
  const asked = bot.calls.find(call => call.kind === 'steward').asked
  assert.match(asked, /User: Write the quarterly report\./)
  assert.match(asked, /The message that has just come in:\nPlan a trip to Kyoto\./)
  const messages = bot.agents.get('part-1').session.deriveMessages()
  const handoff = textOf(messages.find(message => message.source?.handoff === true))
  assert.match(handoff, /had been quiet for a long while and something new came in/)
  assert.match(handoff, /NOTE-MARK/)
  assert.match(handoff, /written when the conversation went quiet/)
  assert.equal(messages.filter(message => textOf(message) === 'Plan a trip to Kyoto.').length, 1, 'the message goes over once')
  assert.ok(!bot.agents.get('m1').session.deriveMessages().some(message => message.role === 'assistant' && textOf(message).includes('Kyoto')))
  assert.equal(bot.rt.botOf('m1').segments.length, 1)
  await waitFor(() => readdirSync(join(bot.home, 'segment-notes')).length === 1, 'the note kept ready is gone; the closing note stays')
})

test('going on with earlier work stays in the same part', async (t) => {
  const bot = await boot(t, { steward: () => 'same' })
  await bot.say('Write the quarterly report.')
  await pause(150)
  await bot.say('Make the costs section shorter.')
  assert.equal(bot.current(), 'm1')
  assert.equal(bot.count('steward'), 1)
})

test('a greeting leaves the question open for the next message', async (t) => {
  const bot = await boot(t, { steward: asked => (asked.endsWith('Morning') ? 'unclear' : 'new') })
  await bot.say('Write the quarterly report.')
  await bot.noted()
  await pause(150)
  await bot.say('Morning')
  assert.equal(bot.current(), 'm1')
  bot.rt.state.prefs.restHours = 8
  await bot.say('Plan a trip to Kyoto.')
  assert.equal(bot.current(), 'part-1')
  // The answer was used up: the fresh part is not asked about again.
  await bot.say('For three days.')
  assert.equal(bot.current(), 'part-1')
  assert.equal(bot.count('steward'), 2)
})

test('nobody is asked after a short break, when it is off, or when little would be left behind', async (t) => {
  for (const [name, options] of Object.entries({
    short: { prefs: {} },
    off: { prefs: { restHours: 0 } },
    small: { first: 'Short report.' },
  })) {
    await t.test(name, async (t) => {
      const bot = await boot(t, options)
      await bot.say('Write the quarterly report.')
      await pause(150)
      await bot.say('Plan a trip to Kyoto.')
      assert.equal(bot.current(), 'm1')
      assert.equal(bot.count('steward'), 0)
      assert.equal(bot.count('note'), name === 'short' ? 1 : 0)
    })
  }
})

test('without a note at hand the messages go over and nobody waits for one', async (t) => {
  const bot = await boot(t, { noteDelay: 60_000 })
  await bot.say('Write the quarterly report.')
  await pause(150)
  await bot.say('Plan a trip to Kyoto.')
  assert.equal(bot.current(), 'part-1')
  assert.equal(bot.count('note'), 0)
  const handoff = textOf(bot.agents.get('part-1').session.deriveMessages().find(message => message.source?.handoff === true))
  assert.match(handoff, /without the model, because the conversation had been quiet/)
  assert.match(handoff, /Write the quarterly report\./)
})

test('a part whose earlier messages cannot be read stays as it is', async (t) => {
  const bot = await boot(t, { unreadable: true })
  await bot.say('Write the quarterly report.')
  await pause(150)
  await bot.say('Plan a trip to Kyoto.')
  assert.equal(bot.current(), 'm1')
  assert.equal(bot.count('steward'), 0)
})

test('a question the user has not answered keeps the part', async (t) => {
  const bot = await boot(t)
  await bot.say('Write the quarterly report.')
  await pause(150)
  bot.rt.state.questions.m1 = { callId: 'q', questions: [{ question: 'Which quarter?' }], askedAt: Date.now() }
  await bot.say('Plan a trip to Kyoto.')
  assert.equal(bot.current(), 'm1')
  assert.equal(bot.count('steward'), 0)
})

test('a reply from another Bot belongs to work under way here', async (t) => {
  const bot = await boot(t)
  await bot.say('Write the quarterly report.')
  await pause(150)
  await bot.say('The figures you asked for.', { kind: SOURCE_KIND, form: 'relay', role: 'reply', from: 'x', exchangeId: 'e1' })
  assert.equal(bot.current(), 'm1')
  assert.equal(bot.count('steward'), 0)
})

test('an unusable or failed answer keeps the part, and the message is still answered', async (t) => {
  for (const steward of [() => 'whatever', () => { throw new Error('down') }]) {
    const bot = await boot(t, { steward })
    await bot.say('Write the quarterly report.')
    await pause(150)
    await bot.say('Plan a trip to Kyoto.')
    assert.equal(bot.current(), 'm1')
  }
})

test('a message stops the note being written, and a note that still covers the part is kept', async (t) => {
  let release
  const held = new Promise((resolve) => { release = resolve })
  let writes = 0
  const bot = await boot(t, { prefs: { restHours: 8 }, note: async ({ signal }) => {
    writes += 1
    if (writes > 1) return NOTE
    await Promise.race([held, new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))])
    return NOTE
  } })
  t.after(() => release())
  await bot.say('Write the quarterly report.')
  await waitFor(() => bot.count('note') === 1, 'the note is under way')
  const stopped = bot.calls.find(call => call.kind === 'note').signal
  await bot.say('Add a summary.')
  assert.equal(stopped.aborted, true)
  await bot.noted()
  assert.equal(bot.count('note'), 2)
  await bot.say('Thanks.')
  await pause(150)
  assert.equal(bot.count('note'), 2, 'what came after the note goes over word for word')
})

test('a note that no longer reaches the messages carried over is not used, and is written again', async (t) => {
  // Each message is about 900 tokens, and 2,000 go over word for word.
  const matter = name => `${name} ${'needs a closer look at the figures. '.repeat(100)}`
  let broken = false
  const bot = await boot(t, { config: { handoffRecentTokens: 2_000 }, note: () => (broken ? 'not a note' : NOTE) })
  await bot.say('Write the quarterly report.')
  await bot.noted()
  broken = true
  bot.rt.state.prefs.restHours = 8
  const before = bot.count('note')
  for (const name of ['Sales', 'Costs', 'Staffing', 'Travel']) await bot.say(matter(name))
  await waitFor(() => bot.count('note') > before, 'a new note is tried')
  await pause(100)
  bot.rt.state.prefs.restHours = SOON
  await bot.say('Plan a trip to Kyoto.')
  assert.equal(bot.current(), 'part-1')
  const handoff = textOf(bot.agents.get('part-1').session.deriveMessages().find(message => message.source?.handoff === true))
  assert.doesNotMatch(handoff, /NOTE-MARK/, 'the old note would hide what was said after it')
  for (const name of ['Sales', 'Costs', 'Staffing', 'Travel']) assert.match(handoff, new RegExp(`${name} needs a closer look`))
})

// About 100,000 tokens, which leave no room for older messages in a window of 160,000.
const PASTE = `Plan a trip to Kyoto. ${'Here is one more line of the guide book. '.repeat(10_000)}`
for (const late of [false, true]) {
  test(`a note is not used when the new input ${late ? 'that joins during the switch ' : ''}leaves no room for what came after it`, async (t) => {
    let broken = false
    const bot = await boot(t, { window: 160_000, note: () => (broken ? 'not a note' : NOTE) })
    await bot.say('Write the quarterly report.')
    await bot.noted()
    broken = true
    bot.rt.state.prefs.restHours = 8
    await bot.say('Leave out the Berlin office.')
    await pause(100)
    bot.rt.state.prefs.restHours = SOON
    if (late) {
      const { createSession } = bot.rt
      bot.rt.createSession = (...args) => {
        bot.send(PASTE)
        return createSession(...args)
      }
    }
    await bot.say(late ? 'Something else.' : PASTE)
    assert.equal(bot.current(), 'part-1')
    const [segment] = bot.rt.botOf('m1').segments
    assert.equal(segment.fallback, 'rested')
    assert.equal(segment.hasNote, undefined)
    const handoff = textOf(bot.agents.get('part-1').session.deriveMessages().find(message => message.source?.handoff === true))
    assert.doesNotMatch(handoff, /NOTE-MARK/)
    assert.deepEqual(readdirSync(join(bot.home, 'segment-notes')), [], 'the old part is not closed by a note that misses its end')
  })
}

for (const reaches of [true, false]) {
  test(`after a restart mid-switch, the package is ${reaches ? 'put together with the note' : 'not built on a note that misses the end'}`, async (t) => {
    const bot = await boot(t, { prefs: { restHours: 8 } })
    await bot.say('Write the quarterly report.')
    await bot.noted()
    const { rt, agents } = bot
    const restSeq = reaches ? agents.get('m1').session.seq : 0
    // What a switch leaves behind when the app stops before the package went out.
    await agents.create({ sessionId: 'part-9', agentOptions: { provider: 'mock', model: 'm', maxTokens: 8_000 }, meta: { cwd: bot.home } })
    await rt.writeSegmentNote('m1', NOTE)
    Object.assign(rt.botOf('m1'), { sessionId: 'part-9', segments: [{ sessionId: 'm1', endedAt: Date.now(), hasNote: true }] })
    rt.chatOwners.set('part-9', 'm1')
    rt.chatOwners.delete('m1')
    rt.pastOwners.set('m1', { botId: 'm1' })
    rt.state.switching = { m1: { botId: 'm1', freshId: 'part-9', handoffPending: true, handoffMeta: { rested: true, restSeq } } }
    await rt.save()
    await rt.heldBack()
    const { session, inbox } = agents.get('part-9')
    // Between the inbox and the record it is in neither for a moment.
    const sent = () => [...inbox.nextTurn, ...inbox.nextStep, ...session.deriveMessages()].find(message => message.source?.handoff === true)
    let found
    await waitFor(() => (found = sent()) !== undefined, 'the package')
    const handoff = textOf(found)
    assert.match(handoff, /Write the quarterly report\./)
    const [segment] = rt.botOf('m1').segments
    if (reaches) {
      assert.match(handoff, /NOTE-MARK/)
      assert.equal(segment.fallback, undefined)
    } else {
      assert.doesNotMatch(handoff, /NOTE-MARK/)
      assert.deepEqual([segment.fallback, segment.hasNote], ['rested', undefined])
    }
  })
}

// What stacked switches leave behind when the app stops before a package went out.
async function stopMidSwitch(bot, { segments, switching }) {
  const { rt, agents } = bot
  const [target] = Object.values(switching).map(entry => entry.freshId).slice(-1)
  for (const id of new Set([...segments.map(segment => segment.sessionId), target])) {
    if (agents.get(id) === undefined) await agents.create({ sessionId: id, agentOptions: { provider: 'mock', model: 'm', maxTokens: 8_000 }, meta: { cwd: bot.home } })
  }
  Object.assign(rt.botOf('m1'), { sessionId: target, segments })
  rt.chatOwners.set(target, 'm1')
  for (const { sessionId } of segments) {
    rt.chatOwners.delete(sessionId)
    rt.pastOwners.set(sessionId, { botId: 'm1' })
  }
  rt.state.switching = switching
  await rt.save()
  await rt.heldBack()
  const { session, inbox } = agents.get(target)
  const sent = () => [...inbox.nextTurn, ...inbox.nextStep, ...session.deriveMessages()].find(message => message.source?.handoff === true)
  let found
  await waitFor(() => (found = sent()) !== undefined, 'the package')
  return textOf(found)
}

test('a stop while the earlier note takes over never leaves it looking like the one written ahead', async (t) => {
  const bot = await boot(t, { prefs: { restHours: 8 } })
  await bot.say('Write the quarterly report.')
  await bot.noted()
  const { rt } = bot
  const earlier = NOTE.replace('NOTE-MARK', 'EARLIER-MARK')
  await rt.writeSegmentNote('m0', earlier)
  await rt.writeSegmentNote('m1', NOTE)
  const { writeSegmentNote } = rt
  let onDisk
  rt.writeSegmentNote = (id, note) => {
    if (id === 'm1') onDisk = JSON.parse(readFileSync(join(bot.home, 'state.json'), 'utf8')).bots.m1.segments.find(segment => segment.sessionId === 'm1')
    return writeSegmentNote(id, note)
  }
  const handoff = await stopMidSwitch(bot, {
    segments: [{ sessionId: 'm0', endedAt: 1, hasNote: true }, { sessionId: 'm1', endedAt: 2, hasNote: true }],
    switching: { m1: { botId: 'm1', freshId: 'part-9', handoffPending: true, handoffMeta: { rested: true, restSeq: 0 } } },
  })
  assert.deepEqual([onDisk?.fallback, onDisk?.hasNote, onDisk?.note], ['rested', undefined, earlier], 'the state is right before the file changes')
  assert.match(handoff, /EARLIER-MARK/)
  assert.doesNotMatch(handoff, /NOTE-MARK/)
  const segment = rt.botOf('m1').segments.find(entry => entry.sessionId === 'm1')
  assert.deepEqual([segment.fallback, segment.hasNote, segment.note, segment.noteFrom], ['rested', true, undefined, 1])
})

test('two unfinished switches in a row do not bring back a note that misses the end', async (t) => {
  const bot = await boot(t, { prefs: { restHours: 8 } })
  await bot.say('Write the quarterly report.')
  await bot.noted()
  await bot.rt.writeSegmentNote('m1', NOTE)
  const handoff = await stopMidSwitch(bot, {
    segments: [{ sessionId: 'm1', endedAt: 1, hasNote: true }, { sessionId: 'part-8', endedAt: 2 }],
    switching: {
      m1: { botId: 'm1', freshId: 'part-8', handoffPending: true, handoffMeta: { rested: true, resume: true, restSeq: 0 } },
      'part-8': { botId: 'm1', freshId: 'part-9', handoffPending: true, handoffMeta: { folder: true } },
    },
  })
  assert.match(handoff, /Write the quarterly report\./)
  assert.doesNotMatch(handoff, /NOTE-MARK/)
})

test('a switch for another reason stops a note being written ahead', async (t) => {
  let ahead
  const bot = await boot(t, { prefs: { restHours: 8 }, note: async ({ signal }) => {
    if (ahead !== undefined) return NOTE
    ahead = signal
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    return NOTE
  } })
  await bot.say('Write the quarterly report.')
  await waitFor(() => ahead !== undefined, 'the note is being written')
  let during
  const { createSession } = bot.rt
  bot.rt.createSession = (...args) => {
    during = ahead.aborted
    return createSession(...args)
  }
  const folder = join(bot.home, 'elsewhere')
  mkdirSync(folder)
  bot.rt.botOf('m1').workDir = folder
  await bot.rt.followFolder({ botId: 'm1' })
  await waitFor(() => bot.current() === 'part-1' && [...bot.rt.switchJobs()].length === 0, 'the move')
  assert.equal(during, true)
})

test('no note is written for a turn that failed, or once the part is unloaded or the setting is off', async (t) => {
  for (const [name, stop] of [
    ['failed', bot => { const { session } = bot.agents.get('m1'); const { eventAt } = session; session.eventAt = seq => { const event = eventAt.call(session, seq); return event?.type === 'turn/end' ? { ...event, data: { ...event.data, reason: { kind: 'error' } } } : event } }],
    ['unloaded', bot => bot.rt.releaseSession('m1', { reason: 'idle-unload', force: true })],
    ['off', bot => { bot.rt.state.prefs.restHours = 0 }],
  ]) {
    await t.test(name, async (t) => {
      const bot = await boot(t, { noteDelay: 150 })
      if (name === 'failed') stop(bot)
      await bot.say('Write the quarterly report.')
      if (name !== 'failed') stop(bot)
      await pause(400)
      assert.equal(bot.count('note'), 0)
    })
  }
})

test('turned off while the steward reads, or turned off and on again, the part stays', async (t) => {
  let off = true
  const bot = await boot(t, { steward: (asked) => {
    if (off) bot.rt.state.prefs.restHours = 0
    return asked.includes('Morning') && !off ? 'unclear' : 'new'
  } })
  await bot.say('Write the quarterly report.')
  await pause(150)
  await bot.say('Plan a trip to Kyoto.')
  assert.equal(bot.current(), 'm1')
  off = false
  bot.rt.state.prefs.restHours = SOON
  await pause(150)
  await bot.say('Morning')
  bot.rt.state.prefs.restHours = 0
  await bot.say('And a trip to Nara.')
  bot.rt.state.prefs.restHours = 8
  await bot.say('And a trip to Osaka.')
  assert.equal(bot.current(), 'm1')
  assert.equal(bot.count('steward'), 2, 'the greeting is long answered')
})

test('leaving a group takes the note kept ready along', async (t) => {
  const bot = await boot(t, { group: true })
  await bot.say('Write the quarterly report.', { kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId: 'e1', userOriginated: true })
  await bot.noted()
  await bot.rt.dropGroupSession(bot.rt.roomOf('r1'), 'm1')
  assert.deepEqual(readdirSync(join(bot.home, 'segment-notes')), [])
})

test('after a greeting, the quiet before it is the one that counts', async (t) => {
  const bot = await boot(t, { prefs: {}, steward: asked => (asked.endsWith('Morning') ? 'unclear' : 'new') })
  await bot.say('Write the quarterly report.')
  await bot.noted()
  const now = Date.now
  t.after(() => { Date.now = now })
  Date.now = () => now() + 10 * 3_600_000
  await bot.say('Morning')
  await bot.say('Plan a trip to Kyoto.')
  assert.equal(bot.current(), 'part-1')
  const asked = bot.calls.filter(call => call.kind === 'steward').map(call => /Quiet for: about (\d+) hours/.exec(call.asked)[1])
  assert.deepEqual(asked, ['10', '10'])
})

test('in a group, a member coming back to something new moves on by itself', async (t) => {
  const bot = await boot(t, { group: true })
  const ask = exchangeId => ({ kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId, userOriginated: true })
  await bot.say('Write the quarterly report.', ask('e1'))
  await bot.noted()
  await pause(150)
  await bot.say('Plan a trip to Kyoto.', ask('e2'))
  assert.equal(bot.current(), 'part-1')
  assert.equal(bot.rt.roomOf('r1').segments.m1.length, 1)
  assert.equal(bot.rt.chatOf('m1'), 'm1', 'its own chat stays')
})

test('a part on a local agent CLI asks its CLI, and writes no note as a turn of its own', async (t) => {
  const bot = await boot(t)
  await bot.say('Write the quarterly report.', undefined)
  const asked = []
  bot.rt.contextRuntime.isLocal = session => session.id === 'm1'
  bot.rt.localAgentContext = id => (id === 'm1' ? { used: 70_000, window: 1_000_000, compactions: 0 } : undefined)
  bot.rt.localAgentAsk = async (id, request) => { asked.push(request); return '{"action":"new"}' }
  bot.rt.localAgentNote = async () => assert.fail('no note while the user waits')
  await pause(150)
  await bot.say('Plan a trip to Kyoto.')
  assert.equal(bot.current(), 'part-1')
  assert.equal(asked.length, 1)
  assert.match(asked[0].prompt, /Plan a trip to Kyoto\./)
})

test('a local agent CLI that read far more than the chat shows is worth a fresh part', async (t) => {
  const bot = await boot(t, { first: 'Done.', inputTokens: 3_000 })
  await bot.say('Write the quarterly report.')
  bot.rt.contextRuntime.isLocal = session => session.id === 'm1'
  const { measure } = bot.rt.contextRuntime
  bot.rt.contextRuntime.measure = (session, options) => (session.id === 'm1' ? { kind: 'cli', isLocal: true, workingTokens: 120_000 } : measure(session, options))
  bot.rt.localAgentAsk = async () => '{"action":"new"}'
  await pause(150)
  await bot.say('Plan a trip to Kyoto.')
  assert.equal(bot.current(), 'part-1')
})

test('the steward never sees what a group keeps hidden, and is told of an attachment', async (t) => {
  let seen
  const bot = await boot(t, { group: true, steward: (asked) => { seen = asked; return 'same' } })
  const ask = exchangeId => ({ kind: SOURCE_KIND, form: 'relay', role: 'room', roomId: 'r1', exchangeId, userOriginated: true })
  await bot.say('Write the quarterly report.', ask('e1'))
  bot.rt.redactGroupVault = (id, text) => (id === 'g1-m1' ? text.replaceAll('sk-hidden', '[hidden]') : text)
  await pause(150)
  await bot.say('Log in with sk-hidden.', ask('e2'))
  assert.match(seen, /Log in with \[hidden\]\./)
  assert.doesNotMatch(seen, /sk-hidden/)
  await pause(150)
  seen = undefined
  bot.agents.get('g1-m1').followup(createUserMessage({ content: [{ type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=' }], source: ask('e3') }))
  await waitFor(() => seen !== undefined, 'the question')
  assert.match(seen, /has just come in:\n\[attachment\]/)
})

test('a local agent CLI that has not said how full it is keeps its part', async (t) => {
  const bot = await boot(t)
  await bot.say('Write the quarterly report.')
  bot.rt.contextRuntime.isLocal = session => session.id === 'm1'
  const { measure } = bot.rt.contextRuntime
  bot.rt.contextRuntime.measure = (session, options) => (session.id === 'm1' ? { kind: 'cli', isLocal: true, workingTokens: undefined } : measure(session, options))
  let asked = 0
  bot.rt.localAgentAsk = async () => { asked += 1; return '{"action":"new"}' }
  await pause(150)
  await bot.say('Plan a trip to Kyoto.')
  assert.equal(bot.current(), 'm1')
  assert.equal(asked, 0, 'nothing is known to be saved')
})

test('the question shows both sides of the quiet, and only the offered answers count', () => {
  const request = returnRequest({ lines: [{ who: 'you', text: 'Done.' }, { who: 'user', text: 'Fix it' }], message: 'Hi', quietHours: 9.4, group: true, openThreads: ['- ship it'] })
  assert.match(request, /Quiet for: about 9 hours\./)
  assert.match(request, /- ship it/)
  assert.ok(request.indexOf('User: Fix it') < request.indexOf('Assistant: Done.'))
  assert.equal(parseDecision('{"action":"new"}', ['same', 'new', 'unclear']), 'new')
  assert.equal(parseDecision('{"action":"switch"}', ['same', 'new', 'unclear']), undefined)
  assert.equal(parseDecision('{"action":"new"}'), undefined)
})
