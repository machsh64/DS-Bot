import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../index.js'
import { fakeContext } from './fake-ctx.js'

function makeSession(id, { messages = [], cwd = '/tmp/work' } = {}) {
  const events = []
  return {
    id,
    seq: messages.length,
    header: { cwd, config: { provider: 'deepseek', model: 'deepseek-chat' } },
    messages,
    deriveMessages() { return this.messages },
    requestHeader() { return this.header },
    snapshotEvents() { return events },
    append(event) { events.push(event) },
  }
}

function makeAgent(id, options = {}) {
  const session = makeSession(id, options)
  const agent = {
    id,
    status: options.status ?? 'idle',
    session,
    inbox: { nextStep: [], nextTurn: [], prepend() {}, remove() {} },
    followed: [],
    whenIdle: async () => {},
    async runMaintenance(fn) {
      return fn(new AbortController().signal)
    },
    followup(msg) { this.followed.push(msg) },
    send() {},
  }
  return agent
}

function baseTeam(extra = {}) {
  return {
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: {
      b1: { id: 'b1', sessionId: 'dm-b1', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1, failures: { 'g-b1-1': { code: 'SERVER', consecutive: 1 } } },
      b2: { id: 'b2', sessionId: 'dm-b2', name: 'Writer', role: 'Docs', instructions: '', createdAt: 1 },
      b3: { id: 'b3', sessionId: 'dm-b3', name: 'Reviewer', role: 'QA', instructions: '', createdAt: 1 },
    },
    rooms: {
      r1: {
        id: 'r1',
        sessionId: 'r1',
        name: 'Launch',
        named: true,
        members: ['b1', 'b2', 'b3'],
        admin: 'b1',
        mode: 'admin',
        notice: 'Keep changes focused.',
        todos: [{ id: 't1', text: 'Ship #3446', done: false, createdAt: 1 }],
        seq: 12,
        log: [
          { seq: 11, who: 'User', text: 'Old sensitive context CANARY-OLD-11' },
          { seq: 12, who: 'Chief', botId: 'b1', text: 'Ack old context' },
        ],
        sessions: { b1: 'g-b1-1', b2: 'g-b2-1' },
        segments: {},
        seen: { b1: 12, b2: 10 },
      },
    },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    views: {},
    switching: {},
    ...extra,
  }
}

function openGroupHost(t, team = baseTeam(), { beforeApply } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-group-new-part-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  beforeApply?.(home)
  const agents = new Map()
  const ctx = fakeContext({ services: { agents } })
  const archived = []
  let seqCounter = 0

  for (const room of Object.values(team.rooms ?? {})) {
    agents.set(room.sessionId ?? room.id, makeAgent(room.sessionId ?? room.id))
    for (const sid of Object.values(room.sessions ?? {})) {
      agents.set(sid, makeAgent(sid, { messages: [{ role: 'user', content: [{ type: 'text', text: 'earlier group turn' }] }] }))
    }
  }
  for (const bot of Object.values(team.bots ?? {})) {
    agents.set(bot.sessionId ?? bot.id, makeAgent(bot.sessionId ?? bot.id))
  }

  ctx.workspaceRegistry = {
    archivedSessionIds: archived,
    get: id => (agents.has(id) ? { id, archived: archived.includes(id) } : undefined),
    list: () => [...agents.keys()].map(id => ({ id, archived: archived.includes(id) })),
    resolveByPath: async path => ({ id: 'ws-1', path }),
    createSession: async (_title, opts = {}) => {
      const id = `fresh-${++seqCounter}`
      agents.set(id, makeAgent(id, { cwd: opts.cwd ?? '/tmp/work' }))
      return { id }
    },
    archiveSession: async (id) => { archived.push(id) },
    unarchiveSession: async () => {},
    renameSession: async () => {},
  }
  ctx.sessionController = {
    create: async (request = {}) => {
      const sessionId = `fresh-${++seqCounter}`
      agents.set(sessionId, makeAgent(sessionId, { cwd: request.cwd ?? '/tmp/work' }))
      return { sessionId }
    },
    resolveAgent: async (id) => {
      const agent = agents.get(id)
      if (!agent) return { error: { code: 'session/not-found', message: `session ${id} not found` } }
      return { agent }
    },
    selectModel: async () => {},
  }
  ctx.sessionTitle = {
    rename: async () => {},
  }
  ctx.sessions = {
    flush: async () => {},
  }

  const rt = apply(ctx, { home, github: false })
  const lifecycle = []
  const origClose = rt.closeLocalAgentSession
  const origForget = rt.forgetLocalAgentSession
  rt.closeLocalAgentSession = async (id) => {
    lifecycle.push(['close', id])
    return origClose?.(id)
  }
  rt.forgetLocalAgentSession = (id) => {
    lifecycle.push(['forget', id])
    return origForget?.(id)
  }
  rt.applyPermission = async () => {}

  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  return { home, ctx, rt, agents, archived, lifecycle }
}

test('group-new-part rotates all idle members cleanly, anchors room.seen, preserves room state, and forgets local CLI threads', async (t) => {
  const { home, rt, agents, archived, lifecycle } = openGroupHost(t)
  const res = await rt.channelCall('group-new-part', { roomId: 'r1' })
  assert.equal(res.ok, true)
  const val = res.value
  assert.equal(val.roomId, 'r1')
  assert.equal(val.explicit, false)
  assert.deepEqual(val.skipped, [])
  assert.deepEqual(val.alreadyClean, [])
  assert.equal(val.switched.length, 3)

  const byBot = new Map(val.switched.map(entry => [entry.botId, entry]))
  assert.equal(byBot.get('b1').previousSessionId, 'g-b1-1')
  assert.match(byBot.get('b1').sessionId, /^fresh-/)
  assert.equal(byBot.get('b2').previousSessionId, 'g-b2-1')
  assert.match(byBot.get('b2').sessionId, /^fresh-/)
  // b3 had no session yet, but room.seq === 12 > seen; anchoring prevents pre-reset backfill.
  assert.equal(byBot.get('b3').sessionId, null)
  assert.equal(byBot.get('b3').anchored, true)

  // Old sessions archived and local-agent sessions closed + forgotten (clean thread across all 4 runtimes).
  assert.ok(archived.includes('g-b1-1'))
  assert.ok(archived.includes('g-b2-1'))
  assert.ok(lifecycle.some(([step, id]) => step === 'close' && id === 'g-b1-1'))
  assert.ok(lifecycle.some(([step, id]) => step === 'forget' && id === 'g-b1-1'))
  assert.ok(lifecycle.some(([step, id]) => step === 'close' && id === 'g-b2-1'))
  assert.ok(lifecycle.some(([step, id]) => step === 'forget' && id === 'g-b2-1'))

  // No handoff package injected into fresh sessions (truly clean part).
  assert.deepEqual(agents.get(byBot.get('b1').sessionId).followed, [])
  assert.deepEqual(agents.get(byBot.get('b2').sessionId).followed, [])

  // Room state, history, notice, todos, and membership remain intact; room.seen anchored to room.seq.
  const room = rt.roomOf('r1')
  assert.equal(room.notice, 'Keep changes focused.')
  assert.equal(room.todos.length, 1)
  assert.equal(room.log.length, 2)
  assert.deepEqual(room.members, ['b1', 'b2', 'b3'])
  assert.equal(room.seen.b1, 12)
  assert.equal(room.seen.b2, 12)
  assert.equal(room.seen.b3, 12)
  assert.equal(room.segments.b1.at(-1)?.cleanPart, true)
  assert.equal(room.segments.b2.at(-1)?.cleanPart, true)
  assert.equal(rt.botOf('b1').failures, undefined, 'cleared failure record on rotated old group session')
  assert.equal(rt.groupOwners.get(byBot.get('b1').sessionId)?.botId, 'b1')
  assert.equal(rt.groupOwners.has('g-b1-1'), false)

  // Persisted state on disk matches live state.
  const persisted = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(persisted.rooms.r1.sessions.b1, byBot.get('b1').sessionId)
  assert.equal(persisted.rooms.r1.sessions.b2, byBot.get('b2').sessionId)
  assert.equal(persisted.rooms.r1.seen.b1, 12)
  assert.equal(persisted.rooms.r1.seen.b2, 12)
  assert.equal(persisted.rooms.r1.seen.b3, 12)

  // Calling again immediately for b3 (no session, room.seen === room.seq) reports alreadyClean.
  const again = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b3'] })
  assert.equal(again.ok, true)
  assert.deepEqual(again.value.switched, [])
  assert.deepEqual(again.value.skipped, [])
  assert.deepEqual(again.value.alreadyClean, [{ botId: 'b3', name: 'Reviewer' }])
})

test('group-new-part with botIds rotates only specified members and deduplicates targets', async (t) => {
  const { rt } = openGroupHost(t)
  const res = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2', 'b2'] })
  assert.equal(res.ok, true)
  assert.equal(res.value.explicit, true)
  assert.equal(res.value.switched.length, 1)
  assert.equal(res.value.switched[0].botId, 'b2')
  const room = rt.roomOf('r1')
  assert.equal(room.sessions.b1, 'g-b1-1', 'untargted b1 session must remain untouched')
  assert.notEqual(room.sessions.b2, 'g-b2-1')
  assert.equal(room.seen.b2, 12)
  assert.equal(room.seen.b3, undefined, 'untargeted b3 seen cursor must remain untouched')
})

test('group-new-part skips busy members (running turn, active room slot, queued inbox) without interrupting work', async (t) => {
  const { rt, agents } = openGroupHost(t)
  // b1 is mid-turn; b2 has queued input; b3 is idle (unspoken with unseen room.seq=12).
  agents.get('g-b1-1').status = 'running'
  agents.get('g-b2-1').inbox.nextTurn.push({ id: 'm-queued', role: 'user', content: [{ type: 'text', text: 'queued' }] })

  const partial = await rt.channelCall('group-new-part', { roomId: 'r1' })
  assert.equal(partial.ok, true)
  assert.deepEqual(partial.value.switched.map(s => s.botId), ['b3'])
  assert.deepEqual(partial.value.skipped, [
    { botId: 'b1', name: 'Chief', reason: 'busy' },
    { botId: 'b2', name: 'Writer', reason: 'busy' },
  ])
  assert.equal(rt.roomOf('r1').sessions.b1, 'g-b1-1')
  assert.equal(rt.roomOf('r1').sessions.b2, 'g-b2-1')

  // Active roomProgress waiting slot also marks a member busy even when its DSH agent is idle.
  agents.get('g-b2-1').inbox.nextTurn.length = 0
  rt.roomProgress.set('round-1', { roomId: 'r1', slots: [{ id: 'b2', status: 'waiting' }] })
  const onlyBusy = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
  assert.equal(onlyBusy.ok, true)
  assert.deepEqual(onlyBusy.value.switched, [])
  assert.deepEqual(onlyBusy.value.alreadyClean, [])
  assert.deepEqual(onlyBusy.value.skipped, [{ botId: 'b2', name: 'Writer', reason: 'busy' }])
  rt.roomProgress.delete('round-1')

  // Once idle, b2 rotates cleanly.
  const nowIdle = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
  assert.equal(nowIdle.ok, true)
  assert.equal(nowIdle.value.switched.length, 1)
  assert.equal(nowIdle.value.switched[0].botId, 'b2')
})

test('group-new-part handles brand-new empty rooms and recovers missing group sessions', async (t) => {
  const emptyTeam = baseTeam({
    rooms: {
      r1: {
        id: 'r1', sessionId: 'r1', name: 'Fresh', named: true,
        members: ['b1', 'b2'], admin: 'b1', mode: 'admin', notice: '',
        seq: 0, log: [], sessions: {}, segments: {}, seen: {},
      },
    },
  })
  const empty = openGroupHost(t, emptyTeam)
  const emptyRes = await empty.rt.channelCall('group-new-part', { roomId: 'r1' })
  assert.equal(emptyRes.ok, true)
  assert.deepEqual(emptyRes.value.switched, [])
  assert.deepEqual(emptyRes.value.skipped, [])
  assert.deepEqual(emptyRes.value.alreadyClean.map(item => item.botId), ['b1', 'b2'])
  assert.deepEqual(empty.rt.roomOf('r1').sessions, {}, 'must not spawn unused sessions in an empty room')
  assert.equal(empty.rt.roomOf('r1').seen?.b1, 0, 'empty room must anchor seen=0 so first turn skips ownChatBrief')
  assert.equal(empty.rt.roomOf('r1').seen?.b2, 0, 'empty room must anchor seen=0 so first turn skips ownChatBrief')
  const persistedEmpty = JSON.parse(readFileSync(join(empty.home, 'state.json'), 'utf8'))
  assert.equal(persistedEmpty.rooms.r1.seen.b1, 0)
  assert.equal(persistedEmpty.rooms.r1.seen.b2, 0)

  // Missing session on disk is retired and anchored cleanly with post-commit teardown.
  const broken = openGroupHost(t)
  broken.agents.delete('g-b1-1')
  const recovered = await broken.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b1'] })
  assert.equal(recovered.ok, true)
  assert.equal(recovered.value.switched.length, 1)
  assert.equal(recovered.value.switched[0].botId, 'b1')
  assert.equal(recovered.value.switched[0].recovered, true)
  assert.equal(broken.rt.roomOf('r1').sessions.b1, undefined)
  assert.equal(broken.rt.roomOf('r1').seen.b1, 12)
  assert.equal(broken.rt.groupOwners.has('g-b1-1'), false)
  assert.ok(broken.lifecycle.some(([step, id]) => step === 'close' && id === 'g-b1-1'))
  assert.ok(broken.lifecycle.some(([step, id]) => step === 'forget' && id === 'g-b1-1'))
  assert.ok(broken.archived.includes('g-b1-1'))

  // Corrupt session (`SessionFormatError` / `session/log_unreadable`) also recovers cleanly.
  const corrupt = openGroupHost(t)
  const origResolve = corrupt.ctx.sessionController.resolveAgent
  corrupt.ctx.sessionController.resolveAgent = async (id) => {
    if (id === 'g-b2-1') {
      const err = new Error('session log truncated')
      err.name = 'SessionFormatError'
      err.code = 'session/log_unreadable'
      throw err
    }
    return origResolve(id)
  }
  const corruptRes = await corrupt.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
  assert.equal(corruptRes.ok, true)
  assert.equal(corruptRes.value.switched.length, 1)
  assert.equal(corruptRes.value.switched[0].botId, 'b2')
  assert.equal(corruptRes.value.switched[0].recovered, true)
  assert.equal(corrupt.rt.roomOf('r1').sessions.b2, undefined)
  assert.equal(corrupt.rt.roomOf('r1').seen.b2, 12)
  assert.ok(corrupt.lifecycle.some(([step, id]) => step === 'forget' && id === 'g-b2-1'))
})

test('group-new-part respects round starting/inbox/fail-closed DB concurrency boundaries and aborts mid-switch races', async (t) => {
  const { ctx, rt, agents, archived } = openGroupHost(t)

  // 1. Round in `starting: true` (before slots are populated) marks all members busy.
  rt.roomProgress.set('starting-1', { roomId: 'r1', slots: [], starting: true })
  const duringStart = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b1', 'b3'] })
  assert.equal(duringStart.ok, true)
  assert.deepEqual(duringStart.value.switched, [])
  assert.deepEqual(duringStart.value.skipped.map(s => [s.botId, s.reason]), [['b1', 'busy'], ['b3', 'busy']])
  rt.roomProgress.delete('starting-1')

  // 2. Queued post in `rt.roomInbox` marks members busy.
  rt.roomInbox.set('r1', [{ text: 'incoming post' }])
  const duringInbox = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b1'] })
  assert.equal(duringInbox.ok, true)
  assert.deepEqual(duringInbox.value.skipped, [{ botId: 'b1', name: 'Chief', reason: 'busy' }])
  rt.roomInbox.delete('r1')

  // 3. Coordination DB query uses botId + limit: null and fails CLOSED on DB read error.
  const listCalls = []
  const origCoordDb = rt.coordDb
  const origExisting = rt.existingCoordDb
  const failingDb = {
    isClosed: () => false,
    listWorks: (opts) => {
      listCalls.push(opts)
      throw new Error('sqlite busy')
    },
  }
  rt.coordDb = failingDb
  rt.existingCoordDb = () => failingDb
  const dbErrRes = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b1'] })
  assert.equal(dbErrRes.ok, true)
  assert.deepEqual(dbErrRes.value.skipped, [{ botId: 'b1', name: 'Chief', reason: 'busy' }])
  assert.equal(listCalls[0].botId, 'b1')
  assert.equal(listCalls[0].limit, null)
  rt.coordDb = origCoordDb
  rt.existingCoordDb = origExisting

  // 4. Mid-switch race: a group round starts (`starting: true`) while `createSession` is awaiting.
  // `isGoneOrStale()` must abort the switch, archive the unused fresh session, and report busy.
  const origCreate = ctx.sessionController.create
  let createdFreshId
  ctx.sessionController.create = async (req) => {
    const out = await origCreate(req)
    createdFreshId = out.sessionId
    rt.roomProgress.set('race-round', { roomId: 'r1', slots: [], starting: true })
    return out
  }
  const raced = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
  rt.roomProgress.delete('race-round')
  ctx.sessionController.create = origCreate
  assert.equal(raced.ok, true)
  assert.deepEqual(raced.value.switched, [])
  assert.deepEqual(raced.value.skipped, [{ botId: 'b2', name: 'Writer', reason: 'busy' }])
  assert.equal(rt.roomOf('r1').sessions.b2, 'g-b2-1', 'raced member must keep its original session')
  assert.ok(archived.includes(createdFreshId), 'unused fresh session from aborted switch must be archived')
  assert.equal(agents.get('g-b2-1').status, 'idle')
})

test('group-new-part rolls back lost-session recovery on required save failure and isolates per-member errors', async (t) => {
  const { rt, agents, archived, lifecycle } = openGroupHost(t)
  agents.delete('g-b1-1')
  const origSave = rt.save
  let failNextSave = true
  rt.save = async (opts) => {
    if (failNextSave && opts?.required === true) {
      failNextSave = false
      const undo = opts.stage?.()
      undo?.()
      throw new Error('disk full')
    }
    return origSave(opts)
  }

  // b1's lost-session save fails and rolls back without tearing down b1; b2 still succeeds in the same batch!
  const res = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b1', 'b2'] })
  rt.save = origSave
  assert.equal(res.ok, true)
  assert.deepEqual(res.value.skipped, [{ botId: 'b1', name: 'Chief', reason: 'failed' }])
  assert.equal(res.value.switched.length, 1)
  assert.equal(res.value.switched[0].botId, 'b2')
  // b1 state was rolled back and teardown did NOT run.
  assert.equal(rt.roomOf('r1').sessions.b1, 'g-b1-1')
  assert.equal(rt.botOf('b1').failures?.['g-b1-1']?.code, 'SERVER')
  assert.equal(archived.includes('g-b1-1'), false, 'must not archive retired session when save failed')
  assert.equal(lifecycle.some(([, id]) => id === 'g-b1-1'), false, 'must not tear down local agent when save failed')
})

test('group-new-part checks group Session inbox, syncRename, cold-start ledger ahead, and cleanFloor across retireGroupSession', async (t) => {
  // 1. Queued message in the group Session's own inbox marks members busy.
  const inboxHost = openGroupHost(t)
  inboxHost.agents.get('r1').inbox.nextTurn.push({
    id: 'u-13',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: '@Writer please check' }],
  })
  const whileRoomInbox = await inboxHost.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
  assert.equal(whileRoomInbox.ok, true)
  assert.deepEqual(whileRoomInbox.value.skipped, [{ botId: 'b2', name: 'Writer', reason: 'busy' }])
  inboxHost.agents.get('r1').inbox.nextTurn.length = 0

  // 1b. Group Session actively running (after inbox dequeue, before user/message enters roomInbox) also marks members busy.
  inboxHost.agents.get('r1').status = 'running'
  const whileRoomRunning = await inboxHost.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
  assert.equal(whileRoomRunning.ok, true)
  assert.deepEqual(whileRoomRunning.value.skipped, [{ botId: 'b2', name: 'Writer', reason: 'busy' }])
  inboxHost.agents.get('r1').status = 'idle'
  inboxHost.rt.live.set('r1', { turn: 1 })
  const whileRoomLiveTurn = await inboxHost.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
  assert.equal(whileRoomLiveTurn.ok, true)
  assert.deepEqual(whileRoomLiveTurn.value.skipped, [{ botId: 'b2', name: 'Writer', reason: 'busy' }])
  inboxHost.rt.live.delete('r1')

  // 2. Sessionless member anchoring always uses syncRename: true.
  const saveCalls = []
  const origSave = inboxHost.rt.save
  inboxHost.rt.save = async (opts) => {
    saveCalls.push(opts)
    return origSave(opts)
  }
  const anchorRes = await inboxHost.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b3'] })
  inboxHost.rt.save = origSave
  assert.equal(anchorRes.ok, true)
  assert.equal(anchorRes.value.switched[0].botId, 'b3')
  assert.equal(saveCalls.some(opts => opts?.required === true && opts?.syncRename === true), true, 'sessionless anchor must use required + syncRename')

  // 3. Cold start where disk group ledger leads room.seq (ledger has seq 13, state.json has seq 12):
  //    group-new-part reconciles ledger first so seen & cleanFloor anchor at 13, and cleanFloor survives retireGroupSession.
  const coldHost = openGroupHost(t, baseTeam(), {
    beforeApply(home) {
      const ledgerDir = join(home, 'ledger')
      mkdirSync(ledgerDir, { recursive: true })
      writeFileSync(
        join(ledgerDir, 'group-r1.jsonl'),
        `${JSON.stringify({ seq: 13, who: 'User', text: 'Pre-reset ledger line 13' })}\n`,
      )
    },
  })
  const coldRes = await coldHost.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b1', 'b3'] })
  assert.equal(coldRes.ok, true)
  const coldRoom = coldHost.rt.roomOf('r1')
  assert.equal(coldRoom.seq, 13, 'ensureRoomLog must hydrate room.seq from disk ledger before anchoring')
  assert.equal(coldRoom.seen.b1, 13)
  assert.equal(coldRoom.cleanFloor.b1, 13)
  assert.equal(coldRoom.seen.b3, 13)
  assert.equal(coldRoom.cleanFloor.b3, 13)

  // Fault retirement via store.retireGroupSession deletes room.seen[b1], but room.cleanFloor[b1] stays intact.
  coldHost.rt.retireGroupSession(coldRoom, 'b1')
  assert.equal(coldRoom.seen.b1, undefined)
  assert.equal(coldRoom.cleanFloor.b1, 13, 'manual cleanFloor must survive fault retireGroupSession')
})

test('corrupt/missing group session recovery keeps team/vault ownership, blocks Classic restore, retries archive, and fails closed on SQLite open failure', async (t) => {
  const { home, ctx, rt, archived } = openGroupHost(t)
  const origResolve = ctx.sessionController.resolveAgent
  ctx.sessionController.resolveAgent = async (id) => {
    if (id === 'g-b2-1') {
      const err = new Error('corrupt session log')
      err.name = 'SessionFormatError'
      err.code = 'session/log_unreadable'
      throw err
    }
    return origResolve(id)
  }
  let failArchiveOnce = true
  const origArchive = ctx.workspaceRegistry.archiveSession
  ctx.workspaceRegistry.archiveSession = async (id, opts) => {
    if (id === 'g-b2-1' && failArchiveOnce) {
      failArchiveOnce = false
      throw new Error('transient archive busy')
    }
    return origArchive(id, opts)
  }

  const res = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
  assert.equal(res.ok, true)
  assert.equal(res.value.switched[0].botId, 'b2')
  assert.equal(res.value.switched[0].recovered, true)

  // 1. Old corrupt session stays owned by team & group vault, recorded in room.segments, and never leaks into Classic archived-list/unarchive.
  assert.equal(rt.isTeamSession('g-b2-1'), true, 'retired corrupt session must stay a team session')
  assert.ok(rt.groupVaultMask('g-b2-1') !== undefined, 'retired corrupt session must keep groupVaultMask')
  assert.ok(rt.roomOf('r1').segments.b2.some(seg => seg.sessionId === 'g-b2-1' && seg.corrupt === true))
  assert.equal(rt.state.switching['g-b2-1']?.archiveOnly, true, 'transient archive failure must retain retryable switching record')

  // 2. Retrying heldBack archives g-b2-1 and clears switching record, while Classic restore stays blocked.
  archived.push('classic-1')
  await rt.heldBack()
  assert.ok(archived.includes('g-b2-1'), 'heldBack must retry and archive retired corrupt session')
  assert.equal(rt.state.switching['g-b2-1'], undefined)
  const archivedList = await rt.channelCall('engine-archived-list', {})
  assert.equal(archivedList.ok, true)
  assert.equal(archivedList.value.sessions.some(item => item.id === 'classic-1'), true, 'real archived Classic session must be listed')
  assert.equal(archivedList.value.sessions.some(item => item.id === 'g-b2-1'), false, 'retired group segment must never appear in Classic archived-list')
  const unarchiveAttempt = await rt.channelCall('engine-archived-unarchive', { sessionId: 'g-b2-1' })
  assert.equal(unarchiveAttempt.ok, false)
  assert.match(unarchiveAttempt.error.message, /cannot be restored into Classic mode/)

  // 3. Real SQLite open failure (`coordination.sqlite` is an unopenable directory) fails CLOSED.
  mkdirSync(join(home, 'coordination.sqlite'), { recursive: true })
  const openFailRes = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b1'] })
  assert.equal(openFailRes.ok, true)
  assert.deepEqual(openFailRes.value.switched, [])
  assert.deepEqual(openFailRes.value.skipped, [{ botId: 'b1', name: 'Chief', reason: 'busy' }])

  // 4. Member removed mid-resolve is reported in skipped (never silently omitted).
  rmSync(join(home, 'coordination.sqlite'), { recursive: true, force: true })
  ctx.sessionController.resolveAgent = async (id) => {
    if (id === 'g-b1-1') {
      rt.roomOf('r1').members = rt.roomOf('r1').members.filter(m => m !== 'b1')
    }
    return origResolve(id)
  }
  const goneRes = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b1'] })
  assert.equal(goneRes.ok, true)
  assert.deepEqual(goneRes.value.switched, [])
  assert.deepEqual(goneRes.value.skipped, [{ botId: 'b1', name: 'Chief', reason: 'failed' }])
})

test('group-new-part enforces read-only window and input validation, and recoverNewPart accepts idle group member sessions', async (t) => {
  const { rt, agents } = openGroupHost(t)

  // Invalid inputs fail cleanly with structured error codes.
  assert.equal((await rt.channelCall('group-new-part', { roomId: '' })).error.code, 'bot/invalid')
  assert.equal((await rt.channelCall('group-new-part', { roomId: 'no-such-room' })).error.code, 'bot/not-found')
  assert.equal((await rt.channelCall('group-new-part', { roomId: 'r1', botIds: [] })).error.code, 'bot/invalid')
  assert.equal((await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['unknown-bot'] })).error.code, 'bot/invalid')

  // Direct recoverNewPart with manual+clean also supports a group member's current session when idle.
  const direct = await rt.recoverNewPart('b1', 'g-b1-1', { manual: true, clean: true })
  assert.match(direct.sessionId, /^fresh-/)
  assert.equal(rt.roomOf('r1').sessions.b1, direct.sessionId)
  assert.equal(rt.roomOf('r1').seen.b1, 12)

  // Direct recoverNewPart rejects busy group member.
  agents.get('g-b2-1').status = 'running'
  await assert.rejects(rt.recoverNewPart('b2', 'g-b2-1', { manual: true, clean: true }), /Wait for the current turn to finish/)

  // Read-only window refuses group-new-part at the channel registry boundary.
  rt.readOnly = () => 'The team is open elsewhere'
  const ro = await rt.channelCall('group-new-part', { roomId: 'r1' })
  assert.equal(ro.ok, false)
  assert.equal(ro.error.code, 'bot/read-only')
})

test('group-new-part refuses to retire a healthy group session on loose corrupt/missing text or cross-session corrupt code', async (t) => {
  const { ctx, rt, archived } = openGroupHost(t)
  const origResolve = ctx.sessionController.resolveAgent
  let eventsCalls = 0
  ctx.sessionController.events = async ({ address }) => {
    assert.equal(address.sessionId, 'g-b2-1')
    eventsCalls += 1
    return { cursor: 1, records: [], hasMore: false }
  }

  const cases = [
    new Error('startup plugin threw SessionFormatError while booting'),
    new Error('Session backend not found'),
    Object.assign(new Error('stored session "s-other" is corrupt'), { code: 'SESSION_QUERY_CORRUPT_SESSION', sessionId: 's-other' }),
  ]

  for (const injected of cases) {
    ctx.sessionController.resolveAgent = async (id) => {
      if (id === 'g-b2-1') throw injected
      return origResolve(id)
    }
    const beforeCalls = eventsCalls
    const res = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
    assert.equal(res.ok, true)
    assert.deepEqual(res.value.switched, [], `must not retire healthy g-b2-1 for: ${injected.message}`)
    assert.deepEqual(res.value.skipped, [{ botId: 'b2', name: 'Writer', reason: 'failed' }])
    assert.equal(eventsCalls, beforeCalls + 1, `must passively verify g-b2-1 for: ${injected.message}`)
    assert.equal(rt.roomOf('r1').sessions.b2, 'g-b2-1')
    assert.equal(archived.includes('g-b2-1'), false)
    assert.equal((rt.roomOf('r1').segments?.b2 ?? []).some(seg => seg.sessionId === 'g-b2-1'), false)
  }

  // P1-2: A readable group session that is temporarily in workspaceRegistry.archivedSessionIds
  // (e.g. during startup unarchive) must still run the passive probe and refuse retirement as missing.
  archived.push('g-b2-1')
  ctx.sessionController.resolveAgent = async (id) => {
    if (id === 'g-b2-1') {
      throw Object.assign(new Error('session "g-b2-1" is no longer resumable'), { code: 'session/not-found', archived: true })
    }
    return origResolve(id)
  }
  const beforeArchivedCalls = eventsCalls
  const archivedRes = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
  assert.equal(archivedRes.ok, true)
  assert.deepEqual(archivedRes.value.switched, [], 'readable archived group session must not be retired as missing')
  assert.deepEqual(archivedRes.value.skipped, [{ botId: 'b2', name: 'Writer', reason: 'failed' }])
  assert.equal(eventsCalls, beforeArchivedCalls + 1, 'archived group session must run passive events probe')
  assert.equal(rt.roomOf('r1').sessions.b2, 'g-b2-1')
  assert.equal((rt.roomOf('r1').segments?.b2 ?? []).some(seg => seg.sessionId === 'g-b2-1'), false)
})

test('group-new-part (live-session moveOn, sessionless, missing-session) and contentBlocked switch exclude pre-reset logged seq 3 while preserving deferred seq 2 across restart', async (t) => {
  const imgDeferred = { attachmentId: 'att-img-np-2', mimeType: 'image/png', name: 'np-deferred.png' }
  const team = baseTeam({
    bots: {
      b1: { id: 'b1', sessionId: 'dm-b1', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1 },
      b2: { id: 'b2', sessionId: 'dm-b2', name: 'Writer', role: 'Docs', instructions: '', createdAt: 1 },
      b3: { id: 'b3', sessionId: 'dm-b3', name: 'Reviewer', role: 'QA', instructions: '', createdAt: 1 },
      b4: {
        id: 'b4',
        sessionId: 'dm-b4',
        name: 'Scout',
        role: 'Ops',
        instructions: '',
        createdAt: 1,
        failures: { 'g-b4-1': { code: 'INPUT_CONTENT_BLOCKED', consecutive: 1 } },
      },
    },
    rooms: {
      r1: {
        id: 'r1',
        sessionId: 'r1',
        name: 'DeferredGapNewPart',
        named: true,
        members: ['b1', 'b2', 'b3', 'b4'],
        admin: 'b1',
        mode: 'admin',
        seq: 3,
        log: [
          { seq: 1, who: 'User', text: '@Chief pre-reset opener 1' },
          { seq: 3, who: 'Chief', botId: 'b1', text: 'PRE-RESET-LOGGED-REPLY-3' },
        ],
        // b1: live session (moveOn manualClean); b2: sessionless; b3: missing session; b4: live session (contentBlocked).
        sessions: { b1: 'g-b1-1', b3: 'g-b3-missing', b4: 'g-b4-1' },
        segments: {},
        seen: { b1: 1 },
      },
    },
  })

  const { home, ctx, rt, agents } = openGroupHost(t, team, {
    beforeApply(dir) {
      const ledgerDir = join(dir, 'ledger')
      mkdirSync(ledgerDir, { recursive: true })
      const now = Date.now()
      const lines = [
        { seq: 1, who: 'User', text: '@Chief pre-reset opener 1', rpcId: 'rpc-np-1', messageId: 'msg-np-1', dispatch: 'pending', time: now },
        { event: 'dispatched', targetSeq: 1, all: true, time: now + 2 },
        { seq: 2, who: 'User', text: '@Chief DEFERRED-PENDING-SEQ-2', images: [imgDeferred], rpcId: 'rpc-np-2', messageId: 'msg-np-2', dispatch: 'pending', time: now + 5 },
        { seq: 3, who: 'Chief', botId: 'b1', text: 'PRE-RESET-LOGGED-REPLY-3', time: now + 10 },
      ]
      writeFileSync(join(ledgerDir, 'group-r1.jsonl'), `${lines.map(l => JSON.stringify(l)).join('\n')}\n`)
    },
  })

  // Remove b3's agent so b3 exercises the missing-session retirement path in recoverGroupNewPart.
  agents.delete('g-b3-missing')
  ctx.sessionController.events = async ({ address }) => {
    if (address.sessionId === 'g-b3-missing') {
      throw Object.assign(new Error('session missing'), { code: 'session/not-found' })
    }
    return { cursor: 1, records: [], hasMore: false }
  }

  const delivered = []
  const memberEvents = new Map()
  ctx.sessionPersistence = {
    open: async sid => ({
      read: async () => ({ events: [...(memberEvents.get(sid) ?? [])] }),
      close: async () => {},
    }),
  }
  rt.readSessionEvidence = async sid => ({ status: 'ok', persisted: true, events: [...(memberEvents.get(sid) ?? [])] })
  rt.deliver = async (args) => {
    delivered.push(args)
    const list = memberEvents.get(args.sessionId) ?? []
    list.push({
      seq: list.length + 1,
      type: 'user/message',
      time: Date.now(),
      data: {
        content: [{ type: 'text', text: args.text }],
        source: {
          kind: 'bot',
          role: 'room',
          roomId: args.roomId,
          ledgerDispatchSeqs: args.ledgerDispatchSeqs,
          roomMessageIdentities: args.roomMessageIdentities,
        },
      },
    })
    memberEvents.set(args.sessionId, list)
    setImmediate(() => rt.roomWaiters.get(args.exchangeId)?.resolve('ok'))
    return { ok: true }
  }

  const room = rt.roomOf('r1')
  rt.ensureRoomLog(room)
  assert.deepEqual(rt.roomCursorSnapshot(room), { watermark: 3, gaps: [2] })

  // 1. Run `/new-part` for b1 (live session), b2 (sessionless), and b3 (missing session).
  const res = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b1', 'b2', 'b3'] })
  assert.equal(res.ok, true)
  assert.deepEqual(res.value.skipped, [])
  assert.equal(res.value.switched.length, 3)

  for (const botId of ['b1', 'b2', 'b3']) {
    assert.equal(room.seen[botId], 3, `${botId} room.seen must anchor at logged seq 3`)
    assert.deepEqual(room.seenGaps?.[botId], [2], `${botId} room.seenGaps must preserve withheld seq 2`)
    assert.equal(room.cleanFloor?.[botId], 3, `${botId} room.cleanFloor must anchor at logged seq 3`)
    assert.deepEqual(room.cleanFloorGaps?.[botId], [2], `${botId} room.cleanFloorGaps must preserve withheld seq 2`)
  }

  // 2. Run `contentBlocked` clean switch for b4 (`moveOn` with contentBlocked: true).
  const blockedRes = await rt.recoverNewPart('b4', 'g-b4-1')
  assert.match(blockedRes.sessionId, /^fresh-/)
  assert.equal(room.seen.b4, 3, 'contentBlocked switch must anchor room.seen at logged seq 3')
  assert.deepEqual(room.seenGaps?.b4, [2], 'contentBlocked switch must preserve withheld seq 2 in room.seenGaps')

  // Verify persistence in state.json AND that channel room view strips internal cursor/gap fields.
  const persisted = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(persisted.rooms.r1.seen.b1, 3)
  assert.deepEqual(persisted.rooms.r1.seenGaps.b1, [2])
  assert.equal(persisted.rooms.r1.cleanFloor.b2, 3)
  assert.deepEqual(persisted.rooms.r1.cleanFloorGaps.b2, [2])
  assert.equal(persisted.rooms.r1.seen.b4, 3)
  assert.deepEqual(persisted.rooms.r1.seenGaps.b4, [2])

  const stateRes = await rt.channelCall('state', {})
  assert.equal(stateRes.ok, true)
  const roomView = stateRes.value.rooms.find(entry => entry.id === 'r1')
  assert.ok(roomView, 'room view must include r1')
  assert.equal('seen' in roomView, false, 'room view must omit internal seen')
  assert.equal('seenGaps' in roomView, false, 'room view must omit internal seenGaps')
  assert.equal('cleanFloor' in roomView, false, 'room view must omit internal cleanFloor')
  assert.equal('cleanFloorGaps' in roomView, false, 'room view must omit internal cleanFloorGaps')

  // Calling `/new-part` again for sessionless b2 while seq 2 is STILL withheld reports alreadyClean.
  const repeatClean = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
  assert.equal(repeatClean.ok, true)
  assert.deepEqual(repeatClean.value.switched, [])
  assert.deepEqual(repeatClean.value.alreadyClean, [{ botId: 'b2', name: 'Writer' }])
  assert.deepEqual(room.seenGaps?.b2, [2])

  // Verify fault retireGroupSession clears seen + seenGaps while preserving cleanFloor + cleanFloorGaps.
  rt.retireGroupSession(room, 'b1')
  assert.equal(room.seen.b1, undefined)
  assert.equal(room.seenGaps?.b1, undefined)
  assert.equal(room.cleanFloor?.b1, 3)
  assert.deepEqual(room.cleanFloorGaps?.b1, [2])
  await rt.save()

  const waitUntil = async (fn, label) => {
    const end = Date.now() + 5000
    while (Date.now() < end) {
      if (fn()) return
      await new Promise(r => setTimeout(r, 15))
    }
    assert.fail(`timed out waiting for ${label}`)
  }

  // 3. Recover deferred seq 2 for b1 (whose live session underwent /new-part + fault retireGroupSession,
  //    leaving only cleanFloor=3 + cleanFloorGaps=[2]): b1 must receive seq 2 without replaying seq 3.
  const book = 'group-r1'
  const openedSeq2 = await rt.recoverPendingRoomLedgerDispatches('r1')
  assert.equal(openedSeq2, 1, 'isolated deferred seq 2 must open in its own round')
  await waitUntil(
    () => delivered.length >= 1
      && !rt.roomActive('r1')
      && rt.ledger.records(book).some(r => r.event === 'dispatched' && r.targetSeq === 2),
    'seq 2 recovery round',
  )
  assert.equal(delivered[0].toId, 'b1')
  assert.ok(delivered[0].text.includes('DEFERRED-PENDING-SEQ-2'), 'b1 must receive recovered seq 2')
  assert.deepEqual(delivered[0].images, [imgDeferred])
  assert.equal(delivered[0].text.includes('PRE-RESET-LOGGED-REPLY-3'), false, 'b1 after live-session /new-part + retire must NOT replay pre-reset seq 3')

  // 4. Now append a new post-reset message after seq 2 settled (using room.seq + 1 so it does not
  //    collide with b1's reply seq!) addressed to b2 (sessionless), b3 (retired missing), and b4
  //    (contentBlocked): ALL THREE must see recovered seq 2 + imgDeferred, and NONE may replay seq 3!
  const postResetSeq = room.seq + 1
  rt.ledger.append(book, {
    seq: postResetSeq,
    who: 'User',
    text: '@Writer @Reviewer @Scout post-reset turn after seq 2',
    rpcId: 'rpc-np-post',
    messageId: 'msg-np-post',
    dispatch: 'pending',
    time: Date.now(),
  })
  await rt.ledger.written(book)
  const openedPost = await rt.recoverPendingRoomLedgerDispatches('r1')
  assert.equal(openedPost, 1)
  await waitUntil(
    () => delivered.length >= 4
      && !rt.roomActive('r1')
      && rt.ledger.records(book).some(r => r.event === 'dispatched' && r.targetSeq === postResetSeq),
    'post-reset delivery to b2, b3, b4',
  )
  for (const botId of ['b2', 'b3', 'b4']) {
    const turn = delivered.find(d => d.toId === botId)
    assert.ok(turn, `${botId} must receive post-reset turn`)
    assert.ok(turn.text.includes('DEFERRED-PENDING-SEQ-2'), `${botId} must see recovered deferred seq 2 after /new-part or contentBlocked switch`)
    assert.deepEqual(turn.images, [imgDeferred], `${botId} must receive recovered seq 2 attachment`)
    assert.equal(turn.text.includes('PRE-RESET-LOGGED-REPLY-3'), false, `${botId} must NOT replay pre-reset logged seq 3`)
    assert.equal(room.seenGaps?.[botId], undefined, `${botId} seenGaps must clear after consuming seq 2`)
  }

  // Follow-up turn for b2 must NOT replay seq 2 once consumed from seenGaps.
  const secondPostSeq = room.seq + 1
  rt.ledger.append(book, {
    seq: secondPostSeq,
    who: 'User',
    text: '@Writer second post-reset turn',
    rpcId: 'rpc-np-post-2',
    messageId: 'msg-np-post-2',
    dispatch: 'pending',
    time: Date.now(),
  })
  await rt.ledger.written(book)
  assert.equal(await rt.recoverPendingRoomLedgerDispatches('r1'), 1)
  await waitUntil(
    () => delivered.filter(d => d.toId === 'b2').length >= 2
      && !rt.roomActive('r1')
      && rt.ledger.records(book).some(r => r.event === 'dispatched' && r.targetSeq === secondPostSeq),
    'second post-reset delivery to b2',
  )
  const writerTurn2 = delivered.filter(d => d.toId === 'b2')[1]
  assert.equal(writerTurn2.text.includes('DEFERRED-PENDING-SEQ-2'), false, 'b2 must not replay seq 2 after clearing seenGaps')
  assert.equal(writerTurn2.text.includes('PRE-RESET-LOGGED-REPLY-3'), false, 'b2 must never replay pre-reset seq 3')

  // 5. Verify second `/new-part` on a sessionless member clears a now-visible gap even if room.seq did not advance.
  const clearGapBot = { id: 'b5', sessionId: 'dm-b5', name: 'Archivist', role: 'Notes', instructions: '', createdAt: 1 }
  rt.state.bots.b5 = clearGapBot
  room.members.push('b5')
  room.seen.b5 = room.seq
  room.cleanFloor.b5 = room.seq
  room.seenGaps = { b5: [2] }
  room.cleanFloorGaps = { b5: [2] }
  const clearRes = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b5'] })
  assert.equal(clearRes.ok, true)
  assert.equal(
    clearRes.value.switched.length,
    1,
    `sessionless /new-part must clear a now-visible deferred gap even when room.seq did not advance (got=${JSON.stringify(clearRes.value)})`,
  )
  assert.equal(clearRes.value.switched[0].anchored, true)
  assert.equal(room.seenGaps?.b5, undefined)
  assert.equal(room.cleanFloorGaps?.b5, undefined)
})

test('group-new-part deferred seenGaps/cleanFloorGaps persist across restart and exclude pre-reset seq 3 even BEFORE seq 2 recovers', async (t) => {
  const imgDeferred = { attachmentId: 'att-img-np-r2', mimeType: 'image/png', name: 'np-restart-2.png' }
  const home = mkdtempSync(join(tmpdir(), 'dsb-group-new-part-restart-'))
  const bootedHosts = []
  t.after(async () => {
    for (const host of bootedHosts) {
      await host.ctx.dispose().catch(() => {})
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const initialTeam = baseTeam({
    bots: {
      b1: { id: 'b1', sessionId: 'dm-b1', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1 },
      b2: { id: 'b2', sessionId: 'dm-b2', name: 'Writer', role: 'Docs', instructions: '', createdAt: 1 },
    },
    rooms: {
      r1: {
        id: 'r1',
        sessionId: 'r1',
        name: 'RestartGapRoom',
        named: true,
        members: ['b1', 'b2'],
        admin: 'b1',
        mode: 'admin',
        seq: 3,
        log: [
          { seq: 1, who: 'User', text: '@Chief opener 1' },
          { seq: 3, who: 'Chief', botId: 'b1', text: 'PRE-RESET-RESTART-REPLY-3' },
        ],
        sessions: { b1: 'g-b1-r1' },
        segments: {},
        seen: { b1: 1 },
      },
    },
  })
  writeFileSync(join(home, 'state.json'), JSON.stringify(initialTeam))
  const ledgerDir = join(home, 'ledger')
  mkdirSync(ledgerDir, { recursive: true })
  const now = Date.now()
  writeFileSync(join(ledgerDir, 'group-r1.jsonl'), `${[
    { seq: 1, who: 'User', text: '@Chief opener 1', rpcId: 'rpc-npr-1', messageId: 'msg-npr-1', dispatch: 'pending', time: now },
    { event: 'dispatched', targetSeq: 1, all: true, time: now + 1 },
    { seq: 2, who: 'User', text: '@Chief DEFERRED-RESTART-SEQ-2', images: [imgDeferred], rpcId: 'rpc-npr-2', messageId: 'msg-npr-2', dispatch: 'pending', time: now + 2 },
    { seq: 3, who: 'Chief', botId: 'b1', text: 'PRE-RESET-RESTART-REPLY-3', time: now + 3 },
  ].map(l => JSON.stringify(l)).join('\n')}\n`)

  const boot = () => {
    const agents = new Map()
    const ctx = fakeContext({ services: { agents } })
    let seqCounter = 0
    const persistedState = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
    for (const room of Object.values(persistedState.rooms ?? {})) {
      agents.set(room.sessionId ?? room.id, makeAgent(room.sessionId ?? room.id))
      for (const sid of Object.values(room.sessions ?? {})) agents.set(sid, makeAgent(sid))
    }
    for (const bot of Object.values(persistedState.bots ?? {})) {
      agents.set(bot.sessionId ?? bot.id, makeAgent(bot.sessionId ?? bot.id))
    }
    ctx.workspaceRegistry = {
      archivedSessionIds: [],
      get: id => (agents.has(id) ? { id, archived: false } : undefined),
      list: () => [...agents.keys()].map(id => ({ id, archived: false })),
      resolveByPath: async path => ({ id: 'ws-1', path }),
      createSession: async (_title, opts = {}) => {
        const id = `fresh-${++seqCounter}`
        agents.set(id, makeAgent(id, { cwd: opts.cwd ?? '/tmp/work' }))
        return { id }
      },
      archiveSession: async () => {},
      unarchiveSession: async () => {},
      renameSession: async () => {},
    }
    ctx.sessionController = {
      create: async (request = {}) => {
        const sessionId = `fresh-${++seqCounter}`
        agents.set(sessionId, makeAgent(sessionId, { cwd: request.cwd ?? '/tmp/work' }))
        return { sessionId }
      },
      resolveAgent: async (id) => {
        const agent = agents.get(id)
        if (!agent) return { error: { code: 'session/not-found', message: `session ${id} not found` } }
        return { agent }
      },
      selectModel: async () => {},
    }
    ctx.sessionTitle = { rename: async () => {} }
    ctx.sessions = { flush: async () => {} }
    const rt = apply(ctx, { home, github: false })
    rt.applyPermission = async () => {}
    const host = { ctx, rt, agents }
    bootedHosts.push(host)
    return host
  }

  // Host 1: run `/new-part` for sessionless b2 while seq 2 is deferred behind logged seq 3, then dispose.
  const h1 = boot()
  const res1 = await h1.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
  assert.equal(res1.ok, true)
  assert.equal(res1.value.switched.length, 1)
  await h1.ctx.dispose()

  // Host 2 (real restart on same home): verify persisted seenGaps/cleanFloorGaps and pre-recovery isolation.
  const h2 = boot()
  const delivered = []
  const memberEvents = new Map()
  h2.ctx.sessionPersistence = {
    open: async sid => ({ read: async () => ({ events: [...(memberEvents.get(sid) ?? [])] }), close: async () => {} }),
  }
  h2.rt.readSessionEvidence = async sid => ({ status: 'ok', persisted: true, events: [...(memberEvents.get(sid) ?? [])] })
  h2.rt.deliver = async (args) => {
    delivered.push(args)
    const list = memberEvents.get(args.sessionId) ?? []
    list.push({
      seq: list.length + 1,
      type: 'user/message',
      time: Date.now(),
      data: {
        content: [{ type: 'text', text: args.text }],
        source: { kind: 'bot', role: 'room', roomId: args.roomId, ledgerDispatchSeqs: args.ledgerDispatchSeqs, roomMessageIdentities: args.roomMessageIdentities },
      },
    })
    memberEvents.set(args.sessionId, list)
    setImmediate(() => h2.rt.roomWaiters.get(args.exchangeId)?.resolve('ok'))
    return { ok: true }
  }

  const room2 = h2.rt.roomOf('r1')
  h2.rt.ensureRoomLog(room2)
  assert.equal(room2.seen.b2, 3)
  assert.deepEqual(room2.seenGaps?.b2, [2])
  assert.equal(room2.cleanFloor?.b2, 3)
  assert.deepEqual(room2.cleanFloorGaps?.b2, [2])
  assert.deepEqual(h2.rt.roomCursorSnapshot(room2), { watermark: 3, gaps: [2] })

  // Trigger a preempting bot invite to b2 WHILE seq 2 is STILL withheld: b2 must NOT replay
  // pre-reset seq 3, must NOT leak seq 2, and must keep [2] in room2.seenGaps.b2.
  const fakeKey = 'closed-restart-np'
  h2.rt.roomProgress.set(fakeKey, { roomId: 'r1', starting: false, closed: true, slots: [], started: [], abort: new AbortController(), nudge: () => {} })
  const { agent: roomAgent } = await h2.ctx.sessionController.resolveAgent('r1')
  const relay = h2.rt.teamTools.find(tool => tool.name === 'group_relay')
  h2.rt.roomInbox.set('r1', [
    { botId: 'b1', text: '@Writer PRE-RECOVERY-CHECK-4', route: { kind: 'invite', to: ['b2'] } },
    { text: '@Chief DEFERRED-RESTART-SEQ-2', rpcId: 'rpc-npr-2', messageId: 'msg-npr-2' },
  ])
  await relay.execute({ roundId: 'restart-pre-seq2' }, { agent: roomAgent })
  h2.rt.roomProgress.delete(fakeKey)

  assert.equal(await h2.rt.recoverPendingRoomLedgerDispatches('r1'), 1)
  const waitUntil = async (fn, label) => {
    const end = Date.now() + 5000
    while (Date.now() < end) {
      if (fn()) return
      await new Promise(r => setTimeout(r, 15))
    }
    assert.fail(`timed out waiting for ${label}`)
  }
  await waitUntil(
    () => delivered.some(d => d.toId === 'b2')
      && delivered.some(d => d.toId === 'b1')
      && !h2.rt.roomActive('r1')
      && h2.rt.ledger.records('group-r1').some(r => r.event === 'dispatched' && r.targetSeq === 2),
    'pre-recovery bot invite followed by seq 2 recovery',
  )
  const b2PreRecovery = delivered.find(d => d.toId === 'b2')
  assert.ok(b2PreRecovery.text.includes('PRE-RECOVERY-CHECK-4'))
  assert.equal(b2PreRecovery.text.includes('PRE-RESET-RESTART-REPLY-3'), false, 'after restart, b2 must NOT replay pre-reset seq 3 before seq 2 recovers')
  assert.equal(b2PreRecovery.text.includes('DEFERRED-RESTART-SEQ-2'), false, 'b2 must NOT leak withheld seq 2 before seq 2 starts')
  assert.deepEqual(b2PreRecovery.images ?? [], [])

  // Now that seq 2 has recovered, a follow-up turn for b2 MUST include seq 2 + imgDeferred and still NOT seq 3.
  const nextSeq = room2.seq + 1
  h2.rt.ledger.append('group-r1', {
    seq: nextSeq, who: 'User', text: '@Writer POST-RECOVERY-AFTER-RESTART', rpcId: 'rpc-npr-post', messageId: 'msg-npr-post', dispatch: 'pending', time: Date.now(),
  })
  await h2.rt.ledger.written('group-r1')
  assert.equal(await h2.rt.recoverPendingRoomLedgerDispatches('r1'), 1)
  await waitUntil(
    () => delivered.filter(d => d.toId === 'b2').length >= 2 && !h2.rt.roomActive('r1'),
    'post-recovery b2 turn after restart',
  )
  const b2PostRecovery = delivered.filter(d => d.toId === 'b2')[1]
  assert.ok(b2PostRecovery.text.includes('DEFERRED-RESTART-SEQ-2'), 'after restart + recovery, b2 must see deferred seq 2 via persisted seenGaps')
  assert.deepEqual(b2PostRecovery.images, [imgDeferred])
  assert.equal(b2PostRecovery.text.includes('PRE-RESET-RESTART-REPLY-3'), false)
  assert.equal(room2.seenGaps?.b2, undefined)
})

test('roomCursorSnapshot is side-effect-free on persisted cursor gaps so recoverGroupNewPart persists stale-gap cleanup and rolls back cleanly on save failure', async (t) => {
  const now = Date.now()
  const team = baseTeam()
  team.rooms.r1.sessions = { b1: 'g-b1-1' }
  team.rooms.r1.seen = { b1: 1 }
  team.rooms.r1.seq = 3
  team.rooms.r1.log = [
    { seq: 1, who: 'User', text: '@Chief initial 1', time: now - 30 },
    { seq: 3, who: 'Chief', botId: 'b1', text: 'logged reply 3', time: now - 10 },
  ]
  const { rt, home, agents } = openGroupHost(t, team, {
    beforeApply(dir) {
      const ledgerDir = join(dir, 'ledger')
      mkdirSync(ledgerDir, { recursive: true })
      const lines = [
        { seq: 1, who: 'User', text: '@Chief initial 1', session: true, time: now - 30 },
        { seq: 2, who: 'User', text: '@Chief deferred pending 2', rpcId: 'rpc-se-2', messageId: 'msg-se-2', dispatch: 'pending', time: now - 20 },
        { seq: 3, who: 'Chief', botId: 'b1', text: 'logged reply 3', time: now - 10 },
      ]
      writeFileSync(join(ledgerDir, 'group-r1.jsonl'), `${lines.map(l => JSON.stringify(l)).join('\n')}\n`)
    },
  })
  const room = rt.roomOf('r1')
  rt.ensureRoomLog(room)
  assert.deepEqual(rt.roomCursorSnapshot(room), { watermark: 3, gaps: [2] })

  // Anchor sessionless b2 while seq 2 is deferred: persists seenGaps & cleanFloorGaps = [2].
  const anchorRes = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
  assert.equal(anchorRes.ok, true)
  assert.equal(room.seen.b2, 3)
  assert.deepEqual(room.seenGaps?.b2, [2])
  assert.equal(room.cleanFloor?.b2, 3)
  assert.deepEqual(room.cleanFloorGaps?.b2, [2])

  // Record gap [2] on b1 as well so we can verify rejected recoverNewPart also does not mutate gaps.
  rt.advanceRoomCursor(room, 'b1', undefined, { cleanFloor: true })
  assert.deepEqual(room.seenGaps?.b1, [2])
  assert.deepEqual(room.cleanFloorGaps?.b1, [2])
  await rt.save()

  // Now mark seq 2 terminally cancelled in the ledger (without calling backfillSettledDeferredRoomLog).
  rt.ledger.append('group-r1', {
    event: 'dispatched', targetSeq: 2, all: true, cancelled: true, rpcId: 'rpc-se-2', messageId: 'msg-se-2', time: now,
  })
  await rt.ledger.written('group-r1')

  // 1. roomCursorSnapshot must exclude cancelled seq 2 AND must NOT mutate persisted room cursor maps.
  assert.deepEqual(
    rt.roomCursorSnapshot(room),
    { watermark: 3, gaps: [] },
    'roomCursorSnapshot must exclude cancelled seq 2 from returned gaps',
  )
  assert.deepEqual(room.seenGaps?.b2, [2], 'roomCursorSnapshot must not mutate room.seenGaps in place')
  assert.deepEqual(room.cleanFloorGaps?.b2, [2], 'roomCursorSnapshot must not mutate room.cleanFloorGaps in place')
  assert.deepEqual(room.seenGaps?.b1, [2], 'roomCursorSnapshot must not mutate b1 room.seenGaps in place')

  // 2. Rejected recoverNewPart (busy member) must leave room cursor maps untouched.
  agents.get('g-b1-1').status = 'running'
  await assert.rejects(
    () => rt.recoverNewPart('b1', 'g-b1-1', { manual: true, clean: true }),
    /Wait for the current turn to finish/,
  )
  agents.get('g-b1-1').status = 'idle'
  assert.deepEqual(room.seenGaps?.b1, [2], 'rejected recoverNewPart must leave room.seenGaps untouched')
  assert.deepEqual(room.cleanFloorGaps?.b1, [2], 'rejected recoverNewPart must leave room.cleanFloorGaps untouched')

  // 3. Failed save during recoverGroupNewPart stale-gap pruning must roll back cursor maps cleanly.
  const origSave = rt.save
  let failNextRequired = true
  rt.save = async (opts) => {
    if (failNextRequired && opts?.required === true) {
      failNextRequired = false
      const undo = opts.stage?.()
      undo?.()
      throw new Error('simulated save failure during stale-gap prune')
    }
    return origSave(opts)
  }
  const failedRes = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
  rt.save = origSave
  assert.equal(failedRes.ok, true)
  assert.deepEqual(failedRes.value.skipped, [{ botId: 'b2', name: 'Writer', reason: 'failed' }])
  assert.deepEqual(room.seenGaps?.b2, [2], 'rolled-back recoverGroupNewPart must restore room.seenGaps')
  assert.deepEqual(room.cleanFloorGaps?.b2, [2], 'rolled-back recoverGroupNewPart must restore room.cleanFloorGaps')

  // 4. Successful recoverGroupNewPart detects prunesStaleGap and persists cleaned gaps to state.json.
  const cleanRes = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
  assert.equal(cleanRes.ok, true)
  assert.equal(cleanRes.value.alreadyClean.some(entry => entry.botId === 'b2'), true)
  assert.equal(room.seenGaps?.b2, undefined, 'recoverGroupNewPart must prune stale gap from room.seenGaps')
  assert.equal(room.cleanFloorGaps?.b2, undefined, 'recoverGroupNewPart must prune stale gap from room.cleanFloorGaps')
  const persisted = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(persisted.rooms.r1.seenGaps?.b2, undefined, 'pruned b2 seenGaps must be persisted to state.json')
  assert.equal(persisted.rooms.r1.cleanFloorGaps?.b2, undefined, 'pruned b2 cleanFloorGaps must be persisted to state.json')
})
