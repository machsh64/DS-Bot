import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../index.js'
import { STEER_CUT } from '../src/host/constants.js'
import { fakeContext } from './fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 } },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

function openTurnsRuntime(home) {
  const ctx = fakeContext()
  ctx.workspaceRegistry = { get: () => undefined, list: () => [] }
  const rt = apply(ctx, { home, github: false })
  const sessionEventListeners = ctx.listeners.get('session/event') ?? []
  const emitSessionEvent = (session, event) => {
    for (const listener of sessionEventListeners) listener(session, event)
  }
  return { ctx, rt, emitSessionEvent }
}

test('session/event dispatcher guards unowned sessions, plain agents, prototype keys, room touches, and step/end', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-turns-dispatch-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const { ctx, rt, emitSessionEvent } = openTurnsRuntime(home)
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  // Prototype-keyed and unknown event types must never throw or invoke Object.prototype methods.
  for (const type of ['toString', 'constructor', '__proto__', 'unknown/event']) {
    assert.doesNotThrow(() => emitSessionEvent({ id: 'm1' }, { type, data: {} }))
  }

  // Unowned session events are ignored and clear any stale live entry.
  rt.liveOf('stranger').turn = 9
  emitSessionEvent({ id: 'stranger' }, { type: 'turn/start', data: { turn: 10 } })
  assert.equal(rt.live.has('stranger'), false)

  // Plain DSH Agent session only tracks turn/start and turn/end without entering bot handlers.
  rt.agentOf = id => (id === 'plain-agent' ? { id: 'plain-agent' } : undefined)
  emitSessionEvent({ id: 'plain-agent' }, { type: 'turn/start', data: { turn: 3 }, time: 1234 })
  assert.equal(rt.live.get('plain-agent')?.turn, 3)
  assert.equal(rt.live.get('plain-agent')?.since, 1234)
  emitSessionEvent({ id: 'plain-agent' }, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: 'ignored for plain agent' }] } },
  })
  assert.deepEqual(rt.live.get('plain-agent')?.texts ?? [], [])
  emitSessionEvent({ id: 'plain-agent' }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  assert.equal(rt.live.has('plain-agent'), false)

  // Group owner progress events invoke rt.touchRoomTurn before dispatching the event handler.
  const touched = []
  rt.groupOwners.set('m1', { roomId: 'r1', botId: 'm1' })
  rt.touchRoomTurn = id => touched.push(id)
  emitSessionEvent({ id: 'm1' }, { type: 'turn/start', data: { turn: 1 } })
  emitSessionEvent({ id: 'm1' }, { type: 'tool/call', data: { callId: 'c1', name: 'Read', arguments: {} } })
  assert.equal(touched.includes('m1'), true)
  assert.equal(rt.live.get('m1')?.calls?.size, 1)

  // step/end clears stale step-scoped calls while leaving the active turn intact.
  emitSessionEvent({ id: 'm1' }, { type: 'step/end', data: {} })
  assert.equal(rt.live.get('m1')?.calls?.size ?? 0, 0)
  assert.equal(rt.live.get('m1')?.turn, 1)
})

test('handleTurnEnd early-exit paths: steer-cut carry-over, suppressed turn, and switched past-owner', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-turns-end-paths-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const { ctx, rt, emitSessionEvent } = openTurnsRuntime(home)
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })

  // 1. STEER_CUT early exit preserves carry-over texts, resets turn, and skips normal reply settlement.
  const calls = []
  rt.dropRoomStepEcho = id => calls.push(['dropRoomStepEcho', id])
  rt.clearGroupPresented = id => calls.push(['clearGroupPresented', id])
  rt.settleRoomReports = roomId => { calls.push(['settleRoomReports', roomId]); return Promise.resolve() }
  rt.groupOwners.set('m1', { roomId: 'r1', botId: 'm1' })

  emitSessionEvent({ id: 'm1' }, { type: 'turn/start', data: { turn: 1 } })
  const steerEntry = rt.liveOf('m1')
  steerEntry.texts = ['first', 'second']
  rt.markSteerCut('m1')
  steerEntry.texts.push('after-cut')

  emitSessionEvent({ id: 'm1' }, {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'hook', reason: STEER_CUT } } },
  })
  assert.equal(steerEntry.turn, undefined)
  assert.deepEqual(steerEntry.carry?.texts, ['first', 'second'])
  assert.equal(steerEntry.carry?.userInput, true)
  assert.deepEqual(calls, [
    ['dropRoomStepEcho', 'm1'],
    ['clearGroupPresented', 'm1'],
  ])

  // 2. Suppressed turn early exit resolves uncommitted claimed room waiters and skips reply delivery.
  calls.length = 0
  let settledValue = 'unset'
  rt.roomWaiters.set('ex-suppressed', {
    sessionId: 'm1',
    resolve: value => { settledValue = value },
    fail: () => { settledValue = 'failed' },
  })
  emitSessionEvent({ id: 'm1' }, { type: 'turn/start', data: { turn: 2 } })
  const supEntry = rt.liveOf('m1')
  supEntry.suppressedToolJobs = true
  supEntry.claimed = [{ role: 'room', exchangeId: 'ex-suppressed' }]
  supEntry.joined = []
  supEntry.later = []

  emitSessionEvent({ id: 'm1' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  assert.equal(supEntry.turn, undefined)
  assert.equal(settledValue, null)
  assert.equal(rt.roomWaiters.has('ex-suppressed'), false)
  assert.deepEqual(calls.slice(0, 2), [
    ['dropRoomStepEcho', 'm1'],
    ['clearGroupPresented', 'm1'],
  ])

  // 3. Switched session (past owner) passes the unowned-session guard via switchedEnd and exits early.
  calls.length = 0
  rt.pastOwners.set('old-part', { botId: 'm1', roomId: 'r1' })
  const switchedEntry = rt.liveOf('old-part')
  switchedEntry.turn = 4
  switchedEntry.switched = true

  emitSessionEvent({ id: 'old-part' }, { type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } })
  assert.equal(switchedEntry.turn, undefined)
  assert.equal(switchedEntry.switched, false)
  assert.equal(switchedEntry.lastSwitched, true)
  assert.deepEqual(calls, [['dropRoomStepEcho', 'old-part']])
})
