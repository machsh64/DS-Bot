import test from 'node:test'
import assert from 'node:assert/strict'
import { SOURCE_KIND } from '../src/host/constants.js'
import { closedOutcome } from '../src/shared/closed-cards.js'
import { isRefusedViewResult, viewRevisionOf } from '../src/shared/view-in-place.js'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

// The cell draws JSX components, so it is bundled the way the client is; the parts DSH
// supplies at run time are stand-ins here.
const { outputFiles } = await build({
  stdin: { contents: "export { WidgetCell } from './src/client/widget-cell.js'; export { AskUserCell } from './src/client/questions.js'; export { earlierClosedKey, TOOL_ROSTER_FIELDS } from './src/client/cells.js'", resolveDir: fileURLToPath(new URL('..', import.meta.url)) },
  bundle: true, write: false, format: 'cjs', platform: 'browser', jsx: 'automatic', logLevel: 'silent',
  external: ['react', 'react-dom', 'react/jsx-runtime', '@deepseek-ai/*'],
})
const load = createRequire(import.meta.url)
const host = new Proxy({}, { get: (_, name) => (name === '__esModule' ? true : () => null) })
const cell = { exports: {} }
new Function('require', 'module', 'exports', outputFiles[0].text)(id => (id.startsWith('@deepseek-ai/') ? host : load(id)), cell, cell.exports)
const { AskUserCell, WidgetCell, earlierClosedKey, TOOL_ROSTER_FIELDS } = cell.exports

const metric = value => ({ type: 'metric', label: 'Done', value })

async function bot(t) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-view-in-place-'))
  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const rt = createRuntime(ctx, { home })
  await rt.load()
  rt.state.bots.b1 = { id: 'b1', name: 'Chief', sessionId: 's1', parts: [], createdAt: 1 }
  rt.chatOwners.set('s1', 'b1')
  const tool = rt.teamTools.find(entry => entry.name === 'show_view')
  const calls = []
  const feed = []
  rt.publishFeed = (event, data) => feed.push([event, data])
  // Every call runs in a step of its own, as it does when the model waits for the result.
  const show = async (turn, callId, args, { liveTurn = turn, live = {} } = {}) => {
    const step = calls.length + 1
    rt.live.set('s1', { ...live, texts: [], shown: 0, turn: liveTurn, calls: new Map([[callId, { name: 'show_view', ...(liveTurn === turn ? {} : { turn }), step, seq: step, since: 1000 + step }]]) })
    calls.push({ turn, step, callId, args })
    const result = await tool.execute(args, { agent: { id: 's1' }, callId })
    calls.at(-1).result = result
    return result
  }
  // What the phone lists, and what each call draws in the web and desktop chat.
  const events = (list = calls) => list.flatMap(({ turn, step, callId, args, result }) => [
    { type: 'tool/call', seq: step, time: 1000 + step, data: { name: 'show_view', turn, step, callId, arguments: args } },
    { type: 'tool/result', seq: step + 0.5, time: 1000.5 + step, data: { turn, step, message: { source: { callId }, content: [{ type: 'text', text: result }] } } },
  ])
  const items = list => rt.displayItems('s1', events(list)).filter(item => item.kind === 'view')
  const phone = list => items(list).map(item => item.view.value)
  // `steps: false` is DSH's own page, whose settled calls do not tell their step; `times: false`
  // leaves only the revision in the result.
  const web = ({ steps = true, times = true } = {}) => calls.map(({ turn, step: ran, callId, args, result }) => {
    const step = steps ? ran : undefined
    const revision = steps ? undefined : viewRevisionOf(result) ?? null
    const callTime = times ? 1000 + ran : undefined
    const html = renderToStaticMarkup(h(WidgetCell, {
      sessionId: 's1', turn, step, callSeq: steps ? ran : undefined, callTime, revision, refused: isRefusedViewResult(result), callId, done: true,
      closedAs: closedOutcome(rt.state, 's1', { callId, callSeq: steps ? ran : undefined, callTime }), isError: false, actions: {}, heldCards: {},
      roster: { ...rt.state, resolvedViews: { s1: rt.resolvedViewsOf('s1') } },
      args: { text: key => (typeof args[key] === 'string' ? args[key] : undefined), value: key => args[key] },
    }))
    return /metric-value[^>]*>(?:<[^>]+>)*([^<]+)/.exec(html)?.[1] ?? null
  })
  return { rt, show, events, items, phone, web, calls, feed }
}

test('updates of a view in one turn stay on the card that drew it first', async (t) => {
  const { show, phone, web, calls, feed } = await bot(t)
  assert.match(await show(1, 'a', { view_id: 'report', view: metric(1) }), /revision: 1/)
  assert.deepEqual(feed, [])
  assert.match(await show(1, 'b', { view_id: 'report', base_revision: 1, view: metric(2) }), /revision: 2/)
  assert.match(await show(1, 'c', { view_id: 'report', base_revision: 2, view: metric(3) }), /revision: 3/)
  assert.deepEqual(web(), ['3', null, null])
  assert.deepEqual(phone(), [3])
  assert.deepEqual(phone(calls.slice(1)), [], 'a page that starts after the card does not draw it again')
  assert.deepEqual(feed, [['message', { botId: 'b1', sessionId: 's1' }], ['message', { botId: 'b1', sessionId: 's1' }]], 'a phone reads the chat again')
})

test('a later turn gets a card of its own and leaves the earlier one as it was', async (t) => {
  const { show, phone, web } = await bot(t)
  await show(1, 'a', { view_id: 'report', view: metric(1) })
  await show(1, 'b', { view_id: 'report', base_revision: 1, view: metric(2) })
  await show(2, 'c', { view_id: 'report', base_revision: 2, view: metric(3) })
  await show(2, 'd', { view_id: 'report', base_revision: 3, view: metric(4) })
  assert.deepEqual(web(), ['2', null, '4', null])
  assert.deepEqual(phone(), [2, 4])
})

test('models that reuse one call id still update the right card', async (t) => {
  const { show, phone, web } = await bot(t)
  await show(1, 'call_0', { view_id: 'report', view: metric(1) })
  await show(1, 'call_0', { view_id: 'report', base_revision: 1, view: metric(2) })
  await show(2, 'call_0', { view: metric(9) })
  await show(3, 'call_0', { view_id: 'other', view: metric(5) })
  await show(3, 'call_0', { view_id: 'report', base_revision: 2, view: metric(6) })
  assert.deepEqual(web(), ['2', null, '9', '5', '6'])
  assert.deepEqual(web({ steps: false }), ['2', null, '9', '5', '6'])
  assert.deepEqual(phone(), [2, 9, 5, 6])
})

test('a refused update changes nothing and draws nothing', async (t) => {
  const { show, phone, web } = await bot(t)
  await show(1, 'a', { view_id: 'report', view: metric(1) })
  assert.match(await show(1, 'b', { view_id: 'report', base_revision: 7, view: metric(2) }), /is at revision 1, not 7/)
  assert.deepEqual(web(), ['1', null])
  assert.deepEqual(phone(), [1])
})

test('an update that asks for an answer is a card of its own', async (t) => {
  const { rt, show, phone } = await bot(t)
  await show(1, 'a', { view_id: 'report', view: metric(1) })
  await show(1, 'b', { view_id: 'report', base_revision: 1, view: { type: 'confirm', id: 'go' } })
  assert.equal(rt.state.views.s1.callId, 'b')
  assert.equal(rt.resolvedViewsOf('s1')['@1:report'].view, undefined, 'the call that drew the card has its content')
  assert.deepEqual(rt.resolvedViewsOf('s1')['@1:report'].apart, [{ callId: 'b', base: 1, step: 2, callTime: 1002, revision: 2 }])
  assert.deepEqual(phone().slice(0, 1), [1])
})

test('a refused call and its retry with the same call id draw one card', async (t) => {
  const { show, phone, web } = await bot(t)
  await show(1, 'a', { view_id: 'report', view: metric(1) })
  assert.doesNotMatch(await show(2, 'call_0', { view_id: 'report', base_revision: 1, view: { type: 'nothing-like-this' } }), /on screen/)
  await show(2, 'call_0', { view_id: 'report', base_revision: 1, view: metric(2) })
  assert.deepEqual(web(), ['1', null, '2'])
  assert.deepEqual(phone(), [1, 2])
})

test('an old card stays one card however many come after it', async (t) => {
  const { rt, show, phone, web } = await bot(t)
  await show(1, 'a', { view_id: 'report', view: metric(1) })
  await show(1, 'b', { view_id: 'report', base_revision: 1, view: metric(2) })
  for (let turn = 2; turn < 82; turn += 1) await show(turn, `n${turn}`, { view_id: `other-${turn}`, view: metric(turn) })
  assert.deepEqual(web().slice(0, 2), ['2', null])
  assert.equal(phone()[0], 2)
  assert.equal(phone().length, 81)
  assert.equal(rt.resolvedViewsOf('s1')['@2:other-2'].view, undefined, 'a card nothing updated is not stored twice')
})

test('a question under the id of a card already drawn stays on the phone, with or without base_revision', async (t) => {
  for (const base of [undefined, 1]) {
    const { rt, show, items } = await bot(t)
    await show(1, 'call_0', { view_id: 'report', view: metric(1) })
    await show(1, 'call_0', { view_id: 'report', ...(base === undefined ? {} : { base_revision: base }), view: { type: 'confirm', id: 'go' } })
    assert.deepEqual(items().map(item => [item.view.type, item.pending === true]), [['metric', false], ['confirm', true]])
    rt.closeCard('s1', rt.state.views.s1, 'dismissed')
    delete rt.state.views.s1
    assert.deepEqual(items().map(item => item.view?.type ?? item.kind), ['metric', 'confirm'].slice(0, items().length))
  }
})

test('a card replaced by one with the same call id is closed as any other', async (t) => {
  const { rt, show } = await bot(t)
  const ask = rt.teamTools.find(entry => entry.name === 'ask_user')
  const question = (seq) => {
    rt.live.set('s1', { texts: [], shown: 0, turn: seq, calls: new Map([['call_0', { name: 'ask_user', step: 1, seq, since: 1000 + seq }]]) })
    return ask.execute({ question: `Question ${seq}`, options: [{ label: 'Yes' }] }, { agent: { id: 's1' }, callId: 'call_0' })
  }
  await show(1, 'call_0', { view: { type: 'confirm', id: 'go' } })
  const first = rt.state.views.s1
  await show(2, 'call_0', { view: { type: 'confirm', id: 'again' } })
  assert.notEqual(rt.state.views.s1.id, first.id)
  assert.deepEqual({ ...rt.state.closedCardSeqs.s1 }, { 'call_0@1': 'dismissed', 'call_0@t1001': 'dismissed' })
  assert.equal(closedOutcome(rt.state, 's1', { callId: 'call_0', callSeq: 2, callTime: 1002 }), undefined)
  await question(5)
  await question(6)
  assert.equal(rt.state.questions.s1.question, 'Question 6')
  assert.equal(closedOutcome(rt.state, 's1', { callId: 'call_0', callSeq: 5 }), 'dismissed')
  assert.equal(closedOutcome(rt.state, 's1', { callId: 'call_0', callSeq: 6 }), undefined)
})

test('a card drawn before the user joined a hidden turn does not swallow its update', async (t) => {
  const { show, web } = await bot(t)
  const hidden = { live: { info: { kind: SOURCE_KIND, role: 'request' } } }
  await show(1, 'a', { view_id: 'report', view: metric(1) }, hidden)
  await show(1, 'b', { view_id: 'report', base_revision: 1, view: metric(2) }, hidden)
  await show(1, 'c', { view_id: 'report', base_revision: 2, view: metric(3) }, { live: { ...hidden.live, userInput: true } })
  await show(1, 'd', { view_id: 'report', base_revision: 3, view: metric(4) }, { live: { ...hidden.live, userInput: true } })
  assert.deepEqual(web(), [null, null, '4', null])
})

test('an earlier update that asks is drawn again from the view as it was then', async (t) => {
  const { rt, show, events } = await bot(t)
  const update = (value, args) => ({ view_id: 'report', title: 'Report', view: `m = Metric("Done", ${value})\n`, await_reply: false, ...args })
  const first = update(1)
  await show(1, 'a', { ...first, view: `${first.view}root = Stack(m)\n` })
  await show(1, 'b', update(2, { base_revision: 1 }))
  await show(1, 'c', { view_id: 'report', title: 'Go?', base_revision: 2, view: 'n = Confirm("go")\nroot = Stack([m, n])\n', await_reply: true })
  await show(1, 'd', update(4, { base_revision: 3 }))
  rt.closeCard('s1', rt.state.views.s1, 'dismissed')
  delete rt.state.views.s1
  const closed = () => JSON.stringify(rt.displayItems('s1', events()).find(item => item.kind === 'closed')?.view)
  const before = closed()
  assert.match(before, /"value":2/)
  const withoutSavedCall = { ...rt.resolvedViewsOf('s1') }
  delete withoutSavedCall['c@1.3']
  await rt.setResolvedViews('s1', withoutSavedCall)
  assert.equal(closed(), before, 'its own content is no longer saved')
})

test('a view sent again draws no second card while the call is still being written', async (t) => {
  const { rt, show } = await bot(t)
  await show(1, 'call_0', { view_id: 'report', view: metric(1) })
  const { savedView } = await import('../src/shared/view-in-place.js')
  const drawn = known => savedView(rt.resolvedViewsOf('s1'), { turn: 1, viewId: 'report', callId: 'call_0', ...known })
  assert.equal(drawn({}), null)
  assert.equal(drawn({ callTime: 1001 }), undefined, 'the first call draws from its arguments')
})

test('a view that waits tells its revision, so the Bot can update it', async (t) => {
  const { show } = await bot(t)
  const result = await show(1, 'a', { view_id: 'report', view: { type: 'confirm', id: 'go' } })
  assert.equal(viewRevisionOf(result), 1)
  assert.doesNotMatch(await show(1, 'b', { view: { type: 'confirm', id: 'go' } }), /revision/)
})

test('a view sent again whole, under one call id, is still one card', async (t) => {
  const { show, phone, web } = await bot(t)
  await show(1, 'call_0', { view_id: 'report', view: metric(1) })
  await show(1, 'call_0', { view_id: 'report', view: metric(2) })
  assert.deepEqual(web(), ['2', null])
  assert.deepEqual(web({ steps: false }), ['2', null])
  assert.deepEqual(phone(), [2])
})

test('a call never draws what another call with its id saved', async (t) => {
  const { rt, show, phone, web } = await bot(t)
  await show(1, 'a', { view_id: 'report', view: metric(1) })
  await show(1, 'call_0', { view_id: 'report', base_revision: 1, view: { type: 'confirm', id: 'go' } })
  delete rt.state.views.s1
  await show(2, 'call_0', { view: metric(9) })
  assert.equal(web()[2], '9')
  assert.equal(web({ steps: false })[2], '9')
  assert.equal(phone().at(-1), 9)
})

test('a card in the same turn keeps its own content when an update that asks takes its id', async (t) => {
  const { rt, show, web } = await bot(t)
  await show(1, 'a', { view_id: 'report', view: metric(1) })
  await show(1, 'call_0', { view: metric(9) })
  await show(1, 'call_0', { view_id: 'report', base_revision: 1, view: { type: 'confirm', id: 'go' } })
  delete rt.state.views.s1
  await rt.setResolvedViews('s1', { ...rt.resolvedViewsOf('s1'), call_0: { title: '', view: metric(4), interactive: false } })
  assert.equal(web()[1], '9')
  assert.equal(web({ steps: false })[1], '9')
})

test('a view sent again whole tells the phone that its card changed', async (t) => {
  const { show, feed } = await bot(t)
  await show(1, 'a', { view_id: 'report', view: metric(1) })
  assert.equal(feed.length, 0)
  await show(1, 'b', { view_id: 'report', view: metric(2) })
  assert.deepEqual(feed, [['message', { botId: 'b1', sessionId: 's1' }]])
})

test('questions that share a call id each close on their own on the phone', async (t) => {
  const { rt } = await bot(t)
  const closed = () => rt.displayItems('s1', [5, 15].map(seq => (
    { type: 'tool/call', seq, time: 1000 + seq, data: { name: 'ask_user', turn: seq, step: 1, callId: 'call_0', arguments: { question: `Question ${seq}`, options: ['Yes'] } } }
  ))).filter(item => item.kind === 'closed').map(item => [item.question.question, item.closed])
  // The first was answered on its card; the second is dismissed.
  const second = { id: 'q2', callId: 'call_0', callSeq: 15, question: 'Question 15' }
  rt.state.questions.s1 = second
  assert.deepEqual(closed(), [])
  rt.closeCard('s1', second, 'dismissed')
  delete rt.state.questions.s1
  assert.deepEqual(closed(), [['Question 15', 'dismissed']])
})

test('a question and a card sent together under one view id are both drawn', async (t) => {
  const { rt, show, items, web } = await bot(t)
  await show(1, 'ask', { view_id: 'report', view: { type: 'confirm', id: 'go' } })
  await show(1, 'draw', { view_id: 'report', view: metric(2) })
  await show(1, 'again', { view_id: 'report', view: metric(3) })
  assert.deepEqual(items().map(item => [item.view.type, item.pending === true]), [['confirm', true], ['metric', false]])
  assert.deepEqual(web().slice(1), ['3', null])
  rt.closeCard('s1', rt.state.views.s1, 'dismissed')
  delete rt.state.views.s1
  const all = rt.displayItems('s1', [{ type: 'tool/call', seq: 1, time: 1, data: { name: 'show_view', turn: 1, step: 1, callId: 'ask', arguments: { view_id: 'report', view: { type: 'confirm', id: 'go' } } } }])
  assert.deepEqual(all.map(item => [item.kind, item.closed]), [['closed', 'dismissed']])
})

test('an update in a turn taken over after a reload still has its content', async (t) => {
  const { rt, show, calls, phone, web } = await bot(t)
  await show(-1, 'a', { view_id: 'report', view: metric(1) })
  await show(-1, 'b', { view_id: 'report', base_revision: 1, view: metric(2) })
  assert.deepEqual(Object.keys(rt.resolvedViewsOf('s1')), ['b'])
  for (const call of calls) call.turn = 7
  assert.deepEqual(phone(), [1, 2])
  assert.deepEqual(web(), ['1', '2'])
})

test('an update in a turn taken over after a reload stays in place when its call tells the turn', async (t) => {
  const { rt, show, phone, web } = await bot(t)
  await show(7, 'a', { view_id: 'report', view: metric(1) }, { liveTurn: -1 })
  await show(7, 'b', { view_id: 'report', base_revision: 1, view: metric(2) }, { liveTurn: -1 })
  assert.deepEqual(Object.keys(rt.resolvedViewsOf('s1')), ['@7:report'])
  assert.deepEqual(phone(), [2])
  assert.deepEqual(web(), ['2', null])
})

test('a refused call whose log entry has no call id draws nothing', async (t) => {
  const { rt } = await bot(t)
  const update = { view_id: 'report', base_revision: 4, view: metric(1) }
  assert.deepEqual(rt.displayItems('s1', [
    { type: 'tool/call', seq: 1, time: 1001, data: { name: 'show_view', turn: 1, arguments: update } },
    { type: 'tool/result', seq: 2, time: 1002, data: { turn: 1, message: { content: [{ type: 'text', text: 'View "report" is at revision 2, not 4.' }] } } },
  ]), [])
})

test('a refused call without a step does not draw the card again', async (t) => {
  const { show, web } = await bot(t)
  await show(1, 'call_0', { view_id: 'report', view: metric(1) })
  await show(1, 'call_0', { view_id: 'report', base_revision: 1, view: metric(2) })
  await show(1, 'call_0', { view_id: 'report', view: { type: 'nothing-like-this' } })
  assert.deepEqual(web({ steps: false }), ['2', null, null])
  assert.deepEqual(web(), ['2', null, null])
})

test('a refused update draws nothing, whatever is saved under its call id', async (t) => {
  for (const legacy of [false, true]) {
    const { rt, show, phone, web } = await bot(t)
    await show(-1, 'a', { view_id: 'report', view: metric(1) })
    await show(-1, 'call_0', { view_id: 'report', base_revision: 1, view: metric(2) })
    if (legacy) await rt.setResolvedViews('s1', { ...rt.resolvedViewsOf('s1'), call_0: { title: '', view: metric(2), interactive: false } })
    assert.match(await show(2, 'call_0', { view_id: 'report', base_revision: 99, view: metric(3) }), /is at revision 2, not 99/)
    assert.match(await show(3, 'call_0', { view_id: 'nowhere', base_revision: 1, view: metric(4) }), /Unknown view_id/)
    assert.deepEqual(web().slice(2), [null, null])
    assert.deepEqual(web({ steps: false }).slice(2), [null, null])
    assert.deepEqual(phone(), [1, 2])
  }
})

test("two updates that ask, in one turn and under one call id, each keep their view on DSH's own page", async (t) => {
  const { rt, show } = await bot(t)
  const ask = id => ({ type: 'confirm', id })
  await show(1, 'a', { view_id: 'report', view: metric(1) })
  await show(1, 'call_0', { view_id: 'report', base_revision: 1, view: ask('first') })
  await show(1, 'call_0', { view_id: 'report', base_revision: 2, view: ask('second') })
  const { savedView } = await import('../src/shared/view-in-place.js')
  const idOf = known => savedView(rt.resolvedViewsOf('s1'), { turn: 1, viewId: 'report', callId: 'call_0', ...known }).view.id
  assert.equal(idOf({ callTime: 1002, baseRevision: 1 }), 'first')
  assert.equal(idOf({ callTime: 1003, baseRevision: 2 }), 'second')
  assert.equal(idOf({ revision: 2, baseRevision: 1 }), 'first')
})

test("on DSH's own page a waiting or closed card is only at the call that asked", async (t) => {
  const { rt } = await bot(t)
  const cell = (callTime, known = {}) => renderToStaticMarkup(h(WidgetCell, {
    sessionId: 's1', turn: 1, callId: 'call_0', callTime, done: true, isError: false, actions: {}, heldCards: {}, roster: rt.state, ...known,
    closedAs: closedOutcome(rt.state, 's1', { callId: 'call_0', callTime }),
    args: { text: () => undefined, value: key => (key === 'view' ? { type: 'confirm', id: 'go' } : undefined) },
  }))
  const question = callTime => renderToStaticMarkup(h(AskUserCell, {
    sessionId: 's1', callId: 'call_0', callTime, roster: { ...rt.state, prefs: {} }, actions: {}, heldCards: {},
    closed: closedOutcome(rt.state, 's1', { callId: 'call_0', callTime }),
    arg: key => (key === 'question' ? `Question ${callTime}` : undefined), argValue: () => ['Yes'],
  }))
  const gone = html => /bt-q-gone/.test(html)
  const card = { id: 'v2', callId: 'call_0', callSeq: 20, callTime: 2000, title: '', view: { type: 'confirm', id: 'go' }, askedAt: 2001 }
  rt.state.views.s1 = card
  assert.deepEqual([1000, 2000].map(time => gone(cell(time))), [true, false])
  rt.closeCard('s1', card, 'dismissed')
  delete rt.state.views.s1
  assert.deepEqual([1000, 2000].map(time => gone(cell(time))), [true, false])

  delete rt.state.closedCards.s1
  delete rt.state.closedCardSeqs.s1
  const asked = { id: 'q2', callId: 'call_0', callSeq: 40, callTime: 4000, question: 'Now?', options: [{ label: 'Yes' }], askedAt: 4001 }
  rt.state.questions.s1 = asked
  assert.deepEqual([3000, 4000].map(time => gone(question(time))), [true, false])
  rt.closeCard('s1', asked, 'replied')
  delete rt.state.questions.s1
  assert.deepEqual([3000, 4000].map(time => gone(question(time))), [true, false])
  // Closed before the time was saved: the id tells about it, as it did.
  rt.state.closedCardSeqs.s1 = { 'call_0@40': 'replied' }
  assert.equal(gone(question(4000)), false)
})

test('an earlier question closed exactly stays while one without its place waits', async (t) => {
  const { rt } = await bot(t)
  rt.state.closedCardSeqs.s1 = { 'call_0@5': 'dismissed' }
  rt.state.questions.s1 = { id: 'q2', callId: 'call_0', question: 'Question 15' }
  const closed = rt.displayItems('s1', [5, 15].map(seq => (
    { type: 'tool/call', seq, time: 1000 + seq, data: { name: 'ask_user', turn: seq, step: 1, callId: 'call_0', arguments: { question: `Question ${seq}`, options: ['Yes'] } } }
  ))).filter(item => item.kind === 'closed').map(item => item.question.question)
  assert.deepEqual(closed, ['Question 5'])
  assert.notEqual(earlierClosedKey(['p1', 's1'], 's1', {}, { p1: { 'call_0@5': 'dismissed' } }), earlierClosedKey(['p1', 's1'], 's1', {}, {}))
})

test('cards closed before their time was saved get it from the log when the chat opens', async (t) => {
  const { rt } = await bot(t)
  const open = () => Promise.all(rt.ctx.listeners.get('agent/created').filter(listener => listener.length < 2).map(listener => listener({ agent: rt.ctx.scopeAgent('s1') })))
  let reads = 0
  const events = [
    { type: 'tool/call', seq: 5, time: 1005, data: { callId: 'call_0', name: 'ask_user' } },
    { type: 'tool/result', seq: 6, time: 1006, data: {} },
    { type: 'tool/call', seq: 15, time: 1015, data: { callId: 'call_0', name: 'ask_user' } },
    { type: 'tool/call', seq: 25, time: 1025, data: { callId: 'other', name: 'ask_user' } },
  ]
  rt.observeSession = async (id, read) => { reads += 1; return read({ events }) }
  const outcome = callTime => closedOutcome(rt.state, 's1', { callId: 'call_0', callTime })
  rt.state.closedCards.s1 = { call_0: 'dismissed', other: 'replied' }
  // The id was used once more: until the log is read, one record can be either call.
  rt.state.closedCardSeqs.s1 = { 'call_0@5': 'dismissed', 'other@24': 'replied' }
  rt.state.questions.s1 = { id: 'q', callId: 'other', callSeq: 25, question: 'Now?', options: [] }
  rt.state.views.s1 = { id: 'v', callId: 'other', callSeq: 26, view: {} }
  assert.deepEqual([1005, 1015].map(outcome), ['dismissed', 'dismissed'])
  await open()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual([1005, 1015].map(outcome), ['dismissed', undefined])
  assert.deepEqual([rt.state.questions.s1.callTime, rt.state.views.s1.callTime], [1025, undefined])
  assert.equal(Object.keys(rt.state.closedCardSeqs.s1).some(key => key.startsWith('other@t')), false, 'the log has another call there')
  assert.equal(closedOutcome(rt.state, 's1', { callId: 'other', callTime: 1024 }), 'replied', 'a card whose call is not found keeps its label')
  reads = 0
  await open()
  assert.equal(reads, 0, 'nothing left to look up')
})

test('a card that waits without telling its call gets it from the log when the chat opens', async (t) => {
  const { rt } = await bot(t)
  rt.observeSession = async (id, read) => read({ events: [
    { type: 'tool/call', seq: 5, time: 1005, data: { callId: 'call_0', name: 'ask_user' } },
    { type: 'tool/call', seq: 15, time: 1015, data: { callId: 'call_0', name: 'ask_user' } },
    { type: 'tool/call', seq: 17, time: 1017, data: { callId: 'call_0', name: 'show_view' } },
    { type: 'tool/ptc-dispatch-start', seq: 21, time: 1021, data: { subCallId: 'call_1:ptc:1', name: 'show_view' } },
    { type: 'tool/call', seq: 25, time: 1025, data: { callId: 'call_0', name: 'ask_user' } },
  ] })
  rt.state.questions.s1 = { id: 'q', callId: 'call_0', question: 'Now?', options: [], askedAt: 1016 }
  rt.state.views.s1 = { id: 'v', callId: 'call_1:ptc:1', view: {}, askedAt: 1022 }
  await Promise.all(rt.ctx.listeners.get('agent/created').filter(listener => listener.length < 2).map(listener => listener({ agent: rt.ctx.scopeAgent('s1') })))
  await new Promise(resolve => setImmediate(resolve))
  const placeOf = ({ callSeq, callTime }) => ({ callSeq, callTime })
  assert.deepEqual(placeOf(rt.state.questions.s1), { callSeq: 15, callTime: 1015 })
  assert.deepEqual(placeOf(rt.state.views.s1), { callSeq: undefined, callTime: 1021 })
})

test('forms saved without telling their call get it from the log when the chat opens', async (t) => {
  const { rt } = await bot(t)
  rt.observeSession = async (id, read) => read({ events: [
    { type: 'tool/call', seq: 5, time: 1005, data: { callId: 'call_0', name: 'request_secret' } },
    { type: 'tool/call', seq: 15, time: 1015, data: { callId: 'call_0', name: 'request_secret' } },
    { type: 'tool/call', seq: 17, time: 1017, data: { callId: 'call_0', name: 'request_connector' } },
    { type: 'tool/ptc-dispatch-start', seq: 21, time: 1021, data: { subCallId: 'call_1:ptc:1', name: 'mail_send' } },
    { type: 'tool/call', seq: 25, time: 1025, data: { callId: 'call_0', name: 'show_view' } },
  ] })
  const form = { sessionId: 's1', callId: 'call_0' }
  rt.state.secretRequests = { b1: [
    { ...form, id: 'first', status: 'filled', askedAt: 1006 },
    { ...form, id: 'second', status: 'pending', askedAt: 1016 },
    { ...form, id: 'elsewhere', sessionId: 's0', status: 'filled', askedAt: 1006 },
  ] }
  rt.state.connectorRequests = { b1: [{ ...form, id: 'connector', status: 'pending', askedAt: 1018 }] }
  rt.state.mailRequests = { b1: [{ ...form, callId: 'call_1:ptc:1', id: 'mail', status: 'pending', askedAt: 1022 }] }
  await Promise.all(rt.ctx.listeners.get('agent/created').filter(listener => listener.length < 2).map(listener => listener({ agent: rt.ctx.scopeAgent('s1') })))
  await new Promise(resolve => setImmediate(resolve))
  const placesOf = byBot => byBot.b1.map(({ callSeq, callTime }) => [callSeq, callTime])
  assert.deepEqual(placesOf(rt.state.secretRequests), [[5, 1005], [15, 1015], [undefined, undefined]])
  assert.deepEqual(placesOf(rt.state.connectorRequests), [[17, 1017]])
  assert.deepEqual(placesOf(rt.state.mailRequests), [[undefined, 1021]])
})

test('a closed card is found by its number or its time, never by another record of its id', () => {
  const outcome = (seqs, call) => closedOutcome({ closedCards: { s1: { call_0: 'bare' } }, closedCardSeqs: { s1: seqs } }, 's1', { callId: 'call_0', ...call })
  assert.equal(outcome({ 'call_0@t1005': 'dismissed' }, { callSeq: 5, callTime: 1005 }), 'dismissed')
  assert.equal(outcome({ 'call_0@t1005': 'dismissed' }, { callSeq: 15, callTime: 1015 }), undefined)
  assert.equal(outcome({ 'call_0@5': 'dismissed', 'call_0@9': 'replied' }, { callTime: 1015 }), undefined)
  assert.equal(outcome({ 'call_0@5': 'dismissed' }, { callSeq: 15, callTime: 1015 }), undefined)
  assert.equal(outcome({}, { callTime: 1015 }), 'bare')
  // A call still being written is not in the log yet.
  assert.equal(outcome({ 'call_0@5': 'dismissed', 'call_0@t1005': 'dismissed' }, {}), undefined)
  assert.equal(outcome({ 'call_0@5': 'dismissed' }, {}), undefined)
})

test('non-revision show_view rejections neither advance viewSnapshots nor draw a card', async (t) => {
  const { rt, show, items, web } = await bot(t)
  const first = 'm = Metric("Done", 1)\nroot = Stack(m)\n'
  assert.match(await show(1, 'c1', { view_id: 'report', title: 'Report', view: first }), /revision: 1/)
  // Rejected due to await_reply mismatch on a display-only view (with base_revision).
  const badAwait = await show(1, 'c2', { view_id: 'report', base_revision: 1, title: 'Bad Await', view: 'm = Metric("Done", 999)\n', await_reply: true })
  assert.match(badAwait, /nothing to submit/)
  // Rejected due to expired report_issue draft (without base_revision).
  const badIssue = await show(1, 'c3', { view_id: 'report', title: 'Bad Issue', view: 'm = Metric("Done", 888)\nroot = Stack(m)\n', report_issue: 'expired-token' })
  assert.match(badIssue, /changed or expired/)
  // Subsequent valid statement-only patch on base_revision 1 must still patch rev 1, not the rejected calls.
  assert.match(await show(2, 'c4', { view_id: 'report', base_revision: 1, title: 'Report', view: 'n = Metric("Extra", 2)\nroot = Stack([m, n])\n' }), /revision: 2/)

  // Also test replay when saved resolvedViews are absent (pure log replay via viewSnapshots).
  await rt.deleteResolvedViews(['s1'])
  const replayed = items()
  assert.equal(replayed.length, 2, 'only the two accepted show_view calls draw cards')
  assert.equal(replayed[0].view.children[0].value, 1)
  assert.equal(replayed[1].view.children[0].value, 1, 'viewSnapshots kept rev 1 instead of rejected 999/888')
  assert.equal(replayed[1].view.children[1].value, 2)
  assert.deepEqual(web().slice(1, 3), [null, null], 'WidgetCell draws nothing for non-revision rejections')

  // Explicit tool/result error flags are also treated as refused.
  const errored = rt.displayItems('s1', [
    { type: 'tool/call', seq: 10, time: 2010, data: { name: 'show_view', turn: 3, callId: 'err1', arguments: { view_id: 'v2', view: metric(42) } } },
    { type: 'tool/result', seq: 11, time: 2011, data: { turn: 3, message: { source: { callId: 'err1' }, isError: true, content: [] } } },
  ])
  assert.deepEqual(errored, [])
})

test('resolvedViews persist per session out of state.json, survive restart, and migrate legacy state.json entries', async (t) => {
  const { resolvedViewsFile } = await import('../src/host/resolved-views.js')
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-rv-persist-'))
  const cleanupCtxs = []
  t.after(async () => {
    for (const c of cleanupCtxs) await c.dispose().catch(() => {})
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  // 1. Seed a legacy state.json that still stores resolvedViews inline.
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: {
      b1: { id: 'b1', name: 'Chief', sessionId: 's1', segments: [{ sessionId: 'old-part', startedAt: 1 }], createdAt: 1 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    resolvedViews: {
      s1: { '@1:legacy': { callId: 'c1', base: 0, step: 1, revision: 1, title: 'Legacy', view: metric(7), interactive: false } },
      'old-part': { '@1:arch': { callId: 'a1', base: 0, step: 1, revision: 1, title: 'Archived', view: metric(99), interactive: false } },
    },
  }))

  let route
  const boot = () => {
    const ctx = fakeContext()
    cleanupCtxs.push(ctx)
    ctx.workspaceRegistry = { get: () => undefined, list: () => [], archiveSession: async () => {} }
    const origRegister = ctx.connection.fetch.register
    ctx.connection.fetch.register = (r) => { route = r; return origRegister(r) }
    const rt = createRuntime(ctx, { home, github: false })
    const call = async (endpoint, payload = {}) => (await (await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))).json())
    return { ctx, rt, call }
  }

  const first = boot()
  await first.rt.load()
  const onDiskState = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.deepEqual(onDiskState.resolvedViews ?? {}, {}, 'legacy resolvedViews were migrated out of state.json')
  assert.equal(existsSync(join(home, 'resolved-views', resolvedViewsFile('s1'))), true)
  assert.equal(existsSync(join(home, 'resolved-views', resolvedViewsFile('old-part'))), true)

  // /api/bot/state omits full resolvedViews and only advertises lightweight active-session epoch:seq tokens.
  const stateRes = await first.call('state', {})
  assert.equal(stateRes.ok, true)
  assert.equal(Object.hasOwn(stateRes.value, 'resolvedViews'), false, '/api/bot/state must not broadcast resolvedViews')
  assert.match(String(stateRes.value.resolvedViewsRev.s1), /^[^:]+:[1-9]\d*$/, 'active session with views has an epoch:seq token')
  assert.equal(Object.hasOwn(stateRes.value.resolvedViewsRev, 'old-part'), false, 'archived earlier part stays out of live rev map')

  // Write 80 in-place updated cards into s1; state.json must still stay empty of resolvedViews.
  const tool = first.rt.teamTools.find(entry => entry.name === 'show_view')
  for (let turn = 2; turn <= 81; turn += 1) {
    first.rt.live.set('s1', { texts: [], shown: 0, turn, calls: new Map([[`c${turn}a`, { name: 'show_view', step: 1, seq: turn * 2, since: 1000 + turn * 2 }]]) })
    await tool.execute({ view_id: `card-${turn}`, view: metric(turn) }, { agent: { id: 's1' }, callId: `c${turn}a` })
    first.rt.live.set('s1', { texts: [], shown: 0, turn, calls: new Map([[`c${turn}b`, { name: 'show_view', step: 2, seq: turn * 2 + 1, since: 1000 + turn * 2 + 1 }]]) })
    await tool.execute({ view_id: `card-${turn}`, view: metric(turn * 10) }, { agent: { id: 's1' }, callId: `c${turn}b` })
  }
  // Also record a non-in-place base_revision call to verify prefix lookup (DSH plugin mode without step).
  first.rt.live.set('s1', { texts: [], shown: 0, turn: 82, calls: new Map([['call_0', { name: 'show_view', step: 3, seq: 900, since: 9000 }]]) })
  await tool.execute({ view_id: 'card-81', base_revision: 2, view: { type: 'confirm', id: 'ask82' } }, { agent: { id: 's1' }, callId: 'call_0' })
  delete first.rt.state.views.s1

  const afterWritesState = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.deepEqual(afterWritesState.resolvedViews ?? {}, {}, 'new show_view writes never bloat state.json')

  // On-demand endpoint returns only the requested keys / prefixes and validates inputs.
  const fetched = await first.call('resolved-views', { sessionId: 's1', keys: ['@2:card-2', '@81:card-81', '@999:missing'] })
  assert.equal(fetched.ok, true)
  assert.deepEqual(Object.keys(fetched.value.entries).sort(), ['@2:card-2', '@81:card-81'])
  assert.equal(fetched.value.entries['@2:card-2'].view.value, 20)
  assert.equal(fetched.value.entries['@81:card-81'].view.value, 810)

  const byPrefix = await first.call('resolved-views', { sessionId: 's1', prefixes: ['call_0@82.'] })
  assert.equal(byPrefix.ok, true)
  assert.equal(byPrefix.value.entries['call_0@82.3']?.view?.id, 'ask82')
  assert.equal(Object.keys(byPrefix.value.entries).some(k => k.startsWith('@')), false, 'prefix lookup skips @ placed keys')

  // Archived earlier part is also readable on demand via endpoint and via earlierPage().
  const archivedRes = await first.call('resolved-views', { sessionId: 'old-part', keys: ['@1:arch'] })
  assert.equal(archivedRes.ok, true)
  assert.equal(archivedRes.value.entries['@1:arch']?.view?.value, 99)

  // Unknown session returns empty without leaking; over-limit queries are rejected.
  const unknownRes = await first.call('resolved-views', { sessionId: 'not-in-team', keys: ['@1:legacy'] })
  assert.equal(unknownRes.ok, true)
  assert.equal(typeof unknownRes.value.epoch, 'string')
  assert.ok(unknownRes.value.epoch.length > 0)
  assert.equal(unknownRes.value.rev, 0)
  assert.deepEqual(unknownRes.value.entries, {})
  const invalidKeys = await first.call('resolved-views', { sessionId: 's1', keys: Array.from({ length: 65 }, (_, i) => `k${i}`) })
  assert.equal(invalidKeys.ok, false)
  assert.equal(invalidKeys.error.code, 'bot/invalid')

  await first.ctx.dispose()

  // 2. Restart from disk: all persisted cards survive and load lazily for archived parts.
  const second = boot()
  second.ctx.sessionController = {
    page: async ({ address }) => (address.sessionId === 'old-part' ? {
      records: [
        { event: { type: 'turn/start', seq: 1, time: 100, data: { turn: 1 } } },
        { event: { type: 'tool/call', seq: 2, time: 101, data: { name: 'show_view', turn: 1, step: 1, callId: 'a1', arguments: { view_id: 'arch', view: metric(1) } } } },
        { event: { type: 'tool/call', seq: 3, time: 102, data: { name: 'show_view', turn: 1, step: 2, callId: 'a2', arguments: { view_id: 'arch', view: metric(99) } } } },
      ],
      hasMore: false,
    } : { records: [], hasMore: false }),
  }
  await second.rt.load()
  const reloaded = await second.call('resolved-views', { sessionId: 's1', keys: ['@1:legacy', '@2:card-2', '@81:card-81'] })
  assert.equal(reloaded.ok, true)
  assert.equal(reloaded.value.entries['@1:legacy'].view.value, 7)
  assert.equal(reloaded.value.entries['@2:card-2'].view.value, 20)
  assert.equal(reloaded.value.entries['@81:card-81'].view.value, 810)

  // Archived earlier part loads its resolved-views file on demand inside earlierPage().
  const earlier = await second.rt.earlierPage('s1')
  const earlierViews = earlier.items.filter(item => item.kind === 'view')
  assert.equal(earlierViews.length, 1, 'earlierPage merges in-place updates from on-demand disk file')
  assert.equal(earlierViews[0].view.value, 99)

  // Deleting the Bot cleans up both active and archived resolved-views files on disk.
  await second.rt.deleteResolvedViews(['s1', 'old-part'])
  assert.equal(existsSync(join(home, 'resolved-views', resolvedViewsFile('s1'))), false)
  assert.equal(existsSync(join(home, 'resolved-views', resolvedViewsFile('old-part'))), false)

  // Monotonic revSeq never resets to 1 after delete/recreate within the same host boot.
  const revAfterDelete = (await second.call('resolved-views', { sessionId: 's1', keys: ['@1:legacy'] })).value.rev
  assert.ok(revAfterDelete >= 2, 'delete advances monotonic revSeq rather than resetting to 0')
  await second.rt.setResolvedViews('s1', { '@1:reborn': { callId: 'r1', base: 0, step: 1, revision: 1, title: 'Reborn', view: metric(42), interactive: false } })
  const revAfterRecreate = (await second.call('resolved-views', { sessionId: 's1', keys: ['@1:reborn'] })).value
  assert.ok(revAfterRecreate.rev > revAfterDelete, 'recreating a deleted session advances revSeq monotonically')
  assert.equal(revAfterRecreate.entries['@1:reborn']?.view?.value, 42)
})

test('read-only secondary host revalidates resolved-views disk stamps and concurrent delete/refresh never resurrect stale data', async (t) => {
  const cleanupCtxs = []
  const cleanupDirs = []
  const trackCtx = (c) => { cleanupCtxs.push(c); return c }
  const trackDir = (dir) => { cleanupDirs.push(dir); return dir }
  t.after(async () => {
    for (const c of cleanupCtxs) await c.dispose().catch(() => {})
    for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const home = trackDir(mkdtempSync(join(tmpdir(), 'dsb-resolved-views-ro-')))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: { b1: { id: 'b1', name: 'Chief', sessionId: 's1', createdAt: 1 } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const bootHost = () => {
    let route
    const ctx = fakeContext()
    ctx.workspaceRegistry = { get: () => undefined, list: () => [], archiveSession: async () => {} }
    const origRegister = ctx.connection.fetch.register
    ctx.connection.fetch.register = (r) => { route = r; return origRegister(r) }
    const rt = createRuntime(ctx, { home, github: false })
    const call = async (endpoint, payload = {}) => (await (await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))).json())
    return { ctx, rt, call }
  }

  // Part A: Real read-only secondary host (another live process holds state.lock).
  const lockPath = join(home, 'state.lock')
  writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, host: hostname(), token: 'writer-dsh', since: Date.now() }))
  const reader = bootHost()
  trackCtx(reader.ctx)
  await reader.rt.load()
  assert.notEqual(reader.rt.readOnly(), undefined, 'secondary host boots genuinely read-only when another process holds state.lock')

  // Host B initially observes missing file and caches null.
  const roInitial = await reader.call('resolved-views', { sessionId: 's1', keys: ['@1:rep'] })
  assert.equal(roInitial.ok, true)
  assert.deepEqual(roInitial.value.entries, {})

  // Simulate Host A atomically writing resolved-views/s1.json without touching state.json.
  const { resolvedViewsFile } = await import('../src/host/resolved-views.js')
  const rvDir = join(home, 'resolved-views')
  const rvFile = join(rvDir, resolvedViewsFile('s1'))
  mkdirSync(rvDir, { recursive: true })
  const writeAtomic = (data) => {
    const tmp = `${rvFile}.${Math.random().toString(16).slice(2)}.tmp`
    writeFileSync(tmp, JSON.stringify(data))
    renameSync(tmp, rvFile)
  }
  writeAtomic({ '@1:rep': { callId: 'c1', base: 0, step: 1, revision: 2, title: '', view: metric(55), interactive: false } })

  // Host B must revalidate disk stamp and return Host A's fresh snapshot immediately.
  const roFresh = await reader.call('resolved-views', { sessionId: 's1', keys: ['@1:rep'] })
  assert.equal(roFresh.ok, true)
  assert.equal(roFresh.value.entries['@1:rep']?.view?.value, 55, 'read-only host picks up writer updates without state.json rewrite')
  assert.ok(roFresh.value.rev >= 1)

  // Host A atomically replaces resolved-views/s1.json with v3; Host B detects the new inode/stamp and bumps rev.
  writeAtomic({ '@1:rep': { callId: 'c1', base: 0, step: 1, revision: 3, title: '', view: metric(88), interactive: false } })
  const roUpdated = await reader.call('resolved-views', { sessionId: 's1', keys: ['@1:rep'] })
  assert.equal(roUpdated.value.entries['@1:rep']?.view?.value, 88)
  assert.ok(roUpdated.value.rev > roFresh.value.rev, 'read-only host bumps rev when disk file changes')

  // Host A deletes resolved-views/s1.json; Host B observes deletion via stamp revalidation ('missing').
  unlinkSync(rvFile)
  const roAfterDelete = await reader.call('resolved-views', { sessionId: 's1', keys: ['@1:rep'] })
  assert.deepEqual(roAfterDelete.value.entries, {})
  assert.ok(roAfterDelete.value.rev > roUpdated.value.rev)
  await reader.ctx.dispose()
  rmSync(lockPath, { force: true })

  // Part B: Writable host concurrency — onRefresh awaits pendingOps and deleteResolvedViews never resurrects.
  const writer = bootHost()
  trackCtx(writer.ctx)
  await writer.rt.load()
  assert.equal(writer.rt.readOnly(), undefined, 'writer host owns the real team write lease')
  const tool = writer.rt.teamTools.find(entry => entry.name === 'show_view')
  writer.rt.live.set('s1', { texts: [], shown: 0, turn: 1, calls: new Map([['c1', { name: 'show_view', step: 1, seq: 1, since: 1001 }]]) })
  await tool.execute({ view_id: 'rep', view: metric(10) }, { agent: { id: 's1' }, callId: 'c1' })
  writer.rt.live.set('s1', { texts: [], shown: 0, turn: 1, calls: new Map([['c2', { name: 'show_view', step: 2, seq: 2, since: 1002 }]]) })
  await tool.execute({ view_id: 'rep', base_revision: 1, view: metric(55) }, { agent: { id: 's1' }, callId: 'c2' })
  assert.equal(existsSync(rvFile), true, 'writer persists resolved-views/s1.json on disk')

  const writePromise = writer.rt.setResolvedViews('s1', { '@1:rep': { callId: 'c1', base: 0, step: 1, revision: 4, title: '', view: metric(99), interactive: false } })
  const refreshPromise = writer.rt.refresh()
  await Promise.all([writePromise, refreshPromise])
  assert.equal((await writer.rt.loadResolvedViews('s1'))?.['@1:rep']?.view?.value, 99, 'onRefresh awaits pendingOps and preserves latest write')

  const delPromise = writer.rt.deleteResolvedViews(['s1'])
  const concurrentLoad = writer.rt.loadResolvedViews('s1')
  const [, loadedDuringDelete] = await Promise.all([delPromise, concurrentLoad])
  assert.equal(loadedDuringDelete, undefined, 'loadResolvedViews during deleteResolvedViews never resurrects deleted data')
  assert.equal(existsSync(rvFile), false, 'deleted resolved-views file is removed from disk')

  // Part C: Transient non-ENOENT read error (e.g. EISDIR) must neither poison cache as null nor overwrite disk history.
  await writer.ctx.dispose()
  const errHome = trackDir(mkdtempSync(join(tmpdir(), 'dsb-resolved-views-ioerr-')))
  writeFileSync(join(errHome, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: { b1: { id: 'b1', name: 'Chief', sessionId: 's1', createdAt: 1 } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const errRvDir = join(errHome, 'resolved-views')
  const errRvFile = join(errRvDir, resolvedViewsFile('s1'))
  // Put a directory at the target file path so open/readFile fails with EISDIR (even as root).
  mkdirSync(errRvFile, { recursive: true })
  const errCtx = fakeContext()
  errCtx.workspaceRegistry = { get: () => undefined, list: () => [], archiveSession: async () => {} }
  let errRoute
  const errOrigRegister = errCtx.connection.fetch.register
  errCtx.connection.fetch.register = (r) => { errRoute = r; return errOrigRegister(r) }
  const errRt = createRuntime(errCtx, { home: errHome, github: false })
  trackCtx(errCtx)
  await errRt.load()
  // queryResolvedViews on an unreadable uncached file must fail with bot/io instead of returning an empty cache-poisoning 200.
  const errRpc = await (await errRoute.fetch(new Request('http://localhost/api/bot', {
    method: 'POST',
    body: JSON.stringify({ endpoint: 'resolved-views', payload: { sessionId: 's1', keys: ['@1:old'] } }),
  }))).json()
  assert.equal(errRpc.ok, false, 'transient disk read error rejects RPC instead of returning empty 200')
  assert.equal(errRpc.error.code, 'bot/io')
  // loadResolvedViews hit EISDIR -> must refuse to clobber disk while unreadable AND keep throwing bot/io on RPC even after setResolvedViews.
  const writeDuringErr = await errRt.setResolvedViews('s1', { '@2:new': { callId: 'n1', base: 0, step: 1, revision: 1, title: '', view: metric(22), interactive: false } })
  assert.equal(writeDuringErr, false, 'setResolvedViews refuses to overwrite disk while prior read error persists')
  const errRpcAfterWrite = await (await errRoute.fetch(new Request('http://localhost/api/bot', {
    method: 'POST',
    body: JSON.stringify({ endpoint: 'resolved-views', payload: { sessionId: 's1', keys: ['@1:old', '@2:new'] } }),
  }))).json()
  assert.equal(errRpcAfterWrite.ok, false, 'queryResolvedViews still rejects with bot/io while readErrors persists after aborted write')
  assert.equal(errRpcAfterWrite.error.code, 'bot/io')
  // Once the transient I/O obstacle clears and real history is readable, next write merges rather than wiping history.
  rmSync(errRvFile, { recursive: true, force: true })
  writeFileSync(errRvFile, JSON.stringify({ '@1:old': { callId: 'o1', base: 0, step: 1, revision: 1, title: '', view: metric(11), interactive: false } }))
  const writeAfterRecover = await errRt.setResolvedViews('s1', { '@2:new': { callId: 'n1', base: 0, step: 1, revision: 1, title: '', view: metric(22), interactive: false } })
  assert.equal(writeAfterRecover, true, 'setResolvedViews recovers and persists once disk is readable again')
  const mergedDisk = JSON.parse(readFileSync(errRvFile, 'utf8'))
  assert.equal(mergedDisk['@1:old']?.view?.value, 11, 'prior disk snapshot is preserved after transient read error recovery')
  assert.equal(mergedDisk['@2:new']?.view?.value, 22, 'new snapshot is merged alongside recovered disk snapshot')

  // Part D: forceReload / read-only refresh encountering a transient EISDIR preserves existing valid in-memory cache;
  //         deleteResolvedViews aborted by ELOCKLOST does not tombstone a still-living session.
  const backupJson = readFileSync(errRvFile, 'utf8')
  unlinkSync(errRvFile)
  mkdirSync(errRvFile, { recursive: true })
  await errRt.loadResolvedViews('s1', { forceReload: true })
  assert.equal(errRt.resolvedViewsOf('s1')?.['@1:old']?.view?.value, 11, 'forceReload preserves existing valid cache on transient I/O error')
  await errRt.refresh()
  assert.equal(errRt.resolvedViewsOf('s1')?.['@1:old']?.view?.value, 11, 'onRefresh preserves existing valid cache on transient I/O error')
  rmSync(errRvFile, { recursive: true, force: true })
  writeFileSync(errRvFile, backupJson)
  await errRt.refresh()
  assert.equal(errRt.resolvedViewsOf('s1')?.['@1:old']?.view?.value, 11, 'onRefresh clears readErrors once disk recovers')

  // Simulate another host taking over state.lock right before deleteResolvedViews runs unlink (ELOCKLOST).
  writeFileSync(join(errHome, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-owner', since: Date.now() }))
  await errRt.deleteResolvedViews(['s1'])
  assert.equal(existsSync(errRvFile), true, 'aborted delete due to ELOCKLOST never unlinks disk file')
  // Restore ownership and confirm the living session was NOT tombstoned and still loads + merges cleanly.
  rmSync(join(errHome, 'state.lock'), { force: true })
  await errRt.refresh()
  const afterAbortedDelete = await errRt.loadResolvedViews('s1')
  assert.equal(afterAbortedDelete?.['@1:old']?.view?.value, 11, 'ELOCKLOST in deleteResolvedViews never tombstones living session')
  assert.equal(afterAbortedDelete?.['@2:new']?.view?.value, 22)

  // Part E: setResolvedViews aborted by ELOCKLOST drops uncommitted cache + stale diskStamps and restores committed `present`;
  // read-only setResolvedViews/deleteResolvedViews bail out without mutating cache; overlapping load + forceReload never rolls back.
  writeFileSync(join(errHome, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-owner-2', since: Date.now() }))
  const abortedWrite = await errRt.setResolvedViews('s1', { '@1:old': { callId: 'o1', base: 0, step: 1, revision: 9, title: '', view: metric(999), interactive: false } })
  assert.equal(abortedWrite, false, 'setResolvedViews rejects write on ELOCKLOST')
  await errRt.refresh()
  assert.notEqual(errRt.readOnly(), undefined, 'host is now read-only under foreign lock')
  const roWrite = await errRt.setResolvedViews('s1', { '@1:old': { callId: 'o1', base: 0, step: 1, revision: 10, title: '', view: metric(888), interactive: false } })
  assert.equal(roWrite, false, 'read-only setResolvedViews bails out before mutating cache')
  const reloadedAfterLeaseLoss = await errRt.loadResolvedViews('s1')
  assert.equal(reloadedAfterLeaseLoss?.['@1:old']?.view?.value, 11, 'lost-lease / read-only setResolvedViews never leaves uncommitted cache')

  // Overlapping read + forceReload after a newer write: superseded read must never roll back newer snapshot.
  rmSync(join(errHome, 'state.lock'), { force: true })
  await errRt.refresh()
  const staleRead = errRt.loadResolvedViews('s1')
  const freshWrite = errRt.setResolvedViews('s1', { '@1:old': { callId: 'o1', base: 0, step: 1, revision: 10, title: '', view: metric(123), interactive: false } })
  const forcedReload = errRt.loadResolvedViews('s1', { forceReload: true })
  await Promise.all([staleRead, freshWrite, forcedReload])
  assert.equal(errRt.resolvedViewsOf('s1')?.['@1:old']?.view?.value, 123, 'superseded loadResolvedViews never rolls back newer snapshot')

  // Part F: lease-loss rollback bumps revSeq, concurrent queryResolvedViews waits for pendingOps
  // instead of serving uncommitted writes, and legacy state.resolvedViews[sid] survives failed writes.
  const revBeforeLeaseLoss = Number(errRt.resolvedViewsRevOf('s1').split(':')[1])
  const legacySnapshot = { '@9:leg': { callId: 'lg1', base: 0, step: 1, revision: 1, title: '', view: metric(77), interactive: false } }
  errRt.state.resolvedViews.s1 = legacySnapshot
  writeFileSync(join(errHome, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-owner-3', since: Date.now() }))
  const inflightWrite = errRt.setResolvedViews('s1', { '@1:old': { callId: 'o1', base: 0, step: 1, revision: 11, title: '', view: metric(555), interactive: false } })
  const revDuringWrite = Number(errRt.resolvedViewsRevOf('s1').split(':')[1])
  const concurrentQuery = errRt.queryResolvedViews('s1', { keys: ['@1:old', '@9:leg'] })
  const [writeRes, queryRes] = await Promise.all([inflightWrite, concurrentQuery])
  assert.equal(writeRes, false, 'ELOCKLOST write fails')
  const revAfterRollback = Number(errRt.resolvedViewsRevOf('s1').split(':')[1])
  assert.ok(revAfterRollback > revDuringWrite && revDuringWrite > revBeforeLeaseLoss, 'rollbackUncommitted bumps revSeq past optimistic write rev')
  assert.equal(queryRes.entries['@1:old']?.view?.value, 123, 'concurrent queryResolvedViews awaits pendingOps and serves committed disk state, never uncommitted 555')
  assert.equal(errRt.state.resolvedViews.s1, legacySnapshot, 'failed setResolvedViews preserves legacy state.resolvedViews[sid] in memory')
  assert.equal(queryRes.entries['@9:leg']?.view?.value, 77, 'legacy snapshot remains visible again after lease-loss rollback')
  delete errRt.state.resolvedViews.s1

  // Part G: transient readErrors recovery via loadResolvedViews (without a second setResolvedViews)
  // merges unpersisted in-memory writes and durably persists them to disk.
  rmSync(join(errHome, 'state.lock'), { force: true })
  await errRt.refresh()
  const preErrBackup = readFileSync(errRvFile, 'utf8')
  unlinkSync(errRvFile)
  mkdirSync(errRvFile, { recursive: true })
  await errRt.loadResolvedViews('s1', { forceReload: true })
  const dirtyWrite = await errRt.setResolvedViews('s1', { '@3:dirty': { callId: 'd3', base: 0, step: 1, revision: 1, title: '', view: metric(333), interactive: false } })
  assert.equal(dirtyWrite, false, 'write during transient EISDIR cannot persist yet')
  // Disk becomes readable again; recover purely via queryResolvedViews -> loadResolvedViews (no second setResolvedViews).
  rmSync(errRvFile, { recursive: true, force: true })
  writeFileSync(errRvFile, preErrBackup)
  const recoveredRpc = await errRt.queryResolvedViews('s1', { keys: ['@1:old', '@3:dirty'] })
  assert.equal(recoveredRpc.entries['@1:old']?.view?.value, 123, 'recovered RPC preserves prior disk entry')
  assert.equal(recoveredRpc.entries['@3:dirty']?.view?.value, 333, 'recovered RPC includes dirty in-memory write')
  const persistedAfterRecover = JSON.parse(readFileSync(errRvFile, 'utf8'))
  assert.equal(persistedAfterRecover['@1:old']?.view?.value, 123, 'recovery persist preserves disk history on disk')
  assert.equal(persistedAfterRecover['@3:dirty']?.view?.value, 333, 'recovery persist durably flushes unpersisted write to disk')

  // Part H: superseded loadResolvedViews (racing with a concurrent forceReload) awaits the newer
  // in-flight reload instead of returning cold/stale cache (both writable cold cache & read-only host).
  // 1. Cold cache on writable host: seed a separate session file `s-cold` that is not in cache.
  const coldFile = join(errHome, 'resolved-views', 's-cold.json')
  writeFileSync(coldFile, JSON.stringify({ '@1:hist': { callId: 'h1', base: 0, step: 1, revision: 1, title: '', view: metric(444), interactive: false } }))
  const coldNormal = errRt.loadResolvedViews('s-cold')
  const coldForced = errRt.loadResolvedViews('s-cold', { forceReload: true })
  const [coldNormalRes, coldForcedRes] = await Promise.all([coldNormal, coldForced])
  assert.equal(coldNormalRes?.['@1:hist']?.view?.value, 444, 'superseded cold loadResolvedViews awaits newer forceReload instead of returning undefined')
  assert.equal(coldForcedRes?.['@1:hist']?.view?.value, 444)

  // 2. Read-only host with stale cached value v1 while disk has updated v2: racing normal query + forceReload returns v2.
  writeFileSync(join(errHome, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-owner-4', since: Date.now() }))
  await errRt.refresh()
  assert.notEqual(errRt.readOnly(), undefined)
  writeFileSync(errRvFile, JSON.stringify({ '@1:old': { callId: 'o1', base: 0, step: 1, revision: 20, title: '', view: metric(900), interactive: false } }))
  const roQuery = errRt.queryResolvedViews('s1', { keys: ['@1:old'] })
  const roReload = errRt.loadResolvedViews('s1', { forceReload: true })
  const roQueryRes = (await Promise.all([roQuery, roReload]))[0]
  assert.equal(roQueryRes.entries['@1:old']?.view?.value, 900, 'read-only queryResolvedViews superseded by forceReload returns fresh v2, never stale v1')
  assert.equal((await roReload)?.['@1:old']?.view?.value, 900)

  // Part I: disk entries win over deferred legacy state.resolvedViews[sid] on overlapping keys,
  //         while legacy-only keys remain visible.
  rmSync(join(errHome, 'state.lock'), { force: true })
  await errRt.refresh()
  errRt.state.resolvedViews.s1 = {
    '@1:old': { callId: 'o1', base: 0, step: 1, revision: 1, title: '', view: metric(1), interactive: false },
    '@8:legacyOnly': { callId: 'l8', base: 0, step: 1, revision: 1, title: '', view: metric(88), interactive: false },
  }
  const mergedPrecedence = errRt.resolvedViewsOf('s1')
  assert.equal(mergedPrecedence['@1:old']?.view?.value, 900, 'persisted disk snapshot wins over stale legacy state.resolvedViews[sid]')
  assert.equal(mergedPrecedence['@8:legacyOnly']?.view?.value, 88, 'legacy-only key remains visible until migration completes')
  delete errRt.state.resolvedViews.s1

  // Part J: show_view refuses and does NOT advance viewSnapshots or keep uncommitted cache when
  //         setResolvedViews fails (both ELOCKLOST and non-lease EISDIR).
  const errTool = errRt.teamTools.find(entry => entry.name === 'show_view')
  errRt.live.set('s1', { texts: [], shown: 0, turn: 10, calls: new Map([['sv1', { name: 'show_view', step: 1, seq: 50, since: 5000 }]]) })
  assert.match(await errTool.execute({ view_id: 'livecard', view: metric(10) }, { agent: { id: 's1' }, callId: 'sv1' }), /revision: 1/)
  // Non-lease write failure (directory blocking file replacement): show_view refuses and preserves rev 1.
  const preFailBackup = readFileSync(errRvFile, 'utf8')
  unlinkSync(errRvFile)
  mkdirSync(errRvFile, { recursive: true })
  errRt.live.set('s1', { texts: [], shown: 0, turn: 10, calls: new Map([['sv2', { name: 'show_view', step: 2, seq: 51, since: 5001 }]]) })
  const failedShowIo = await errTool.execute({ view_id: 'livecard', base_revision: 1, view: metric(20) }, { agent: { id: 's1' }, callId: 'sv2' })
  assert.equal(isRefusedViewResult(failedShowIo), true, 'failed persistence returns a refused show_view result')
  assert.match(failedShowIo, /could not be saved/)
  assert.equal(errRt.resolvedViewsOf('s1')?.['@10:livecard']?.view, undefined, 'failed show_view rolls back uncommitted in-memory view')
  // Restore disk file and verify base_revision: 1 is STILL accepted (revision did NOT advance to 2).
  rmSync(errRvFile, { recursive: true, force: true })
  writeFileSync(errRvFile, preFailBackup)
  await errRt.refresh()
  errRt.live.set('s1', { texts: [], shown: 0, turn: 10, calls: new Map([['sv3', { name: 'show_view', step: 3, seq: 52, since: 5002 }]]) })
  assert.match(await errTool.execute({ view_id: 'livecard', base_revision: 1, view: metric(30) }, { agent: { id: 's1' }, callId: 'sv3' }), /revision: 2/)
  assert.equal(errRt.resolvedViewsOf('s1')?.['@10:livecard']?.view?.value, 30)

  // ELOCKLOST write failure in show_view: refuses, rolls back uncommitted cache, and keeps rev 2.
  writeFileSync(join(errHome, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-owner-5', since: Date.now() }))
  errRt.live.set('s1', { texts: [], shown: 0, turn: 10, calls: new Map([['sv4', { name: 'show_view', step: 4, seq: 53, since: 5003 }]]) })
  const failedShowLock = await errTool.execute({ view_id: 'livecard', base_revision: 2, view: metric(40) }, { agent: { id: 's1' }, callId: 'sv4' })
  assert.equal(isRefusedViewResult(failedShowLock), true, 'ELOCKLOST show_view returns a refused result')
  rmSync(join(errHome, 'state.lock'), { force: true })
  await errRt.refresh()
  assert.equal(errRt.resolvedViewsOf('s1')?.['@10:livecard']?.view?.value, 30, 'ELOCKLOST show_view keeps committed rev 2')
  errRt.live.set('s1', { texts: [], shown: 0, turn: 10, calls: new Map([['sv5', { name: 'show_view', step: 5, seq: 54, since: 5004 }]]) })
  assert.match(await errTool.execute({ view_id: 'livecard', base_revision: 2, view: metric(50) }, { agent: { id: 's1' }, callId: 'sv5' }), /revision: 3/)

  // Part K: setResolvedViews(sid, null) records failedDeletes tombstone when unlink fails with EISDIR;
  //         deleteResolvedViews on empty pruned task sessions does not bump global revisions.
  const revBeforePrune = Number(errRt.resolvedViewsRevOf('s1').split(':')[1])
  await errRt.deleteResolvedViews(['pruned-task-1', 'pruned-task-2', 'pruned-task-3'])
  assert.equal(errRt.resolvedViewsRevOf('pruned-task-1'), '')
  await errRt.setResolvedViews('s1', { '@1:old': { callId: 'o1', base: 0, step: 1, revision: 21, title: '', view: metric(901), interactive: false } })
  const revAfterPrune = Number(errRt.resolvedViewsRevOf('s1').split(':')[1])
  assert.equal(revAfterPrune, revBeforePrune + 1, 'deleting never-populated pruned sessions does not advance globalRevSeq')

  const preNullBackup = readFileSync(errRvFile, 'utf8')
  unlinkSync(errRvFile)
  mkdirSync(errRvFile, { recursive: true })
  const nullFail = await errRt.setResolvedViews('s1', null)
  assert.equal(nullFail, false, 'setResolvedViews(sid, null) fails when unlink hits EISDIR')
  rmSync(errRvFile, { recursive: true, force: true })
  writeFileSync(errRvFile, preNullBackup)
  assert.equal(await errRt.loadResolvedViews('s1', { forceReload: true }), undefined, 'failed null unlink tombstones session so stale disk file does not resurrect')

  // Part L: ctx.dispose() drains in-flight setResolvedViews writes in onBeforeLockRelease before stopped=true aborts them.
  const drainHome = trackDir(mkdtempSync(join(tmpdir(), 'dsb-resolved-views-drain-')))
  writeFileSync(join(drainHome, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: { b1: { id: 'b1', name: 'Chief', sessionId: 's-drain', createdAt: 1 } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const drainCtx = trackCtx(fakeContext())
  drainCtx.workspaceRegistry = { get: () => undefined, list: () => [], archiveSession: async () => {} }
  const drainRt = createRuntime(drainCtx, { home: drainHome, github: false })
  await drainRt.load()
  const inflightPersist = drainRt.setResolvedViews('s-drain', { '@1:final': { callId: 'df1', base: 0, step: 1, revision: 1, title: '', view: metric(777), interactive: false } })
  await drainCtx.dispose()
  assert.equal(await inflightPersist, true, 'in-flight setResolvedViews commits cleanly during ctx.dispose() before lock release')
  const drainedFile = join(drainHome, 'resolved-views', resolvedViewsFile('s-drain'))
  assert.equal(JSON.parse(readFileSync(drainedFile, 'utf8'))['@1:final']?.view?.value, 777)

  // Part M: startup warmActiveSessions readError -> refresh recovery notifies liveVersions ('resolvedViewsRev')
  //         even when loadResolvedViews initialized revSeq via ensureRev without bumping on change.
  const recHome = trackDir(mkdtempSync(join(tmpdir(), 'dsb-resolved-views-rec-')))
  writeFileSync(join(recHome, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: { b1: { id: 'b1', name: 'Chief', sessionId: 's-rec', createdAt: 1 } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const recRvFile = join(recHome, 'resolved-views', resolvedViewsFile('s-rec'))
  mkdirSync(recRvFile, { recursive: true })
  const recCtx = fakeContext()
  recCtx.workspaceRegistry = { get: () => undefined, list: () => [], archiveSession: async () => {} }
  let recRoute
  const recOrigReg = recCtx.connection.fetch.register
  recCtx.connection.fetch.register = (r) => { recRoute = r; return recOrigReg(r) }
  const recRt = createRuntime(recCtx, { home: recHome, github: false })
  trackCtx(recCtx)
  await recRt.load()
  const recStateBefore = await (await recRoute.fetch(new Request('http://localhost/api/bot', {
    method: 'POST',
    body: JSON.stringify({ endpoint: 'state', payload: {} }),
  }))).json()
  assert.equal(recStateBefore.value.resolvedViewsRev['s-rec'], undefined, 'startup readError leaves s-rec absent in cached resolvedViewsRev')
  // Restore real persisted file and run refresh() -> channel.js domainCache must invalidate & publish token!
  rmSync(recRvFile, { recursive: true, force: true })
  writeFileSync(recRvFile, JSON.stringify({ '@1:rec': { callId: 'rc1', base: 0, step: 1, revision: 1, title: '', view: metric(606), interactive: false } }))
  await recRt.refresh()
  const recStateAfter = await (await recRoute.fetch(new Request('http://localhost/api/bot', {
    method: 'POST',
    body: JSON.stringify({ endpoint: 'state', payload: {} }),
  }))).json()
  assert.match(String(recStateAfter.value.resolvedViewsRev['s-rec']), /^[^:]+:[1-9]\d*$/, 'refresh recovery advances resolvedViewsRev live domain so /api/bot/state publishes token')

  // Part N: dropGroupSession cleans resolved-views files and legacy state.resolvedViews for rotated segments
  //         (both when active session exists and when only segments exist), while retireGroupSession preserves segments.
  const grpHome = trackDir(mkdtempSync(join(tmpdir(), 'dsb-resolved-views-grp-')))
  writeFileSync(join(grpHome, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: {
      b1: { id: 'b1', name: 'Chief', sessionId: 'b1-chat', createdAt: 1 },
      b2: { id: 'b2', name: 'Writer', sessionId: 'b2-chat', createdAt: 1 },
    },
    rooms: {
      r1: {
        id: 'r1',
        name: 'Team',
        sessionId: 'r1-chat',
        members: ['b1', 'b2'],
        sessions: { b1: 'g-b1-cur' },
        segments: {
          b1: [{ sessionId: 'g-b1-seg1', startedAt: 1 }],
          b2: [{ sessionId: 'g-b2-seg-only', startedAt: 1 }],
        },
        createdAt: 1,
      },
    },
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const grpCtx = fakeContext()
  grpCtx.workspaceRegistry = { get: () => undefined, list: () => [], archiveSession: async () => {} }
  const grpRt = createRuntime(grpCtx, { home: grpHome, github: false })
  trackCtx(grpCtx)
  await grpRt.load()
  const snap = v => ({ '@1:card': { callId: 'gc1', base: 0, step: 1, revision: 1, title: '', view: metric(v), interactive: false } })
  await grpRt.setResolvedViews('g-b1-cur', snap(1))
  await grpRt.setResolvedViews('g-b1-seg1', snap(2))
  await grpRt.setResolvedViews('g-b2-seg-only', snap(3))
  const fileFor = sid => join(grpHome, 'resolved-views', resolvedViewsFile(sid))
  assert.equal(existsSync(fileFor('g-b1-cur')), true)
  assert.equal(existsSync(fileFor('g-b1-seg1')), true)
  assert.equal(existsSync(fileFor('g-b2-seg-only')), true)
  // retireGroupSession must preserve rotated segments!
  grpRt.retireGroupSession(grpRt.state.rooms.r1, 'b1')
  await grpRt.loadResolvedViews('g-b1-seg1')
  assert.equal(existsSync(fileFor('g-b1-seg1')), true, 'retireGroupSession preserves earlier segment resolved-views file')
  // Re-attach active session for b1, then dropGroupSession for b1 (active + seg) and b2 (seg-only, sessionId===undefined).
  grpRt.state.rooms.r1.sessions.b1 = 'g-b1-cur'
  grpRt.state.resolvedViews['g-b2-seg-only'] = snap(30)
  await grpRt.dropGroupSession(grpRt.state.rooms.r1, 'b1')
  await grpRt.dropGroupSession(grpRt.state.rooms.r1, 'b2')
  // Wait for queued async unlinks by querying/loading each deleted session.
  await Promise.all([
    grpRt.loadResolvedViews('g-b1-cur'),
    grpRt.loadResolvedViews('g-b1-seg1'),
    grpRt.loadResolvedViews('g-b2-seg-only'),
  ])
  assert.equal(existsSync(fileFor('g-b1-cur')), false, 'dropGroupSession deletes active member resolved-views file')
  assert.equal(existsSync(fileFor('g-b1-seg1')), false, 'dropGroupSession deletes rotated segment resolved-views file')
  assert.equal(existsSync(fileFor('g-b2-seg-only')), false, 'dropGroupSession deletes segment-only resolved-views file when sessionId is undefined')
  assert.equal(grpRt.state.resolvedViews['g-b2-seg-only'], undefined, 'dropGroupSession clears legacy state.resolvedViews for segment-only drop')

  // Part O: failed rollbackOnError write after failed delete preserves failedDeletes tombstone.
  const tombHome = trackDir(mkdtempSync(join(tmpdir(), 'dsb-resolved-views-tomb-')))
  writeFileSync(join(tombHome, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: { b1: { id: 'b1', name: 'Chief', sessionId: 's-tomb', createdAt: 1 } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const tombCtx = fakeContext()
  tombCtx.workspaceRegistry = { get: () => undefined, list: () => [], archiveSession: async () => {} }
  const tombRt = createRuntime(tombCtx, { home: tombHome, github: false })
  trackCtx(tombCtx)
  await tombRt.load()
  const tombFile = join(tombHome, 'resolved-views', resolvedViewsFile('s-tomb'))
  await tombRt.setResolvedViews('s-tomb', snap(50))
  const staleBackup = readFileSync(tombFile, 'utf8')
  unlinkSync(tombFile)
  mkdirSync(tombFile, { recursive: true })
  // Delete fails unlink with EISDIR -> sets failedDeletes tombstone.
  await tombRt.deleteResolvedViews(['s-tomb'])
  // Subsequent rollbackOnError write also fails with EISDIR -> must restore failedDeletes tombstone!
  const rbFail = await tombRt.setResolvedViews('s-tomb', snap(60), { rollbackOnError: true })
  assert.equal(rbFail, false)
  // Even if the stale file is still on disk after obstacle clears, failedDeletes prevents resurrection.
  rmSync(tombFile, { recursive: true, force: true })
  writeFileSync(tombFile, staleBackup)
  assert.equal(await tombRt.loadResolvedViews('s-tomb', { forceReload: true }), undefined, 'failed rollbackOnError write preserves failedDeletes tombstone')

  // Part P: concurrent show_view calls serialize read-modify-write so a failing call A never leaks into call B.
  const serHome = trackDir(mkdtempSync(join(tmpdir(), 'dsb-resolved-views-ser-')))
  writeFileSync(join(serHome, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: { b1: { id: 'b1', name: 'Chief', sessionId: 's-ser', createdAt: 1 } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const serCtx = fakeContext()
  serCtx.workspaceRegistry = { get: () => undefined, list: () => [], archiveSession: async () => {} }
  const serRt = createRuntime(serCtx, { home: serHome, github: false })
  trackCtx(serCtx)
  await serRt.load()
  const serTool = serRt.teamTools.find(entry => entry.name === 'show_view')
  const origSet = serRt.setResolvedViews
  let firstCall = true
  serRt.setResolvedViews = async (sid, next, opts) => {
    if (firstCall) {
      firstCall = false
      // Simulate slow failing disk write for Call A while Call B is queued concurrently.
      await new Promise(resolve => setTimeout(resolve, 25))
      return false
    }
    return origSet(sid, next, opts)
  }
  serRt.live.set('s-ser', {
    texts: [], shown: 0, turn: 1,
    calls: new Map([
      ['ca', { name: 'show_view', step: 1, seq: 1, since: 1001 }],
      ['cb', { name: 'show_view', step: 2, seq: 2, since: 1002 }],
    ]),
  })
  const [resA, resB] = await Promise.all([
    serTool.execute({ view_id: 'viewA', view: metric(111) }, { agent: { id: 's-ser' }, callId: 'ca' }),
    serTool.execute({ view_id: 'viewB', view: metric(222) }, { agent: { id: 's-ser' }, callId: 'cb' }),
  ])
  assert.equal(isRefusedViewResult(resA), true, 'failing Call A returns refusal')
  assert.match(resB, /revision: 1/, 'concurrent Call B succeeds after Call A rolls back')
  const savedSer = serRt.resolvedViewsOf('s-ser')
  assert.equal(savedSer?.['@1:viewA'], undefined, 'Call A rejected snapshot never leaks into Call B')
  assert.equal(savedSer?.['@1:viewB']?.callId, 'cb')

  // Part Q: show_view with report_issue + view_id preserves the one-shot issue draft when
  //         setResolvedViews fails so a retry succeeds cleanly.
  const prepTool = serRt.teamTools.find(entry => entry.name === 'prepare_ds_bot_issue')
  const prepOut = await prepTool.execute({ title: 'Test Bug', what: 'Broken', steps: '1. Run' }, { agent: { id: 's-ser' }, callId: 'prep1' })
  const draftJson = JSON.parse(prepOut.slice(prepOut.indexOf('{')))
  let failOnce = true
  serRt.setResolvedViews = async (sid, next, opts) => {
    if (failOnce) { failOnce = false; return false }
    return origSet(sid, next, opts)
  }
  serRt.live.set('s-ser', {
    texts: [], shown: 0, turn: 2,
    calls: new Map([
      ['iss1', { name: 'show_view', step: 1, seq: 10, since: 2001 }],
      ['iss2', { name: 'show_view', step: 2, seq: 11, since: 2002 }],
    ]),
  })
  const firstTry = await serTool.execute({ ...draftJson, view_id: 'issueCard' }, { agent: { id: 's-ser' }, callId: 'iss1' })
  assert.equal(isRefusedViewResult(firstTry), true, 'failed persistence refuses show_view')
  assert.match(firstTry, /could not be saved/)
  const secondTry = await serTool.execute({ ...draftJson, view_id: 'issueCard' }, { agent: { id: 's-ser' }, callId: 'iss2' })
  assert.equal(isRefusedViewResult(secondTry), false, 'retry succeeds because failed show_view did not consume one-shot report_issue draft')
  assert.match(secondTry, /The view is on screen/)

  // Part R: transient read error in show_view's loadResolvedViews refuses instead of computing
  //         placeView/keepViewApart against unverified undefined state and clobbering @turn:viewId on disk.
  const clobHome = trackDir(mkdtempSync(join(tmpdir(), 'dsb-resolved-views-clobber-')))
  writeFileSync(join(clobHome, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: { b1: { id: 'b1', name: 'Chief', sessionId: 's-clob', createdAt: 1 } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const clobFile = join(clobHome, 'resolved-views', resolvedViewsFile('s-clob'))
  // Startup hits EISDIR so s-clob is uncached with readErrors active.
  mkdirSync(clobFile, { recursive: true })
  const clobCtx = fakeContext()
  clobCtx.workspaceRegistry = { get: () => undefined, list: () => [], archiveSession: async () => {} }
  const clobRt = createRuntime(clobCtx, { home: clobHome, github: false })
  trackCtx(clobCtx)
  await clobRt.load()
  const clobTool = clobRt.teamTools.find(entry => entry.name === 'show_view')
  clobRt.live.set('s-clob', {
    texts: [], shown: 0, turn: 1,
    calls: new Map([
      ['c3', { name: 'show_view', step: 3, seq: 3, since: 1003 }],
      ['c4', { name: 'show_view', step: 4, seq: 4, since: 1004 }],
    ]),
  })
  // Even if disk recovers right before setResolvedViews, show_view must fail cleanly on loadResolvedViews error!
  const refusedClob = await clobTool.execute({ view_id: 'report', view: metric(999) }, { agent: { id: 's-clob' }, callId: 'c3' })
  assert.equal(isRefusedViewResult(refusedClob), true, 'show_view refuses when loadResolvedViews encounters transient read error')
  assert.match(refusedClob, /could not be saved/)
  // Direct rollbackOnError write while readErrors is active also refuses immediately.
  assert.equal(await clobRt.setResolvedViews('s-clob', { '@1:report': { callId: 'c3', base: 0, step: 3, revision: 1 } }, { rollbackOnError: true }), false)
  // Restore real disk history with original c1 + apart c2, then retry show_view -> must preserve c1 and apart c2!
  rmSync(clobFile, { recursive: true, force: true })
  writeFileSync(clobFile, JSON.stringify({
    '@1:report': {
      callId: 'c1', base: 0, step: 1, revision: 1, title: '', view: metric(10), interactive: false,
      apart: [{ callId: 'c2', base: 1, step: 2, callTime: 1002, revision: 2 }],
    },
  }))
  const retryOk = await clobTool.execute({ view_id: 'report', view: metric(77) }, { agent: { id: 's-clob' }, callId: 'c4' })
  assert.match(retryOk, /The view is on screen/)
  const afterClob = JSON.parse(readFileSync(clobFile, 'utf8'))
  assert.equal(afterClob['@1:report']?.callId, 'c1', 'original drawing callId c1 is preserved after transient read error recovery')
  assert.deepEqual(afterClob['@1:report']?.apart, [{ callId: 'c2', base: 1, step: 2, callTime: 1002, revision: 2 }], 'kept-apart c2 record is preserved')
  assert.equal(afterClob['@1:report']?.view?.value, 77, 'retry updates @1:report cleanly once disk is readable')

  // Part S: legacy migration bumps opSeq so a concurrent pre-migration loadResolvedViews
  //         observing ENOENT never poisons the writable cache with null.
  const migHome = trackDir(mkdtempSync(join(tmpdir(), 'dsb-resolved-views-mig-race-')))
  writeFileSync(join(migHome, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: { b1: { id: 'b1', name: 'Chief', sessionId: 's-mig', createdAt: 1 } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    resolvedViews: {
      's-mig': { '@1:keep': { callId: 'k1', base: 0, step: 1, revision: 1, title: '', view: metric(515), interactive: false } },
    },
  }))
  const migCtx = fakeContext()
  migCtx.workspaceRegistry = { get: () => undefined, list: () => [], archiveSession: async () => {} }
  const migRt = createRuntime(migCtx, { home: migHome, github: false })
  trackCtx(migCtx)
  // Start a concurrent cold loadResolvedViews while rt.load() runs onAdopted + legacy migration.
  const [migLoadRes] = await Promise.all([migRt.loadResolvedViews('s-mig'), migRt.load()])
  assert.equal(migRt.resolvedViewsOf('s-mig')?.['@1:keep']?.view?.value, 515, 'migrated snapshot stays cached after concurrent loadResolvedViews')
  assert.equal((await migRt.loadResolvedViews('s-mig'))?.['@1:keep']?.view?.value, 515, 'subsequent writable fast-path read returns migrated snapshot, not null')
  assert.ok(migLoadRes === undefined || migLoadRes['@1:keep']?.view?.value === 515)

  // Part T: lock takeover refreshSessions() bumps refreshGen to fence pre-takeover in-flight
  //         archived-session reads so stale pre-takeover data never poisons writable cache.
  const takeHome = trackDir(mkdtempSync(join(tmpdir(), 'dsb-resolved-views-takeover-')))
  writeFileSync(join(takeHome, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: { b1: { id: 'b1', name: 'Chief', sessionId: 's-cur', segments: [{ sessionId: 's-arch', startedAt: 1 }], createdAt: 1 } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const takeLock = join(takeHome, 'state.lock')
  writeFileSync(takeLock, JSON.stringify({ pid: process.ppid, host: hostname(), token: 'writer-old', since: Date.now() }))
  const takeCtx = fakeContext()
  takeCtx.workspaceRegistry = { get: () => undefined, list: () => [], archiveSession: async () => {} }
  const takeRt = createRuntime(takeCtx, { home: takeHome, github: false })
  trackCtx(takeCtx)
  await takeRt.load()
  assert.notEqual(takeRt.readOnly(), undefined)
  // Start archived-session read while read-only (disk file missing), then primary writes file & exits, and secondary takes over lock.
  const preTakeoverRead = takeRt.loadResolvedViews('s-arch')
  mkdirSync(join(takeHome, 'resolved-views'), { recursive: true })
  writeFileSync(join(takeHome, 'resolved-views', resolvedViewsFile('s-arch')), JSON.stringify({
    '@1:hist': { callId: 'h1', base: 0, step: 1, revision: 1, title: '', view: metric(808), interactive: false },
  }))
  rmSync(takeLock, { force: true })
  const takeoverRefresh = takeRt.refresh()
  await Promise.all([preTakeoverRead, takeoverRefresh])
  assert.equal(takeRt.readOnly(), undefined, 'host took over state.lock')
  assert.equal((await takeRt.loadResolvedViews('s-arch'))?.['@1:hist']?.view?.value, 808, 'pre-takeover in-flight read never poisons newly writable cache with null')
})

test('WidgetCell coalesces on-demand resolved-views fetches, refreshes in place without blanking, rejects stale out-of-order replies, and falls back on error', async () => {
  const { loadClientBundle, makeStatefulReact } = await import('./stateful-react.js')
  const code = await loadClientBundle(`
    export { WidgetCell } from './src/client/widget-cell.js'
    export { resetResolvedViewsCache } from './src/client/resolved-views.js'
  `)
  const { React, render, unmount } = makeStatefulReact()
  const hostStub = new Proxy({}, { get: (_, name) => (name === '__esModule' ? true : () => null) })
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', code)(
    id => (id === 'react' ? React : id.startsWith('@deepseek-ai/') ? hostStub : {}),
    mod,
    mod.exports,
  )
  const { WidgetCell, resetResolvedViewsCache } = mod.exports
  resetResolvedViewsCache()

  const findAll = (node, pred, out = []) => {
    if (Array.isArray(node)) { for (const child of node) findAll(child, pred, out); return out }
    if (!node || typeof node !== 'object') return out
    if (pred(node)) out.push(node)
    if (Array.isArray(node.children)) findAll(node.children, pred, out)
    return out
  }
  const metricValues = tree => findAll(tree, n => typeof n?.props?.className === 'string' && n.props.className.includes('dvui-metric-value'))
    .map(n => String(n.children?.[0] ?? ''))
  const makeArgs = args => ({ text: key => (typeof args[key] === 'string' ? args[key] : undefined), value: key => args[key] })

  const requests = []
  const resolvers = []
  const actions = {
    resolvedViews: (sessionId, query) => {
      requests.push({ sessionId, keys: [...query.keys].sort(), prefixes: [...query.prefixes].sort() })
      return new Promise((resolve, reject) => { resolvers.push({ resolve, reject }) })
    },
  }

  function List({ roster, calls }) {
    return React.createElement(React.Fragment, null, ...calls.map((c, i) => React.createElement(WidgetCell, {
      key: `c-${i}`,
      sessionId: 's1',
      turn: c.turn,
      step: c.step,
      callTime: c.callTime,
      revision: c.revision,
      refused: false,
      callId: c.callId,
      done: c.done ?? true,
      isError: false,
      roster,
      actions,
      heldCards: {},
      args: makeArgs(c.args),
    })))
  }
  const draw = props => render(React.createElement(List, props))

  const calls = [
    { turn: 1, step: 1, callTime: 1001, revision: 1, callId: 'a', args: { view_id: 'report', view: metric('v1') } },
    { turn: 1, step: 2, callTime: 1002, revision: 2, callId: 'b', args: { view_id: 'report', base_revision: 1, view: metric('v2') } },
    { turn: 50, step: 1, callTime: 5001, revision: 1, callId: 'x', args: { view_id: 'summary', view: metric('v50') } },
  ]
  const rosterV1 = { bots: [], byId: {}, roomsById: {}, views: {}, resolvedViewsRev: { s1: 1 } }

  // 1. Initial mount with hostRev=1 coalesces both turns into a single RPC and suppresses duplicate flash while loading.
  let tree = draw({ roster: rosterV1, calls })
  assert.deepEqual(metricValues(tree), [], 'loading suppresses initial flash before ownership resolves')
  await Promise.resolve()
  assert.equal(requests.length, 1, 'all mounted WidgetCells coalesce into one microtask RPC')
  assert.deepEqual(requests[0].keys, ['@1:report', '@50:summary', 'b', 'b@1.2'])

  resolvers.shift().resolve({
    rev: 1,
    entries: {
      '@1:report': { callId: 'a', base: 0, step: 1, callTime: 1001, revision: 1, title: '', view: metric('v2'), interactive: false },
      '@50:summary': { callId: 'x', base: 0, step: 1, callTime: 5001, revision: 1 },
    },
  })
  await new Promise(resolve => setImmediate(resolve))
  tree = draw({ roster: rosterV1, calls })
  assert.deepEqual(metricValues(tree), ['v2', 'v50'], 'turn 1 renders merged v2 once and turn 50 renders from its own args')

  // 2. Concurrent refresh & out-of-order protection: card stays visible while rev 2 is in flight,
  //    a faster rev 3 refresh lands first, and a late rev 2 response must not overwrite rev 3.
  const rosterV2 = { ...rosterV1, resolvedViewsRev: { s1: 2 } }
  tree = draw({ roster: rosterV2, calls })
  assert.deepEqual(metricValues(tree), ['v2', 'v50'], 'already-rendered card does not blank while refreshing')
  await Promise.resolve()
  assert.equal(requests.length, 2)
  const slowRev2 = resolvers.shift()

  // A third settled update arrives immediately on the live stream, triggering a concurrent refresh.
  const callsWithThird = [
    ...calls,
    { turn: 1, step: 3, callTime: 1003, revision: 3, callId: 'c', args: { view_id: 'report', base_revision: 2, view: metric('v30') } },
  ]
  tree = draw({ roster: rosterV2, calls: callsWithThird })
  assert.deepEqual(metricValues(tree), ['v2', 'v50'])
  await Promise.resolve()
  assert.equal(requests.length, 3, 'settled third call triggers an immediate refresh without waiting for rev poll')
  const fastRev3 = resolvers.shift()

  fastRev3.resolve({
    rev: 3,
    entries: {
      '@1:report': { callId: 'a', base: 0, step: 1, callTime: 1001, revision: 1, title: '', view: metric('v30'), interactive: false },
    },
  })
  await new Promise(resolve => setImmediate(resolve))
  tree = draw({ roster: { ...rosterV1, resolvedViewsRev: { s1: 3 } }, calls: callsWithThird })
  assert.deepEqual(metricValues(tree), ['v30', 'v50'], 'card updates in place to rev 3')

  // Late slowRev2 finishes after rev 3: cache must ignore the lower server revision.
  slowRev2.resolve({
    rev: 2,
    entries: {
      '@1:report': { callId: 'a', base: 0, step: 1, callTime: 1001, revision: 1, title: '', view: metric('v20'), interactive: false },
      '@50:summary': { callId: 'x', base: 0, step: 1, callTime: 5001, revision: 1 },
    },
  })
  await new Promise(resolve => setImmediate(resolve))
  tree = draw({ roster: { ...rosterV1, resolvedViewsRev: { s1: 3 } }, calls: callsWithThird })
  assert.deepEqual(metricValues(tree), ['v30', 'v50'], 'late lower-rev response does not overwrite newer rev 3')

  // 3. Host restart (new boot epoch with lower rev): open client accepts lower rev in new epoch,
  //    ignores stale pre-poll old-epoch rev without looping, and discards late old-epoch RPCs.
  const rosterBoot1 = { ...rosterV1, resolvedViewsRev: { s1: 'boot1:5' } }
  tree = draw({ roster: rosterBoot1, calls: callsWithThird })
  await Promise.resolve()
  const boot1InFlight = resolvers.shift()
  boot1InFlight.resolve({
    epoch: 'boot1',
    rev: 5,
    entries: {
      '@1:report': { callId: 'a', base: 0, step: 1, callTime: 1001, revision: 1, title: '', view: metric('v50b1'), interactive: false },
    },
  })
  await new Promise(resolve => setImmediate(resolve))
  tree = draw({ roster: rosterBoot1, calls: callsWithThird })
  assert.deepEqual(metricValues(tree), ['v50b1', 'v50'])

  // Start a slow request under boot1 (before restart), then host restarts as boot2 with rev=1.
  const callsBoot2 = [
    ...callsWithThird,
    { turn: 1, step: 4, callTime: 1004, revision: 4, callId: 'd', args: { view_id: 'report', base_revision: 3, view: metric('v60b2') } },
  ]
  tree = draw({ roster: rosterBoot1, calls: callsBoot2 })
  await Promise.resolve()
  const staleBoot1Rpc = resolvers.shift()

  // Host restarts with new epoch 'boot2' and rev=1 (lower than boot1's 5); open client keeps card visible while fetching.
  const rosterBoot2 = { ...rosterV1, resolvedViewsRev: { s1: 'boot2:1' } }
  tree = draw({ roster: rosterBoot2, calls: callsBoot2 })
  assert.deepEqual(metricValues(tree), ['v50b1', 'v50'], 'host epoch switch keeps card visible while refetching')
  await Promise.resolve()
  const freshBoot2Rpc = resolvers.shift()
  freshBoot2Rpc.resolve({
    epoch: 'boot2',
    rev: 1,
    entries: {
      '@1:report': { callId: 'a', base: 0, step: 1, callTime: 1001, revision: 1, title: '', view: metric('v60b2'), interactive: false },
      '@50:summary': { callId: 'x', base: 0, step: 1, callTime: 5001, revision: 1 },
    },
  })
  await new Promise(resolve => setImmediate(resolve))
  tree = draw({ roster: rosterBoot2, calls: callsBoot2 })
  assert.deepEqual(metricValues(tree), ['v60b2', 'v50'], 'client accepts lower rev=1 in new boot2 epoch')

  // Late response from retired boot1 (even with higher rev=5) must be ignored.
  staleBoot1Rpc.resolve({
    epoch: 'boot1',
    rev: 5,
    entries: {
      '@1:report': { callId: 'a', base: 0, step: 1, callTime: 1001, revision: 1, title: '', view: metric('v50b1'), interactive: false },
    },
  })
  await new Promise(resolve => setImmediate(resolve))
  const reqCountBeforeStalePoll = requests.length
  // A stale pre-poll state frame still advertising retired boot1:5 must not trigger a refetch loop.
  tree = draw({ roster: rosterBoot1, calls: callsBoot2 })
  await Promise.resolve()
  assert.equal(requests.length, reqCountBeforeStalePoll, 'stale retired boot1 poll does not trigger refetch loop')
  assert.deepEqual(metricValues(tree), ['v60b2', 'v50'])

  // 4. StrictMode / rapid unmount-remount before microtask: doneToken must not be consumed before firing.
  unmount()
  resetResolvedViewsCache()
  requests.length = 0
  resolvers.length = 0
  const smCalls = [{ turn: 1, step: 1, callTime: 1001, revision: 1, callId: 'sm1', done: true, args: { view_id: 'strict', view: metric('v1') } }]
  const smRoster = { bots: [], byId: {}, roomsById: {}, views: {}, resolvedViewsRev: {} }
  draw({ roster: smRoster, calls: smCalls })
  // Unmount synchronously before queued microtask executes -> microtask skips with 0 listeners.
  unmount()
  await Promise.resolve()
  assert.equal(requests.length, 0, 'unmounted cell cancels microtask without dispatching RPC')
  // Remount same settled cell -> doneToken was NOT consumed early, so RPC still dispatches.
  draw({ roster: smRoster, calls: smCalls })
  await Promise.resolve()
  assert.equal(requests.length, 1, 'remounted settled cell still dispatches done refresh RPC')
  resolvers.shift().resolve({ epoch: 'boot3', rev: 1, entries: { '@1:strict': { callId: 'sm1', base: 0, step: 1, callTime: 1001, revision: 1, title: '', view: metric('v99'), interactive: false } } })
  await new Promise(resolve => setImmediate(resolve))
  tree = draw({ roster: smRoster, calls: smCalls })
  assert.deepEqual(metricValues(tree), ['v99'])

  // 5. Failure fallback (fail-open) + archived session retry after cooldown (hostRev === 0).
  unmount()
  resetResolvedViewsCache()
  requests.length = 0
  resolvers.length = 0
  const origNow = Date.now
  let fakeNow = 1_000_000
  Date.now = () => fakeNow
  try {
    const archivedRoster = { bots: [], byId: { s1: { id: 'b1', sessionId: 's2' } }, roomsById: {}, views: {}, resolvedViewsRev: {} }
    const errCalls = [{ turn: 1, step: 1, callTime: 1001, revision: 1, callId: 'e1', args: { view_id: 'fallback', view: metric('v77') } }]
    tree = draw({ roster: archivedRoster, calls: errCalls })
    assert.deepEqual(metricValues(tree), [])
    await Promise.resolve()
    assert.equal(requests.length, 1)
    resolvers.shift().reject(new Error('offline'))
    await new Promise(resolve => setImmediate(resolve))
    tree = draw({ roster: archivedRoster, calls: errCalls })
    assert.deepEqual(metricValues(tree), ['v77'], 'failed on-demand fetch falls back to call args instead of staying blank')
    await Promise.resolve()
    assert.equal(requests.length, 1, 'failure cooldown prevents immediate infinite retry loop')

    // After cooldown expires, archived session retries cleanly even while hostRev remains 0.
    fakeNow += 6_000
    tree = draw({ roster: archivedRoster, calls: errCalls })
    await Promise.resolve()
    assert.equal(requests.length, 2, 'archived session retries after failure cooldown elapses')
    resolvers.shift().resolve({
      epoch: 'boot3',
      rev: 1,
      entries: { '@1:fallback': { callId: 'e1', base: 0, step: 1, callTime: 1001, revision: 1, title: '', view: metric('v88'), interactive: false } },
    })
    await new Promise(resolve => setImmediate(resolve))
    tree = draw({ roster: archivedRoster, calls: errCalls })
    assert.deepEqual(metricValues(tree), ['v88'], 'retried archived fetch replaces fallback with persisted snapshot')
  } finally {
    Date.now = origNow
    unmount()
  }

  // 6. Fresh active chat (roster.ready === true, resolvedViewsRev empty) settling its first named show_view
  //    before /api/bot/state polls must NOT loop in activeSessionCleared or wipe doneTokens on null->epoch.
  resetResolvedViewsCache()
  requests.length = 0
  resolvers.length = 0
  const freshReadyRoster = { ready: true, bots: [], byId: {}, roomsById: {}, views: {}, resolvedViewsRev: {} }
  const freshCalls = [{ turn: 1, step: 1, callTime: 1001, revision: 1, callId: 'f1', done: true, args: { view_id: 'first', view: metric('v1') } }]
  draw({ roster: freshReadyRoster, calls: freshCalls })
  await Promise.resolve()
  assert.equal(requests.length, 1, 'fresh chat dispatches one done refresh before state poll')
  resolvers.shift().resolve({
    epoch: 'freshE1',
    rev: 1,
    entries: { '@1:first': { callId: 'f1', base: 0, step: 1, callTime: 1001, revision: 1, title: '', view: metric('v10'), interactive: false } },
  })
  await new Promise(resolve => setImmediate(resolve))
  tree = draw({ roster: freshReadyRoster, calls: freshCalls })
  await Promise.resolve()
  tree = draw({ roster: freshReadyRoster, calls: freshCalls })
  await Promise.resolve()
  assert.equal(requests.length, 1, 'no activeSessionCleared loop or duplicate done refresh before state poll arrives')
  assert.deepEqual(metricValues(tree), ['v10'])

  // 7. RPC .then() cross-epoch switch (E1 -> E2 before state poll) keeps sibling cards visible (including done: false)
  //    and triggers automatic refetch of downgraded siblings without redundant fetch of the card that discovered E2.
  const polledE1Roster = { ready: true, bots: [], byId: {}, roomsById: {}, views: {}, resolvedViewsRev: { s1: 'freshE1:1' } }
  const siblingCalls = [
    { turn: 1, step: 1, callTime: 1001, revision: 1, callId: 'f1', done: true, args: { view_id: 'first', view: metric('v1') } },
    { turn: 2, step: 1, callTime: 2001, revision: 1, callId: 'f2', done: false, args: { view_id: 'second', view: metric('v2') } },
  ]
  tree = draw({ roster: polledE1Roster, calls: siblingCalls })
  await Promise.resolve()
  assert.equal(requests.length, 2)
  resolvers.shift().resolve({
    epoch: 'freshE1',
    rev: 1,
    entries: { '@2:second': { callId: 'f2', base: 0, step: 1, callTime: 2001, revision: 1, title: '', view: metric('v20'), interactive: false } },
  })
  await new Promise(resolve => setImmediate(resolve))
  tree = draw({ roster: polledE1Roster, calls: siblingCalls })
  assert.deepEqual(metricValues(tree), ['v10', 'v20'])

  // Third card settles after host restarted into freshE2 while roster poll still advertises freshE1:1.
  const withThirdE2 = [
    ...siblingCalls,
    { turn: 3, step: 1, callTime: 3001, revision: 1, callId: 'f3', done: true, args: { view_id: 'third', view: metric('v3') } },
  ]
  tree = draw({ roster: polledE1Roster, calls: withThirdE2 })
  await Promise.resolve()
  assert.equal(requests.length, 3)
  resolvers.shift().resolve({
    epoch: 'freshE2',
    rev: 1,
    entries: { '@3:third': { callId: 'f3', base: 0, step: 1, callTime: 3001, revision: 1, title: '', view: metric('v30'), interactive: false } },
  })
  await new Promise(resolve => setImmediate(resolve))
  tree = draw({ roster: polledE1Roster, calls: withThirdE2 })
  // Sibling cards stay visible (never blanked) while auto-refetching their freshE2 entries.
  assert.deepEqual(metricValues(tree), ['v10', 'v20', 'v30'], 'RPC epoch switch keeps sibling cards visible')
  await Promise.resolve()
  assert.equal(requests.length, 4, 'downgraded siblings (including done: false) refetch automatically without waiting for poll')
  assert.deepEqual(requests[3].keys, ['@1:first', '@2:second'], 'card that discovered freshE2 is not redundantly refetched')
  resolvers.shift().resolve({
    epoch: 'freshE2',
    rev: 1,
    entries: {
      '@1:first': { callId: 'f1', base: 0, step: 1, callTime: 1001, revision: 1, title: '', view: metric('v10e2'), interactive: false },
      '@2:second': { callId: 'f2', base: 0, step: 1, callTime: 2001, revision: 1, title: '', view: metric('v20e2'), interactive: false },
    },
  })
  await new Promise(resolve => setImmediate(resolve))
  tree = draw({ roster: polledE1Roster, calls: withThirdE2 })
  await Promise.resolve()
  assert.equal(requests.length, 4)
  assert.deepEqual(metricValues(tree), ['v10e2', 'v20e2', 'v30'])

  // 8. >256 simultaneously mounted keys stay pinned and do NOT trigger an LRU eviction / RPC storm.
  unmount()
  resetResolvedViewsCache()
  requests.length = 0
  resolvers.length = 0
  const manyCalls = Array.from({ length: 280 }, (_, idx) => ({
    turn: idx + 1,
    step: 1,
    callTime: 10_000 + idx,
    revision: 1,
    callId: `m${idx}`,
    done: true,
    args: { view_id: `v${idx}`, view: metric(`m${idx}`) },
  }))
  const manyRoster = { ready: true, bots: [], byId: {}, roomsById: {}, views: {}, resolvedViewsRev: { s1: 'manyE1:1' } }
  draw({ roster: manyRoster, calls: manyCalls })
  await Promise.resolve()
  assert.equal(requests.length, 5, '280 keys batch into ceil(280/64)=5 RPCs')
  for (let i = 0; i < requests.length; i += 1) {
    const entries = Object.fromEntries(requests[i].keys.map(key => [key, { callId: 'm0', base: 0, step: 1, callTime: 10_000, revision: 1, title: '', view: metric('ok'), interactive: false }]))
    resolvers.shift().resolve({ epoch: 'manyE1', rev: 1, entries })
  }
  await new Promise(resolve => setImmediate(resolve))
  draw({ roster: manyRoster, calls: manyCalls })
  await Promise.resolve()
  assert.equal(requests.length, 5, 'pinned mounted keys (>256) never evict each other or loop RPCs')

  // 9. Split batches (>64 keys): batch 1 failing must NOT have its doneToken re-marked when batch 2 succeeds.
  unmount()
  resetResolvedViewsCache()
  requests.length = 0
  resolvers.length = 0
  const splitOrigNow = Date.now
  let splitNow = 2_000_000
  Date.now = () => splitNow
  try {
    const splitCalls = Array.from({ length: 70 }, (_, idx) => ({
      turn: idx + 1,
      step: 1,
      callTime: 20_000 + idx,
      revision: 1,
      callId: `sp${idx}`,
      done: true,
      args: { view_id: `sv${idx}`, view: metric(`raw${idx}`) },
    }))
    const splitRoster = { ready: true, bots: [], byId: {}, roomsById: {}, views: {}, resolvedViewsRev: {} }
    draw({ roster: splitRoster, calls: splitCalls })
    await Promise.resolve()
    assert.equal(requests.length, 2, '70 keys split across 2 batches (64 + 6)')
    const batch1 = resolvers.shift()
    const batch2 = resolvers.shift()
    // Batch 1 fails, then batch 2 succeeds with a brand-new epoch.
    batch1.reject(new Error('transient'))
    await new Promise(resolve => setImmediate(resolve))
    const batch2Entries = Object.fromEntries(requests[1].keys.map(key => [key, { callId: 'sp64', base: 0, step: 1, callTime: 20_064, revision: 1, title: '', view: metric('b2ok'), interactive: false }]))
    batch2.resolve({ epoch: 'splitE1', rev: 1, entries: batch2Entries })
    await new Promise(resolve => setImmediate(resolve))
    // Re-render during cooldown (as React's setTick does on notify): batch 1 is suppressed, batch 2 is done.
    draw({ roster: splitRoster, calls: splitCalls })
    await Promise.resolve()
    assert.equal(requests.length, 2, 'failed batch 1 stays suppressed during cooldown')
    // After cooldown expires, ONLY batch 1's keys retry (batch 2's doneTokens stay satisfied).
    splitNow += 6_000
    draw({ roster: splitRoster, calls: splitCalls })
    await Promise.resolve()
    assert.equal(requests.length, 3, 'failed batch 1 keys retry after cooldown despite sibling batch 2 succeeding')
    assert.equal(requests[2].keys.length, 64, 'only the 64 keys from failed batch 1 retry, not batch 2')
    const batch1Entries = Object.fromEntries(requests[2].keys.map(key => [key, { callId: 'sp0', base: 0, step: 1, callTime: 20_000, revision: 1, title: '', view: metric('b1ok'), interactive: false }]))
    resolvers.shift().resolve({ epoch: 'splitE1', rev: 1, entries: batch1Entries })
    await new Promise(resolve => setImmediate(resolve))
  } finally {
    Date.now = splitOrigNow
    unmount()
  }

  // 10. Unanchored delayed RPC from an older boot epoch must NOT retire a newer live epoch,
  //     and remounting after unmount during failure cooldown re-arms retryTimer.
  resetResolvedViewsCache()
  requests.length = 0
  resolvers.length = 0
  const unanchoredCalls = [{ turn: 1, step: 1, callTime: 30_001, revision: 1, callId: 'u1', done: true, args: { view_id: 'ua', view: metric('raw') } }]
  const archivedUnanchored = { ready: true, bots: [], byId: { s1: { id: 'b1', sessionId: 's2' } }, roomsById: {}, views: {}, resolvedViewsRev: {} }
  draw({ roster: archivedUnanchored, calls: unanchoredCalls })
  await Promise.resolve()
  assert.equal(requests.length, 1)
  const delayedOldBoot = resolvers.shift()

  // Before delayedOldBoot returns, live poll binds the newer host boot epoch '2000-newboot'.
  const liveNewBootRoster = { ready: true, bots: [], byId: { s1: { id: 'b1', sessionId: 's1' } }, roomsById: {}, views: {}, resolvedViewsRev: { s1: '2000-newboot:1' } }
  draw({ roster: liveNewBootRoster, calls: unanchoredCalls })

  // Delayed unanchored RPC from earlier boot '1000-oldboot' finally arrives: must be discarded,
  // NOT retire '2000-newboot', and once inFlight clears the cell automatically refetches under '2000-newboot'.
  delayedOldBoot.resolve({
    epoch: '1000-oldboot',
    rev: 5,
    entries: { '@1:ua': { callId: 'u1', base: 0, step: 1, callTime: 30_001, revision: 1, title: '', view: metric('staleE1'), interactive: false } },
  })
  await new Promise(resolve => setImmediate(resolve))
  tree = draw({ roster: liveNewBootRoster, calls: unanchoredCalls })
  assert.deepEqual(metricValues(tree), [], 'discarded stale-epoch RPC does not poison cache with staleE1')
  await Promise.resolve()
  assert.equal(requests.length, 2, 'cell automatically refetches under live epoch after stale-epoch RPC is discarded')
  resolvers.shift().resolve({
    epoch: '2000-newboot',
    rev: 1,
    entries: { '@1:ua': { callId: 'u1', base: 0, step: 1, callTime: 30_001, revision: 1, title: '', view: metric('liveE2'), interactive: false } },
  })
  await new Promise(resolve => setImmediate(resolve))
  tree = draw({ roster: liveNewBootRoster, calls: unanchoredCalls })
  assert.deepEqual(metricValues(tree), ['liveE2'], 'live epoch snapshot renders cleanly')
  // Subsequent update on '2000-newboot:2' still works (proving '2000-newboot' was NOT retired).
  const liveNewBootRev2 = { ...liveNewBootRoster, resolvedViewsRev: { s1: '2000-newboot:2' } }
  draw({ roster: liveNewBootRev2, calls: unanchoredCalls })
  await Promise.resolve()
  assert.equal(requests.length, 3)
  resolvers.shift().resolve({
    epoch: '2000-newboot',
    rev: 2,
    entries: { '@1:ua': { callId: 'u1', base: 0, step: 1, callTime: 30_001, revision: 1, title: '', view: metric('liveE2r2'), interactive: false } },
  })
  await new Promise(resolve => setImmediate(resolve))
  tree = draw({ roster: liveNewBootRev2, calls: unanchoredCalls })
  assert.deepEqual(metricValues(tree), ['liveE2r2'])

  // Backward NTP wall-clock step across host restart ('2000-newboot' -> '1500-ntpback'):
  // authoritative /api/bot/state poll MUST transition cleanly instead of retiring '1500-ntpback'.
  const ntpBackRoster = { ...liveNewBootRoster, resolvedViewsRev: { s1: '1500-ntpback:1' } }
  draw({ roster: ntpBackRoster, calls: unanchoredCalls })
  await Promise.resolve()
  assert.equal(requests.length, 4, 'authoritative state poll accepts backward-clock restart epoch')
  resolvers.shift().resolve({
    epoch: '1500-ntpback',
    rev: 1,
    entries: { '@1:ua': { callId: 'u1', base: 0, step: 1, callTime: 30_001, revision: 1, title: '', view: metric('liveNtpBack'), interactive: false } },
  })
  await new Promise(resolve => setImmediate(resolve))
  tree = draw({ roster: ntpBackRoster, calls: unanchoredCalls })
  assert.deepEqual(metricValues(tree), ['liveNtpBack'])

  // 10b. Reused short callId (`call_0`) cached as `{ value: null }` must NOT suppress waitingForInitial
  //      for a new named card whose `@turn:viewId` key has not yet been fetched.
  unmount()
  resetResolvedViewsCache()
  requests.length = 0
  resolvers.length = 0
  const reuseRoster = { ready: true, bots: [], byId: {}, roomsById: {}, views: {}, resolvedViewsRev: { s1: 'reuseE1:1' } }
  const firstCall0 = [{ turn: 1, step: 1, callTime: 60_001, revision: 1, callId: 'call_0', done: true, args: { view_id: 'first', base_revision: 0, view: metric('firstRaw') } }]
  draw({ roster: reuseRoster, calls: firstCall0 })
  await Promise.resolve()
  resolvers.shift().resolve({ epoch: 'reuseE1', rev: 1, entries: { '@1:first': { callId: 'call_0', base: 0, step: 1, callTime: 60_001, revision: 1, title: '', view: metric('firstSaved'), interactive: false } } })
  await new Promise(resolve => setImmediate(resolve))
  // Now `call_0` is cached as `{ value: null, rev: 1 }`; mount a second call reusing `call_0` under a new `@2:second` key.
  const secondCall0 = [
    ...firstCall0,
    { turn: 2, step: 1, callTime: 60_002, revision: 1, callId: 'call_0', done: true, args: { view_id: 'second', base_revision: 1, view: metric('secondRaw') } },
  ]
  tree = draw({ roster: reuseRoster, calls: secondCall0 })
  assert.deepEqual(metricValues(tree), ['firstSaved'], 'new @2:second stays in loading state despite reused call_0 having negative null cache')

  // 11. Active background task session is NOT misclassified as archived (waitingForInitial stays false at hostSeq 0).
  unmount()
  resetResolvedViewsCache()
  requests.length = 0
  resolvers.length = 0
  const activeTaskRoster = {
    ready: true,
    bots: [],
    byId: { s1: { id: 'b1', sessionId: 'fg-s2', tasks: [{ id: 't1', sessionId: 's1', status: 'running' }] } },
    roomsById: {},
    views: {},
    resolvedViewsRev: {},
  }
  const taskInFlightCall = [{ turn: 1, step: 1, callTime: 40_001, revision: 1, callId: 'tk1', done: false, args: { view_id: 'tk', view: metric('liveTask') } }]
  tree = draw({ roster: activeTaskRoster, calls: taskInFlightCall })
  assert.deepEqual(metricValues(tree), ['liveTask'], 'active background task session is treated as active, not archived')

  // Completed/stopped background tasks (as emitted by coordTaskStatus) ARE treated as archived.
  for (const terminalStatus of ['completed', 'stopped']) {
    unmount()
    resetResolvedViewsCache()
    requests.length = 0
    resolvers.length = 0
    const settledTaskRoster = {
      ready: true,
      bots: [],
      byId: { s1: { id: 'b1', sessionId: 'fg-s2', tasks: [{ id: 't1', sessionId: 's1', status: terminalStatus }] } },
      roomsById: {},
      views: {},
      resolvedViewsRev: {},
    }
    tree = draw({ roster: settledTaskRoster, calls: [{ turn: 1, step: 1, callTime: 40_002, revision: 1, callId: 'tk2', done: true, args: { view_id: 'tk', view: metric('raw') } }] })
    assert.deepEqual(metricValues(tree), [], `settled task (${terminalStatus}) is treated as archived so waitingForInitial suppresses flash`)
  }

  // 12. Unmount during failure cooldown -> remount within cooldown re-arms retryTimer cleanly.
  unmount()
  resetResolvedViewsCache()
  requests.length = 0
  resolvers.length = 0
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  const scheduledTimers = new Map()
  let nextTimerId = 1
  globalThis.setTimeout = (fn, ms) => {
    const id = nextTimerId++
    scheduledTimers.set(id, { fn, ms })
    return id
  }
  globalThis.clearTimeout = (id) => { scheduledTimers.delete(id) }
  try {
    const remountCalls = [{ turn: 1, step: 1, callTime: 50_001, revision: 1, callId: 'rm1', done: true, args: { view_id: 'rm', view: metric('rawRm') } }]
    draw({ roster: archivedUnanchored, calls: remountCalls })
    await Promise.resolve()
    resolvers.shift().reject(new Error('offline'))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(scheduledTimers.size, 1, 'failure schedules retry timer')
    unmount()
    assert.equal(scheduledTimers.size, 0, 'unmounting last listener clears retry timer')
    // Remount within cooldown -> listener effect must re-arm retryTimer!
    draw({ roster: archivedUnanchored, calls: remountCalls })
    assert.equal(scheduledTimers.size, 1, 'remounting within failure cooldown re-arms retry timer')
  } finally {
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
    unmount()
  }

  // 13. In-flight same-epoch RPC must NOT resurrect cleared entries after activeSessionCleared.
  resetResolvedViewsCache()
  requests.length = 0
  resolvers.length = 0
  const clrCalls = [{ turn: 1, step: 1, callTime: 70_001, revision: 1, callId: 'clr1', done: false, args: { view_id: 'clr', view: metric('rawClr') } }]
  const clrRosterRev1 = { ready: true, bots: [], byId: {}, roomsById: {}, views: {}, resolvedViewsRev: { s1: 'clrE1:1' } }
  draw({ roster: clrRosterRev1, calls: clrCalls })
  await Promise.resolve()
  assert.equal(requests.length, 1)
  const inflightBeforeClear = resolvers.shift()
  // Host clears session views within the same boot epoch before Batch A returns.
  const clrRosterEmpty = { ready: true, bots: [], byId: {}, roomsById: {}, views: {}, resolvedViewsRev: {} }
  tree = draw({ roster: clrRosterEmpty, calls: clrCalls })
  // Now Batch A resolves with stale same-epoch snapshot -> must be discarded by clearGen!
  inflightBeforeClear.resolve({
    epoch: 'clrE1',
    rev: 1,
    entries: { '@1:clr': { callId: 'clr1', base: 0, step: 1, callTime: 70_001, revision: 1, title: '', view: metric('staleResurrected'), interactive: false } },
  })
  await new Promise(resolve => setImmediate(resolve))
  tree = draw({ roster: clrRosterEmpty, calls: clrCalls })
  assert.deepEqual(metricValues(tree), ['rawClr'], 'stale in-flight same-epoch RPC does not resurrect cleared entries')

  // 14. Out-of-order prefix responses must NOT re-insert server-trimmed single-call snapshots.
  unmount()
  resetResolvedViewsCache()
  requests.length = 0
  resolvers.length = 0
  const prefixCalls = [{ turn: 1, step: undefined, callTime: 80_001, revision: 1, callId: 'pf1', done: true, args: { base_revision: 1, view: metric('rawPf') } }]
  const pfRosterV1 = { ready: true, bots: [], byId: {}, roomsById: {}, views: {}, resolvedViewsRev: { s1: 'pfE1:1' } }
  draw({ roster: pfRosterV1, calls: prefixCalls })
  await Promise.resolve()
  assert.equal(requests.length, 1)
  assert.deepEqual(requests[0].prefixes, ['pf1@1.'], 'missing step triggers prefix query')
  const batchRev1 = resolvers.shift()
  // Rev 2 arrives while rev 1 is still in flight (`needsDoneRefresh` dispatches an overlapping batch).
  const pfRosterV2 = { ...pfRosterV1, resolvedViewsRev: { s1: 'pfE1:2' } }
  const prefixCallsDone2 = [{ turn: 1, step: undefined, callTime: 80_002, revision: 2, callId: 'pf1', done: true, args: { base_revision: 1, view: metric('rawPf2') } }]
  draw({ roster: pfRosterV2, calls: prefixCallsDone2 })
  await Promise.resolve()
  assert.equal(requests.length, 2, 'needsDoneRefresh dispatches overlapping rev 2 prefix batch')
  const batchRev2 = resolvers.shift()
  // Rev 2 resolves FIRST: server trimmed `pf1@1.1`, only `pf1@1.2` remains.
  batchRev2.resolve({
    epoch: 'pfE1',
    rev: 2,
    entries: { 'pf1@1.2': { callId: 'pf1', viewId: '', base: 1, step: 2, callTime: 80_002, revision: 2, title: '', view: metric('savedRev2'), interactive: false } },
  })
  await new Promise(resolve => setImmediate(resolve))
  // Late Rev 1 resolves SECOND: still contains trimmed `pf1@1.1` -> must NOT resurrect `pf1@1.1`!
  batchRev1.resolve({
    epoch: 'pfE1',
    rev: 1,
    entries: { 'pf1@1.1': { callId: 'pf1', viewId: '', base: 1, step: 1, callTime: 80_001, revision: 1, title: '', view: metric('trimmedRev1'), interactive: false } },
  })
  await new Promise(resolve => setImmediate(resolve))
  // Mount original callTime=80_001 alongside callTime=80_002: `pf1@1.1` was trimmed at rev 2 and must not have been resurrected by late rev 1!
  tree = draw({ roster: pfRosterV2, calls: [prefixCalls[0], prefixCallsDone2[0]] })
  assert.deepEqual(metricValues(tree), ['rawPf', 'savedRev2'], 'late rev 1 prefix response does not resurrect server-trimmed pf1@1.1')

  // 15. LRU eviction of a cold prefix-matched entry invalidates `bucket.prefixes` so scrolling back
  //     to an archived step-less base_revision card refetches its snapshot instead of rendering empty.
  unmount()
  resetResolvedViewsCache()
  requests.length = 0
  resolvers.length = 0
  const archPrefixRoster = { ready: true, bots: [], byId: { s1: { id: 'b1', sessionId: 's2' } }, roomsById: {}, views: {}, resolvedViewsRev: {} }
  const coldPrefixCall = [{ turn: 2, step: undefined, callTime: 90_001, revision: 1, callId: 'call_0', done: true, args: { base_revision: 1, view: { invalid: true } } }]
  draw({ roster: archPrefixRoster, calls: coldPrefixCall })
  await Promise.resolve()
  assert.equal(requests.length, 1)
  assert.deepEqual(requests[0].prefixes, ['call_0@2.'])
  resolvers.shift().resolve({
    epoch: 'evictE1',
    rev: 5,
    entries: { 'call_0@2.3': { callId: 'call_0', viewId: '', base: 1, step: 3, callTime: 90_001, revision: 1, title: '', view: metric('coldPatchOk'), interactive: false } },
  })
  await new Promise(resolve => setImmediate(resolve))
  tree = draw({ roster: archPrefixRoster, calls: coldPrefixCall })
  assert.deepEqual(metricValues(tree), ['coldPatchOk'])
  // Unmount card X so `call_0@2.3` becomes unpinned, then populate >256 entries via <=140 calls
  // (so doneTokens stay <= 256 while entries exceed 256 and evict `call_0@2.3`).
  unmount()
  const fillerCalls = Array.from({ length: 140 }, (_, idx) => ({
    turn: 10 + idx,
    step: 1,
    callTime: 91_000 + idx,
    revision: 1,
    callId: `fc_${idx}`,
    done: true,
    args: { view_id: `fv_${idx}`, base_revision: 1, view: metric(`f${idx}`) },
  }))
  draw({ roster: archPrefixRoster, calls: fillerCalls })
  await Promise.resolve()
  while (resolvers.length > 0) {
    const idx = requests.length - resolvers.length
    const entries = Object.fromEntries(requests[idx].keys.map(key => [key, { callId: 'fc_0', base: 1, step: 1, callTime: 91_000, revision: 1, title: '', view: metric('fill'), interactive: false }]))
    resolvers.shift().resolve({ epoch: 'evictE1', rev: 5, entries })
  }
  await new Promise(resolve => setImmediate(resolve))
  const reqCountAfterFill = requests.length
  // Unmount fillers and scroll back to card X: its evicted prefix entry must invalidate `call_0@2.` and trigger a refetch!
  unmount()
  tree = draw({ roster: archPrefixRoster, calls: coldPrefixCall })
  assert.deepEqual(metricValues(tree), [], 'evicted prefix card enters loading state instead of falling back to broken raw patch')
  await Promise.resolve()
  assert.equal(requests.length, reqCountAfterFill + 1, 'scrolling back to evicted prefix card refetches prefix call_0@2.')
  assert.deepEqual(requests.at(-1).prefixes, ['call_0@2.'])
  resolvers.shift().resolve({
    epoch: 'evictE1',
    rev: 5,
    entries: { 'call_0@2.3': { callId: 'call_0', viewId: '', base: 1, step: 3, callTime: 90_001, revision: 1, title: '', view: metric('coldPatchRefetched'), interactive: false } },
  })
  await new Promise(resolve => setImmediate(resolve))
  tree = draw({ roster: archPrefixRoster, calls: coldPrefixCall })
  assert.deepEqual(metricValues(tree), ['coldPatchRefetched'], 'refetched prefix snapshot renders cleanly after LRU eviction')
  unmount()

  // 16. TOOL_ROSTER_FIELDS includes 'ready' (required for activeSessionCleared in DSH plugin/Web mode)
  //     and a late rejected RPC from a retired epoch does NOT wipe new-epoch doneTokens or trigger refetch.
  assert.equal(TOOL_ROSTER_FIELDS.includes('ready'), true, 'TOOL_ROSTER_FIELDS must include ready for activeSessionCleared')
  resetResolvedViewsCache()
  requests.length = 0
  resolvers.length = 0
  const epCalls = [{ turn: 1, step: 1, callTime: 95_001, revision: 1, callId: 'ep1', done: true, args: { view_id: 'epv', view: metric('rawEp') } }]
  const epRoster1 = { ready: true, bots: [], byId: {}, roomsById: {}, views: {}, resolvedViewsRev: { s1: '1000-e1:1' } }
  draw({ roster: epRoster1, calls: epCalls })
  await Promise.resolve()
  assert.equal(requests.length, 1)
  const lateRejectE1 = resolvers.shift()
  // Host restarts to E2 before E1 fails; E2 succeeds and records doneToken.
  const epRoster2 = { ready: true, bots: [], byId: {}, roomsById: {}, views: {}, resolvedViewsRev: { s1: '2000-e2:1' } }
  draw({ roster: epRoster2, calls: epCalls })
  await Promise.resolve()
  assert.equal(requests.length, 2)
  resolvers.shift().resolve({
    epoch: '2000-e2',
    rev: 1,
    entries: { '@1:epv': { callId: 'ep1', base: 0, step: 1, callTime: 95_001, revision: 1, title: '', view: metric('freshE2'), interactive: false } },
  })
  await new Promise(resolve => setImmediate(resolve))
  tree = draw({ roster: epRoster2, calls: epCalls })
  assert.deepEqual(metricValues(tree), ['freshE2'])
  // Now late E1 RPC rejects -> must NOT delete E2's doneToken or trigger a redundant refetch!
  lateRejectE1.reject(new Error('old boot closed'))
  await new Promise(resolve => setImmediate(resolve))
  tree = draw({ roster: epRoster2, calls: epCalls })
  await Promise.resolve()
  assert.equal(requests.length, 2, 'stale retired-epoch RPC rejection must not wipe new-epoch doneToken or trigger refetch')
  assert.deepEqual(metricValues(tree), ['freshE2'])
  unmount()
})
