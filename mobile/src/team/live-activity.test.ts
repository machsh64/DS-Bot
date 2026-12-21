import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TeamState } from '../connection.ts'
import { setLang, t } from '../ui/i18n.ts'
import {
  buildLiveActivityPreviewPayload,
  describeLiveActivityStatus,
  emptyLiveActivitySnapshot,
  LIVE_ACCENTS,
  LIVE_SETTLE_MS,
  reduceLiveActivity,
  type LiveActivityStatus,
} from './live-activity.ts'

const DEFAULT_PREFS = { enabled: true, liveActivity: true, preview: true }

function baseTeam(overrides: Partial<TeamState> = {}): TeamState {
  return {
    revision: 1,
    bots: [
      { id: 'b1', name: 'Chief', sessionId: 's1', avatar: { shape: 'whale' }, preview: 'All checks passed.' },
      { id: 'b2', name: 'Coder', sessionId: 's2', avatar: { shape: 'hex' }, preview: 'Build finished.' },
    ],
    rooms: [
      { id: 'r1', name: 'Release room', named: true, sessionId: 'sr1', members: ['b1', 'b2'], preview: 'Ready to ship' },
    ],
    work: { bots: {}, rooms: {}, agents: {}, approvals: [], waiting: {}, turns: {} },
    activity: {},
    ...overrides,
  }
}

test('disabled liveActivity or disabled master notifications always clears and resets snapshot', () => {
  const runningTeam = baseTeam({
    work: { bots: { b1: { tool: 'run_command', said: 'Running tests' } }, turns: { s1: 1_700_000_000_000 } },
  })
  const offLive = reduceLiveActivity(runningTeam, {
    hostId: 'h1',
    prefs: { enabled: true, liveActivity: false, preview: true },
    locale: 'en',
    isForeground: false,
    nowMs: 1_700_000_010_000,
  })
  assert.deepEqual(offLive.payload, { enabled: false, active: false, locale: 'en' })
  assert.deepEqual(offLive.nextSnapshot, emptyLiveActivitySnapshot())

  const offMaster = reduceLiveActivity(runningTeam, {
    hostId: 'h1',
    prefs: { enabled: false, liveActivity: true, preview: true },
    locale: 'zh',
    isForeground: false,
    nowMs: 1_700_000_010_000,
  })
  assert.deepEqual(offMaster.payload, { enabled: false, active: false, locale: 'zh' })
})

test('priority hierarchy: urgent waiting (decide/fix) preempts running, while suggest learning does not', () => {
  const withLearningOnly = baseTeam({
    work: { bots: { b1: { tool: 'read_file', target: 'README.md' } }, turns: { s1: 1_700_000_000_000 } },
    inbox: {
      count: 1,
      counts: { decide: 0, fix: 0, suggest: 1 },
      items: [{ id: 'learning:l1', kind: 'learning', group: 'suggest', ref: 'l1', at: 1_700_000_005_000, botId: 'b1', text: 'Update AGENTS.md' }],
    },
  })
  const runningResult = reduceLiveActivity(withLearningOnly, {
    hostId: 'h1',
    prefs: DEFAULT_PREFS,
    locale: 'en',
    isForeground: false,
    nowMs: 1_700_000_010_000,
  })
  assert.equal(runningResult.payload.active, true)
  assert.equal(runningResult.payload.kind, 'running')
  assert.equal(runningResult.payload.title, 'Chief')
  assert.equal(runningResult.payload.accentHex, LIVE_ACCENTS.running)
  assert.equal(runningResult.payload.sinceMs, 1_700_000_000_000)

  const withApprovalAndRunning = baseTeam({
    work: {
      bots: { b1: { tool: 'run_command', said: 'Running deploy' } },
      approvals: [{ id: 'a1', sessionId: 's2', botId: 'b2', tool: 'bash', reason: 'rm -rf dist', at: 1_700_000_008_000, answerable: true }],
    },
    inbox: {
      count: 1,
      counts: { decide: 1, fix: 0, suggest: 0 },
      items: [{ id: 'approval:a1', kind: 'approval', group: 'decide', ref: 'a1', at: 1_700_000_008_000, botId: 'b2', tool: 'bash', text: 'rm -rf dist' }],
    },
  })
  const waitingResult = reduceLiveActivity(withApprovalAndRunning, {
    hostId: 'h1',
    prefs: DEFAULT_PREFS,
    locale: 'en',
    isForeground: false,
    nowMs: 1_700_000_010_000,
  })
  assert.equal(waitingResult.payload.active, true)
  assert.equal(waitingResult.payload.kind, 'waiting')
  assert.equal(waitingResult.payload.title, 'Coder')
  assert.equal(waitingResult.payload.badgeCount, 0)
  assert.equal(waitingResult.payload.accentHex, LIVE_ACCENTS.waiting)
  assert.equal(waitingResult.payload.deepLink, 'dsbot://open?kind=bot&id=b2&host=h1')
  assert.equal(waitingResult.payload.chip, 'Needs you')
  assert.equal(waitingResult.payload.focusChip, 'Ask')
  // Still tracks the concurrently running Bot so settle works once waiting clears.
  assert.equal(waitingResult.nextSnapshot.tracked.length, 1)
  assert.equal(waitingResult.nextSnapshot.tracked[0].targetId, 'b1')
})

test('multiple urgent waiting items aggregate to Needs you with badgeCount and inbox deep link', () => {
  const multiWaiting = baseTeam({
    inbox: {
      count: 3,
      counts: { decide: 2, fix: 1, suggest: 0 },
      items: [
        { id: 'blocked:b2', kind: 'blocked', group: 'fix', ref: 'b2', at: 1_700_000_001_000, botId: 'b2', text: 'QUOTA', status: 429 },
        { id: 'approval:a1', kind: 'approval', group: 'decide', ref: 'a1', at: 1_700_000_005_000, botId: 'b1', tool: 'bash', text: 'deploy' },
        { id: 'question:q1', kind: 'question', group: 'decide', ref: 'q1', at: 1_700_000_009_000, roomId: 'r1', botId: 'b1', text: 'Ship now?' },
      ],
    },
  })
  const resZh = reduceLiveActivity(multiWaiting, {
    hostId: 'h9',
    prefs: DEFAULT_PREFS,
    locale: 'zh',
    isForeground: false,
    nowMs: 1_700_000_010_000,
  })
  assert.equal(resZh.payload.kind, 'waiting')
  assert.equal(resZh.payload.title, '等你处理')
  // The aggregated card keeps the primary target's own character for its avatar glyph.
  assert.equal(resZh.payload.character, 'room')
  assert.equal(resZh.payload.badgeCount, 2)
  assert.equal(resZh.payload.deepLink, 'dsbot://open?kind=needs&host=h9')
  assert.equal(resZh.payload.chip, '待处理')
  assert.equal(resZh.payload.focusChip, '待办')
  assert.ok((resZh.payload.focusChip?.length ?? 0) >= 2 && (resZh.payload.focusChip?.length ?? 0) <= 6)
  assert.ok(resZh.payload.publicText?.includes('3'))
})

test('waiting payload carries the island breakdown, bot count and a clean lead line', () => {
  const multiWaiting = baseTeam({
    inbox: {
      count: 4,
      counts: { decide: 3, fix: 1, suggest: 0 },
      items: [
        { id: 'blocked:b2', kind: 'blocked', group: 'fix', ref: 'b2', at: 1_700_000_001_000, botId: 'b2', text: 'QUOTA', status: 429 },
        { id: 'approval:a1', kind: 'approval', group: 'decide', ref: 'a1', at: 1_700_000_005_000, botId: 'b1', tool: 'run_command', text: 'deploy' },
        { id: 'question:q1', kind: 'question', group: 'decide', ref: 'q1', at: 1_700_000_009_000, roomId: 'r1', botId: 'b1', text: 'Ship now?' },
        { id: 'secret:k1', kind: 'secret', group: 'decide', ref: 'k1', at: 1_700_000_004_000, botId: 'b1', text: 'TOKEN' },
      ],
    },
  })
  const res = reduceLiveActivity(multiWaiting, {
    hostId: 'h9',
    prefs: DEFAULT_PREFS,
    locale: 'zh',
    isForeground: false,
    nowMs: 1_700_000_010_000,
  })
  assert.equal(res.payload.kind, 'waiting')
  assert.deepEqual(res.payload.waitGroups?.map(group => [group.kind, group.count]), [
    ['approval', 1],
    ['question', 1],
    ['secret', 1],
    ['other', 1],
  ])
  assert.equal(res.payload.waitSuffix, '项等你处理')
  assert.equal(res.payload.waitBotsText, '2 个 Bot')
  assert.equal(res.payload.leadName, 'Release room')
  assert.equal(res.payload.leadText, 'Ship now?')
})

test('island avatar shape and ink follow the Bot look (alias + own color)', () => {
  const team = baseTeam({
    bots: [{ id: 'b2', name: 'Coder', sessionId: 's2', color: 'cyan', avatar: { shape: 'hex' } }],
    work: { bots: { b2: { tool: 'run_command', said: 'Running tests' } }, rooms: {}, agents: {}, approvals: [], waiting: {}, turns: {} },
  })
  const res = reduceLiveActivity(team, {
    hostId: 'h1',
    prefs: DEFAULT_PREFS,
    locale: 'zh',
    isForeground: false,
    nowMs: 1_700_000_010_000,
  })
  assert.equal(res.payload.kind, 'running')
  assert.equal(res.payload.character, 'bloom') // hex is the legacy alias of the bloom shape
  assert.equal(res.payload.avatarColor, '#0891B2') // cyan, dark-theme ink
})

test('running payload names the other concurrent work for the island footer', () => {
  const team = baseTeam({
    work: {
      bots: { b2: { tool: 'run_command', said: 'Running tests' } },
      rooms: { r1: [{ botId: 'b1', tool: 'web_search', target: 'docs' }] },
      agents: {},
      approvals: [],
      waiting: {},
      turns: {},
    },
  })
  const res = reduceLiveActivity(team, {
    hostId: 'h1',
    prefs: DEFAULT_PREFS,
    locale: 'zh',
    isForeground: false,
    nowMs: 1_700_000_010_000,
  })
  assert.equal(res.payload.kind, 'running')
  assert.equal(res.payload.badgeCount, 1)
  assert.equal(res.payload.othersText, '还有 1 个 Bot 也在跑')
})

test('multi-bot and group concurrent work aggregates cleanly, prefers activeChat, and preserves stable chronometer & eventId', () => {
  const team = baseTeam({
    bots: [
      { id: 'b1', name: 'Chief', sessionId: 's1', avatar: { shape: 'whale' } },
      { id: 'b2', name: 'Coder', sessionId: 's2', avatar: { shape: 'hex' }, tasks: [{ id: 't1', title: 'Index repo', status: 'running', sessionId: 'st1', startedAt: 1_700_000_003_000 }] },
    ],
    work: {
      bots: { b1: { tool: 'web_search', target: 'ActivityKit' } },
      rooms: { r1: [{ botId: 'b2', tool: 'write_file', note: 'Updating notes' }] },
      turns: { s1: 1_700_000_001_000, sr1: 1_700_000_002_000 },
    },
  })
  const first = reduceLiveActivity(team, {
    hostId: 'h1',
    prefs: DEFAULT_PREFS,
    locale: 'en',
    isForeground: false,
    activeChat: { kind: 'bot', id: 'b1' },
    nowMs: 1_700_000_010_000,
  })
  assert.equal(first.payload.kind, 'running')
  assert.equal(first.payload.title, 'Chief')
  assert.equal(first.payload.badgeCount, 2) // b1 + r1 + b2 background task = 3 total, 2 extra
  assert.equal(first.payload.othersText, '2 Bots also working')
  assert.equal(first.payload.sinceMs, 1_700_000_001_000)
  assert.equal(first.payload.deepLink, 'dsbot://open?kind=bot&id=b1&host=h1')
  assert.match(first.payload.text ?? '', /Searching online · ActivityKit/)

  // Tool changes mid-turn: text updates, but sinceMs and eventId stay stable so dismissed iOS episode does not resurface.
  const nextTeam = baseTeam({
    ...team,
    work: {
      ...team.work,
      bots: { b1: { tool: 'write_file', target: 'live-activity.ts' } },
    },
  })
  const second = reduceLiveActivity(nextTeam, {
    hostId: 'h1',
    prefs: DEFAULT_PREFS,
    locale: 'en',
    isForeground: false,
    activeChat: { kind: 'bot', id: 'b1' },
    prevSnapshot: first.nextSnapshot,
    nowMs: 1_700_000_020_000,
  })
  assert.equal(second.payload.sinceMs, first.payload.sinceMs)
  assert.equal(second.payload.eventId, first.payload.eventId)
  assert.match(second.payload.text ?? '', /Writing a file · live-activity\.ts/)
})

test('preview=false strictly redacts sensitive tool targets, secret names, and snippets from text and publicText', () => {
  const secretTeam = baseTeam({
    inbox: {
      count: 1,
      counts: { decide: 1, fix: 0, suggest: 0 },
      items: [{ id: 'secret:k1', kind: 'secret', group: 'decide', ref: 'k1', at: 1_700_000_005_000, botId: 'b1', text: 'STRIPE_LIVE_SECRET' }],
    },
  })
  const hiddenWait = reduceLiveActivity(secretTeam, {
    hostId: 'h1',
    prefs: { enabled: true, liveActivity: true, preview: false },
    locale: 'en',
    isForeground: false,
    nowMs: 1_700_000_010_000,
  })
  assert.equal(hiddenWait.payload.preview, false)
  assert.equal(hiddenWait.payload.text, 'Waiting for a secret')
  assert.equal(hiddenWait.payload.publicText, 'Waiting for a secret')
  assert.equal(hiddenWait.payload.text?.includes('STRIPE_LIVE_SECRET'), false)

  const shownWait = reduceLiveActivity(secretTeam, {
    hostId: 'h1',
    prefs: { enabled: true, liveActivity: true, preview: true },
    locale: 'en',
    isForeground: false,
    nowMs: 1_700_000_010_000,
  })
  assert.ok(shownWait.payload.text?.includes('STRIPE_LIVE_SECRET'))
  // publicText remains safe for lock-screen VISIBILITY_PRIVATE even when preview=true.
  assert.equal(shownWait.payload.publicText, 'Waiting for a secret')

  const runningSecretCmd = baseTeam({
    work: { bots: { b1: { tool: 'run_command', note: 'Exporting PRIVATE_KEY.pem', target: 'PRIVATE_KEY.pem' } } },
  })
  const hiddenRun = reduceLiveActivity(runningSecretCmd, {
    hostId: 'h1',
    prefs: { enabled: true, liveActivity: true, preview: false },
    locale: 'en',
    isForeground: false,
    nowMs: 1_700_000_010_000,
  })
  assert.equal(hiddenRun.payload.text, 'Working on your request')
  assert.equal(hiddenRun.payload.publicText, 'Working on your request')
  assert.equal(hiddenRun.payload.text?.includes('PRIVATE_KEY'), false)
})

test('running -> idle emits 15s done or failed settle, expires cleanly, and suppresses on foreground active chat', () => {
  const t0 = 1_700_000_000_000
  const running = reduceLiveActivity(
    baseTeam({ work: { bots: { b1: { tool: 'read_file' } }, turns: { s1: t0 } } }),
    { hostId: 'h1', prefs: DEFAULT_PREFS, locale: 'en', isForeground: false, nowMs: t0 + 1_000 },
  )

  // Background finish -> emits done for LIVE_SETTLE_MS (15s)
  const done1 = reduceLiveActivity(baseTeam(), {
    hostId: 'h1',
    prefs: DEFAULT_PREFS,
    locale: 'en',
    isForeground: false,
    prevSnapshot: running.nextSnapshot,
    nowMs: t0 + 5_000,
  })
  assert.equal(done1.payload.active, true)
  assert.equal(done1.payload.kind, 'done')
  assert.equal(done1.payload.accentHex, LIVE_ACCENTS.done)
  assert.equal(done1.payload.chip, 'Done')
  assert.equal(done1.payload.focusChip, 'Done')
  assert.equal(done1.settleDelayMs, LIVE_SETTLE_MS)

  // Still held at +10s with remaining delay
  const doneMid = reduceLiveActivity(baseTeam(), {
    hostId: 'h1',
    prefs: DEFAULT_PREFS,
    locale: 'en',
    isForeground: false,
    prevSnapshot: done1.nextSnapshot,
    nowMs: t0 + 15_000,
  })
  assert.equal(doneMid.payload.active, true)
  assert.equal(doneMid.payload.eventId, done1.payload.eventId)
  assert.equal(doneMid.settleDelayMs, 5_000)

  // User opens that exact chat in foreground -> settle clears immediately
  const openedInFg = reduceLiveActivity(baseTeam(), {
    hostId: 'h1',
    prefs: DEFAULT_PREFS,
    locale: 'en',
    isForeground: true,
    activeChat: { kind: 'bot', id: 'b1' },
    prevSnapshot: doneMid.nextSnapshot,
    nowMs: t0 + 16_000,
  })
  assert.equal(openedInFg.payload.active, false)

  // Expired after 15s -> idle
  const expired = reduceLiveActivity(baseTeam(), {
    hostId: 'h1',
    prefs: DEFAULT_PREFS,
    locale: 'en',
    isForeground: false,
    prevSnapshot: done1.nextSnapshot,
    nowMs: t0 + 5_000 + LIVE_SETTLE_MS,
  })
  assert.equal(expired.payload.active, false)

  // Direct foreground suppression when finishing on active chat
  const fgSuppressed = reduceLiveActivity(baseTeam(), {
    hostId: 'h1',
    prefs: DEFAULT_PREFS,
    locale: 'en',
    isForeground: true,
    activeChat: { kind: 'bot', id: 'b1' },
    prevSnapshot: running.nextSnapshot,
    nowMs: t0 + 5_000,
  })
  assert.equal(fgSuppressed.payload.active, false)

  // Failure detection via new failure record
  const failedTeam = baseTeam({
    bots: [
      { id: 'b1', name: 'Chief', sessionId: 's1', latestTurn: 4, failures: { s1: { turn: 4, code: 'TIMEOUT', message: 'Model timed out', at: t0 + 4_500 } } },
    ],
  })
  const failedRes = reduceLiveActivity(failedTeam, {
    hostId: 'h1',
    prefs: DEFAULT_PREFS,
    locale: 'zh',
    isForeground: false,
    prevSnapshot: running.nextSnapshot,
    nowMs: t0 + 5_000,
  })
  assert.equal(failedRes.payload.active, true)
  assert.equal(failedRes.payload.kind, 'failed')
  assert.equal(failedRes.payload.accentHex, LIVE_ACCENTS.failed)
  assert.equal(failedRes.payload.chip, '已失败')
  assert.equal(failedRes.payload.focusChip, '失败')
  assert.equal(failedRes.payload.text, 'Model timed out')
  assert.equal(failedRes.payload.publicText, '执行失败')

  // Chinese done fallback uses "已完成" (matching chipFor('done', 'zh')), English uses "Completed"
  const zhDone = reduceLiveActivity(baseTeam(), {
    hostId: 'h1',
    prefs: { enabled: true, liveActivity: true, preview: false },
    locale: 'zh',
    isForeground: false,
    prevSnapshot: running.nextSnapshot,
    nowMs: t0 + 5_000,
  })
  assert.equal(zhDone.payload.kind, 'done')
  assert.equal(zhDone.payload.chip, '已完成')
  assert.equal(zhDone.payload.focusChip, '完成')
  assert.equal(zhDone.payload.publicText, '已完成')
  assert.equal(zhDone.payload.text, '已完成')

  const enDone = reduceLiveActivity(baseTeam(), {
    hostId: 'h1',
    prefs: { enabled: true, liveActivity: true, preview: false },
    locale: 'en',
    isForeground: false,
    prevSnapshot: running.nextSnapshot,
    nowMs: t0 + 5_000,
  })
  assert.equal(enDone.payload.publicText, 'Completed')
  assert.equal(enDone.payload.text, 'Completed')
})

test('multi-bot simultaneous settle in foreground prefers background targets and suppresses when all belong to activeChat', () => {
  const t0 = 1_700_000_000_000
  const twoRunning = reduceLiveActivity(
    baseTeam({
      work: {
        bots: {
          b1: { tool: 'read_file' },
          b2: { tool: 'web_search' },
        },
        turns: { s1: t0, s2: t0 + 500 },
      },
    }),
    {
      hostId: 'h1',
      prefs: DEFAULT_PREFS,
      locale: 'en',
      isForeground: true,
      activeChat: { kind: 'bot', id: 'b1' },
      nowMs: t0 + 1_000,
    },
  )
  assert.equal(twoRunning.nextSnapshot.tracked.length, 2)
  assert.equal(twoRunning.nextSnapshot.tracked[0].targetId, 'b1')

  // Both finish while user is viewing b1 in foreground -> b1 is filtered out so off-screen b2 surfaces instead
  const settledOffscreen = reduceLiveActivity(baseTeam(), {
    hostId: 'h1',
    prefs: DEFAULT_PREFS,
    locale: 'en',
    isForeground: true,
    activeChat: { kind: 'bot', id: 'b1' },
    prevSnapshot: twoRunning.nextSnapshot,
    nowMs: t0 + 4_000,
  })
  assert.equal(settledOffscreen.payload.active, true)
  assert.equal(settledOffscreen.payload.kind, 'done')
  assert.equal(settledOffscreen.payload.title, 'Coder')
  assert.equal(settledOffscreen.payload.deepLink, 'dsbot://open?kind=bot&id=b2&host=h1')

  // When both finish in foreground and off-screen b2 failed, surface b2's failure
  const offscreenFailed = reduceLiveActivity(
    baseTeam({
      bots: [
        { id: 'b1', name: 'Chief', sessionId: 's1' },
        { id: 'b2', name: 'Coder', sessionId: 's2', latestTurn: 2, failures: { s2: { turn: 2, code: 'ERR', message: 'Patch failed', at: t0 + 3_500 } } },
      ],
    }),
    {
      hostId: 'h1',
      prefs: DEFAULT_PREFS,
      locale: 'en',
      isForeground: true,
      activeChat: { kind: 'bot', id: 'b1' },
      prevSnapshot: twoRunning.nextSnapshot,
      nowMs: t0 + 4_000,
    },
  )
  assert.equal(offscreenFailed.payload.active, true)
  assert.equal(offscreenFailed.payload.kind, 'failed')
  assert.equal(offscreenFailed.payload.title, 'Coder')
  assert.equal(offscreenFailed.payload.text, 'Patch failed')

  // Multiple tracked entries all matching activeChat (e.g. primary turn + task on b1)
  const sameChatTrackedSnapshot = {
    tracked: [
      { key: 'bot:b1', targetKind: 'bot' as const, targetId: 'b1', name: 'Chief', character: 'bot', sessionId: 's1', sinceMs: t0 },
      { key: 'bot:b1:task:t1', targetKind: 'bot' as const, targetId: 'b1', name: 'Chief', character: 'bot', sessionId: 'ts1', sinceMs: t0 + 100 },
    ],
    settle: null,
  }

  // All entries match activeChat and none failed -> suppress
  const allActiveChatDone = reduceLiveActivity(
    baseTeam({
      bots: [
        {
          id: 'b1',
          name: 'Chief',
          sessionId: 's1',
          tasks: [{ id: 't1', sessionId: 'ts1', title: 'Run tests', status: 'done', endedAt: t0 + 3_000 }],
        },
        { id: 'b2', name: 'Coder', sessionId: 's2' },
      ],
    }),
    {
      hostId: 'h1',
      prefs: DEFAULT_PREFS,
      locale: 'en',
      isForeground: true,
      activeChat: { kind: 'bot', id: 'b1' },
      prevSnapshot: sameChatTrackedSnapshot,
      nowMs: t0 + 4_000,
    },
  )
  assert.equal(allActiveChatDone.payload.active, false)

  // All entries match activeChat, but background task failed -> surface failure
  const allActiveChatFailed = reduceLiveActivity(
    baseTeam({
      bots: [
        {
          id: 'b1',
          name: 'Chief',
          sessionId: 's1',
          tasks: [{ id: 't1', sessionId: 'ts1', title: 'Run tests', status: 'failed', error: 'Build script failed', endedAt: t0 + 3_000 }],
        },
        { id: 'b2', name: 'Coder', sessionId: 's2' },
      ],
    }),
    {
      hostId: 'h1',
      prefs: DEFAULT_PREFS,
      locale: 'en',
      isForeground: true,
      activeChat: { kind: 'bot', id: 'b1' },
      prevSnapshot: sameChatTrackedSnapshot,
      nowMs: t0 + 4_000,
    },
  )
  assert.equal(allActiveChatFailed.payload.active, true)
  assert.equal(allActiveChatFailed.payload.kind, 'failed')
  assert.equal(allActiveChatFailed.payload.text, 'Build script failed')
})

test('forceRefresh flag passes through reduceLiveActivity and preview payloads cleanly', () => {
  const t0 = 1_700_000_000_000
  const normal = reduceLiveActivity(
    baseTeam({ work: { bots: { b1: { tool: 'read_file' } }, turns: { s1: t0 } } }),
    { hostId: 'h1', prefs: DEFAULT_PREFS, locale: 'en', isForeground: true, nowMs: t0 + 1_000 },
  )
  assert.equal(normal.payload.forceRefresh, undefined)

  const forcedRun = reduceLiveActivity(
    baseTeam({ work: { bots: { b1: { tool: 'read_file' } }, turns: { s1: t0 } } }),
    { hostId: 'h1', prefs: DEFAULT_PREFS, locale: 'en', isForeground: true, nowMs: t0 + 1_000, forceRefresh: true },
  )
  assert.equal(forcedRun.payload.forceRefresh, true)

  const forcedIdle = reduceLiveActivity(baseTeam(), {
    hostId: 'h1',
    prefs: DEFAULT_PREFS,
    locale: 'en',
    isForeground: true,
    nowMs: t0 + 2_000,
    forceRefresh: true,
  })
  assert.equal(forcedIdle.payload.forceRefresh, true)
  assert.equal(buildLiveActivityPreviewPayload('en', t0).forceRefresh, true)
})

test('preview payload satisfies chip and Xiaomi focusChip length budgets in EN and ZH', () => {
  for (const locale of ['en', 'zh'] as const) {
    const p = buildLiveActivityPreviewPayload(locale, 1_700_000_000_000)
    assert.equal(p.enabled, true)
    assert.equal(p.active, true)
    assert.equal(p.kind, 'running')
    assert.equal(p.locale, locale)
    assert.ok((p.chip?.length ?? 0) > 0 && (p.chip?.length ?? 0) <= 12)
    assert.ok((p.focusChip?.length ?? 0) >= 2 && (p.focusChip?.length ?? 0) <= 6)
    assert.equal(p.deepLink, 'dsbot://open?kind=needs')
  }
})

test('describeLiveActivityStatus provides honest vendor-specific diagnostics across OEMs and iOS', () => {
  setLang('en')
  const check = (status: LiveActivityStatus | null) => describeLiveActivityStatus(status, t)

  // Web / null
  assert.equal(check(null).tone, 'muted')
  assert.equal(check({ platform: 'web', supported: false, allowed: false, backend: 'none', vendor: 'web', canOpenSettings: false }).tone, 'muted')

  // Apple iOS
  assert.equal(check({ platform: 'ios', supported: true, allowed: true, backend: 'activitykit', vendor: 'apple', canOpenSettings: true }).tone, 'ok')
  const iosOff = check({ platform: 'ios', supported: true, allowed: false, backend: 'activitykit', vendor: 'apple', canOpenSettings: true })
  assert.equal(iosOff.tone, 'warn')
  assert.equal(iosOff.actionLabel, 'Open iOS Settings')

  // Android channelBlocked takes precedence
  const blocked = check({ platform: 'android', supported: true, allowed: true, backend: 'android16', vendor: 'oppo', sdkInt: 36, canPromote: true, channelBlocked: true, canOpenSettings: true })
  assert.equal(blocked.tone, 'warn')
  assert.equal(blocked.badge, 'Channel blocked')

  // OPPO / OnePlus / Realme ColorOS 16 Fluid Cloud
  assert.equal(check({ platform: 'android', supported: true, allowed: true, backend: 'android16', vendor: 'oppo', sdkInt: 36, canPromote: true, canOpenSettings: true }).badge, 'Fluid Cloud')
  assert.equal(check({ platform: 'android', supported: true, allowed: false, backend: 'none', vendor: 'oppo', sdkInt: 36, canPromote: false, canOpenSettings: true }).tone, 'warn')
  assert.equal(check({ platform: 'android', supported: false, allowed: false, backend: 'none', vendor: 'oppo', sdkInt: 35, canOpenSettings: true }).tone, 'muted')

  // Xiaomi HyperOS Focus / Super Island
  assert.equal(check({ platform: 'android', supported: true, allowed: true, backend: 'android16+xiaomi_focus', vendor: 'xiaomi', sdkInt: 36, focusProtocol: 3, focusAllowed: true, canPromote: true, canOpenSettings: true }).badge, 'Super Island / Focus')
  const miFocusOff = check({ platform: 'android', supported: true, allowed: false, backend: 'none', vendor: 'xiaomi', sdkInt: 35, focusProtocol: 2, focusAllowed: false, canOpenSettings: true })
  assert.equal(miFocusOff.tone, 'warn')
  assert.equal(miFocusOff.badge, 'Needs permission')
  assert.equal(check({ platform: 'android', supported: false, allowed: false, backend: 'none', vendor: 'xiaomi', sdkInt: 34, focusProtocol: 0, focusAllowed: false, canOpenSettings: true }).tone, 'muted')

  // Honor MagicOS 10 Magic Capsule
  assert.equal(check({ platform: 'android', supported: true, allowed: true, backend: 'android16', vendor: 'honor', sdkInt: 36, canPromote: true, canOpenSettings: true }).badge, 'Magic Capsule')

  // Samsung One UI 8 Now Bar
  assert.equal(check({ platform: 'android', supported: true, allowed: true, backend: 'android16', vendor: 'samsung', sdkInt: 36, canPromote: true, canOpenSettings: true }).badge, 'Now Bar')

  // vivo OriginOS
  const vivoBlocked = check({ platform: 'android', supported: true, allowed: false, backend: 'none', vendor: 'vivo', sdkInt: 36, canPromote: false, canOpenSettings: true })
  assert.equal(vivoBlocked.tone, 'warn')
  assert.equal(vivoBlocked.badge, 'Restricted by ROM')
  assert.equal(check({ platform: 'android', supported: true, allowed: true, backend: 'android16', vendor: 'vivo', sdkInt: 36, canPromote: true, canOpenSettings: true }).badge, 'Origin Island')

  // Pixel / AOSP Android 16
  assert.equal(check({ platform: 'android', supported: true, allowed: true, backend: 'android16', vendor: 'google', sdkInt: 36, canPromote: true, canOpenSettings: true }).badge, 'Live Updates')

  setLang('system')
})

test('waiting lead line strips raw tool prefixes, bare single-word tools, and falls back when empty', () => {
  // Modern host inboxSummary format: "run_command: deploy"
  const colonApproval = baseTeam({
    inbox: {
      count: 1,
      counts: { decide: 1, fix: 0, suggest: 0 },
      items: [{ id: 'approval:a1', kind: 'approval', group: 'decide', ref: 'a1', at: 1_700_000_010_000, botId: 'b1', tool: 'run_command', text: 'deploy' }],
    },
  })
  const colonRes = reduceLiveActivity(colonApproval, {
    hostId: 'h1',
    prefs: DEFAULT_PREFS,
    locale: 'en',
    isForeground: false,
    nowMs: 1_700_000_011_000,
  })
  assert.equal(colonRes.payload.leadText, 'deploy')
  assert.equal(colonRes.payload.leadText?.includes('run_command'), false)

  // Task-prefixed colon approval: "Release · run_command: npm publish"
  const taskApproval = baseTeam({
    inbox: {
      count: 1,
      counts: { decide: 1, fix: 0, suggest: 0 },
      items: [{ id: 'approval:a2', kind: 'approval', group: 'decide', ref: 'a2', at: 1_700_000_010_000, botId: 'b1', tool: 'run_command', taskTitle: 'Release', text: 'npm publish' }],
    },
  })
  const taskRes = reduceLiveActivity(taskApproval, {
    hostId: 'h1',
    prefs: DEFAULT_PREFS,
    locale: 'en',
    isForeground: false,
    nowMs: 1_700_000_011_000,
  })
  assert.equal(taskRes.payload.leadText, 'Release · npm publish')

  // Legacy fromTeam format without underscore: "bash · npm test"
  const legacyBash = baseTeam({
    work: {
      bots: {},
      rooms: {},
      agents: {},
      approvals: [{ id: 'a3', sessionId: 's1', botId: 'b1', tool: 'bash', reason: 'npm test', at: 1_700_000_010_000, answerable: true }],
      waiting: {},
      turns: {},
    },
  })
  const bashRes = reduceLiveActivity(legacyBash, {
    hostId: 'h1',
    prefs: DEFAULT_PREFS,
    locale: 'en',
    isForeground: false,
    nowMs: 1_700_000_011_000,
  })
  assert.equal(bashRes.payload.leadText, 'npm test')
  assert.equal(bashRes.payload.leadText?.includes('bash'), false)

  // Approval with no extra description must fall back to human copy, never raw tool id.
  const bareApproval = baseTeam({
    inbox: {
      count: 1,
      counts: { decide: 1, fix: 0, suggest: 0 },
      items: [{ id: 'approval:a4', kind: 'approval', group: 'decide', ref: 'a4', at: 1_700_000_010_000, botId: 'b1', tool: 'run_command', text: '' }],
    },
  })
  const bareRes = reduceLiveActivity(bareApproval, {
    hostId: 'h1',
    prefs: DEFAULT_PREFS,
    locale: 'en',
    isForeground: false,
    nowMs: 1_700_000_011_000,
  })
  assert.equal(bareRes.payload.leadText, 'Needs your approval')
})

test('preview=false clears waiting leadName and leadText so target names and secrets never leak', () => {
  const secretTeam = baseTeam({
    inbox: {
      count: 1,
      counts: { decide: 1, fix: 0, suggest: 0 },
      items: [{ id: 'secret:k1', kind: 'secret', group: 'decide', ref: 'k1', at: 1_700_000_005_000, botId: 'b1', text: 'STRIPE_LIVE_SECRET' }],
    },
  })
  const hidden = reduceLiveActivity(secretTeam, {
    hostId: 'h1',
    prefs: { enabled: true, liveActivity: true, preview: false },
    locale: 'en',
    isForeground: false,
    nowMs: 1_700_000_010_000,
  })
  assert.equal(hidden.payload.leadName, undefined)
  assert.equal(hidden.payload.leadText, undefined)
  assert.equal(hidden.payload.stageLabel, 'Waiting for a secret')
})

test('waitingGroups merges all unmapped urgent kinds into a single Other tile and aligns view/handoff labels', () => {
  const mixed = baseTeam({
    inbox: {
      count: 6,
      counts: { decide: 4, fix: 2, suggest: 0 },
      items: [
        { id: 'approval:a1', kind: 'approval', group: 'decide', ref: 'a1', at: 1_700_000_006_000, botId: 'b1', tool: 'run_command', text: 'deploy' },
        { id: 'view:v1', kind: 'view', group: 'decide', ref: 'v1', at: 1_700_000_005_000, botId: 'b1', text: 'Fill config' },
        { id: 'handoff:h1', kind: 'handoff', group: 'decide', ref: 'h1', at: 1_700_000_004_000, botId: 'b1', surface: 'computer', text: 'Take over' },
        { id: 'computer:c1', kind: 'computer', group: 'decide', ref: 'c1', at: 1_700_000_003_000, botId: 'b1', text: 'Terminal' },
        { id: 'model:m1', kind: 'model', group: 'fix', ref: 'm1', at: 1_700_000_002_000, botId: 'b2', text: '' },
        { id: 'paused:p1', kind: 'paused', group: 'fix', ref: 'p1', at: 1_700_000_001_000, botId: 'b2', text: '' },
      ],
    },
  })
  const resZh = reduceLiveActivity(mixed, {
    hostId: 'h1',
    prefs: DEFAULT_PREFS,
    locale: 'zh',
    isForeground: false,
    nowMs: 1_700_000_010_000,
  })
  assert.deepEqual(resZh.payload.waitGroups, [
    { kind: 'approval', count: 1, label: '审批' },
    { kind: 'handoff', count: 1, label: '交接' },
    { kind: 'view', count: 1, label: '表单' },
    { kind: 'other', count: 3, label: '其他' },
  ])
  // Even with only 1 known kind + multiple unknown kinds, there must still be only one Other tile.
  const mostlyUnknown = baseTeam({
    inbox: {
      count: 4,
      counts: { decide: 2, fix: 2, suggest: 0 },
      items: [
        { id: 'approval:a1', kind: 'approval', group: 'decide', ref: 'a1', at: 1_700_000_004_000, botId: 'b1', tool: 'run_command', text: 'deploy' },
        { id: 'computer:c1', kind: 'computer', group: 'decide', ref: 'c1', at: 1_700_000_003_000, botId: 'b1', text: 'Terminal' },
        { id: 'model:m1', kind: 'model', group: 'fix', ref: 'm1', at: 1_700_000_002_000, botId: 'b2', text: '' },
        { id: 'paused:p1', kind: 'paused', group: 'fix', ref: 'p1', at: 1_700_000_001_000, botId: 'b2', text: '' },
      ],
    },
  })
  const resUnknown = reduceLiveActivity(mostlyUnknown, {
    hostId: 'h1',
    prefs: DEFAULT_PREFS,
    locale: 'en',
    isForeground: false,
    nowMs: 1_700_000_010_000,
  })
  assert.deepEqual(resUnknown.payload.waitGroups, [
    { kind: 'approval', count: 1, label: 'Approval' },
    { kind: 'other', count: 3, label: 'Other' },
  ])
})

test('singular English copy uses 1 Bot / 1 Bot also working while Chinese keeps natural spacing', () => {
  const oneWaiting = baseTeam({
    inbox: {
      count: 1,
      counts: { decide: 1, fix: 0, suggest: 0 },
      items: [{ id: 'approval:a1', kind: 'approval', group: 'decide', ref: 'a1', at: 1_700_000_005_000, botId: 'b1', tool: 'run_command', text: 'deploy' }],
    },
  })
  const waitEn = reduceLiveActivity(oneWaiting, {
    hostId: 'h1',
    prefs: DEFAULT_PREFS,
    locale: 'en',
    isForeground: false,
    nowMs: 1_700_000_010_000,
  })
  assert.equal(waitEn.payload.waitBotsText, '1 Bot')
  const waitZh = reduceLiveActivity(oneWaiting, {
    hostId: 'h1',
    prefs: DEFAULT_PREFS,
    locale: 'zh',
    isForeground: false,
    nowMs: 1_700_000_010_000,
  })
  assert.equal(waitZh.payload.waitBotsText, '1 个 Bot')

  const twoRunning = baseTeam({
    work: {
      bots: {
        b1: { tool: 'web_search', target: 'docs' },
        b2: { tool: 'run_command', said: 'Running tests' },
      },
      rooms: {},
      agents: {},
      approvals: [],
      waiting: {},
      turns: { s1: 1_700_000_001_000, s2: 1_700_000_002_000 },
    },
  })
  const runEn = reduceLiveActivity(twoRunning, {
    hostId: 'h1',
    prefs: DEFAULT_PREFS,
    locale: 'en',
    isForeground: false,
    nowMs: 1_700_000_010_000,
  })
  assert.equal(runEn.payload.othersText, '1 Bot also working')
  const runZh = reduceLiveActivity(twoRunning, {
    hostId: 'h1',
    prefs: DEFAULT_PREFS,
    locale: 'zh',
    isForeground: false,
    nowMs: 1_700_000_010_000,
  })
  assert.equal(runZh.payload.othersText, '还有 1 个 Bot 也在跑')
})

test('step rail resets when a new turn starts without an idle poll in between', () => {
  const turn1 = baseTeam({
    work: {
      bots: { b1: { tool: 'write_file', target: 'a.ts' } },
      rooms: {},
      agents: {},
      approvals: [],
      waiting: {},
      turns: { s1: 1_700_000_001_000 },
    },
  })
  const first = reduceLiveActivity(turn1, {
    hostId: 'h1',
    prefs: DEFAULT_PREFS,
    locale: 'en',
    isForeground: false,
    nowMs: 1_700_000_002_000,
  })
  assert.deepEqual(first.payload.steps, ['write'])

  // Same turn transitions stage: appends cleanly.
  const turn1Step2 = baseTeam({
    work: {
      bots: { b1: { tool: 'run_command', said: 'npm test' } },
      rooms: {},
      agents: {},
      approvals: [],
      waiting: {},
      turns: { s1: 1_700_000_001_000 },
    },
  })
  const second = reduceLiveActivity(turn1Step2, {
    hostId: 'h1',
    prefs: DEFAULT_PREFS,
    locale: 'en',
    isForeground: false,
    prevSnapshot: first.nextSnapshot,
    nowMs: 1_700_000_003_000,
  })
  assert.deepEqual(second.payload.steps, ['write', 'command'])

  // New turn starts (different sinceMs) with no idle poll in between: previous steps must reset.
  const turn2 = baseTeam({
    work: {
      bots: { b1: { tool: 'web_search', target: 'swift' } },
      rooms: {},
      agents: {},
      approvals: [],
      waiting: {},
      turns: { s1: 1_700_000_009_000 },
    },
  })
  const third = reduceLiveActivity(turn2, {
    hostId: 'h1',
    prefs: DEFAULT_PREFS,
    locale: 'en',
    isForeground: false,
    prevSnapshot: second.nextSnapshot,
    nowMs: 1_700_000_010_000,
  })
  assert.deepEqual(third.payload.steps, ['search'])
})

test('group step rail preserves steps across speaker changes in the same round and resets on a new round', () => {
  const round1Speaker1 = baseTeam({
    work: {
      bots: {},
      rooms: {
        r1: [
          { botId: 'b1', tool: 'write_file', target: 'a.ts', speaking: true, since: 1_700_000_001_000 } as never,
          { botId: 'b2', tool: 'web_search', target: 'docs', since: 1_700_000_002_000 } as never,
        ],
      },
      agents: {},
      approvals: [],
      waiting: {},
      turns: { sr1: 1_700_000_000_500 },
    },
  })
  const first = reduceLiveActivity(round1Speaker1, {
    hostId: 'h1',
    prefs: DEFAULT_PREFS,
    locale: 'en',
    isForeground: false,
    nowMs: 1_700_000_003_000,
  })
  assert.deepEqual(first.payload.steps, ['write'])

  // First Bot finishes while second Bot is still working in the same round: sinceMs changes, roundSinceMs does not.
  const round1Speaker2 = baseTeam({
    work: {
      bots: {},
      rooms: {
        r1: [
          { botId: 'b2', tool: 'web_search', target: 'docs', speaking: true, since: 1_700_000_002_000 } as never,
        ],
      },
      agents: {},
      approvals: [],
      waiting: {},
      turns: { sr1: 1_700_000_000_500 },
    },
  })
  const second = reduceLiveActivity(round1Speaker2, {
    hostId: 'h1',
    prefs: DEFAULT_PREFS,
    locale: 'en',
    isForeground: false,
    prevSnapshot: first.nextSnapshot,
    nowMs: 1_700_000_005_000,
  })
  assert.deepEqual(second.payload.steps, ['write', 'search'])

  // New group round starts without an idle snapshot: roundSinceMs changes so steps reset.
  const round2 = baseTeam({
    work: {
      bots: {},
      rooms: {
        r1: [
          { botId: 'b1', tool: 'run_command', said: 'npm test', speaking: true, since: 1_700_000_010_000 } as never,
        ],
      },
      agents: {},
      approvals: [],
      waiting: {},
      turns: { sr1: 1_700_000_010_000 },
    },
  })
  const third = reduceLiveActivity(round2, {
    hostId: 'h1',
    prefs: DEFAULT_PREFS,
    locale: 'en',
    isForeground: false,
    prevSnapshot: second.nextSnapshot,
    nowMs: 1_700_000_011_000,
  })
  assert.deepEqual(third.payload.steps, ['command'])
})

test('leadName deduplication requires a word boundary for ASCII Bot names', () => {
  const shortBotTeam = baseTeam({
    bots: [{ id: 'b1', name: 'Al', sessionId: 's1', avatar: { shape: 'whale' } }],
    inbox: {
      count: 1,
      counts: { decide: 1, fix: 0, suggest: 0 },
      items: [{ id: 'approval:a1', kind: 'approval', group: 'decide', ref: 'a1', at: 1_700_000_005_000, botId: 'b1', tool: 'run_command', text: 'Allow deploy' }],
    },
  })
  const kept = reduceLiveActivity(shortBotTeam, {
    hostId: 'h1',
    prefs: DEFAULT_PREFS,
    locale: 'en',
    isForeground: false,
    nowMs: 1_700_000_010_000,
  })
  assert.equal(kept.payload.leadName, 'Al')
  assert.equal(kept.payload.leadText, 'Allow deploy')

  const prefixed = baseTeam({
    bots: [{ id: 'b1', name: 'Al', sessionId: 's1', avatar: { shape: 'whale' } }],
    inbox: {
      count: 1,
      counts: { decide: 1, fix: 0, suggest: 0 },
      items: [{ id: 'question:q1', kind: 'question', group: 'decide', ref: 'q1', at: 1_700_000_005_000, botId: 'b1', text: 'Al wants to deploy?' }],
    },
  })
  const deduped = reduceLiveActivity(prefixed, {
    hostId: 'h1',
    prefs: DEFAULT_PREFS,
    locale: 'en',
    isForeground: false,
    nowMs: 1_700_000_010_000,
  })
  assert.equal(deduped.payload.leadName, undefined)
  assert.equal(deduped.payload.leadText, 'Al wants to deploy?')
})
