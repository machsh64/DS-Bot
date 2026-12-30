import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRealDshWebHost } from './web-dm-send-durability-helpers.js'

async function setup(t) {
  const host = await createRealDshWebHost(t)
  const roster = (await host.postBot('state', {})).body.value
  const bot = roster.bots.find(b => b.id === roster.mainBotId)
  return { host, bot, db: host.rt.coordDb }
}

function newPart(host, bot) {
  return host.postBot('new-part', { botId: bot.id, sessionId: bot.sessionId, manual: true, clean: true }).then(res => res.body)
}

function wedgedForeground(db, bot) {
  const { workId } = db.ensureForegroundWork({ botId: bot.id, sessionId: bot.sessionId }).work
  db.parkWaiting(workId)
  return workId
}

test('manual new-part recovers a wedged 1:1 foreground work with no open waits (#4836)', async (t) => {
  const { host, bot, db } = await setup(t)
  const fg = wedgedForeground(db, bot)
  assert.equal(db.getWork(fg).status, 'waiting')

  const moved = await newPart(host, bot)
  assert.equal(moved.ok, true, moved.error?.message)
  assert.notEqual(moved.value.sessionId, bot.sessionId)
  assert.equal(db.getWork(fg).status, 'idle', 'the recovered wedged foreground work must yield back to idle')
})

test('manual new-part still waits for a live delegated call wait on a 1:1 foreground work (#4836)', async (t) => {
  const { host, bot, db } = await setup(t)
  const fg = wedgedForeground(db, bot)
  const child = db.createWork({
    botId: 'other-bot',
    kind: 'task',
    logicalAddress: 'task:other-bot:4836',
    title: 'Live child',
    originKind: 'bot_call',
  }).work
  db.addWait({
    workId: fg,
    kind: 'call',
    targetId: `call:${child.workId}`,
    targetWorkId: child.workId,
    required: true,
  })

  const blocked = await newPart(host, bot)
  assert.equal(blocked.ok, false)
  assert.match(blocked.error.message, /Wait for the/)
  assert.equal(db.getWork(fg).status, 'waiting')
})

test('manual new-part keeps a wedged 1:1 foreground work waiting while a question card is still live (#4836)', async (t) => {
  const { host, bot, db } = await setup(t)
  const fg = wedgedForeground(db, bot)
  host.rt.state.questions[bot.sessionId] = {
    id: 'card-live-4836',
    question: 'Still open?',
    options: [{ label: 'Yes' }],
    askedAt: Date.now(),
  }

  const moved = await newPart(host, bot)
  assert.equal(moved.ok, true, moved.error?.message)
  assert.notEqual(moved.value.sessionId, bot.sessionId)
  assert.equal(host.rt.state.questions[moved.value.sessionId]?.id, 'card-live-4836')
  assert.equal(db.getWork(fg).status, 'waiting', 'a live question card must keep the foreground work waiting')
})

test('manual new-part keeps a wedged 1:1 foreground work waiting while a view card is still live (#4836)', async (t) => {
  const { host, bot, db } = await setup(t)
  const fg = wedgedForeground(db, bot)
  host.rt.state.views[bot.sessionId] = {
    id: 'view-live-4836',
    title: 'Confirm?',
    view: { type: 'markdown', text: 'Confirm?' },
    askedAt: Date.now(),
  }

  const moved = await newPart(host, bot)
  assert.equal(moved.ok, true, moved.error?.message)
  assert.notEqual(moved.value.sessionId, bot.sessionId)
  assert.equal(host.rt.state.views[moved.value.sessionId]?.id, 'view-live-4836')
  assert.equal(db.getWork(fg).status, 'waiting', 'a live view card must keep the foreground work waiting')
})

test('restart clears orphan user_question waits, preserves live cards, and releases new-part (#4836)', async (t) => {
  const { host, bot, db } = await setup(t)
  const orphanFg = wedgedForeground(db, bot)
  db.addWait({
    workId: orphanFg,
    kind: 'user_question',
    targetId: 'question:orphan-4836',
    required: true,
    meta: { cardKind: 'question', sessionId: bot.sessionId, questionId: 'orphan-4836', question: 'Orphan?' },
  })
  const other = (await host.postBot('create-bot', { name: 'Writer', role: 'Writer' })).body.value
  const otherSession = host.rt.chatOf(other.id)
  const liveFg = wedgedForeground(db, { ...other, sessionId: otherSession })
  db.addWait({
    workId: liveFg,
    kind: 'user_question',
    targetId: 'question:live-4836',
    required: true,
    meta: { cardKind: 'question', sessionId: otherSession, questionId: 'live-4836', question: 'Live?' },
  })
  host.rt.state.questions[otherSession] = {
    id: 'live-4836',
    question: 'Live?',
    options: [{ label: 'Yes' }],
    askedAt: Date.now(),
  }
  await host.rt.save({ required: true })
  const baseDir = host.snapshotCrashDisk()
  await host.dispose()

  const restarted = await createRealDshWebHost(t, { baseDir })
  await restarted.rt.adoptLiveWork()
  const restored = restarted.rt.coordDb
  assert.deepEqual(
    restored.listWaits({ kind: 'user_question', status: 'open' }).map(w => w.targetId),
    ['question:live-4836'],
  )
  assert.equal(restored.getWork(orphanFg).status, 'idle')
  assert.equal(restored.getWork(liveFg).status, 'waiting')

  const moved = await newPart(restarted, bot)
  assert.equal(moved.ok, true, moved.error?.message)
  assert.notEqual(moved.value.sessionId, bot.sessionId)
  const stillBlocked = await newPart(restarted, other)
  assert.equal(stillBlocked.ok, false)
  assert.match(stillBlocked.error.message, /Wait for the/)
})

test('restart keeps live legacy-format question waits while cancelling a truly orphaned one (#4836)', async (t) => {
  const { host, bot, db } = await setup(t)
  const orphanFg = wedgedForeground(db, bot)
  db.addWait({
    workId: orphanFg,
    kind: 'user_question',
    targetId: 'question:orphan-legacy-4836',
    required: true,
    meta: { cardKind: 'question', sessionId: bot.sessionId, questionId: 'orphan-legacy-4836', question: 'Orphan?' },
  })

  const legacyQuestionBot = (await host.postBot('create-bot', { name: 'Legacy Question', role: 'Legacy Question' })).body.value
  const legacyQuestionSession = host.rt.chatOf(legacyQuestionBot.id)
  const legacyQuestionFg = wedgedForeground(db, { ...legacyQuestionBot, sessionId: legacyQuestionSession })
  db.addWait({
    workId: legacyQuestionFg,
    kind: 'user_question',
    targetId: `question:${legacyQuestionSession}`,
    required: true,
    meta: { migratedFrom: 'state.questions', question: { id: 'legacy-card-4836', question: 'Legacy?' } },
  })
  host.rt.state.questions[legacyQuestionSession] = {
    id: 'legacy-card-4836',
    question: 'Legacy?',
    options: [{ label: 'Yes' }],
    askedAt: Date.now(),
  }

  const legacyViewBot = (await host.postBot('create-bot', { name: 'Legacy View', role: 'Legacy View' })).body.value
  const legacyViewSession = host.rt.chatOf(legacyViewBot.id)
  const legacyViewFg = wedgedForeground(db, { ...legacyViewBot, sessionId: legacyViewSession })
  db.addWait({
    workId: legacyViewFg,
    kind: 'user_question',
    targetId: 'question:call-legacy-4836',
    required: true,
    meta: { callId: 'call-legacy-4836' },
  })
  host.rt.state.views[legacyViewSession] = {
    id: 'called-card-4836',
    callId: 'call-legacy-4836',
    title: 'Legacy view?',
    view: { type: 'markdown', text: 'Legacy view?' },
    askedAt: Date.now(),
  }
  await host.rt.save({ required: true })
  const baseDir = host.snapshotCrashDisk()
  await host.dispose()

  const restarted = await createRealDshWebHost(t, { baseDir })
  await restarted.rt.adoptLiveWork()
  const restored = restarted.rt.coordDb
  assert.deepEqual(
    restored.listWaits({ kind: 'user_question', status: 'open' }).map(w => w.targetId).sort(),
    [`question:${legacyQuestionSession}`, 'question:call-legacy-4836'].sort(),
  )
  assert.equal(restored.getWork(orphanFg).status, 'idle')
  assert.equal(restored.getWork(legacyQuestionFg).status, 'waiting')
  assert.equal(restored.getWork(legacyViewFg).status, 'waiting')
})

test('a failing post-switch foreground reconcile does not fail the committed new-part (#4836)', async (t) => {
  const { host, bot, db } = await setup(t)
  const fg = wedgedForeground(db, bot)
  const original = db.unstarveWaitingWork
  let calls = 0
  db.unstarveWaitingWork = () => {
    calls += 1
    throw new Error('SQLITE_BUSY: database is locked')
  }
  try {
    const moved = await newPart(host, bot)
    assert.equal(moved.ok, true, moved.error?.message)
    assert.notEqual(moved.value.sessionId, bot.sessionId)
    assert.equal(calls, 1, 'the recovery was attempted')
    assert.equal(db.getWork(fg).status, 'waiting', 'the failed recovery leaves the foreground work untouched')
  } finally {
    db.unstarveWaitingWork = original
  }
})

test('manual new-part keeps a wedged 1:1 foreground work waiting while it has a live dispatched session (#4836)', async (t) => {
  const { host, bot, db } = await setup(t)
  const fg = wedgedForeground(db, bot)
  const original = host.rt.hasDispatchedSessions
  host.rt.hasDispatchedSessions = (sessionId, workId) => workId === fg
  try {
    const moved = await newPart(host, bot)
    assert.equal(moved.ok, true, moved.error?.message)
    assert.notEqual(moved.value.sessionId, bot.sessionId)
    assert.equal(db.getWork(fg).status, 'waiting', 'a live dispatched session must keep the foreground work waiting')
  } finally {
    host.rt.hasDispatchedSessions = original
  }
})
