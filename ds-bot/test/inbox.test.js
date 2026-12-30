import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { openHost, team } from './inbox-team.js'

test('the roster maps current group member sessions independently of credential blocks', async (t) => {
  const state = team()
  state.rooms.desk.segments = { writer: [{ sessionId: 'desk-writer-old' }] }
  state.rooms.desk.sessions.former = 'desk-former'
  const { call, ctx, rt } = openHost(t, state)
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  const roster = await call('state')
  assert.equal(roster.ok, true)
  const desk = roster.value.rooms.find(room => room.id === 'desk')
  assert.equal(desk.memberSessions?.writer, 'desk-writer')
  assert.equal(desk.memberSessions?.former, undefined)
  assert.ok(!Object.values(desk.memberSessions).includes('desk-writer-old'))

  rt.retireGroupSession(rt.roomOf('desk'), 'writer')
  await rt.save()
  const next = await call('state')
  assert.equal(next.value.rooms.find(room => room.id === 'desk').memberSessions?.writer, undefined)
})

test('concurrent group Retries share the cold Session window and release it after delivery', { timeout: 3000 }, async (t) => {
  const state = team()
  const target = { roomId: 'desk', sessionId: 'desk-writer' }
  state.bots.writer.blocked = { code: 'LOCAL_AGENT_ERROR', at: 50, ...target }
  const { ctx, rt } = openHost(t, state)
  await rt.load()
  const bot = rt.botOf('writer')
  const resolving = Promise.withResolvers()
  const cold = Promise.withResolvers()
  const flushing = Promise.withResolvers()
  const flushed = Promise.withResolvers()
  const delivered = []
  rt.ensureCapabilities = async () => {}
  rt.resolveAgent = async id => {
    assert.equal(id, target.sessionId)
    resolving.resolve()
    await cold.promise
    return { session: { id }, followup: message => delivered.push(message.source) }
  }
  ctx.sessions = { flush: async () => {
    // DSH can claim the input and the turn can fail again before delivery finishes flushing.
    rt.forgetDelivery(delivered.at(-1).exchangeId)
    flushing.resolve()
    await flushed.promise
  } }

  const first = rt.resumeBot(bot, target)
  await resolving.promise
  const second = rt.resumeBot(bot, target)
  cold.resolve()
  await flushing.promise
  flushed.resolve()
  await Promise.all([first, second])
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].role, 'room')

  const resolveAgent = rt.resolveAgent
  rt.resolveAgent = async () => { throw new Error('Session temporarily unavailable') }
  await assert.rejects(rt.resumeBot(bot, target), /Session temporarily unavailable/)
  rt.resolveAgent = resolveAgent
  await rt.resumeBot(bot, target)
  assert.equal(delivered.length, 2, 'a later retry can proceed after a failed dispatch')
})

test('cold load removes and persists stale group blocks before emitting the roster', async (t) => {
  const state = team()
  const failure = { code: 'QUOTA', at: 50 }
  const valid = { ...failure, roomId: 'desk', sessionId: 'desk-writer' }
  state.bots.writer.blocked = valid
  state.bots.chief.blocked = { ...failure, roomId: 'desk' }
  state.rooms.desk.sessions.chief = 'desk-chief'
  for (const [id, roomId, sessionId] of [
    ['gone', 'deleted-room', 'old-gone'], ['former', 'desk', 'desk-former'], ['stale', 'desk', 'desk-stale-old'],
  ]) {
    state.bots[id] = { ...state.bots.writer, id, sessionId: id, name: id, blocked: { ...failure, roomId, sessionId } }
  }
  state.rooms.desk.members.push('stale')
  state.rooms.desk.sessions.former = 'desk-former'
  state.rooms.desk.sessions.stale = 'desk-stale-current'
  const { rt, call } = openHost(t, state)
  await rt.load()
  const roster = await call('state')
  assert.equal(roster.ok, true, JSON.stringify(roster.error))
  const persisted = JSON.parse(readFileSync(rt.statePath, 'utf8')).bots
  const projected = Object.fromEntries(roster.value.bots.map(bot => [bot.id, bot]))
  for (const bots of [rt.state.bots, persisted, projected]) {
    assert.deepEqual(['gone', 'former', 'stale'].map(id => bots[id].blocked), [undefined, undefined, undefined])
    assert.deepEqual(bots.writer.blocked, valid)
    assert.deepEqual(bots.coder.blocked, state.bots.coder.blocked)
    assert.deepEqual(bots.chief.blocked, { ...failure, roomId: 'desk', sessionId: 'desk-chief' })
  }
  const blockedItems = rt.inboxView().items.filter(item => item.kind === 'blocked')
  assert.deepEqual(blockedItems.map(item => item.botId).sort(), ['chief', 'coder', 'writer'])
})

test('retiring a group member Session clears its block before the replacement runs', async (t) => {
  const state = team()
  const failure = { code: 'QUOTA', at: 50 }
  const oldBlock = { ...failure, roomId: 'desk', sessionId: 'desk-writer' }
  state.bots.writer.blocked = oldBlock
  state.rooms.side = {
    id: 'side', name: 'Side', named: true, members: ['writer', 'chief'], admin: 'chief', mode: 'everyone', sessions: { writer: 'side-writer' },
  }
  const { rt, ctx, call } = openHost(t, state)
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  await rt.load()
  const bot = rt.botOf('writer')
  const room = rt.roomOf('desk')
  const inboxBlock = () => rt.inboxView().items.find(item => item.id === 'blocked:writer')
  const rosterBlock = async () => {
    const response = await call('state')
    assert.equal(response.ok, true, JSON.stringify(response.error))
    return response.value.bots.find(item => item.id === bot.id).blocked
  }
  assert.equal(inboxBlock()?.sessionId, oldBlock.sessionId)
  assert.deepEqual(await rosterBlock(), oldBlock)
  rt.retireGroupSession(room, bot.id)
  await rt.save()
  assert.equal(inboxBlock(), undefined)
  assert.equal(await rosterBlock(), undefined)
  assert.equal(JSON.parse(readFileSync(rt.statePath, 'utf8')).bots.writer.blocked, undefined)

  const bind = sessionId => {
    room.sessions[bot.id] = sessionId
    rt.groupOwners.set(sessionId, { roomId: room.id, botId: bot.id })
  }
  bind('desk-writer-2')
  rt.lateRoomReply = async () => {}
  const session = { id: 'desk-writer-2' }
  for (const listener of ctx.listeners.get('session/event')) listener(session, { type: 'turn/start', data: { turn: 1 } })
  for (const listener of ctx.listeners.get('session/event')) listener(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  assert.equal(await rosterBlock(), undefined)

  for (const blocked of [{ ...failure, roomId: 'side', sessionId: 'side-writer' }, { ...failure, sessionId: 'writer' }]) {
    bind('desk-writer-next')
    bot.blocked = blocked
    rt.retireGroupSession(room, bot.id)
    assert.deepEqual(await rosterBlock(), blocked)
  }
})

test('a blocking group failure stays in its member session through Inbox Retry and recovery', async (t) => {
  const { ctx, rt, call } = openHost(t)
  await rt.load()
  rt.lateRoomFailure = async () => {}
  rt.lateRoomReply = async () => {}
  const bot = rt.botOf('writer')
  let turnNumber = 0
  const turn = (id, reason) => {
    const session = { id, requestHeader: () => ({ config: { provider: 'deepseek' } }) }
    const number = ++turnNumber
    for (const listener of ctx.listeners.get('session/event')) listener(session, { type: 'turn/start', data: { turn: number } })
    for (const listener of ctx.listeners.get('session/event')) listener(session, { type: 'turn/end', data: { turn: number, reason } })
  }
  turn('desk-writer', { kind: 'error', error: { code: 'LOCAL_AGENT_ERROR', message: 'Agent exited unexpectedly' } })
  assert.equal(bot.blocked?.code, 'LOCAL_AGENT_ERROR')
  assert.deepEqual([bot.blocked.roomId, bot.blocked.sessionId], ['desk', 'desk-writer'])
  const item = rt.inboxView().items.find(entry => entry.id === 'blocked:writer')
  assert.deepEqual([item.roomId, item.sessionId], ['desk', 'desk-writer'])
  turn('writer', { kind: 'completed' })
  assert.equal(bot.blocked.roomId, 'desk', 'a DM completion must not clear a group block')

  const deliveries = []
  let checkEnqueueAfterRemoval = false
  rt.deliver = async target => {
    if (checkEnqueueAfterRemoval) rt.deletingRooms.add('desk')
    if (target.shouldEnqueue?.() !== false) deliveries.push(target)
  }
  rt.releaseKickoff = async () => assert.fail('group retry must not release a DM greeting')
  assert.equal((await call('resume', { botId: item.botId, roomId: item.roomId, sessionId: item.sessionId })).ok, true)
  assert.deepEqual(deliveries.map(({ toId, roomId, sessionId, role }) => [toId, roomId, sessionId, role]), [['writer', 'desk', 'desk-writer', 'room']])
  checkEnqueueAfterRemoval = true
  await call('resume', { botId: item.botId, roomId: item.roomId, sessionId: item.sessionId })
  assert.equal(deliveries.length, 1, 'deletion started while resolving the target must prevent enqueue')
  rt.deletingRooms.delete('desk')
  turn('desk-writer', { kind: 'completed' })
  assert.equal(bot.blocked, undefined)
  assert.ok(!rt.inboxView().items.some(entry => entry.id === 'blocked:writer'))
})

test('removing a member or deleting its group clears only that group block', async (t) => {
  for (const action of ['update-room', 'delete-room']) {
    const state = team()
    state.rooms.desk.members.push('coder')
    state.bots.writer.blocked = { code: 'QUOTA', at: 50, roomId: 'desk', sessionId: 'desk-writer' }
    const { ctx, rt, call } = openHost(t, state)
    ctx.workspaceRegistry = { archiveSession: async () => {} }
    await rt.load()
    assert.ok(rt.inboxView().items.some(entry => entry.id === 'blocked:writer'))
    const result = await call(action, { id: 'desk', ...(action === 'update-room' ? { remove: ['writer'] } : {}) })
    assert.equal(result.ok, true, JSON.stringify(result.error))
    assert.equal(rt.botOf('writer').blocked, undefined)
    assert.equal(rt.botOf('coder').blocked.code, 'RATE_LIMIT')
    assert.ok(!rt.inboxView().items.some(entry => entry.id === 'blocked:writer'))
    rt.deliver = async () => assert.fail('stale group retry must not dispatch')
    await call('resume', { botId: 'writer', roomId: 'desk', sessionId: 'desk-writer' })
  }
})

test('provider repair keeps clearing group and legacy DM blocks and releasing held greetings', async (t) => {
  const state = team()
  const block = { code: 'MISSING_CREDENTIAL', provider: 'deepseek', at: 50 }
  state.bots.writer.blocked = { ...block, roomId: 'desk', sessionId: 'desk-writer' }
  state.bots.coder.blocked = block
  const { rt } = openHost(t, state)
  await rt.load()
  assert.deepEqual(rt.botOf('writer').blocked, state.bots.writer.blocked)
  assert.equal(rt.inboxView().items.find(item => item.id === 'blocked:coder').sessionId, 'coder-p2')
  const greetings = []
  rt.releaseKickoff = async bot => { greetings.push(bot.id); return false }
  rt.unblockBots({ keyed: new Set(['deepseek']) })
  assert.deepEqual(greetings.sort(), ['coder', 'writer'])
  assert.equal(rt.botOf('writer').blocked, undefined)
  assert.equal(rt.botOf('coder').blocked, undefined)
  const delivered = []
  rt.deliver = async ({ toId, role }) => { delivered.push([toId, role]) }
  await rt.resumeBot(rt.botOf('coder'))
  assert.deepEqual(delivered, [['coder', 'continue']])
  await rt.save()
})

test('the inbox lists what waits on the user, by group, the longest wait first', async (t) => {
  const { rt, call } = openHost(t)
  await rt.load()
  const inbox = rt.inboxView()
  assert.deepEqual(inbox.items.map(item => item.id), [
    'connector:con-1', 'secret:sec-1', 'question:q-own', 'question:q-group', 'goal:goal-1', 'mail:mail-1',
    'room-paused:desk', 'blocked:coder',
  ])
  assert.deepEqual(inbox.counts, { decide: 6, fix: 2, suggest: 0 })
  assert.equal(inbox.count, 8)
  const byId = Object.fromEntries(inbox.items.map(item => [item.id, item]))
  // A card asked in a group belongs to that group and the member who asked it.
  assert.deepEqual(
    { botId: byId['question:q-group'].botId, roomId: byId['question:q-group'].roomId, sessionId: byId['question:q-group'].sessionId },
    { botId: 'writer', roomId: 'desk', sessionId: 'desk-writer' },
  )
  assert.equal(byId['question:q-own'].roomId, undefined)
  // A card left in an earlier part of a chat is not shown there, so not listed (q-old).
  assert.equal(byId['question:q-own'].taskId, undefined)
  assert.equal(byId['question:q-own'].text, 'Top or bottom?')
  assert.equal(byId['secret:sec-1'].need, 'fill')
  assert.equal(byId['secret:sec-1'].text, 'XHS_COOKIE')
  assert.equal(byId['mail:mail-1'].to, 'team@example.com')
  assert.equal(byId['goal:goal-1'].text, 'Ship the release')
  assert.equal(byId['goal:goal-1'].botId, 'chief')
  assert.deepEqual([byId['room-paused:desk'].roomId, byId['room-paused:desk'].limit], ['desk', 40])
  // Paused / needs_verification works are no longer surfaced as inbox pause cards.
  assert.equal(byId['paused:work-1'], undefined)
  assert.deepEqual([byId['blocked:coder'].text, byId['blocked:coder'].status], ['RATE_LIMIT', 429])
  // Every window reads the same list with the live state.
  const state = await call('state', {})
  assert.equal(state.ok, true, JSON.stringify(state.error))
  assert.deepEqual(state.value.inbox.items.map(item => item.id), inbox.items.map(item => item.id))
})

test('a card asked in a background task names the task', async (t) => {
  const state = team()
  // A task a restart left running is settled at start (bot-tasks.js); once it is,
  // the start is over and a task added now stays.
  state.bots.coder.tasks = [{ id: 'task-0', sessionId: 'coder-old-task', title: 'Left over', status: 'running' }]
  const { rt } = openHost(t, state)
  await rt.load()
  for (let tries = 0; rt.state.bots.coder.tasks.some(task => task.id === 'task-0' && task.status === 'running'); tries += 1) {
    assert.ok(tries < 200, 'the left-over task is settled at start')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  rt.state.bots.coder.tasks.push({ id: 'task-1', sessionId: 'coder-task', title: 'Nightly check', status: 'running' })
  rt.state.questions['coder-task'] = { id: 'q-task', question: 'Skip the flaky test?', options: [{ label: 'Yes' }, { label: 'No' }], multiSelect: false, askedAt: 38 }
  await rt.save()
  const item = rt.inboxView().items.find(entry => entry.id === 'question:q-task')
  assert.ok(item, 'the task\'s question is listed')
  assert.deepEqual([item.botId, item.taskId, item.roomId, item.sessionId], ['coder', 'task-1', undefined, 'coder-task'])
})

test('a settled item leaves the inbox; a new one is announced once, and not the ones there at start', async (t) => {
  const { rt } = openHost(t)
  await rt.load()
  const added = []
  rt.onInboxAdded(item => added.push(item.id))
  await rt.save()
  assert.deepEqual(added, [], 'what waited before is not news')

  rt.state.secretRequests.writer.find(request => request.id === 'sec-1').status = 'allowed'
  delete rt.state.bots.coder.blocked
  await rt.save()
  const ids = rt.inboxView().items.map(item => item.id)
  assert.equal(ids.includes('secret:sec-1'), false)
  assert.equal(ids.includes('blocked:coder'), false)

  rt.state.connectorRequests.chief.push({ id: 'con-2', sessionId: 'chief', connectorId: 'github', name: 'GitHub', purpose: '', status: 'pending', askedAt: 80 })
  await rt.save()
  await rt.save()
  assert.deepEqual(added, ['connector:con-2'])
})

test('an approval waits in the inbox until it is answered; a DSH Agent one is not a Bot\'s', async (t) => {
  const { ctx, rt } = openHost(t)
  await rt.load()
  const added = []
  rt.onInboxAdded(item => added.push(item))
  // approvals.js asks the user; it registers ahead of extra-folders.js (MODULES order).
  const request = ctx.listeners.get('approval/request')[0]
  void request({ agent: { id: 'writer', session: { id: 'writer' } }, toolName: 'bash', reason: 'Requires approval', callId: 'call-1', signal: new AbortController().signal }, () => new Promise(() => {}))
  await new Promise(resolve => setImmediate(resolve))
  const approval = rt.inboxView().items.find(item => item.kind === 'approval')
  assert.ok(approval, 'the approval is listed')
  assert.deepEqual([approval.group, approval.botId, approval.tool], ['decide', 'writer', 'bash'])
  assert.deepEqual(added.map(item => item.kind), ['approval'])
  rt.answerApproval(approval.ref, 'reject')
  assert.equal(rt.inboxView().items.some(item => item.kind === 'approval'), false)
})

test('a learning proposal is a suggestion, and a source can add its own items', async (t) => {
  const { rt } = openHost(t)
  await rt.load()
  const real = rt.learningView
  rt.learningView = () => ({ writer: [{ id: 'p-1', kind: 'skill', botId: 'writer', name: 'release-notes', at: 90 }] })
  t.after(() => { rt.learningView = real })
  const off = rt.addInboxSource(() => [
    { kind: 'stalled', ref: 'turn-7', group: 'fix', botId: 'writer', taskId: 'bg-9', at: 1, text: 'No progress for 20 minutes' },
    { kind: 'stalled', ref: 'turn-8', botId: 'gone' },
    { kind: '', ref: 'nothing' },
  ])
  const items = rt.inboxView().items
  const learning = items.find(item => item.kind === 'learning')
  assert.deepEqual([learning.group, learning.text, learning.proposal], ['suggest', 'skills/release-notes/SKILL.md', 'skill'])
  assert.equal(items.at(-1).id, 'learning:p-1')
  const stalled = items.filter(item => item.kind === 'stalled')
  assert.deepEqual(stalled.map(item => [item.id, item.group, item.text, item.taskId]), [['stalled:turn-7', 'fix', 'No progress for 20 minutes', 'bg-9']])
  off()
  assert.equal(rt.inboxView().items.some(item => item.kind === 'stalled'), false)
})

test('the phone hears of a new inbox item, a group card under its group', async (t) => {
  const { rt, call } = openHost(t)
  await rt.load()
  const before = (await call('notices', { boot: 'other' })).value.notices.length
  rt.state.questions['desk-writer'] = undefined
  delete rt.state.questions['desk-writer']
  await rt.save()
  rt.state.questions['desk-writer'] = { id: 'q-new', question: 'Merge now?', options: [{ label: 'Yes' }], multiSelect: false, askedAt: 100 }
  rt.state.mailRequests.chief.push({ id: 'mail-2', sessionId: 'chief', to: 'x@example.com', subject: 'Invoice', status: 'pending', askedAt: 101 })
  await rt.save()
  const notices = (await call('notices', { boot: 'other' })).value.notices.slice(before)
  assert.deepEqual(notices.map(notice => [notice.kind, notice.botId, notice.roomId ?? null, notice.text]), [
    ['question', 'writer', 'desk', 'Merge now?'],
    ['mail', 'chief', null, 'Invoice'],
  ])
})

test('browser handoff carries a real timestamp preserved across takeover and signals inbox changes', async (t) => {
  const previous = process.env.DS_BOT_APP
  process.env.DS_BOT_APP = '1'
  t.after(() => { if (previous === undefined) delete process.env.DS_BOT_APP; else process.env.DS_BOT_APP = previous })
  const { rt, call } = openHost(t, team(), { services: { profileContext: { name: 'ds-bot' } } })
  await rt.load()
  let changes = 0
  const off = rt.onInboxChanged(() => { changes += 1 })
  t.after(off)
  const before = Date.now()
  rt.browserChannel.setHold('writer', { by: 'bot', reason: 'login', note: 'Sign in', callId: 'call-bh-1', sessionId: 'writer' })
  const item = rt.inboxView().items.find(entry => entry.id === 'handoff:call-bh-1')
  assert.ok(item, 'browser handoff is listed')
  assert.ok(item.at >= before, 'browser handoff records a positive timestamp')
  assert.ok(changes >= 1, 'adding a browser handoff triggers onInboxChanged')

  const originalAt = item.at
  const takeover = await call('browser-takeover', { botId: 'writer' })
  assert.equal(takeover.ok, true)
  const afterTakeover = rt.inboxView().items.find(entry => entry.id === 'handoff:call-bh-1')
  assert.equal(afterTakeover.at, originalAt, 'browser-takeover preserves original handoff timestamp')

  const changesBeforeClear = changes
  rt.browserChannel.setHold('writer', null)
  assert.equal(rt.inboxView().items.some(entry => entry.id === 'handoff:call-bh-1'), false)
  assert.ok(changes > changesBeforeClear, 'clearing a browser handoff triggers onInboxChanged')
})

test('archived-part and id-less secret, connector, and mail requests are excluded from the inbox', async (t) => {
  const state = team()
  state.secretRequests.coder = [
    { id: 'sec-archived', sessionId: 'coder', name: 'OLD_KEY', kind: 'fill', status: 'pending', askedAt: 10 },
    { sessionId: 'coder-p2', name: 'NO_ID', kind: 'fill', status: 'pending', askedAt: 11 },
  ]
  state.connectorRequests.coder = [
    { id: 'con-archived', sessionId: 'coder', connectorId: 'slack', name: 'Slack', status: 'pending', askedAt: 12 },
    { id: '', sessionId: 'coder-p2', connectorId: 'jira', name: 'Jira', status: 'pending', askedAt: 13 },
  ]
  state.mailRequests.coder = [
    { id: 'mail-archived', sessionId: 'coder', subject: 'Old mail', to: 'a@example.com', status: 'pending', askedAt: 14 },
  ]
  const { rt } = openHost(t, state)
  await rt.load()
  const ids = rt.inboxView().items.map(item => item.id)
  for (const dropped of ['secret:sec-archived', 'secret:undefined', 'connector:con-archived', 'connector:', 'mail:mail-archived']) {
    assert.equal(ids.includes(dropped), false, `${dropped} should be excluded`)
  }
})

test('computer handoff stays in the inbox after Take over until settled, while a plain user takeover does not enter', async (t) => {
  const { rt } = openHost(t)
  await rt.load()
  const realComputerLive = rt.computerLive
  let holds = {
    writer: { id: 'ch-1', by: 'bot', fromBot: true, surface: 'computer', reason: 'login', note: 'Sign in', at: 1234 },
    chief: { id: 'ch-user', by: 'user', surface: 'computer', reason: 'takeover', note: 'User started', at: 1235 },
  }
  rt.computerLive = () => ({ asks: {}, holds })
  t.after(() => { rt.computerLive = realComputerLive })

  let changes = 0
  const off = rt.onInboxChanged(() => { changes += 1 })
  t.after(off)

  // Bot-initiated computer handoff is listed; plain user takeover is not.
  assert.equal(rt.inboxView().items.some(item => item.id === 'handoff:ch-1'), true)
  assert.equal(rt.inboxView().items.some(item => item.id === 'handoff:ch-user'), false)

  // After user clicks Take over, `by` becomes 'user' while `fromBot: true` keeps it in the inbox.
  holds = {
    writer: { id: 'ch-1', by: 'user', fromBot: true, surface: 'computer', reason: 'login', note: 'Sign in', at: 1234 },
  }
  rt.inboxChanged()
  const stillThere = rt.inboxView().items.find(item => item.id === 'handoff:ch-1')
  assert.ok(stillThere, 'computer handoff remains listed after Take over until Skip / Done')
  assert.equal(stillThere.at, 1234)

  // Settling the hold removes it and fires onInboxChanged.
  holds = {}
  rt.inboxChanged()
  assert.equal(rt.inboxView().items.some(item => item.id === 'handoff:ch-1'), false)
  assert.ok(changes >= 1)

  // Saving state does not fire redundant live pings through onInboxChanged.
  const beforeSave = changes
  rt.state.connectorRequests.chief.push({ id: 'con-save-only', sessionId: 'chief', connectorId: 'linear', name: 'Linear', purpose: '', status: 'pending', askedAt: 200 })
  await rt.save()
  assert.equal(changes, beforeSave)
})

test('dismiss-blocked clears a blocked Bot from inbox, persists across restarts, preserves chat failures, and re-surfaces future failures', async (t) => {
  const { readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { createRuntime } = await import('../index.js')
  const { fakeContext } = await import('./fake-ctx.js')
  const initial = team()
  initial.bots.coder.blocked = { code: 'LOCAL_AGENT_ERROR', provider: 'codex', at: 50 }
  initial.bots.coder.failures = { 'coder-p2': { turn: 2, code: 'LOCAL_AGENT_ERROR', message: 'process exited', provider: 'codex', at: 50 } }
  const { rt, call } = openHost(t, initial)
  await rt.load()
  const home = rt.home

  const added = []
  rt.onInboxAdded(item => added.push(item.id))
  await rt.save()
  assert.deepEqual(added, [])

  // Dismiss the blocked notice with its exact timestamp.
  const dismissed = await call('dismiss-blocked', { botId: 'coder', at: 50 })
  assert.equal(dismissed.ok, true, JSON.stringify(dismissed.error))
  assert.deepEqual(dismissed.value, { dismissed: ['coder'] })
  assert.equal(rt.state.bots.coder.blocked, undefined)
  assert.equal(rt.inboxView().items.some(item => item.id === 'blocked:coder'), false)
  // Chat transcript failure details remain intact so chat FailureCell & Retry still work.
  assert.equal(rt.state.bots.coder.failures['coder-p2'].code, 'LOCAL_AGENT_ERROR')

  // Persisted to state.json across restarts.
  const saved = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(saved.bots.coder.blocked, undefined)

  // A future new failure on the same Bot surfaces and announces again cleanly.
  rt.state.bots.coder.blocked = { code: 'QUOTA', status: 402, provider: 'deepseek', at: 200 }
  await rt.save()
  assert.equal(rt.inboxView().items.some(item => item.id === 'blocked:coder'), true)
  assert.deepEqual(added, ['blocked:coder'])

  // A stale dismiss carrying an older timestamp must not swallow the newer failure.
  const stale = await call('dismiss-blocked', { botId: 'coder', at: 150 })
  assert.equal(stale.ok, true)
  assert.deepEqual(stale.value, { dismissed: [] })
  assert.equal(rt.inboxView().items.some(item => item.id === 'blocked:coder'), true)

  // Matching timestamp dismisses it cleanly.
  const fresh = await call('dismiss-blocked', { botId: 'coder', at: 200 })
  assert.equal(fresh.ok, true)
  assert.deepEqual(fresh.value, { dismissed: ['coder'] })
  assert.equal(rt.inboxView().items.some(item => item.id === 'blocked:coder'), false)

  // Reloading in a fresh runtime against the same home stays dismissed.
  // Dispose ctx2 before returning so openHost's earlier t.after (FIFO) never runs
  // rmSync(home) while rt2 still holds handles/locks in home on Windows.
  const ctx2 = fakeContext()
  const rt2 = createRuntime(ctx2, { home, github: false })
  try {
    await rt2.load()
    assert.equal(rt2.inboxView().items.some(item => item.id === 'blocked:coder'), false)
  } finally {
    await ctx2.dispose()
  }
})

test('dismiss-blocked supports batch dismissal, validates input, and refuses read-only windows', async (t) => {
  const initial = team()
  initial.bots.coder.blocked = { code: 'QUOTA', status: 402, provider: 'deepseek', at: 50 }
  initial.bots.writer.blocked = { code: 'ACCOUNT_QUOTA', provider: 'deepseek-account', at: 80 }
  const { rt, call } = openHost(t, initial)
  await rt.load()

  // Invalid payload rejected.
  const bad = await call('dismiss-blocked', {})
  assert.equal(bad.ok, false)
  assert.equal(bad.error.code, 'bot/invalid')

  // Read-only window cannot dismiss.
  const realReadOnly = rt.readOnly
  rt.readOnly = () => 'Another window holds this team'
  const blockedRo = await call('dismiss-blocked', { botId: 'coder', at: 50 })
  rt.readOnly = realReadOnly
  assert.equal(blockedRo.ok, false)
  assert.equal(blockedRo.error.code, 'bot/read-only')
  assert.ok(rt.state.bots.coder.blocked, 'read-only call leaves bot.blocked intact')

  // Batch dismiss respects per-item `at` freshness and leaves paused items untouched.
  const batch = await call('dismiss-blocked', {
    items: [
      { botId: 'coder', at: 50 },
      { botId: 'writer', at: 60 }, // stale: writer is at 80
    ],
  })
  assert.equal(batch.ok, true)
  assert.deepEqual(batch.value, { dismissed: ['coder'] })
  const ids = rt.inboxView().items.map(item => item.id)
  assert.equal(ids.includes('blocked:coder'), false)
  assert.equal(ids.includes('blocked:writer'), true)
  assert.equal(ids.includes('room-paused:desk'), true, 'batch dismiss leaves room-paused untouched')
  assert.equal(ids.includes('paused:work-1'), false, 'paused work is no inbox item at all')

  // Dismissing remaining writer without `at` clears it too.
  const rest = await call('dismiss-blocked', { botId: 'writer' })
  assert.equal(rest.ok, true)
  assert.deepEqual(rest.value, { dismissed: ['writer'] })
  assert.equal(rt.inboxView().items.some(item => item.id === 'blocked:writer'), false)
})

test('dismiss-event-alert clears notify and pause alerts, persists across restarts, preserves idempotency keys, and rejects invalid/read-only calls', async (t) => {
  const { createRuntime } = await import('../index.js')
  const { fakeContext } = await import('./fake-ctx.js')
  const { rt, call } = openHost(t)
  await rt.load()
  const home = rt.home

  const watchRes = await call('events-watch-save', {
    watch: {
      name: 'Ops notify',
      kind: 'push',
      mode: 'notify',
      target: { kind: 'bot', botId: 'chief' },
      config: { match: { sourceId: 'ops-notify' }, fastPath: { coalesceMs: 0 } },
    },
  })
  assert.equal(watchRes.ok, true, JSON.stringify(watchRes.error))
  const watch = watchRes.value.watch

  const accepted = await rt.events.acceptEvent({
    source: { kind: 'push', id: 'ops-notify', name: 'Ops' },
    eventType: 'ops.disk',
    title: 'Disk 90%',
    summary: 'Root volume crossed 90%',
  })
  const notifyRef = accepted.event.id
  const notifyItem = rt.inboxView().items.find(item => item.id === `event-alert:${notifyRef}`)
  assert.ok(notifyItem, 'notify alert appears in inboxView')

  // Also add an in-memory watch pause alert.
  rt.events.pauseAlerts.unshift({
    kind: 'event-alert',
    group: 'fix',
    ref: watch.id,
    at: 500,
    botId: 'chief',
    sessionId: 'chief',
    text: 'Watch "Ops notify" paused: rate_limit',
  })
  rt.inboxChanged()
  assert.ok(rt.inboxView().items.some(item => item.id === `event-alert:${watch.id}`), 'pause alert appears in inboxView')

  // Invalid payloads rejected.
  for (const badBody of [{}, { ref: '' }, { ref: ['bad'] }, { items: 'not-an-array' }, { items: [{ ref: 42 }] }, { refs: [123] }]) {
    const bad = await call('dismiss-event-alert', badBody)
    assert.equal(bad.ok, false, `expected invalid rejection for ${JSON.stringify(badBody)}`)
    assert.equal(bad.error.code, 'bot/invalid')
  }

  // Read-only windows cannot dismiss event alerts.
  const realReadOnly = rt.readOnly
  rt.readOnly = () => 'Another window holds this team'
  const ro = await call('dismiss-event-alert', { ref: notifyRef })
  rt.readOnly = realReadOnly
  assert.equal(ro.ok, false)
  assert.equal(ro.error.code, 'bot/read-only')
  assert.equal(rt.inboxView().items.some(item => item.id === `event-alert:${notifyRef}`), true)

  // Stale timestamp does not swallow a newer alert.
  const stale = await call('dismiss-event-alert', { ref: watch.id, at: 400 })
  assert.equal(stale.ok, true)
  assert.deepEqual(stale.value, { dismissed: [] })
  assert.equal(rt.inboxView().items.some(item => item.id === `event-alert:${watch.id}`), true)

  // Track inbox change notifications on dismissal.
  let inboxChanges = 0
  const offChange = rt.onInboxChanged(() => { inboxChanges += 1 })
  t.after(offChange)

  // Dismiss both alerts in one batch call.
  const batch = await call('dismiss-event-alert', {
    items: [
      { ref: notifyRef, at: notifyItem.at },
      { ref: watch.id, at: 500 },
    ],
  })
  assert.equal(batch.ok, true, JSON.stringify(batch.error))
  assert.deepEqual(batch.value.dismissed.sort(), [notifyRef, watch.id].sort())
  assert.equal(rt.inboxView().items.some(item => item.kind === 'event-alert'), false)
  assert.equal(rt.events.pauseAlerts.length, 0)
  assert.ok(inboxChanges >= 1, 'dismissing alerts emits inbox change notification')

  // Persisted notify alert stays dismissed across runtime restart and preserves deliveryKey idempotency.
  const ctx2 = fakeContext()
  const rt2 = createRuntime(ctx2, { home, github: false })
  try {
    await rt2.load()
    assert.equal(rt2.inboxView().items.some(item => item.id === `event-alert:${notifyRef}`), false)
    // Re-running delivery with the same event/watch deliveryKey must stay deduplicated.
    const dup = await rt2.events.router.executeDeliveryPlan(accepted.event, [
      { watch: rt2.events.router.getWatch(watch.id), mode: 'notify', target: { kind: 'bot', botId: 'chief' } },
    ])
    assert.equal(rt2.events.router.inboxItems().length, 0, 'dismissed notify alert must not re-appear on duplicate delivery')
    assert.ok(dup)
  } finally {
    await ctx2.dispose()
  }
})

test('pauseAlerts auto-clear on watch resume, toggle/enable, update-to-active, delete, and target bot/room deletion', async (t) => {
  const { ctx, rt, call } = openHost(t)
  ctx.workspaceRegistry = {
    archiveSession: async () => {},
    unarchiveSession: async () => {},
    renameSession: async () => {},
  }
  await rt.load()

  const makeWatch = async (name, target) => {
    const res = await call('events-watch-save', {
      watch: {
        name,
        kind: 'push',
        mode: 'notify',
        target,
        config: { match: { sourceId: name }, fastPath: { coalesceMs: 0 } },
      },
    })
    assert.equal(res.ok, true, JSON.stringify(res.error))
    return res.value.watch
  }
  const addPause = (watch, at = Date.now()) => {
    const botId = watch.target?.kind === 'bot' ? watch.target.botId : undefined
    const roomId = watch.target?.kind === 'room' ? watch.target.roomId : undefined
    rt.events.pauseAlerts.unshift({
      kind: 'event-alert',
      group: 'fix',
      ref: watch.id,
      at,
      ...(botId ? { botId, sessionId: rt.chatOf?.(botId) } : {}),
      ...(roomId ? { roomId } : {}),
      text: `Watch "${watch.name}" paused: circuit`,
    })
    rt.inboxChanged()
  }

  // 1. Resume clears pauseAlert.
  const wResume = await makeWatch('w-resume', { kind: 'bot', botId: 'chief' })
  addPause(wResume)
  assert.equal(rt.events.pauseAlerts.some(a => a.ref === wResume.id), true)
  const resumed = await call('events-watch-resume', { id: wResume.id })
  assert.equal(resumed.ok, true)
  assert.equal(rt.events.pauseAlerts.some(a => a.ref === wResume.id), false)

  // 2. Toggle/enable clears pauseAlert.
  const wToggle = await makeWatch('w-toggle', { kind: 'bot', botId: 'chief' })
  addPause(wToggle)
  const toggled = await call('events-watch-toggle', { id: wToggle.id, enabled: true })
  assert.equal(toggled.ok, true)
  assert.equal(rt.events.pauseAlerts.some(a => a.ref === wToggle.id), false)

  // 3. Updating a paused (non-circuit) watch back to enabled/active clears pauseAlert.
  const wEdit = await makeWatch('w-edit', { kind: 'bot', botId: 'chief' })
  await call('events-watch-toggle', { id: wEdit.id, enabled: false })
  addPause(wEdit)
  const edited = await call('events-watch-save', { watch: { id: wEdit.id, enabled: true } })
  assert.equal(edited.ok, true)
  assert.equal(rt.events.pauseAlerts.some(a => a.ref === wEdit.id), false)

  // 4. Deleting a watch clears pauseAlert.
  const wDel = await makeWatch('w-del', { kind: 'bot', botId: 'chief' })
  addPause(wDel)
  const deleted = await call('events-watch-delete', { id: wDel.id })
  assert.equal(deleted.ok, true)
  assert.equal(rt.events.pauseAlerts.some(a => a.ref === wDel.id), false)

  // 5. Deleting a target Bot clears both pauseAlerts and notifyAlerts for that Bot.
  const wBot = await makeWatch('w-bot-del', { kind: 'bot', botId: 'writer' })
  await rt.events.acceptEvent({
    source: { kind: 'push', id: 'w-bot-del', name: 'Src' },
    eventType: 'test.bot',
    title: 'Bot notice',
    summary: 'Before bot delete',
  })
  addPause(wBot)
  assert.equal(rt.events.pauseAlerts.some(a => a.ref === wBot.id), true)
  assert.equal(rt.events.router.inboxItems().some(a => a.botId === 'writer'), true)
  const delBot = await call('delete-bot', { id: 'writer' })
  assert.equal(delBot.ok, true, JSON.stringify(delBot.error))
  assert.equal(rt.events.pauseAlerts.some(a => a.ref === wBot.id), false)
  assert.equal(rt.events.router.inboxItems().some(a => a.botId === 'writer'), false)

  // 6. Deleting a target Room clears both pauseAlerts and notifyAlerts for that Room.
  const wRoom = await makeWatch('w-room-del', { kind: 'room', roomId: 'desk' })
  await rt.events.acceptEvent({
    source: { kind: 'push', id: 'w-room-del', name: 'Src' },
    eventType: 'test.room',
    title: 'Room notice',
    summary: 'Before room delete',
  })
  addPause(wRoom)
  assert.equal(rt.events.pauseAlerts.some(a => a.ref === wRoom.id), true)
  assert.equal(rt.events.router.inboxItems().some(a => a.roomId === 'desk'), true)
  const delRoom = await call('delete-room', { id: 'desk' })
  assert.equal(delRoom.ok, true, JSON.stringify(delRoom.error))
  assert.equal(rt.events.pauseAlerts.some(a => a.ref === wRoom.id), false)
  assert.equal(rt.events.router.inboxItems().some(a => a.roomId === 'desk'), false)
})

test('dismiss-event-alert preserves unconditional dismiss in duplicate-ref batches and filters per-item timestamps', async (t) => {
  const { mkdirSync, writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { normalizeAlertTargets } = await import('../src/host/events/router.js')

  // 1. Duplicate ref normalization: unconditional (no `at`) dominates any bounded `at` in either order.
  assert.equal(normalizeAlertTargets([{ ref: 'x' }, { ref: 'x', at: 12345 }]).get('x'), null)
  assert.equal(normalizeAlertTargets([{ ref: 'x', at: 12345 }, { ref: 'x' }]).get('x'), null)
  assert.equal(normalizeAlertTargets(['x', { ref: 'x', at: 12345 }]).get('x'), null)
  assert.equal(normalizeAlertTargets([{ ref: 'x', at: 100 }, { ref: 'x', at: 300 }, { ref: 'x', at: 200 }]).get('x'), 300)

  const { rt, call } = openHost(t)
  await rt.load()

  // Seed two persisted notifyAlerts sharing the same ref (`ev-dup`) at different timestamps.
  const eventsDir = join(rt.home, 'events')
  mkdirSync(eventsDir, { recursive: true })
  writeFileSync(join(eventsDir, 'notify-alerts.json'), JSON.stringify({
    version: 2,
    items: [
      { kind: 'event-alert', group: 'suggest', ref: 'ev-dup', at: 800, botId: 'chief', sessionId: 'chief', text: 'Newer notify' },
      { kind: 'event-alert', group: 'suggest', ref: 'ev-dup', at: 500, botId: 'chief', sessionId: 'chief', text: 'Older notify' },
    ],
    receivedKeys: ['k-old', 'k-new'],
  }))
  rt.events.syncLease({ forceReload: true })
  assert.equal(rt.events.router.inboxItems().filter(a => a.ref === 'ev-dup').length, 2)

  // Seed two pauseAlerts sharing the same ref (`w-dup`) at different timestamps.
  rt.events.pauseAlerts.unshift(
    { kind: 'event-alert', group: 'fix', ref: 'w-dup', at: 800, botId: 'chief', sessionId: 'chief', text: 'Newer pause' },
    { kind: 'event-alert', group: 'fix', ref: 'w-dup', at: 500, botId: 'chief', sessionId: 'chief', text: 'Older pause' },
  )
  rt.inboxChanged()

  // 2. Per-item filtering: bounded `at: 500` dismisses the older item (at <= 500) and keeps the newer item (at === 800).
  const partialNotify = await call('dismiss-event-alert', { ref: 'ev-dup', at: 500 })
  assert.equal(partialNotify.ok, true, JSON.stringify(partialNotify.error))
  assert.deepEqual(partialNotify.value, { dismissed: ['ev-dup'] })
  assert.deepEqual(
    rt.events.router.inboxItems().filter(a => a.ref === 'ev-dup').map(a => a.at),
    [800],
    'bounded dismiss removes older notifyAlert while preserving strictly newer alert with same ref',
  )

  const partialPause = await call('dismiss-event-alert', { ref: 'w-dup', at: 500 })
  assert.equal(partialPause.ok, true, JSON.stringify(partialPause.error))
  assert.deepEqual(partialPause.value, { dismissed: ['w-dup'] })
  assert.deepEqual(
    rt.events.pauseAlerts.filter(a => a.ref === 'w-dup').map(a => a.at),
    [800],
    'bounded dismiss removes older pauseAlert while preserving strictly newer alert with same ref',
  )

  // 3. Duplicate-ref batch with unconditional BEFORE bounded `at: 100` must dismiss remaining `at: 800` items.
  const unconditionalBatch = await call('dismiss-event-alert', {
    items: [
      { ref: 'ev-dup' },
      { ref: 'ev-dup', at: 100 },
      { ref: 'w-dup' },
      { ref: 'w-dup', at: 100 },
    ],
  })
  assert.equal(unconditionalBatch.ok, true, JSON.stringify(unconditionalBatch.error))
  assert.deepEqual(unconditionalBatch.value.dismissed.sort(), ['ev-dup', 'w-dup'])
  assert.equal(rt.events.router.inboxItems().some(a => a.ref === 'ev-dup'), false)
  assert.equal(rt.events.pauseAlerts.some(a => a.ref === 'w-dup'), false)
})
