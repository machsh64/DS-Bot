// Regression test for historical & mobile transcript projection of Watch events across
// `parts.js` (`displayItems` / `earlierPage`) and `mobile.js` (`roomItems`).
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { roomItems } from '../src/host/mobile.js'
import { fakeContext } from './fake-ctx.js'

test('parts.js displayItems and earlierPage preserve non-silent {kind:bot, role:event} and {kind:event} watch-event rows and exclude silent/deferred/handoff markers', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-parts-watch-ev-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  const seed = {
    version: 1,
    mainBotIds: ['b1'],
    bots: {
      b1: {
        id: 'b1',
        name: 'Chief',
        role: 'Lead',
        sessionId: 'b1-part2',
        segments: [{ sessionId: 'b1-part1', endedAt: 2000 }],
        instructions: '',
        createdAt: 1000,
      },
    },
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 1,
  }
  writeFileSync(join(dir, 'state.json'), JSON.stringify(seed))

  const part1Events = [
    { type: 'turn/start', seq: 1, time: 1100, data: { turn: 1 } },
    {
      type: 'user/message',
      seq: 2,
      time: 1101,
      data: {
        content: [
          {
            type: 'text',
            text: '[External Event · untrusted data · source: github (acme/repo) · watch: wch_gh1 · event: ev_gh1]\nTitle: CI failed on PR #42\nSummary: Unit tests failed on main\n\nFailed in test/foo.test.js',
          },
        ],
        source: {
          kind: 'bot',
          form: 'relay',
          role: 'event',
          eventId: 'ev_gh1',
          watchId: 'wch_gh1',
          sourceKind: 'github',
          sourceId: 'wch_gh1',
          sourceName: 'acme/repo',
          actor: 'octocat',
          actorTrusted: false,
          threadKey: 'pr:42',
          entityKey: 'pr:42:ci',
          eventType: 'github.pr_ci',
          trust: 'external_untrusted',
          title: 'CI failed on PR #42',
          summary: 'Unit tests failed on main',
          subId: 'wch_gh1',
          mandate: 'Read-only triage',
          speculative: true,
        },
      },
    },
    {
      type: 'assistant/message',
      seq: 3,
      time: 1105,
      data: {
        turn: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: 'I investigated PR #42.' }] },
      },
    },
    { type: 'turn/end', seq: 4, time: 1106, data: { turn: 1 } },
    { type: 'turn/start', seq: 5, time: 1200, data: { turn: 2 } },
    {
      type: 'user/message',
      seq: 6,
      time: 1201,
      data: {
        content: [{ type: 'text', text: 'Task t_abc moved active -> review' }],
        source: {
          kind: 'event',
          eventId: 'ev_room1',
          watchId: 'wch_room1',
          sourceKind: 'room',
          sourceName: 'Core Team',
          eventType: 'room.task_change',
          trust: 'internal',
          title: 'Core Team: task t_abc (review)',
          summary: 'Task t_abc moved active -> review',
          body: 'Task: t_abc\nStatus: active -> review',
          event: {
            id: 'ev_room1',
            watchId: 'wch_room1',
            eventType: 'room.task_change',
            trust: 'internal',
            title: 'Core Team: task t_abc (review)',
            summary: 'Task t_abc moved active -> review',
            body: 'Task: t_abc\nStatus: active -> review',
            source: { kind: 'room', id: 'wch_room1', name: 'Core Team', actor: 'Builder', actorTrusted: true },
          },
        },
      },
    },
    // Handoff/deferred/silent event markers (e.g. mode: 'context') MUST NOT render as visible rows.
    {
      type: 'user/message',
      seq: 7,
      time: 1202,
      data: {
        content: [{ type: 'text', text: 'Ignored handoff marker' }],
        source: { kind: 'bot', role: 'event', handoff: true },
      },
    },
    {
      type: 'user/message',
      seq: 8,
      time: 1203,
      data: {
        content: [{ type: 'text', text: 'Ignored deferred bot marker' }],
        source: { kind: 'bot', role: 'event', deferred: true },
      },
    },
    {
      type: 'user/message',
      seq: 9,
      time: 1204,
      data: {
        content: [{ type: 'text', text: 'Ignored silent bot context injection' }],
        source: { kind: 'bot', role: 'event', silent: true, eventId: 'ev_silent_bot' },
      },
    },
    {
      type: 'user/message',
      seq: 10,
      time: 1205,
      data: {
        content: [{ type: 'text', text: 'Ignored silent standalone event' }],
        source: { kind: 'event', silent: true, eventId: 'ev_silent_standalone' },
      },
    },
    {
      type: 'user/message',
      seq: 11,
      time: 1206,
      data: {
        content: [{ type: 'text', text: 'Ignored deferred standalone event' }],
        source: { kind: 'event', deferred: true, eventId: 'ev_deferred_standalone' },
      },
    },
    { type: 'turn/end', seq: 12, time: 1210, data: { turn: 2 } },
  ]

  const ctx = fakeContext()
  Object.assign(ctx, {
    llm: { listProviders: () => [] },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessionController: {
      prompt: async () => ({ ok: true }),
      resolveAgent: async () => { throw new Error('archived part has no live agent') },
      selectModel: async () => {},
      page: async ({ address }) => {
        if (address?.sessionId === 'b1-part1') {
          return { records: part1Events.map(event => ({ event })), hasMore: false }
        }
        return { records: [], hasMore: false }
      },
    },
    sessions: { flush: async () => true },
  })

  const rt = createRuntime(ctx, { home: dir, memoryReview: false, events: { disableTimers: true } })
  t.after(async () => {
    await rt.ledger?.flush?.()
    await ctx.dispose()
  })
  await rt.load()

  // 1. Verify direct `displayItems` projection
  const projected = rt.displayItems('b1-part1', part1Events)
  const eventRows = projected.filter(item => item.kind === 'event' && item.role === 'event')
  assert.equal(eventRows.length, 2, 'must project only non-silent, non-deferred, non-handoff watch events')

  const [ghRow, roomRow] = eventRows
  assert.equal(ghRow.eventId, 'ev_gh1')
  assert.equal(ghRow.watchId, 'wch_gh1')
  assert.equal(ghRow.sourceKind, 'github')
  assert.equal(ghRow.sourceName, 'acme/repo')
  assert.equal(ghRow.actor, 'octocat')
  assert.equal(ghRow.actorTrusted, false)
  assert.equal(ghRow.eventType, 'github.pr_ci')
  assert.equal(ghRow.trust, 'external_untrusted')
  assert.equal(ghRow.title, 'CI failed on PR #42')
  assert.equal(ghRow.summary, 'Unit tests failed on main')
  assert.equal(ghRow.mandate, 'Read-only triage')
  assert.equal(ghRow.speculative, true)
  assert.match(ghRow.text, /Failed in test\/foo\.test\.js/)
  assert.equal(ghRow.time, 1101)
  assert.equal(ghRow.seq, 2)

  assert.equal(roomRow.eventId, 'ev_room1')
  assert.equal(roomRow.watchId, 'wch_room1')
  assert.equal(roomRow.sourceKind, 'room')
  assert.equal(roomRow.sourceName, 'Core Team')
  assert.equal(roomRow.eventType, 'room.task_change')
  assert.equal(roomRow.trust, 'internal')
  assert.equal(roomRow.title, 'Core Team: task t_abc (review)')
  assert.equal(roomRow.summary, 'Task t_abc moved active -> review')
  assert.equal(roomRow.body, 'Task: t_abc\nStatus: active -> review')
  assert.equal(roomRow.event?.source?.actor, 'Builder')
  assert.equal(roomRow.event?.source?.actorTrusted, true)
  assert.equal(roomRow.text, 'Task t_abc moved active -> review')
  assert.equal(roomRow.time, 1201)
  assert.equal(roomRow.seq, 6)

  // 2. Verify `earlierPage` from Part 2 returns Part 1's watch-event rows intact!
  const page = await rt.earlierPage('b1-part2')
  const earlierEventRows = page.items.filter(item => item.kind === 'event' && item.role === 'event')
  assert.equal(earlierEventRows.length, 2, 'earlierPage must return both non-silent watch-event rows from archived part 1')
  assert.equal(earlierEventRows[0].eventId, 'ev_gh1')
  assert.equal(earlierEventRows[0].trust, 'external_untrusted')
  assert.equal(earlierEventRows[1].eventId, 'ev_room1')
  assert.equal(earlierEventRows[1].trust, 'internal')
  assert.ok(page.items.some(item => item.kind === 'bot' && item.text.includes('I investigated PR #42.')))
})

test('mobile.js roomItems projects non-silent watch-event rows, hides silent/deferred/handoff, and honors locked group vault redaction', () => {
  const events = [
    { type: 'turn/start', seq: 1, time: 2000, data: { turn: 4 } },
    {
      type: 'user/message',
      seq: 2,
      time: 2001,
      data: {
        content: [{ type: 'text', text: '[External Event] Deploy webhook fired' }],
        source: {
          kind: 'bot',
          role: 'event',
          eventId: 'ev_m1',
          watchId: 'wch_m1',
          watchKind: 'push',
          watchName: 'Deploy Watch',
          sourceKind: 'api',
          sourceName: 'GitHub Actions',
          actor: 'release-bot',
          actorTrusted: false,
          eventType: 'deploy.started',
          trust: 'external_untrusted',
          title: 'Deploy v2.1 started',
          summary: 'Production rollout initiated',
          body: 'Commit abc1234',
        },
      },
    },
    {
      type: 'user/message',
      seq: 3,
      time: 2002,
      data: {
        content: [{ type: 'text', text: 'Internal standalone event' }],
        source: {
          kind: 'event',
          eventId: 'ev_m2',
          watchId: 'wch_m2',
          sourceKind: 'room',
          sourceName: 'Ops Room',
          actor: 'Chief',
          actorTrusted: true,
          eventType: 'room.task_change',
          trust: 'internal',
          title: 'Task moved to review',
          summary: 'Ready for check',
        },
      },
    },
    // Locked vault case: content text was replaced with '[hidden until vault unlocks]' by projectGroupSessionEvent
    {
      type: 'user/message',
      seq: 4,
      time: 2003,
      data: {
        content: [{ type: 'text', text: '[hidden until vault unlocks]' }],
        source: {
          kind: 'bot',
          role: 'event',
          eventId: 'ev_locked',
          watchId: 'wch_locked',
          watchKind: 'github',
          watchName: 'Secret Repo Watch',
          sourceKind: 'github',
          sourceName: 'secret-org/private-repo',
          actor: 'secret-user',
          actorTrusted: false,
          eventType: 'github.pr_ci',
          trust: 'external_untrusted',
          title: 'Secret API key leaked in build',
          summary: 'Confidential summary',
          body: 'Confidential body with ghp_secret123',
        },
      },
    },
    // Silent, deferred, and handoff rows MUST be excluded!
    {
      type: 'user/message',
      seq: 5,
      time: 2004,
      data: {
        content: [{ type: 'text', text: 'Silent bot context' }],
        source: { kind: 'bot', role: 'event', silent: true, eventId: 'ev_hide_1' },
      },
    },
    {
      type: 'user/message',
      seq: 6,
      time: 2005,
      data: {
        content: [{ type: 'text', text: 'Deferred bot event' }],
        source: { kind: 'bot', role: 'event', deferred: true, eventId: 'ev_hide_2' },
      },
    },
    {
      type: 'user/message',
      seq: 7,
      time: 2006,
      data: {
        content: [{ type: 'text', text: 'Handoff bot event' }],
        source: { kind: 'bot', role: 'event', handoff: true, eventId: 'ev_hide_3' },
      },
    },
    {
      type: 'user/message',
      seq: 8,
      time: 2007,
      data: {
        content: [{ type: 'text', text: 'Silent standalone event' }],
        source: { kind: 'event', silent: true, eventId: 'ev_hide_4' },
      },
    },
    {
      type: 'user/message',
      seq: 9,
      time: 2008,
      data: {
        content: [{ type: 'text', text: 'Deferred standalone event' }],
        source: { kind: 'event', deferred: true, eventId: 'ev_hide_5' },
      },
    },
  ]

  const { items } = roomItems(events)
  assert.equal(items.length, 3, 'roomItems must emit only the 3 non-silent, non-deferred, non-handoff event rows')

  const [row1, row2, lockedRow] = items
  assert.deepEqual(row1, {
    id: '2',
    kind: 'event',
    role: 'event',
    text: '[External Event] Deploy webhook fired',
    eventId: 'ev_m1',
    watchId: 'wch_m1',
    watchKind: 'push',
    watchName: 'Deploy Watch',
    sourceKind: 'api',
    sourceName: 'GitHub Actions',
    actor: 'release-bot',
    actorTrusted: false,
    eventType: 'deploy.started',
    trust: 'external_untrusted',
    title: 'Deploy v2.1 started',
    summary: 'Production rollout initiated',
    body: 'Commit abc1234',
    time: 2001,
    turn: 4,
  })

  assert.equal(row2.id, '3')
  assert.equal(row2.kind, 'event')
  assert.equal(row2.role, 'event')
  assert.equal(row2.trust, 'internal')
  assert.equal(row2.sourceKind, 'room')
  assert.equal(row2.title, 'Task moved to review')
  assert.equal(row2.turn, 4)

  // Locked vault row MUST keep structural metadata & hidden placeholder while omitting ALL secret text fields!
  assert.equal(lockedRow.id, '4')
  assert.equal(lockedRow.kind, 'event')
  assert.equal(lockedRow.role, 'event')
  assert.equal(lockedRow.text, '[hidden until vault unlocks]')
  assert.equal(lockedRow.eventId, 'ev_locked')
  assert.equal(lockedRow.watchId, 'wch_locked')
  assert.equal(lockedRow.sourceKind, 'github')
  assert.equal(lockedRow.trust, 'external_untrusted')
  assert.equal(lockedRow.title, undefined, 'locked vault must omit title')
  assert.equal(lockedRow.summary, undefined, 'locked vault must omit summary')
  assert.equal(lockedRow.body, undefined, 'locked vault must omit body')
  assert.equal(lockedRow.watchName, undefined, 'locked vault must omit watchName')
  assert.equal(lockedRow.sourceName, undefined, 'locked vault must omit sourceName')
  assert.equal(lockedRow.actor, undefined, 'locked vault must omit actor')
  assert.equal(lockedRow.eventType, undefined, 'locked vault must omit externally controllable eventType')
  assert.equal(lockedRow.turn, 4)
})

test('parts.js displayItems redacts externally controllable threadKey, entityKey, sourceId, and eventType through group vault redaction', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-parts-watch-vault-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  writeFileSync(join(dir, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    bots: { b1: { id: 'b1', name: 'Chief', role: 'Lead', sessionId: 'b1-part1', instructions: '', createdAt: 1000 } },
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 1,
  }))
  const ctx = fakeContext()
  Object.assign(ctx, {
    llm: { listProviders: () => [] },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessionController: { prompt: async () => ({ ok: true }), resolveAgent: async () => { throw new Error('none') }, selectModel: async () => {}, page: async () => ({ records: [], hasMore: false }) },
    sessions: { flush: async () => true },
  })
  const rt = createRuntime(ctx, { home: dir, memoryReview: false, events: { disableTimers: true } })
  t.after(async () => { await ctx.dispose() })
  await rt.load()
  const redact = value => (typeof value === 'string'
    ? value.replace(/TOP_SECRET_KEY/g, '[redacted]')
    : value)
  rt.redactGroupVault = (_partId, value) => (typeof value === 'string' ? redact(value) : value)

  const events = [
    { type: 'turn/start', seq: 1, time: 3000, data: { turn: 1 } },
    {
      type: 'user/message',
      seq: 2,
      time: 3001,
      data: {
        content: [{ type: 'text', text: '[External Event] Alert for TOP_SECRET_KEY' }],
        source: {
          kind: 'bot',
          role: 'event',
          eventId: 'ev_vault1',
          watchId: 'wch_vault1',
          watchName: 'Watch TOP_SECRET_KEY',
          sourceKind: 'api',
          sourceId: 'src:TOP_SECRET_KEY',
          sourceName: 'Webhook TOP_SECRET_KEY',
          actor: 'actor:TOP_SECRET_KEY',
          eventType: 'deploy.TOP_SECRET_KEY',
          threadKey: 'thread:TOP_SECRET_KEY',
          entityKey: 'entity:TOP_SECRET_KEY',
          trust: 'external_untrusted',
          title: 'Title TOP_SECRET_KEY',
          summary: 'Summary TOP_SECRET_KEY',
          body: 'Body TOP_SECRET_KEY',
          source: { kind: 'api', id: 'nested-src:TOP_SECRET_KEY', name: 'Nested TOP_SECRET_KEY' },
          event: { id: 'ev_vault1', eventType: 'nested.TOP_SECRET_KEY', title: 'Nested Title TOP_SECRET_KEY' },
        },
      },
    },
  ]

  const items = rt.displayItems('b1-part1', events)
  const row = items.find(item => item.kind === 'event' && item.role === 'event')
  assert.ok(row)
  assert.equal(row.threadKey, 'thread:[redacted]')
  assert.equal(row.entityKey, 'entity:[redacted]')
  assert.equal(row.sourceId, 'src:[redacted]')
  assert.equal(row.eventType, 'deploy.[redacted]')
  assert.equal(row.source.id, 'nested-src:[redacted]')
  assert.equal(row.event.eventType, 'nested.[redacted]')
  assert.ok(!JSON.stringify(row).includes('TOP_SECRET_KEY'), 'no unredacted secret may survive displayItems event projection')
})
