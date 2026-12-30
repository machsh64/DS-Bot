import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { install } from '../src/host/time-context.js'
import { FEATURE_PACKS_UPDATE_SOURCE_KIND, isContextOnlyMessage, isContextOnlySource, isSnapshotContextSource } from '../src/host/context-messages.js'
import { historyEntry } from '../src/host/parts.js'
import { fakeContext } from './fake-ctx.js'

const NOW = Date.UTC(2026, 9, 12, 4, 30)
const reading = (time, kind = 'ds-bot-time-context') => ({ type: 'user/message', time, data: { source: { kind } } })

function setup(t, { events = [], config = {}, owned = true } = {}) {
  t.mock.method(Date, 'now', () => NOW)
  const ctx = fakeContext()
  let reads = 0
  const rt = {
    ctx, config: { timeZone: 'Asia/Shanghai', ...config },
    load: async () => {},
    isBotSession: () => owned,
    async* eventsBackwards() {
      reads += 1
      yield* [...events].reverse()
    },
  }
  install(rt)
  const hook = ctx.listeners.get('agent/pre-step')[0]
  const message = { role: 'user', content: [{ type: 'text', text: 'Hello' }], source: { kind: 'user' } }
  const step = (decision = { kind: 'enter', messages: [message] }, payload = {}) => hook({
    agent: { id: 'bot', session: { id: 'bot' } }, turn: 1, step: 1,
    signal: new AbortController().signal, ...payload,
  }, async () => decision)
  return { step, message, reads: () => reads }
}

test('a first Bot step appends a dated, zoned snapshot without changing the user message', async (t) => {
  const { step, message } = setup(t)
  const result = await step()
  assert.equal(result.messages[0], message)
  const clock = result.messages[1]
  assert.match(clock.content[0].text, /2026-10-12.*12:30:00.*GMT\+08:00.*Asia\/Shanghai/)
  assert.deepEqual(clock.source, {
    kind: 'ds-bot-time-context', form: 'snapshot',
    sections: [{ name: 'ds-bot-time-context', text: clock.content[0].text }],
  })
  assert.equal(historyEntry({ type: 'user/message', data: clock }, false), undefined)
})

test('a resumed session suppresses readings before ten minutes and refreshes at the boundary', async (t) => {
  const { step } = setup(t, { events: [reading(NOW - 599_999)] })
  const decision = { kind: 'enter', messages: [] }
  assert.equal(await step(decision), decision)
  Date.now.mock.mockImplementation(() => NOW + 1)
  assert.equal((await step(decision)).messages.length, 1)
})

test('a long running turn refreshes on a later step', async (t) => {
  const { step } = setup(t, { events: [reading(NOW - 600_000)] })
  assert.equal((await step(undefined, { step: 3 })).messages.length, 2)
})

test('native DSH readings, pending or persisted, do not get a second clock', async (t) => {
  const { step, reads } = setup(t, { events: [reading(NOW - 1, 'time-context')] })
  const decision = { kind: 'enter', messages: [{ source: { kind: 'time-context' } }] }
  assert.equal(await step(decision), decision)
  assert.equal(reads(), 0)
  const empty = { kind: 'enter', messages: [] }
  assert.equal(await step(empty), empty)
})

test('a loaded DSH clock gets no second clock in either listener order', async (t) => {
  t.mock.method(Date, 'now', () => NOW)
  // DSH's opt-in clock ships with the Web bundle, not the base one the plugin resolves from.
  const bundle = join(process.env.DSH_HARNESS, 'packages/bundle/web-app/package.json')
  const { apply: nativeClock } = await import(pathToFileURL(createRequire(bundle).resolve('@deepseek-ai/dsh-time-context')).href)
  const run = async (nativeFirst) => {
    const projections = new Map()
    const ctx = fakeContext({
      services: {
        sessionProjections: {
          // DSH 0.2.2's clock reads its state through the handle register returns.
          register: (definition) => {
            projections.set(definition.key, definition)
            return { stateOf: () => definition.init() }
          },
          stateOf: (_session, key) => projections.get(key)?.init(),
        },
      },
    })
    ctx.sessionProjections = ctx.get('sessionProjections')
    // DSH 0.2.2's clock checks that its plugin is still loaded before each step.
    ctx.fiber = { assertActive() {} }
    // Prepended listeners run last-registered first.
    ctx.on = (name, listener) => { ctx.listeners.set(name, [listener, ...(ctx.listeners.get(name) ?? [])]) }
    const rt = { ctx, config: { timeZone: 'UTC' }, load: async () => {}, isBotSession: () => true, async* eventsBackwards() {} }
    if (nativeFirst) { nativeClock(ctx, { timeZone: 'UTC' }); install(rt) } else { install(rt); nativeClock(ctx, { timeZone: 'UTC' }) }
    const hooks = ctx.listeners.get('agent/pre-step')
    const payload = { agent: { id: 'bot', session: { seq: 0, eventAt() {} } }, turn: 1, step: 1, signal: new AbortController().signal }
    const user = { role: 'user', content: [{ type: 'text', text: 'Hello' }], source: { kind: 'user' } }
    const invoke = at => at === hooks.length ? { kind: 'enter', messages: [user] } : hooks[at](payload, () => invoke(at + 1))
    return (await invoke(0)).messages.map(message => message.source.kind)
  }
  assert.deepEqual(await run(true), ['user', 'time-context'])
  assert.deepEqual(await run(false), ['user', 'time-context'])
})

test('an expired native DSH clock is refreshed when the preset no longer supplies one', async (t) => {
  const { step } = setup(t, { events: [reading(NOW - 600_000, 'time-context')] })
  assert.equal((await step()).messages.length, 2)
})

test('a rejection or cancellation does not add a reading or read history', async (t) => {
  const { step, reads } = setup(t)
  const reject = { kind: 'reject' }
  assert.equal(await step(reject), reject)
  const abort = new AbortController()
  abort.abort()
  const decision = { kind: 'enter', messages: [] }
  assert.equal(await step(decision, { signal: abort.signal }), decision)
  assert.equal(reads(), 0)
})

test('ordinary DSH sessions are unchanged', async (t) => {
  const { step, reads } = setup(t, { owned: false })
  const decision = { kind: 'enter', messages: [] }
  assert.equal(await step(decision), decision)
  assert.equal(reads(), 0)
})

test('group member sessions and fresh parts get their own clock', async (t) => {
  const { step } = setup(t)
  for (const id of ['group-member', 'fresh-part']) {
    assert.equal((await step(undefined, { agent: { id } })).messages.length, 2)
  }
})

test('a backward wall-clock change refreshes the stale future reading', async (t) => {
  const { step } = setup(t, { events: [reading(NOW + 1)] })
  assert.equal((await step()).messages.length, 2)
})

test('a zero interval refreshes every eligible step', async (t) => {
  const { step } = setup(t, { config: { timeRefreshIntervalMs: 0 }, events: [reading(NOW)] })
  assert.equal((await step()).messages.length, 2)
})

test('invalid intervals and zones fail at plugin installation', () => {
  for (const interval of [-1, 0.5, Infinity, NaN, '10']) {
    assert.throws(() => install({ ctx: fakeContext(), config: { timeRefreshIntervalMs: interval } }), /timeRefreshIntervalMs/)
  }
  assert.throws(() => install({ ctx: fakeContext(), config: { timeZone: 'invalid-zone' } }), RangeError)
})

test('trailing feature-pack delta is appended once after existing messages and preserved when pre-step aborts', async () => {
  const ctx = fakeContext()
  let delta = { text: '[Feature packs updated]\n- Added: beta', entries: { beta: 'Echo service' } }
  let seenSession
  let consumeCalls = 0
  let abortDuringHistory = false
  let activeAbort
  install({
    ctx,
    config: { timeRefreshIntervalMs: 600_000 },
    load: async () => {},
    isBotSession: id => id === 'bot-1',
    eventsBackwards: async function* () {
      if (abortDuringHistory) activeAbort?.abort()
    },
    consumeFeaturePackDelta: (id, session) => {
      consumeCalls += 1
      seenSession = session
      if (id !== 'bot-1' || !delta) return undefined
      const out = delta
      delta = undefined
      return out
    },
  })
  const preStep = ctx.listeners.get('agent/pre-step')[0]
  const session = { id: 'bot-1' }
  const existing = { role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }

  // If the step aborts during history scan, consumeFeaturePackDelta must NOT run and drop the delta.
  abortDuringHistory = true
  activeAbort = new AbortController()
  const aborted = await preStep({ agent: { id: 'bot-1', session }, signal: activeAbort.signal }, async () => ({ kind: 'enter', messages: [existing] }))
  assert.equal(consumeCalls, 0, 'aborted pre-step must not consume undelivered feature-pack delta')
  assert.equal(aborted.messages.some(m => m.source?.kind === FEATURE_PACKS_UPDATE_SOURCE_KIND), false)

  // Next non-aborted step receives the preserved delta with source.entries intact.
  abortDuringHistory = false
  const signal = new AbortController().signal
  const first = await preStep({ agent: { id: 'bot-1', session }, signal }, async () => ({ kind: 'enter', messages: [existing] }))
  assert.equal(seenSession, session)
  assert.equal(first.messages[0], existing)
  const deltaMsg = first.messages.find(m => m.source?.kind === FEATURE_PACKS_UPDATE_SOURCE_KIND)
  assert.ok(deltaMsg)
  assert.equal(isContextOnlySource(deltaMsg.source), true, 'catalog delta must be context-only so local-agent adapters never treat it as user input')
  assert.equal(isContextOnlyMessage(deltaMsg), true)
  assert.equal(isSnapshotContextSource(deltaMsg.source), false, 'catalog deltas must be preserved incrementally rather than overwriting earlier notices')
  assert.deepEqual(deltaMsg.source.entries, { beta: 'Echo service' })
  assert.match(deltaMsg.content[0].text, /Added: beta/)

  const second = await preStep({ agent: { id: 'bot-1', session }, signal }, async () => ({ kind: 'enter', messages: [existing] }))
  assert.equal(second.messages.some(m => m.source?.kind === FEATURE_PACKS_UPDATE_SOURCE_KIND), false)
})
