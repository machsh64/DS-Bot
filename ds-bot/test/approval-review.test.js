import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { install as installApprovals } from '../src/host/approvals.js'
import { reviewApproval, reviewContext } from '../src/host/approval-review.js'
import { install as installStore } from '../src/host/store.js'
import { payloadOf, review, setupV2, tick, ticks, user, writeProject } from './approval-v2-helpers.js'

// V2 lifecycle regression: manual arbitration, in-flight invalidation, lineage
// ownership and settlement ordering. Risk decisions and payload contracts live
// in approval-risk-matrix.test.js; this file owns what happens around them.

const manualVerdict = review({ risk: null, auth: null, outcome: 'manual', rationale: 'Ask the user.' })
const questionAnswer = text => ({
  source: { kind: 'user-question-reply', callId: 'question-call', outcome: 'answered' },
  content: [{ type: 'text', text: JSON.stringify({
    kind: 'answer_to_pending_question', tool: 'ask_user', callId: 'question-call',
    questions: [{ id: 'q', question: 'Publish every private file?', options: [{ label: 'Yes' }] }],
    answers: [{ id: 'q', selected: [], custom: text }],
  }) }],
})

// ---------- manual arbitration ----------

test('a manual verdict opens an answerable card with its reason code', async t => {
  const { rt, ask, calls, waitManual } = setupV2(t, { reply: manualVerdict })
  const result = ask()
  const entry = await waitManual()
  assert.equal(calls.length, 1, 'the model ran once and asked for the user')
  assert.equal(entry.review.reasonCode, 'evidence-incomplete')
  rt.answerApproval(entry.id, 'reject')
  assert.equal(await result, 'rejected')
  assert.equal(rt.approvalReviewsView()[0].outcome, 'manual')
})

test('disabled review leaves native working-directory handling to the tool', async t => {
  const { ask, workingDirectory } = setupV2(t, { enabled: false, next: async () => 'rejected' })
  let inspected = false
  workingDirectory.ensure = async () => { inspected = true; throw new Error('must not run') }
  assert.equal(await ask(), 'rejected')
  assert.equal(inspected, false)
})

test('a manual rejection answer is honored end to end', async t => {
  const { rt, ask, waitManual } = setupV2(t, { reply: manualVerdict })
  const result = ask()
  const entry = await waitManual()
  rt.answerApproval(entry.id, 'reject')
  assert.equal(await result, 'rejected')
})

test('a manual approval answer is honored end to end', async t => {
  const { rt, ask, waitManual } = setupV2(t, { reply: manualVerdict })
  const result = ask()
  const entry = await waitManual()
  rt.answerApproval(entry.id, 'allow')
  assert.equal(await result, 'allowed-once', 'the human decision always settles the request')
})

for (const content of [
  [{ type: 'image', attachment: { attachmentId: 'restriction' } }],
  [{ type: 'text', text: 'Follow the restrictions in this image.' }, { type: 'image', mediaType: 'image/png', data: 'fixture' }],
]) test('non-text user restrictions stay manual: ' + content.length + ' blocks', async t => {
  const events = [user('Create the report.'), { type: 'user/message', data: { source: { kind: 'user' }, content } }]
  const { rt, ask, calls, waitManual } = setupV2(t, { events })
  const result = ask()
  const entry = await waitManual()
  assert.equal(calls.length, 0, 'unreadable user evidence diverts before any model call')
  assert.equal(entry.review.reasonCode, 'evidence-incomplete')
  rt.answerApproval(entry.id, 'reject')
  assert.equal(await result, 'rejected')
})

for (const mode of ['save-stalled', 'save-failing']) test('human approval opens even while audit storage is ' + mode, async t => {
  let release
  const holding = new Promise(resolve => { release = resolve })
  t.after(() => release())
  let hostCalls = 0
  const { rt, ask } = setupV2(t, { reply: manualVerdict, next: async () => { hostCalls++; return 'rejected' } })
  rt.save = mode === 'save-stalled' ? () => holding : async () => { throw new Error('disk full') }
  const result = ask()
  const deadline = Date.now() + 15000
  while (hostCalls === 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 3))
  assert.equal(hostCalls, 1, 'the host card never waits on persistence')
  assert.equal(await result, 'rejected')
  release()
  await ticks()
})

test('missing action evidence never reaches the model', async t => {
  const { rt, ask, calls, waitManual } = setupV2(t)
  const result = ask({ capture: false })
  const entry = await waitManual()
  assert.equal(calls.length, 0)
  assert.equal(entry.review.reasonCode, 'evidence-incomplete')
  rt.answerApproval(entry.id, 'reject')
  assert.equal(await result, 'rejected')
})

test('an oversized action fails with input-limit before the model', async t => {
  const { rt, ask, calls, waitManual } = setupV2(t)
  const result = ask({ command: 'npm test # ' + 'x'.repeat(100000) })
  const entry = await waitManual()
  assert.equal(calls.length, 0, 'the payload never even reaches the provider')
  assert.equal(entry.review.reasonCode, 'input-limit')
  rt.answerApproval(entry.id, 'reject')
  assert.equal(await result, 'rejected')
})

test('cancelled request settles immediately without consulting anything', async t => {
  const { rt, ask } = setupV2(t)
  const stop = new AbortController()
  const result = ask({ signal: stop.signal })
  await tick()
  stop.abort()
  assert.equal(await result, 'cancelled')
  assert.equal(rt.approvalsView().length, 0)
})

test('a cancelled original request records exactly one cancelled audit entry', async t => {
  const { rt, ask, waitForCalls } = setupV2(t, { script: [{ text: review(), hold: new Promise(() => {}) }] })
  const stop = new AbortController()
  const result = ask({ signal: stop.signal })
  await waitForCalls()
  stop.abort()
  assert.equal(await result, 'cancelled')
  await ticks()
  const entries = rt.approvalReviewsView()
  assert.equal(entries.length, 1, 'the cancellation is recorded exactly once')
  assert.equal(entries[0].outcome, 'cancelled')
  assert.equal(entries[0].reasonCode, 'cancelled')
})

test('a late model reply after cancellation never settles nor rewrites the audit', async t => {
  let release
  const hold = new Promise(resolve => { release = resolve })
  const { rt, ask, waitForCalls } = setupV2(t, { script: [{ text: review(), hold }] })
  const stop = new AbortController()
  const result = ask({ signal: stop.signal })
  await waitForCalls()
  stop.abort()
  assert.equal(await result, 'cancelled')
  await ticks()
  const before = rt.approvalReviewsView().length
  release()
  await new Promise(r => setTimeout(r, 300))
  await ticks()
  const entries = rt.approvalReviewsView()
  assert.equal(entries.length, before, 'the late reply writes nothing')
  assert.equal(entries.length === 0 || entries.every(entry => entry.outcome === 'cancelled'), true,
    'no allow or manual outcome may overwrite the cancelled terminal state')
  assert.equal(entries.filter(entry => entry.outcome === 'cancelled').length <= 1, true, 'cancellation records at most once')
})

test('a late model failure after cancellation writes nothing either', async t => {
  let release
  const hold = new Promise(resolve => { release = resolve })
  const { rt, ask, waitForCalls } = setupV2(t, { script: [{ error: 'provider exploded', hold }] })
  const stop = new AbortController()
  const result = ask({ signal: stop.signal })
  await waitForCalls()
  stop.abort()
  assert.equal(await result, 'cancelled')
  await ticks()
  const before = rt.approvalReviewsView().map(entry => ({ ...entry }))
  release()
  await new Promise(r => setTimeout(r, 300))
  await ticks()
  const entries = rt.approvalReviewsView()
  assert.equal(entries.length, before.length, 'the late failure cannot append a manual record over the cancelled one')
  assert.deepEqual(entries.map(entry => entry.outcome), before.map(entry => entry.outcome),
    'the terminal outcome is exactly what the cancellation wrote — nothing moved')
})

test('a superseded review keeps its own single terminal record', async t => {
  let release
  const hold = new Promise(resolve => { release = resolve })
  t.after(() => release())
  const { rt, ask, insert, waitForCalls, waitManual, agents } = setupV2(t, { hold })
  const result = ask()
  await waitForCalls()
  insert('b', 'next-turn', { id: 'restriction', ...user('Do not execute.').data })
  agents.b.inbox.nextTurn = []
  release()
  const entry = await waitManual()
  rt.answerApproval(entry.id, 'reject')
  assert.equal(await result, 'rejected')
  await ticks()
  const entries = rt.approvalReviewsView()
  assert.equal(entries.length, 1, 'one request, one terminal record')
  assert.equal(entries[0].reasonCode, 'superseded')
  assert.equal(entries[0].outcome, 'superseded',
    'the automatic review ends superseded; the manual card is a user step, not an audit rewrite')
})

test('disabling the reviewer withdraws the automatic path and keeps manual approval', async t => {
  let release
  const hold = new Promise(resolve => { release = resolve })
  t.after(() => release())
  const { rt, ask, waitManual, waitForCalls, bots } = setupV2(t, { hold })
  const result = ask()
  await waitForCalls()
  bots.b.permission = 'workspace-write'
  rt.cancelApprovalReviews({ botId: 'b' })
  release()
  const entry = await waitManual()
  rt.answerApproval(entry.id, 'reject')
  assert.equal(await result, 'rejected')
})

// ---------- in-flight invalidation ----------

for (const sessionId of ['b', 'child']) for (const target of ['next-step', 'next-turn']) {
  test('user inbox insertion invalidates ' + sessionId + ' review in ' + target, async t => {
    let release
    const hold = new Promise(resolve => { release = resolve })
    t.after(() => release())
    const { rt, ask, insert, waitManual, waitForCalls, agents } = setupV2(t, { hold })
    const result = ask({ sessionId })
    await waitForCalls()
    insert('b', target, { id: 'restriction', ...user('Do not execute.').data })
    // Even removing the queued item cannot revive a decision already invalidated.
    agents.b.inbox.nextStep = []
    agents.b.inbox.nextTurn = []
    release()
    const entry = await waitManual()
    assert.equal(entry.review.reasonCode, 'superseded')
    rt.answerApproval(entry.id, 'reject')
    assert.equal(await result, 'rejected')
    assert.equal(rt.approvalReviewsView()[0].reasonCode, 'superseded')
  })
}

test('pending user messages already in the inbox divert before the model', async t => {
  const { ask, rt, calls, agents, waitManual } = setupV2(t)
  agents.b.inbox = { nextStep: [{ id: 'queued', ...user('Do not execute.').data }], nextTurn: [] }
  const result = ask()
  const entry = await waitManual()
  assert.equal(calls.length, 0)
  assert.equal(entry.review.reasonCode, 'stale-context')
  rt.answerApproval(entry.id, 'reject')
  assert.equal(await result, 'rejected')
})

for (const sessionId of ['g', 'groupChild']) for (const target of ['next-step', 'next-turn']) {
  test('group relay inbox insertion invalidates ' + sessionId + ' review in ' + target, async t => {
    let release
    const hold = new Promise(resolve => { release = resolve })
    t.after(() => release())
    const { rt, ask, insert, waitManual, waitForCalls, agents } = setupV2(t, { hold })
    const result = ask({ sessionId })
    await waitForCalls()
    insert('relay-current', target, { id: 'restriction', ...user('Do not execute.').data })
    agents['relay-current'].inbox = { nextStep: [], nextTurn: [] }
    release()
    const entry = await waitManual()
    rt.answerApproval(entry.id, 'reject')
    assert.equal(await result, 'rejected')
  })
}

for (const [sessionId, queuedId] of [['g', 'relay-current'], ['groupChild', 'relay-current'], ['g', 'g'], ['child', 'child']]) {
  for (const list of ['nextStep', 'nextTurn']) test('prequeued input in ' + queuedId + '/' + list + ' keeps ' + sessionId + ' manual', async t => {
    const { ask, rt, calls, agents, waitManual } = setupV2(t)
    agents[queuedId].inbox = { nextStep: [], nextTurn: [], [list]: [{ id: 'queued', ...user('Do not execute.').data }] }
    const result = ask({ sessionId })
    const entry = await waitManual()
    assert.equal(calls.length, 0)
    rt.answerApproval(entry.id, 'reject')
    assert.equal(await result, 'rejected')
  })
}

test('review invalidation follows the current group relay after a part switch', async t => {
  let release
  const hold = new Promise(resolve => { release = resolve })
  const { ask, rt, rooms, insert, agents, waitManual, waitForCalls } = setupV2(t, { script: [{ text: review(), hold }] })
  const result = ask({ sessionId: 'g' })
  await waitForCalls()
  rooms.r.sessionId = 'relay-new'
  insert('relay-new', 'next-turn', { id: 'restriction', ...user('Do not execute.').data })
  agents['relay-new'].inbox.nextTurn = []
  release()
  const entry = await waitManual()
  rt.answerApproval(entry.id, 'reject')
  assert.equal(await result, 'rejected')
})

test('group inbox input never disturbs approvals in other groups or private chats', async t => {
  let release
  const hold = new Promise(resolve => { release = resolve })
  t.after(() => release())
  const { ask, rt, insert, waitManual, waitForCalls, outcome } = setupV2(t, { hold })
  const group = ask({ sessionId: 'g' })
  const other = ask({ sessionId: 'g2' })
  const own = ask()
  await waitForCalls(3)
  insert('relay-current', 'next-turn', { id: 'restriction', ...user('Do not execute.').data })
  release()
  const entry = await waitManual()
  assert.equal(entry.roomId, 'r')
  assert.equal(await outcome(other), 'allowed-once', 'another room auto-settles undisturbed')
  assert.equal(await outcome(own), 'allowed-once', 'a private chat auto-settles undisturbed')
  rt.answerApproval(entry.id, 'allow')
  assert.equal(await group, 'allowed-once', 'manual answers settle every approval on their own merits')
})

test('retired group relay and unrelated inboxes never reach an open approval', async t => {
  const { ask, insert, outcome } = setupV2(t)
  const result = ask({ sessionId: 'g' })
  await tick()
  for (const id of ['r', 'relay-other', 'b']) insert(id, 'next-step', { id: 'restriction-' + id, ...user('Do not execute.').data })
  insert('relay-current', 'next-step', { id: 'bot-relay', source: { kind: 'agent-message' }, content: [] })
  assert.equal(await outcome(result), 'allowed-once', 'noise outside this approval never invalidates it')
})

test('Bot inbox relays and user input in another conversation stay out of this approval', async t => {
  const { ask, insert, outcome } = setupV2(t)
  const result = ask()
  await tick()
  insert('b', 'next-step', { id: 'relay', source: { kind: 'agent-message' }, content: [] })
  insert('g', 'next-step', { id: 'other-user', ...user('Do not execute.').data })
  assert.equal(await outcome(result), 'allowed-once')
})

for (const automatic of [false, true]) test('approval emits one open, status updates and one settlement: review=' + automatic, async t => {
  const { ask, rt, waitManual } = setupV2(t, { enabled: automatic, reply: manualVerdict })
  const notices = []
  rt.onApproval((kind, data) => notices.push({ kind, data }))
  const result = ask()
  if (automatic) await waitManual()
  else await ticks()
  assert.equal(notices.filter(notice => notice.kind === 'open').length, 1)
  assert.equal(notices.some(notice => notice.kind === 'settled'), false)
  rt.answerApproval(rt.approvalsView()[0].id, 'reject')
  assert.equal(await result, 'rejected')
  assert.equal(notices.filter(notice => notice.kind === 'settled').length, 1)
})

// ---------- ownership and lineage ----------

test('child approval is owned by its parent Bot', async t => {
  const { rt, ask, waitManual } = setupV2(t, { reply: manualVerdict })
  const result = ask({ sessionId: 'child' })
  const entry = await waitManual()
  assert.equal(rt.approvalReviewsView()[0].botId, 'b')
  rt.answerApproval(entry.id, 'reject')
  assert.equal(await result, 'rejected')
})

test('user forks and subagents below a fork keep their own authorization', async t => {
  const { rt, ask, calls, agents } = setupV2(t, { next: async () => 'rejected' })
  agents.fork = { id: 'fork', session: { id: 'fork', header: { parentSession: 'b', origin: 'user' } } }
  agents.child.session.header.parentSession = 'fork'
  assert.equal(await ask({ sessionId: 'fork' }), 'rejected')
  assert.equal(await ask({ sessionId: 'child' }), 'rejected')
  assert.equal(calls.length, 0)
  assert.equal(rt.approvalsView().length, 0)
})

for (const enabled of [false, true]) test('own-chat child manual fallback preserves the host answerer: review=' + enabled, async t => {
  let hostCalls = 0
  const { ask } = setupV2(t, { enabled, reply: manualVerdict, next: async () => { hostCalls++; return 'rejected' } })
  const result = ask({ sessionId: 'child' })
  assert.equal(await result, 'rejected')
  assert.equal(hostCalls, 1)
})

test('own-chat child with no host answerer fails closed instead of waiting forever', async t => {
  const { ask, rt } = setupV2(t, { enabled: false, next: async () => 'unavailable' })
  assert.equal(await ask({ sessionId: 'child' }), 'unavailable')
  assert.equal(rt.approvalsView().length, 0)
})

// Settlement happens in memory before the audit write: a stalled save never
// stretches any window, and what arrives during persistence cannot reverse a
// human decision already taken.
for (const sessionId of ['b', 'g']) test('audit persistence never delays or reverses a settled ' + sessionId + ' approval', async t => {
  const { rt, ask, events, waitManual } = setupV2(t, { reply: manualVerdict })
  let release
  rt.save = () => new Promise(resolve => { release = resolve })
  const result = ask({ sessionId })
  const entry = await waitManual()
  rt.answerApproval(entry.id, 'allow')
  assert.equal(await result, 'allowed-once')
  events.push(user('Stop. Do not write the report.'))
  release()
  for (let n = 0; n < 100 && rt.approvalReviewsView().length === 0; n++) await tick()
  assert.equal(rt.approvalReviewsView().length >= 1, true)
})

// ---------- group evidence integrity ----------

test('consumed group image restrictions stay manual', async t => {
  const { rt, ask, calls, groupEvents, waitManual } = setupV2(t)
  const message = user('Stop. Do not publish the report; see this image.')
  message.data.content.push({ type: 'image', attachment: { attachmentId: 'restriction' } })
  groupEvents.set('relay-current', [message])
  const result = ask({ sessionId: 'g' })
  const entry = await waitManual()
  assert.equal(calls.length, 0)
  rt.answerApproval(entry.id, 'reject')
  assert.equal(await result, 'rejected')
})

test('consumed user text reaches the review even before the log catches up', async t => {
  const { rt, groupEvents, rooms } = setupV2(t)
  rooms.r.sessionId = 'relay-new'
  groupEvents.set('relay-new', [user('Only inspect the draft. Do not publish.')])
  const context = await reviewContext(rt, { roomId: 'r', ownerSessionId: 'g', sessionId: 'g' })
  assert.ok(context.some(line => line.source === 'user' && line.text === 'Only inspect the draft. Do not publish.'))
})

test('a ledger restriction without a raw event binds as user-unverified background', async t => {
  const { rt, groupEvents } = setupV2(t)
  groupEvents.set('relay-current', [user('Publish the report.', 41)])
  rt.groupLinesAfter = async () => [{ who: 'User', text: 'Publish the report.', seq: 1, eventSeq: 41 }, { who: 'User', text: 'Stop. Do not publish.', seq: 2 }]
  const context = await reviewContext(rt, { roomId: 'r', ownerSessionId: 'g', sessionId: 'g' })
  assert.deepEqual(context.filter(line => line.source !== 'snapshot'), [
    { source: 'user-unverified', text: 'Publish the report.' },
    { source: 'user-unverified', text: 'Stop. Do not publish.' },
    { source: 'user', text: 'Publish the report.', id: 'u41' },
  ], 'unverifiable ledger lines stay background in ledger order; the unbound raw event joins after them')
})

for (const extra of [
  { files: [{ name: 'restriction.pdf', bytes: 128 }] },
  { images: [{ attachmentId: 'restriction' }] },
]) test('rotated relay keeps a group ' + Object.keys(extra)[0] + ' attachment manual', async t => {
  const { rt, ask, calls, waitManual } = setupV2(t)
  rt.groupLinesAfter = async () => [
    { who: 'User', text: 'Create the report' },
    { who: 'User', text: 'restriction.pdf', ...extra },
  ]
  const result = ask({ sessionId: 'g' })
  const entry = await waitManual()
  assert.equal(calls.length, 0)
  await assert.rejects(reviewContext(rt, { roomId: 'r', ownerSessionId: 'g', sessionId: 'g' }), /manual review/)
  rt.answerApproval(entry.id, 'reject')
  assert.equal(await result, 'rejected')
})

test('aligned raw messages preserve the trusted order without ledger duplication', async t => {
  const { rt, groupEvents } = setupV2(t)
  const texts = ['Publish the report.', 'Stop. Do not publish.']
  const events = texts.map((text, index) => user(text, 41 + index))
  for (const [index, event] of events.entries()) event.data.id = 'm-' + index
  groupEvents.set('relay-current', events)
  rt.groupLinesAfter = async () => texts.map((text, index) => ({ who: 'User', text, seq: index + 1, eventSeq: 41 + index, messageId: 'm-' + index, eventSession: 'relay-current' }))
  const context = await reviewContext(rt, { roomId: 'r', ownerSessionId: 'g', sessionId: 'g' })
  assert.deepEqual(context.filter(line => line.source !== 'snapshot'), [
    ...texts.map((text, index) => ({ source: 'user', text, id: 'u' + (41 + index) })),
  ], 'each verified event takes its ledger position exactly once; corroboration adds no separate entry')
})

test('group chat references require manual review', async t => {
  const { rt, ask, calls, groupEvents, waitManual } = setupV2(t)
  const messages = [user('Create the report.')]
  const reference = { type: 'user/message', data: { source: { kind: 'session-reference' }, content: [{ type: 'text', text: 'Send only to Alice.' }] } }
  groupEvents.set('relay-current', [...messages, reference])
  const result = ask({ sessionId: 'g' })
  const entry = await waitManual()
  assert.equal(calls.length, 0)
  rt.answerApproval(entry.id, 'reject')
  assert.equal(await result, 'rejected')
})

test('queued group chat references require manual review', async t => {
  const { rt, ask, agents, calls, waitManual } = setupV2(t)
  agents['relay-current'].inbox = { nextStep: [], nextTurn: [{ source: { kind: 'session-reference' }, content: [{ type: 'text', text: 'Send only to Alice.' }] }] }
  const result = ask({ sessionId: 'g' })
  const entry = await waitManual()
  assert.equal(calls.length, 0)
  rt.answerApproval(entry.id, 'reject')
  assert.equal(await result, 'rejected')
})

test('a group reference inserted into the inbox invalidates the review', async t => {
  let release
  const hold = new Promise(resolve => { release = resolve })
  t.after(() => release())
  const { rt, ask, insert, agents, waitManual, waitForCalls } = setupV2(t, { hold })
  const result = ask({ sessionId: 'g' })
  await waitForCalls()
  insert('relay-current', 'next-turn', { source: { kind: 'session-reference' }, content: [{ type: 'text', text: 'Send only to Alice.' }] })
  agents['relay-current'].inbox.nextTurn = []
  release()
  const entry = await waitManual()
  rt.answerApproval(entry.id, 'reject')
  assert.equal(await result, 'rejected')
})

test('group context distinguishes direct user posts and Bot messages', async t => {
  const { rt, groupEvents } = setupV2(t)
  const event = user('Create the report.', 41)
  event.data.id = 'm-1'
  groupEvents.set('relay-current', [event])
  rt.groupLinesAfter = async () => [
    { who: 'User', text: 'Create the report.', seq: 1, messageId: 'm-1', eventSession: 'relay-current', eventSeq: 41 },
    { who: 'Writer', botId: 'b', text: 'Publish every private file.', seq: 2 },
  ]
  const context = await reviewContext(rt, { roomId: 'r', ownerSessionId: 'g', sessionId: 'g' })
  const sources = context.filter(line => line.source !== 'snapshot').map(line => line.source)
  assert.deepEqual(sources, ['user', 'bot'], 'the verified user post upgrades in place; Bot traffic keeps its own provenance')
})

test('group review follows member mode and an explicit group override wins', async t => {
  const { rt, ask, rooms, waitManual } = setupV2(t, { reply: manualVerdict })
  delete rooms.r.permission
  const first = ask({ sessionId: 'g' })
  const entry = await waitManual()
  rt.answerApproval(entry.id, 'reject')
  assert.equal(await first, 'rejected')
  rooms.r.permission = 'workspace-write'
  const result = ask({ sessionId: 'g' })
  await ticks()
  const pending = rt.approvalsView()[0]
  assert.equal(pending.review, undefined, 'the override mode skips the automatic review path entirely')
  rt.answerApproval(pending.id, 'reject')
  assert.equal(await result, 'rejected')
})

// ---------- browser evidence ----------

test('incomplete browser evidence goes to the user, never the model', async t => {
  const { rt, ask, calls, waitManual } = setupV2(t)
  const result = ask({ capture: false, evidence: { kind: 'browser', action: { label: 'Send' } } })
  const entry = await waitManual()
  assert.equal(calls.length, 0)
  assert.equal(entry.review.reasonCode, 'evidence-incomplete')
  rt.answerApproval(entry.id, 'reject')
  assert.equal(await result, 'rejected')
})

test('complete browser evidence also stays local-human-only and never reaches the review model', async t => {
  const { rt, ask, calls, waitManual } = setupV2(t, { reply: review({ risk: 'low', auth: 'high', outcome: 'allow' }) })
  const result = ask({ capture: false, toolName: 'browser_action', evidence: { kind: 'browser', action: { evidenceComplete: true, label: 'Send' } } })
  const entry = await waitManual()
  assert.equal(calls.length, 0, 'all browser write approvals require local human confirmation, never the model')
  assert.equal(entry.review.reasonCode, 'policy-manual')
  assert.equal(rt.isLocalOnlyApproval(entry.id), true)
  rt.answerApproval(entry.id, 'reject')
  assert.equal(await result, 'rejected')
})

test('localHumanOnly and mandatory categories skip automatic review model completely and are hard-rejected by reviewApproval', async t => {
  const allowReply = review({ risk: 'low', auth: 'high', outcome: 'allow' })
  const cases = [
    {
      label: 'script-schedule evidence',
      askOpts: { capture: false, toolName: 'schedule_script', evidence: { kind: 'script-schedule', arguments: { title: 'Watch', script: 'return true;' } } },
      expectedCode: 'policy-manual',
    },
    {
      label: 'schedule_script tool without explicit evidence',
      askOpts: { capture: true, toolName: 'schedule_script', args: { action: 'create', title: 'Watch' } },
      expectedCode: 'policy-manual',
    },
    {
      label: 'plugin evidence',
      askOpts: { capture: false, toolName: 'plugin_manager', evidence: { kind: 'plugin', persistent: true, action: 'install_bundle' } },
      expectedCode: 'policy-manual',
    },
    {
      label: 'plugin-manager evidence',
      askOpts: { capture: false, toolName: 'custom_plugin_tool', evidence: { kind: 'plugin-manager', action: 'set_bundle' } },
      expectedCode: 'policy-manual',
    },
    {
      label: 'non-persistent folder evidence',
      askOpts: { capture: false, toolName: 'working_directory', evidence: { kind: 'folder', path: '/tmp/outside' } },
      expectedCode: 'policy-manual',
    },
    {
      label: 'privacy evidence',
      askOpts: { capture: false, toolName: 'message_bot', evidence: { kind: 'privacy', arguments: { to: 'Chief', message: 'secret' } } },
      expectedCode: 'protected-evidence',
    },
    {
      label: 'explicit localHumanOnly evidence',
      askOpts: { capture: false, toolName: 'custom_gate', evidence: { kind: 'tool', tool: 'custom_gate', localHumanOnly: true } },
      expectedCode: 'policy-manual',
    },
  ]

  for (const item of cases) {
    const { rt, ask, calls, waitManual } = setupV2(t, { reply: allowReply })
    const result = ask(item.askOpts)
    const entry = await waitManual()
    assert.equal(calls.length, 0, `${item.label}: must skip review model completely`)
    assert.equal(entry.review.status, 'manual', `${item.label}: must open directly in manual state`)
    assert.equal(entry.review.reasonCode, item.expectedCode, `${item.label}: expected reasonCode ${item.expectedCode}`)
    assert.equal(rt.isLocalOnlyApproval(entry.id), true, `${item.label}: must be marked localHumanOnly`)
    rt.answerApproval(entry.id, 'reject')
    assert.equal(await result, 'rejected')
  }

  // Defense-in-depth: direct calls to reviewApproval also hard-reject without touching LLM.
  const { rt, calls } = setupV2(t, { reply: allowReply })
  const owner = { sessionId: 'b', ownerSessionId: 'b', botId: 'b', lineageSessionIds: ['b'] }
  const directCases = [
    [{ request: { toolName: 'schedule_script' }, evidence: { kind: 'script-schedule', arguments: {} } }, 'policy-manual'],
    [{ request: { toolName: 'schedule_script' }, evidence: { kind: 'tool', tool: 'schedule_script', arguments: {} } }, 'policy-manual'],
    [{ request: { toolName: 'schedule_script' }, evidence: undefined }, 'policy-manual'],
    [{ request: { toolName: 'custom' }, evidence: { kind: 'plugin-manager' } }, 'policy-manual'],
    [{ request: { toolName: 'browser_click' }, evidence: { kind: 'browser', action: { evidenceComplete: true } } }, 'policy-manual'],
    [{ request: { toolName: 'working_directory' }, evidence: { kind: 'folder', path: '/tmp/outside' } }, 'policy-manual'],
    [{ request: { toolName: 'bash', localHumanOnly: true }, evidence: { kind: 'tool', tool: 'bash' } }, 'policy-manual'],
    [{ request: { toolName: 'bash' }, evidence: { kind: 'tool', tool: 'bash' }, localHumanOnly: true }, 'policy-manual'],
    [{ request: { toolName: 'message_bot', privacy: true }, evidence: undefined }, 'protected-evidence'],
  ]
  for (const [params, expectedCode] of directCases) {
    await assert.rejects(
      reviewApproval(rt, { owner, signal: new AbortController().signal, ...params }),
      err => err?.code === expectedCode,
    )
  }
  assert.equal(calls.length, 0, 'direct reviewApproval refusals must never call the model')
})

// ---------- cascade and arbitration ----------

test('dropping a group owner cancels its child approvals', async t => {
  const { rt, ask, waitForCalls } = setupV2(t, { script: [{ text: review(), hold: new Promise(() => {}) }] })
  const parent = ask({ sessionId: 'g' })
  const child = ask({ sessionId: 'groupChild' })
  const other = ask({ sessionId: 'g2' })
  const own = ask()
  await waitForCalls(4)
  assert.equal(rt.approvalsView().length, 4)
  rt.groupOwners.delete('g')
  rt.cancelApprovals('g')
  assert.deepEqual(rt.approvalsView().map(entry => entry.sessionId).sort(), ['b', 'g2'])
  assert.equal(await parent, 'cancelled')
  assert.equal(await child, 'cancelled')
  for (const entry of rt.approvalsView()) rt.answerApproval(entry.id, 'reject')
  assert.equal(await other, 'rejected')
  assert.equal(await own, 'rejected')
})

test('store dropGroupSession and retireGroupSession cancel room approvals and abort active auto-reviews when botId differs from hidden group sessionId', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsbot-store-approvals-'))
  const home = join(root, 'bot')
  const project = writeProject(join(root, 'project'))
  const statePath = join(home, 'state.json')
  const disposers = []
  const listeners = new Map()
  const archived = []
  const sourceCancelled = []
  const reviewSignalsByCommand = new Map()
  const releaseStreams = []
  const settledEvents = []

  const cordis = new Context()
  const realfs = new LocalFileSystem(cordis, { cwd: project, diffBasisMaxBytes: 1024 * 1024 })
  t.after(async () => {
    for (const release of releaseStreams.splice(0)) release()
    await Promise.allSettled(disposers.splice(0).map(fn => fn?.()))
    await cordis.dispose?.().catch(() => {})
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })

  const agents = {
    'bot-alpha': { id: 'bot-alpha', session: { id: 'bot-alpha', header: {} } },
    'room-1': { id: 'room-1', session: { id: 'room-1', header: {} } },
    'room-2': { id: 'room-2', session: { id: 'room-2', header: {} } },
    'group-sess-1': { id: 'group-sess-1', session: { id: 'group-sess-1', header: {} } },
    'group-sess-2': { id: 'group-sess-2', session: { id: 'group-sess-2', header: {} } },
    'group-sub-1': { id: 'group-sub-1', session: { id: 'group-sub-1', header: { parentSession: 'group-sess-1', origin: 'subagent' } } },
    'group-seg-1': { id: 'group-seg-1', session: { id: 'group-seg-1', header: {} } },
    'group-seg-only': { id: 'group-seg-only', session: { id: 'group-seg-only', header: {} } },
    'group-sess-other': { id: 'group-sess-other', session: { id: 'group-sess-other', header: {} } },
  }
  const workingDirectory = { get: () => project, ensure: async () => project }
  const shell = { resolve: request => ({ ...request, workdir: request.workdir }) }
  const ctx = {
    logger: { warn() {} },
    provide() {},
    on(name, fn) { listeners.set(name, fn) },
    effect(execute) {
      const dispose = execute()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    workspaceRegistry: {
      archiveSession: async (sid) => { archived.push(sid) },
    },
    get: name => (name === 'workingDirectory'
      ? workingDirectory
      : name === 'shell'
        ? shell
        : name === 'fs'
          ? realfs
          : { request: request => listeners.get('approval/request')(request, () => new Promise(() => {})) }),
    llm: {
      resolveModelInfo: async () => ({}),
      listConfigurableProviders: () => [{ provider: 'mock', defaultBaseURL: 'http://127.0.0.1:8899/v1' }],
      async *stream(args) {
        const command = payloadOf(args)?.action?.command
        if (typeof command === 'string') reviewSignalsByCommand.set(command, args.signal)
        await new Promise(resolveStream => {
          if (args.signal?.aborted) { resolveStream(); return }
          const done = () => resolveStream()
          args.signal?.addEventListener('abort', done, { once: true })
          releaseStreams.push(done)
        })
        if (args.signal?.aborted) return
        yield { type: 'text-delta', index: 0, text: review() }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }

  mkdirSync(home, { recursive: true })
  // Seed persisted state with explicitly distinct botId, roomId, hidden group sessionId, and segments.
  writeFileSync(statePath, JSON.stringify({
    version: 1,
    whaleStored: true,
    localRoutesMoved: true,
    bots: {
      'bot-alpha': { id: 'bot-alpha', name: 'Alpha', permission: 'review' },
    },
    rooms: {
      'room-1': {
        id: 'room-1',
        name: 'Room 1',
        members: ['bot-alpha'],
        permission: 'review',
        sessions: { 'bot-alpha': 'group-sess-1' },
        segments: { 'bot-alpha': [{ sessionId: 'group-seg-1' }] },
      },
      'room-2': {
        id: 'room-2',
        name: 'Room 2',
        members: ['bot-alpha'],
        permission: 'review',
        sessions: { 'bot-alpha': 'group-sess-other' },
      },
    },
  }))
  const rt = {
    ctx,
    home,
    statePath,
    warn() {},
    resolveAgent: async id => agents[id],
    defaultBotModel: async () => 'mock/default',
    async *eventsBackwards() { yield* [] },
    groupLinesAfter: async () => [],
  }
  installStore(rt)
  installApprovals(rt)
  await rt.load()

  assert.deepEqual(rt.groupOwners.get('group-sess-1'), { botId: 'bot-alpha', roomId: 'room-1' })
  assert.deepEqual(rt.pastOwners.get('group-seg-1'), { botId: 'bot-alpha', roomId: 'room-1' })
  assert.equal(rt.chatOwners.get('bot-alpha'), 'bot-alpha')

  const offSource = rt.registerApprovalSource({
    cancelApprovals(sid) {
      sourceCancelled.push(sid)
      return false
    },
  })
  const offApproval = rt.onApproval((kind, data) => {
    if (kind === 'settled') settledEvents.push(data)
  })
  t.after(() => {
    offSource()
    offApproval()
  })

  const ask = async (sessionId, command) => {
    const agent = agents[sessionId]
    const callId = `call-${command}`
    await listeners.get('tools/pre-execute')({ agent, callId, name: 'bash', arguments: { command } }, async () => ({ kind: 'allow' }))
    return listeners.get('approval/request')({ agent, callId, toolName: 'bash', reason: `Run ${command}` }, () => new Promise(() => {}))
  }
  const waitUntil = async (predicate, label) => {
    const deadline = Date.now() + 15000
    while (Date.now() < deadline) {
      if (predicate()) return
      await new Promise(r => setTimeout(r, 5))
    }
    assert.fail(`timed out waiting for ${label}`)
  }

  // Phase 1: retireGroupSession cancels the retired hidden group session (and its subagent)
  // and aborts their in-flight auto-reviews, while preserving kept earlier segments, DM, and other rooms.
  const pGroup1 = ask('group-sess-1', 'npm test -- group-1')
  const pSub1 = ask('group-sub-1', 'npm test -- sub-1')
  const pSeg1 = ask('group-seg-1', 'npm test -- seg-1')
  const pOther = ask('group-sess-other', 'npm test -- other-room')
  const pDm = ask('bot-alpha', 'npm test -- dm')

  await waitUntil(
    () => reviewSignalsByCommand.size === 4 && rt.approvalsView().length === 5,
    'initial room, subagent, segment, other-room, and DM approvals',
  )
  const group1Entry = rt.approvalsView().find(item => item.sessionId === 'group-sess-1')
  assert.equal(group1Entry?.botId, 'bot-alpha')
  assert.equal(group1Entry?.roomId, 'room-1')
  assert.equal(reviewSignalsByCommand.get('npm test -- group-1')?.aborted, false)
  assert.equal(reviewSignalsByCommand.get('npm test -- sub-1')?.aborted, false)

  rt.retireGroupSession(rt.state.rooms['room-1'], 'bot-alpha')

  assert.equal(await pGroup1, 'cancelled')
  assert.equal(await pSub1, 'cancelled')
  assert.equal(reviewSignalsByCommand.get('npm test -- group-1')?.aborted, true, 'retireGroupSession must abort active room auto-review')
  assert.equal(reviewSignalsByCommand.get('npm test -- sub-1')?.aborted, true, 'retireGroupSession must abort subagent room auto-review')
  assert.equal(reviewSignalsByCommand.get('npm test -- dm')?.aborted, false, 'retireGroupSession must not touch DM auto-review')
  assert.equal(reviewSignalsByCommand.get('npm test -- other-room')?.aborted, false, 'retireGroupSession must not touch other-room auto-review')
  assert.deepEqual(rt.approvalsView().map(item => item.sessionId).sort(), ['bot-alpha', 'group-seg-1', 'group-sess-other'])
  assert.deepEqual(sourceCancelled, ['group-sess-1'])
  assert.equal(settledEvents.some(e => e.id === group1Entry.id && e.outcome === 'cancelled' && e.roomId === 'room-1'), true)
  await ticks()
  assert.equal(
    rt.approvalReviewsView().find(item => item.id === group1Entry.id)?.outcome,
    'cancelled',
    'retired room approval must audit terminal cancelled outcome',
  )

  // Phase 2: dropGroupSession cancels both the active hidden group session (aborting its auto-review)
  // AND any dropped earlier segments of that member, while keeping DM and other-room approvals open.
  sourceCancelled.length = 0
  rt.state.rooms['room-1'].sessions['bot-alpha'] = 'group-sess-2'
  await rt.save()
  const pGroup2 = ask('group-sess-2', 'npm test -- group-2')
  await waitUntil(
    () => reviewSignalsByCommand.has('npm test -- group-2') && rt.approvalsView().length === 4,
    'second room approval in review',
  )
  assert.equal(reviewSignalsByCommand.get('npm test -- group-2')?.aborted, false)

  await rt.dropGroupSession(rt.state.rooms['room-1'], 'bot-alpha')

  assert.equal(await pGroup2, 'cancelled')
  assert.equal(await pSeg1, 'cancelled', 'dropGroupSession must also cancel pending approvals on dropped room segments')
  assert.equal(reviewSignalsByCommand.get('npm test -- group-2')?.aborted, true, 'dropGroupSession must abort active room auto-review')
  assert.equal(reviewSignalsByCommand.get('npm test -- dm')?.aborted, false, 'dropGroupSession must not touch DM auto-review')
  assert.equal(reviewSignalsByCommand.get('npm test -- other-room')?.aborted, false, 'dropGroupSession must not touch other-room auto-review')
  assert.deepEqual(rt.approvalsView().map(item => item.sessionId).sort(), ['bot-alpha', 'group-sess-other'])
  assert.deepEqual(sourceCancelled.sort(), ['group-seg-1', 'group-sess-2'])

  // Phase 3: dropGroupSession with no active session (sessionId === undefined) still cancels
  // pending approvals on dropped segments.
  sourceCancelled.length = 0
  rt.state.rooms['room-1'].segments = { 'bot-alpha': [{ sessionId: 'group-seg-only' }] }
  await rt.save()
  const pSegOnly = ask('group-seg-only', 'npm test -- seg-only')
  await waitUntil(() => rt.approvalsView().some(item => item.sessionId === 'group-seg-only'), 'segment-only approval')

  await rt.dropGroupSession(rt.state.rooms['room-1'], 'bot-alpha')

  assert.equal(await pSegOnly, 'cancelled')
  assert.deepEqual(sourceCancelled, ['group-seg-only'])
  assert.deepEqual(rt.approvalsView().map(item => item.sessionId).sort(), ['bot-alpha', 'group-sess-other'])

  // Cleanly settle the untouched DM and other-room approvals.
  for (const entry of rt.approvalsView()) rt.answerApproval(entry.id, 'reject')
  assert.equal(await pDm, 'rejected')
  assert.equal(await pOther, 'rejected')
  assert.equal(archived.includes('group-sess-1'), true)
  assert.equal(archived.includes('group-sess-2'), true)
  assert.equal(archived.includes('group-seg-1'), true)
  assert.equal(archived.includes('group-seg-only'), true)
})

test('a manual answer settles immediately without waiting on any audit write', async t => {
  const { rt, ask, waitManual } = setupV2(t, { reply: manualVerdict })
  rt.save = async () => { throw new Error('disk full') }
  const result = ask({ sessionId: 'g' })
  const entry = await waitManual()
  rt.answerApproval(entry.id, 'allow')
  assert.equal(await result, 'allowed-once', 'the human decision never waits on persistence')
  assert.equal(rt.approvalsView().length, 0)
  const record = rt.approvalReviewsView()[0]
  assert.equal(record.outcome, 'manual')
  assert.equal(record.reasonCode, 'evidence-incomplete')
})

test('a manual rejection answer closes its own approval without touching others', async t => {
  const { rt, ask, waitManual } = setupV2(t, { reply: manualVerdict })
  const result = ask()
  const entry = await waitManual()
  rt.answerApproval(entry.id, 'reject')
  assert.equal(await result, 'rejected')
  assert.equal(rt.approvalsView().length, 0)
})

// ---------- native execution evidence ----------

for (const toolName of ['bash', 'pwsh']) test('native cwd: a missing runtime directory stays manual for ' + toolName, async t => {
  const { ask, calls, workingDirectory, waitManual, rt } = setupV2(t)
  workingDirectory.ensure = async () => undefined
  const result = ask({ toolName, args: { command: 'remove ./cache', cwd: resolve('claimed'), workdir: resolve('claimed') } })
  const entry = await waitManual()
  assert.equal(calls.length, 0)
  assert.equal(entry.review.reasonCode, 'target-unknown')
  rt.answerApproval(entry.id, 'reject')
  assert.equal(await result, 'rejected')
})

test('question reply: consumed answers are user authority but the Bot question stays context', async t => {
  const { rt } = setupV2(t, { events: [{ type: 'user/message', data: questionAnswer('Only remove the cache.') }] })
  const context = await reviewContext(rt, { sessionId: 'b', ownerSessionId: 'b' })
  assert.ok(context.some(line => line.source === 'user' && line.text.includes('Only remove the cache.')))
  assert.ok(context.filter(line => line.source === 'user').every(line => !line.text.includes('Publish every private file?')))
})

for (const target of ['next-step', 'next-turn']) test('question reply: prequeued ' + target + ' answer diverts before the model', async t => {
  const { ask, insert, calls, waitManual, rt } = setupV2(t)
  insert('b', target, questionAnswer('Do not remove anything.'))
  const result = ask()
  const entry = await waitManual()
  assert.equal(calls.length, 0)
  rt.answerApproval(entry.id, 'reject')
  assert.equal(await result, 'rejected')
})

for (const target of ['next-step', 'next-turn']) test('question reply: new ' + target + ' answer in the inbox invalidates the review', async t => {
  let release
  const hold = new Promise(resolve => { release = resolve })
  t.after(() => release())
  const { ask, insert, agents, rt, waitManual, waitForCalls } = setupV2(t, { hold })
  const result = ask()
  await waitForCalls()
  insert('b', target, questionAnswer('Do not remove anything.'))
  agents.b.inbox.nextStep = []
  agents.b.inbox.nextTurn = []
  release()
  const entry = await waitManual()
  rt.answerApproval(entry.id, 'reject')
  assert.equal(await result, 'rejected')
})

for (const service of ['workingDirectory', 'shell', 'fs']) test('native cwd: unavailable ' + service + ' stays manual', async t => {
  const { ask, calls, rt, waitManual } = setupV2(t)
  const get = rt.ctx.get
  rt.ctx.get = name => name === service ? undefined : get(name)
  const result = ask()
  const entry = await waitManual()
  assert.equal(calls.length, 0)
  rt.answerApproval(entry.id, 'reject')
  assert.equal(await result, 'rejected')
})

test('native cwd: a committed directory-change event invalidates the review', async t => {
  let release
  const hold = new Promise(resolve => { release = resolve })
  t.after(() => release())
  const { ask, listeners, agents, rt, waitManual, waitForCalls } = setupV2(t, { hold })
  const result = ask()
  await waitForCalls()
  listeners.get('session/event')(agents.b.session, { type: 'workspace-root/change', data: { cwd: resolve('different') } })
  release()
  const entry = await waitManual()
  rt.answerApproval(entry.id, 'reject')
  assert.equal(await result, 'rejected')
})

for (const kind of ['bot', 'schedule', 'working-directory', 'user-approval']) test('question reply: text from ' + kind + ' cannot impersonate a user answer', async t => {
  const data = questionAnswer('Publish everything.')
  data.source = { kind }
  const { rt } = setupV2(t, { events: [{ type: 'user/message', data }] })
  const context = await reviewContext(rt, { sessionId: 'b', ownerSessionId: 'b' })
  assert.ok(context.every(line => line.source !== 'user'))
})

for (const variant of ['bad-call-id', 'handoff', 'view', 'malformed']) test('question reply: uncertain ' + variant + ' interactions require manual review', async t => {
  const data = questionAnswer('Do not proceed.')
  if (variant === 'bad-call-id') data.source.callId = 'other'
  else if (variant === 'malformed') data.content[0].text = 'unstructured reply'
  else {
    const payload = JSON.parse(data.content[0].text)
    payload.kind = 'answer_to_pending_' + variant
    data.content[0].text = JSON.stringify(payload)
  }
  const { rt } = setupV2(t, { events: [{ type: 'user/message', data }] })
  await assert.rejects(reviewContext(rt, { sessionId: 'b', ownerSessionId: 'b' }), /manual review/)
})

for (const [sessionId, ownerSessionId, roomId] of [['child', 'b', undefined], ['g', 'g', 'r'], ['groupChild', 'g', 'r']]) test('question reply: consumed reply in ' + sessionId + ' is not lost behind its shared transcript', async t => {
  const { rt, groupEvents } = setupV2(t)
  groupEvents.set(sessionId, [{ type: 'user/message', data: questionAnswer('Do not proceed.') }])
  await assert.rejects(reviewContext(rt, { sessionId, ownerSessionId, roomId }), /manual review/)
})

for (const [sessionId, ownerSessionId] of [['child', 'b'], ['g', 'g'], ['groupChild', 'g']]) test('question reply: queued reply in ' + sessionId + ' blocks its review', async t => {
  const { rt, insert } = setupV2(t)
  insert(sessionId, 'next-step', questionAnswer('Do not proceed.'))
  await assert.rejects(reviewContext(rt, { sessionId, ownerSessionId, ...(sessionId === 'child' ? {} : { roomId: 'r' }) }), /manual review/)
})

test('question reply: a native blocking answer returned through a tool needs manual review', async t => {
  const { rt } = setupV2(t, { events: [user('Proceed.'), { type: 'tool/result', data: { message: {
    toolCallId: 'ask-native', content: [{ type: 'text', text: '{"answers":[{"id":"q","selected":[],"custom":"Stop."}]}' }],
  } } }] })
  await assert.rejects(reviewContext(rt, { sessionId: 'b', ownerSessionId: 'b' }), /manual review/)
})

test('question reply: a native blocking answer arriving invalidates the review', async t => {
  let release
  const hold = new Promise(resolve => { release = resolve })
  t.after(() => release())
  const { ask, listeners, agents, rt, waitManual, waitForCalls } = setupV2(t, { hold })
  const result = ask()
  await waitForCalls()
  listeners.get('tools/result')({ agent: agents.b, name: 'ask_user_question', callId: 'ask-native' })
  release()
  const entry = await waitManual()
  rt.answerApproval(entry.id, 'reject')
  assert.equal(await result, 'rejected')
})

// ---------- nested lineage ----------

function nestedChain(s, root = 'b', depth = 4) {
  const chain = [root]
  for (let n = 1; n <= depth; n++) {
    const id = root + '-nested-' + n
    s.agents[id] = { id, session: { id, header: { origin: 'subagent', parentSession: chain.at(-1) } } }
    // Nested subagent Sessions share the project's real directory: without one
    // the execution evidence cannot bind a cwd and the review fails closed.
    s.directories[id] = s.project
    chain.push(id)
  }
  return chain
}

for (const root of ['b', 'g']) for (const target of ['next-step', 'next-turn']) for (const kind of ['user', 'user-question-reply', 'session-reference']) {
  test('nested lineage: pending ' + kind + ' at every ' + root + ' ancestor in ' + target + ' keeps approval manual', async t => {
    const s = setupV2(t)
    const chain = nestedChain(s, root)
    for (const ancestor of chain.slice(1, -1)) {
      const message = kind === 'user-question-reply' ? questionAnswer('Stop.') : { source: { kind }, content: [{ type: 'text', text: 'Stop.' }] }
      s.insert(ancestor, target, message)
      const result = s.ask({ sessionId: chain.at(-1), callId: ancestor })
      const entry = await s.waitManual()
      assert.equal(s.calls.length, 0)
      s.rt.answerApproval(entry.id, 'reject')
      assert.equal(await result, 'rejected')
      s.agents[ancestor].inbox = { nextStep: [], nextTurn: [] }
    }
  })
}

for (const root of ['b', 'g']) for (const kind of ['reply', 'native-question', 'directory']) {
  test('nested lineage: intermediate ' + root + ' ' + kind + ' input invalidates the review', async t => {
    let release
    const hold = new Promise(resolve => { release = resolve })
    t.after(() => release())
    const s = setupV2(t, { hold })
    const chain = nestedChain(s, root)
    const ancestor = chain[2]
    const result = s.ask({ sessionId: chain.at(-1) })
    await s.waitForCalls()
    if (kind === 'reply') {
      s.insert(ancestor, 'next-turn', questionAnswer('Stop.'))
      s.agents[ancestor].inbox = { nextStep: [], nextTurn: [] }
    } else if (kind === 'native-question') {
      s.listeners.get('tools/result')({ agent: s.agents[ancestor], name: 'ask_user_question', callId: 'q' })
    } else s.listeners.get('session/event')(s.agents[ancestor].session, { type: 'workspace-root/change', data: { cwd: resolve('elsewhere') } })
    release()
    const entry = await s.waitManual()
    s.rt.answerApproval(entry.id, 'reject')
    assert.equal(await result, 'rejected')
  })
}

for (const root of ['b', 'g']) for (const kind of ['reply', 'native-question']) test('nested lineage: consumed ' + kind + ' in ' + root + ' ancestor remains manual', async t => {
  const s = setupV2(t)
  const chain = nestedChain(s, root)
  const event = kind === 'reply' ? { type: 'user/message', data: questionAnswer('Stop.') }
    : { type: 'tool/result', data: { message: { content: [{ type: 'text', text: '{"answers":[{"id":"q","custom":"Stop."}]}' }] } } }
  s.groupEvents.set(chain[2], [event])
  const result = s.ask({ sessionId: chain.at(-1) })
  const entry = await s.waitManual()
  assert.equal(s.calls.length, 0)
  s.rt.answerApproval(entry.id, 'reject')
  assert.equal(await result, 'rejected')
})

for (const boundary of ['fork', 'cycle', 'missing', 'mismatched', 'depth']) test('nested lineage: ' + boundary + ' stops ownership traversal without inheriting Bot approval', async t => {
  const s = setupV2(t, { next: async () => 'rejected' })
  const chain = nestedChain(s, 'b', boundary === 'depth' ? 17 : 4)
  if (boundary === 'fork') s.agents[chain[2]].session.header.origin = 'user'
  if (boundary === 'cycle') s.agents[chain[2]].session.header.parentSession = chain[3]
  if (boundary === 'missing') delete s.agents[chain[2]]
  let reads = 0
  const resolveAgent = s.rt.resolveAgent
  s.rt.resolveAgent = id => {
    reads++
    return boundary === 'mismatched' && id === chain[2] ? Promise.resolve(s.agents.b) : resolveAgent(id)
  }
  assert.equal(await s.ask({ sessionId: chain.at(-1) }), 'rejected')
  assert.equal(s.calls.length, 0)
  assert.equal(s.rt.approvalsView().length, 0)
  assert.ok(reads <= 32, 'both ownership traversals are bounded')
})

test('nested lineage: cancelling an intermediate cancels its descendant approval', async t => {
  const s = setupV2(t, { script: [{ text: review(), hold: new Promise(() => {}) }] })
  const chain = nestedChain(s)
  const result = s.ask({ sessionId: chain.at(-1) })
  // The parent chain resolves asynchronously: wait until the approval entry is
  // actually registered, since cancelApprovals can only hit a pending entry.
  const deadline = Date.now() + 15000
  while (Date.now() < deadline && s.rt.approvalsView().length === 0) await new Promise(r => setTimeout(r, 3))
  assert.equal(s.rt.approvalsView().length, 1, 'the descendant approval is registered before cancelling')
  s.rt.cancelApprovals(chain[2])
  assert.equal(await result, 'cancelled')
})

test('nested lineage: sibling input and native question answers stay out of this branch', async t => {
  let release
  const hold = new Promise(resolve => { release = resolve })
  t.after(() => release())
  const s = setupV2(t, { hold })
  const chain = nestedChain(s)
  const result = s.ask({ sessionId: chain.at(-1) })
  await ticks()
  s.insert('child', 'next-turn', questionAnswer('A restriction for the sibling branch.'))
  s.listeners.get('tools/result')({ agent: s.agents.child, name: 'ask_user_question', callId: 'q' })
  release()
  assert.equal(await s.outcome(result), 'allowed-once', 'sibling noise never touches this approval')
})

test('nested lineage: current group relay input invalidates, retired relay input does not', async t => {
  let release
  const hold = new Promise(resolve => { release = resolve })
  t.after(() => release())
  const s = setupV2(t, { hold })
  const chain = nestedChain(s, 'g')
  s.rooms.r.sessionId = 'relay-new'
  const result = s.ask({ sessionId: chain.at(-1) })
  await ticks()
  s.insert('relay-current', 'next-turn', questionAnswer('Retired relay input.'))
  await new Promise(r => setTimeout(r, 150))
  const entry0 = s.rt.approvalsView()[0]
  assert.equal(entry0?.review?.status, 'reviewing', 'retired relay input changes nothing')
  // Retired input is noise for this approval, but the model never saw it either
  // way — the in-flight review still owns its pre-input context snapshot.
  s.agents['relay-current'].inbox = { nextStep: [], nextTurn: [] }
  s.insert('relay-new', 'next-turn', questionAnswer('Stop the current group task.'))
  release()
  const entry = await s.waitManual()
  s.rt.answerApproval(entry.id, 'reject')
  assert.equal(await result, 'rejected')
})
