import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TeamState } from '../connection.ts'
import {
  botHasPending,
  chatTargetOf,
  computerAsksForChat,
  filterInboxItems,
  formatInboxBadge,
  formatInboxElapsed,
  inboxSourcesOf,
  inboxUnreadRepliesOf,
  isInboxOnlySecret,
  pendingCountOf,
  pendingItemsOf,
  questionsForChat,
  roomHasPending,
} from './pending.ts'
import { setLang, t } from '../ui/i18n.ts'

const baseTeam: TeamState = {
  revision: 1,
  bots: [
    { id: 'b1', name: 'Chief', sessionId: 's1-cur', parts: ['b1'] },
    { id: 'b2', name: 'Coder', sessionId: 'b2' },
  ],
  rooms: [
    { id: 'r1', name: 'Group', members: ['b1', 'b2'] },
  ],
  mainBotId: 'b1',
  mainBotIds: ['b1'],
}

test('learning proposals appear in Needs you and badges until handled', () => {
  const team: TeamState = { ...baseTeam, learning: {
    b1: [{ id: 'skill', botId: 'b1', name: 'review' }, { id: 'agents', botId: 'b1', kind: 'agents', folder: '/project' }],
    ghost: [{ id: 'gone', botId: 'ghost' }],
  } }
  assert.deepEqual(pendingItemsOf(team).map(item => item.key), ['learning-skill', 'learning-agents'])
  assert.equal(pendingCountOf(team), 2)
  assert.equal(botHasPending(team, baseTeam.bots[0]), true)
  assert.equal(roomHasPending(team, baseTeam.rooms![0]), false)
  assert.equal(pendingCountOf({ ...team, learning: { b1: [] } }), 0)
})

test('pendingCountOf matches pendingItemsOf when questions or views reference orphaned or non-current sessions', () => {
  const team: TeamState = {
    ...baseTeam,
    questions: {
      // b1 is currently on s1-cur; an old part 'b1' or deleted session 'ghost' is not open in Chat or NeedsYou
      b1: { id: 'q-old', question: 'Old part question' },
      ghost: { id: 'q-ghost', question: 'Deleted bot question' },
    },
    views: {
      ghost: { id: 'v-ghost', title: 'Orphan view', view: {} },
    },
  }
  assert.equal(pendingItemsOf(team).length, 0)
  assert.equal(pendingCountOf(team), 0)
  assert.equal(botHasPending(team, baseTeam.bots[0]), false)
})

test('pendingItemsOf, pendingCountOf, botHasPending, and roomHasPending cover all five pending kinds consistently', () => {
  const team: TeamState = {
    ...baseTeam,
    questions: { 's1-cur': { id: 'q1', question: 'Pick a branch' } },
    views: { b2: { id: 'v1', title: 'Confirm release', view: {} } },
    work: {
      approvals: [
        { id: 'a1', sessionId: 's1-cur', botId: 'b1', tool: 'bash', reason: 'run', answerable: true },
        { id: 'a2', sessionId: 'r1-b2', botId: 'b2', roomId: 'r1', tool: 'write', reason: 'save', answerable: true },
        { id: 'a3', sessionId: 'b2', botId: 'b2', tool: 'click', reason: 'desktop-only', answerable: false },
      ],
    },
    secretRequests: {
      b1: [{ id: 'sec1', name: 'TOKEN', status: 'pending' }, { id: 'sec2', name: 'OLD', status: 'saved' }],
    },
    connectorRequests: {
      b2: [
        { id: 'con1', connectorId: 'notion', name: 'Notion', purpose: 'Read wiki', status: 'pending' },
        { id: 'con-mail', connectorId: 'mail', name: 'Mailbox', purpose: 'Read inbox', status: 'pending' },
        { id: 'con2', connectorId: 'github', name: 'GitHub', status: 'done' },
      ],
    },
    browserHolds: {
      b2: { callId: 'hold-1', reason: 'verification', note: 'Complete 2FA' },
    },
  }
  const items = pendingItemsOf(team)
  assert.equal(pendingCountOf(team), items.length)
  assert.equal(items.length, 8)
  assert.equal(items.some(item => item.kind === 'connector' && item.summary === 'Notion · Read wiki'), true)
  assert.equal(items.some(item => item.kind === 'connector' && item.summary === 'Mailbox · Read inbox'), true)
  assert.equal(botHasPending(team, baseTeam.bots[0]), true)
  assert.equal(botHasPending(team, baseTeam.bots[1]), true)
  assert.equal(roomHasPending(team, baseTeam.rooms![0]), true)

  const settled: TeamState = {
    ...baseTeam,
    questions: {},
    views: {},
    work: { approvals: [] },
    secretRequests: { b1: [{ id: 'sec1', name: 'TOKEN', status: 'saved' }] },
    connectorRequests: { b2: [{ id: 'con1', connectorId: 'notion', name: 'Notion', status: 'connected' }] },
    browserHolds: {},
  }
  assert.equal(pendingCountOf(settled), 0)
  assert.equal(pendingItemsOf(settled).length, 0)
  assert.equal(botHasPending(settled, baseTeam.bots[0]), false)
  assert.equal(botHasPending(settled, baseTeam.bots[1]), false)
  assert.equal(roomHasPending(settled, baseTeam.rooms![0]), false)
})

// The host's inbox list as ds-bot/test/inbox.test.js pins it: the host decides what
// waits, and the phone lists exactly that, in the same groups.
const inboxTeam = (items: NonNullable<TeamState['inbox']>['items']): TeamState => ({
  ...baseTeam,
  // An older host's fields that the list must not be read from any more.
  questions: { 's1-cur': { id: 'q-stale', question: 'Not this one' } },
  inbox: { count: items.length, counts: { decide: 0, fix: 0, suggest: 0 }, items },
})

test('a host that sends its inbox decides what Needs you lists, a group card under its group', () => {
  setLang('en')
  const team = inboxTeam([
    { id: 'question:q-group', kind: 'question', group: 'decide', ref: 'q-group', at: 35, botId: 'b2', roomId: 'r1', sessionId: 'r1-b2', text: 'Which branch?' },
    { id: 'mail:m1', kind: 'mail', group: 'decide', ref: 'm1', at: 70, botId: 'b1', sessionId: 's1-cur', text: 'Weekly report', to: 'team@example.com' },
    { id: 'room-paused:r1', kind: 'room-paused', group: 'fix', ref: 'r1', at: 40, roomId: 'r1', limit: 40, count: 40 },
    { id: 'paused:w1', kind: 'paused', group: 'fix', ref: 'w1', at: 44, botId: 'b1', to: 'b2', reason: 'ask_back', text: 'Which version?' },
    { id: 'blocked:b2', kind: 'blocked', group: 'fix', ref: 'b2', at: 50, botId: 'b2', text: 'RATE_LIMIT', status: 429 },
    { id: 'learning:p1', kind: 'learning', group: 'suggest', ref: 'p1', at: 90, botId: 'b2', text: 'skills/release-notes/SKILL.md', proposal: 'skill' },
  ])
  const items = pendingItemsOf(team)
  assert.deepEqual(items.map(item => [item.key, item.group]), [
    ['question:q-group', 'decide'], ['mail:m1', 'decide'], ['room-paused:r1', 'fix'], ['paused:w1', 'fix'], ['blocked:b2', 'fix'], ['learning:p1', 'suggest'],
  ])
  assert.deepEqual(items.map(item => item.summary), [
    'Which branch?',
    'Wants to send “Weekly report” to team@example.com',
    'Paused after 40 relays',
    'Hand-off to Coder paused · Which version?',
    'The model failed (RATE_LIMIT 429)',
    'skills/release-notes/SKILL.md',
  ])
  assert.equal(pendingCountOf(team), 6)
  // The group's question marks the group, not the member's own chat.
  assert.equal(roomHasPending(team, baseTeam.rooms![0]), true)
  assert.equal(botHasPending(team, baseTeam.bots[0]), true)
  const groupOnly = inboxTeam([{ id: 'question:q-group', kind: 'question', group: 'decide', ref: 'q-group', at: 35, botId: 'b2', roomId: 'r1', text: 'Which branch?' }])
  assert.equal(botHasPending(groupOnly, baseTeam.bots[1]), false)
  assert.equal(roomHasPending(groupOnly, baseTeam.rooms![0]), true)
  // Nothing waits: the old fields are not read.
  assert.equal(pendingCountOf(inboxTeam([])), 0)
  setLang('system')
})

test('distinct group questions preserve separate focus targets and render all asking member questions in the room', () => {
  const team: TeamState = {
    ...baseTeam,
    questions: {
      'r1-b1': { id: 'q-chief', question: 'Ship now?' },
      'r1-b2': { id: 'q-coder', question: 'Which branch?' },
    },
    inbox: {
      count: 2,
      counts: { decide: 2, fix: 0, suggest: 0 },
      items: [
        { id: 'question:q-chief', kind: 'question', group: 'decide', ref: 'q-chief', at: 10, botId: 'b1', roomId: 'r1', sessionId: 'r1-b1', text: 'Ship now?' },
        { id: 'question:q-coder', kind: 'question', group: 'decide', ref: 'q-coder', at: 20, botId: 'b2', roomId: 'r1', sessionId: 'r1-b2', text: 'Which branch?' },
      ],
    },
  }
  const rows = pendingItemsOf(team)
  assert.deepEqual(rows.map(row => chatTargetOf(row)), [
    { kind: 'room', id: 'r1', focus: 'question:r1-b1:q-chief' },
    { kind: 'room', id: 'r1', focus: 'question:r1-b2:q-coder' },
  ])
  const chatQuestions = questionsForChat(team, { room: baseTeam.rooms![0], sessionId: 'r1' })
  assert.deepEqual(chatQuestions.map(entry => ({ sessionId: entry.sessionId, id: entry.question.id, botName: entry.botName })), [
    { sessionId: 'r1-b1', id: 'q-chief', botName: 'Chief' },
    { sessionId: 'r1-b2', id: 'q-coder', botName: 'Coder' },
  ])
})

test('group computer-access asks route to the room chat instead of the member private chat', () => {
  const team = {
    ...baseTeam,
    computerLive: {
      asks: {
        'ask-group': { id: 'ask-group', botId: 'b2', roomId: 'r1', appName: 'Safari' },
        'ask-direct': { id: 'ask-direct', botId: 'b2', appName: 'Terminal' },
      },
    },
    inbox: {
      count: 2,
      counts: { decide: 2, fix: 0, suggest: 0 },
      items: [
        { id: 'computer:ask-group', kind: 'computer', group: 'decide', ref: 'ask-group', at: 10, botId: 'b2', roomId: 'r1', text: 'Safari' },
        { id: 'computer:ask-direct', kind: 'computer', group: 'decide', ref: 'ask-direct', at: 20, botId: 'b2', text: 'Terminal' },
      ],
    },
  } as TeamState
  const roomAsks = computerAsksForChat(team, { room: baseTeam.rooms![0] })
  assert.deepEqual(roomAsks, [{ id: 'ask-group', botId: 'b2', roomId: 'r1', appName: 'Safari', botName: 'Coder' }])
  const botAsks = computerAsksForChat(team, { bot: baseTeam.bots[1] })
  assert.deepEqual(botAsks, [{ id: 'ask-direct', botId: 'b2', appName: 'Terminal', botName: 'Coder' }])
})

test('Inbox helpers format badge/elapsed, deduplicate sources, filter items, and sort unread replies', () => {
  assert.equal(formatInboxBadge(1), '1')
  assert.equal(formatInboxBadge(99), '99')
  assert.equal(formatInboxBadge(100), '99+')

  assert.equal(formatInboxElapsed(500), '1s')
  assert.equal(formatInboxElapsed(45_000), '45s')
  assert.equal(formatInboxElapsed(185_000), '3m')
  assert.equal(formatInboxElapsed(2 * 3_600_000), '2h')
  assert.equal(formatInboxElapsed(3 * 86_400_000), '3d')

  const items = [
    { key: 'a', botId: 'b1' },
    { key: 'b', botId: 'b2', roomId: 'r1' },
    { key: 'c', botId: 'b1', roomId: 'r1' },
    { key: 'd', botId: 'b2' },
  ]
  assert.deepEqual(inboxSourcesOf(items), ['b1', 'r1', 'b2'])
  assert.deepEqual(filterInboxItems(items, 'all').map(i => i.key), ['a', 'b', 'c', 'd'])
  assert.deepEqual(filterInboxItems(items, 'r1').map(i => i.key), ['b', 'c'])
  assert.deepEqual(filterInboxItems(items, 'b2').map(i => i.key), ['b', 'd'])

  const team: TeamState = {
    revision: 2,
    bots: [
      { id: 'b1', name: 'Chief', lastAt: 200, lastBotAt: 200, preview: 'Done' },
      // Newer user message than Bot reply: not an unread Bot reply.
      { id: 'b2', name: 'Coder', lastAt: 500, lastBotAt: 300, preview: 'Old' },
      { id: 'b3', name: 'Hidden', hidden: true, lastAt: 900, lastBotAt: 900, preview: 'Secret' },
    ],
    rooms: [
      { id: 'r1', name: 'Group', lastAt: 400, preview: 'Coder: Ready' },
      { id: 'r2', name: 'Hidden Room', hidden: true, lastAt: 950, preview: 'Muted' },
    ],
  }
  const unread = inboxUnreadRepliesOf(team, 'host-1', (_h, _id, lastAt) => (lastAt ?? 0) > 100)
  assert.deepEqual(unread.map(entry => [entry.kind, entry.id, entry.at]), [
    ['room', 'r1', 400],
    ['bot', 'b1', 200],
  ])
})

test('group-origin secret requests stay Inbox-only and legacy fromTeam covers mail, computer, and blocked', () => {
  setLang('en')
  const team: TeamState = {
    ...baseTeam,
    bots: [
      baseTeam.bots[0],
      { ...baseTeam.bots[1], blocked: { code: 'QUOTA', status: 429, provider: 'openrouter', at: 50 } },
    ],
    secretRequests: {
      b1: [
        { id: 'sec-group', name: 'DEPLOY_KEY', kind: 'allow', roomId: 'r1', status: 'pending' },
      ],
    },
    mailRequests: {
      b1: [{ id: 'mail-1', subject: 'Release', to: 'ops@example.com', status: 'pending' }],
    },
    computerLive: {
      asks: { 'ask-1': { id: 'ask-1', botId: 'b1', appName: 'Safari' } },
      holds: { b2: { id: 'hold-c', by: 'bot', note: 'Confirm 2FA' } },
    },
  }
  const items = pendingItemsOf(team)
  const groupSecret = items.find(item => item.ref === 'sec-group')
  assert.ok(groupSecret)
  assert.equal(isInboxOnlySecret(team, groupSecret), true)
  assert.equal(chatTargetOf(groupSecret), null, 'group-origin secret must not route into a chat tail')
  assert.equal(items.some(item => item.kind === 'mail' && item.ref === 'mail-1'), true)
  assert.equal(items.some(item => item.kind === 'computer' && item.ref === 'ask-1'), true)
  assert.equal(items.some(item => item.kind === 'handoff' && item.surface === 'computer'), true)
  assert.equal(items.some(item => item.kind === 'blocked' && item.group === 'fix' && item.botId === 'b2'), true)

  // Bot with ONLY a group-origin secret does not show a DM pending mark.
  const onlyGroupSecret: TeamState = {
    ...baseTeam,
    secretRequests: { b1: [{ id: 'sec-group', name: 'DEPLOY_KEY', roomId: 'r1', status: 'pending' }] },
    inbox: {
      count: 1,
      counts: { decide: 1, fix: 0, suggest: 0 },
      items: [{ id: 'secret:sec-group', kind: 'secret', group: 'decide', ref: 'sec-group', at: 12, botId: 'b1', text: 'DEPLOY_KEY' }],
    },
  }
  assert.equal(pendingCountOf(onlyGroupSecret), 1)
  assert.equal(botHasPending(onlyGroupSecret, baseTeam.bots[0]), false)
  assert.equal(chatTargetOf(pendingItemsOf(onlyGroupSecret)[0]), null)
  setLang('system')
})

test('chatFocusKeyOf covers every tail card kind with session-namespaced question and view keys', () => {
  const chatFocusKeyOf = (item: Parameters<typeof chatTargetOf>[0]): string | undefined => chatTargetOf(item)?.focus
  assert.equal(chatFocusKeyOf({ kind: 'question', group: 'decide', key: 'x', ref: 'q1', sessionId: 's1', botId: 'b1', summary: '' }), 'question:s1:q1')
  assert.equal(chatFocusKeyOf({ kind: 'question', group: 'decide', key: 'x', ref: 'q1', botId: 'b1', summary: '' }), 'question::q1')
  assert.equal(chatFocusKeyOf({ kind: 'view', group: 'decide', key: 'x', ref: 'v1', sessionId: 's1', botId: 'b1', summary: '' }), 'view:s1:v1')
  assert.equal(chatFocusKeyOf({ kind: 'approval', group: 'decide', key: 'x', ref: 'a1', botId: 'b1', summary: '' }), 'approval:a1')
  assert.equal(chatFocusKeyOf({ kind: 'secret', group: 'decide', key: 'x', ref: 'sec1', botId: 'b1', summary: '' }), 'secret:sec1')
  assert.equal(chatFocusKeyOf({ kind: 'connector', group: 'decide', key: 'x', ref: 'c1', botId: 'b1', summary: '' }), 'connector:c1')
  assert.equal(chatFocusKeyOf({ kind: 'mail', group: 'decide', key: 'x', ref: 'm1', botId: 'b1', summary: '' }), 'mail:m1')
  assert.equal(chatFocusKeyOf({ kind: 'learning', group: 'suggest', key: 'x', ref: 'p1', botId: 'b1', summary: '' }), 'learning:p1')
  assert.equal(chatFocusKeyOf({ kind: 'computer', group: 'decide', key: 'x', ref: 'ask-1', botId: 'b1', summary: '' }), 'computer-ask:ask-1')
  assert.equal(chatFocusKeyOf({ kind: 'blocked', group: 'fix', key: 'x', ref: 'b1', botId: 'b1', summary: '' }), 'blocked')
  // The two handoffs are told apart: the computer's and the browser's (including through fromInbox).
  assert.equal(chatFocusKeyOf({ kind: 'handoff', group: 'decide', key: 'x', ref: 'h1', botId: 'b1', summary: '', surface: 'browser' }), 'handoff:browser')
  assert.equal(chatFocusKeyOf({ kind: 'handoff', group: 'decide', key: 'x', ref: 'h1', botId: 'b1', summary: '', surface: 'computer' }), 'handoff:computer')
  const inboxHandoffs = pendingItemsOf(inboxTeam([
    { id: 'handoff:c1', kind: 'handoff', group: 'decide', ref: 'c1', at: 10, botId: 'b1', surface: 'computer' },
    { id: 'handoff:b1', kind: 'handoff', group: 'decide', ref: 'b1', at: 20, botId: 'b1', surface: 'browser' },
  ]))
  assert.deepEqual(inboxHandoffs.map(row => chatTargetOf(row)?.focus), ['handoff:computer', 'handoff:browser'])
  assert.equal(chatFocusKeyOf({ kind: 'paused', group: 'fix', key: 'x', ref: 'w1', botId: 'b1', summary: '' }), undefined)
})

test('replace secret requests show update summary in both inbox and legacy fallback', () => {
  setLang('en')
  const fromInbox = pendingItemsOf(inboxTeam([
    { id: 'secret:s-rot', kind: 'secret', group: 'decide', ref: 's-rot', at: 10, botId: 'b1', text: 'API_KEY', need: 'replace' },
  ]))
  assert.equal(fromInbox[0]?.summary, 'Asks to update the secret API_KEY')

  const fromLegacy = pendingItemsOf({
    ...baseTeam,
    secretRequests: {
      b1: [{ id: 's-rot', name: 'API_KEY', kind: 'replace', status: 'pending' }],
    },
  })
  assert.equal(fromLegacy[0]?.summary, 'Asks to update the secret API_KEY')

  setLang('zh')
  const zhInbox = pendingItemsOf(inboxTeam([
    { id: 'secret:s-rot', kind: 'secret', group: 'decide', ref: 's-rot', at: 10, botId: 'b1', text: 'API_KEY', need: 'replace' },
  ]))
  assert.equal(zhInbox[0]?.summary, '请求更新密钥 API_KEY')
  const zhLegacy = pendingItemsOf({
    ...baseTeam,
    secretRequests: {
      b1: [{ id: 's-rot', name: 'API_KEY', kind: 'replace', status: 'pending' }],
    },
  })
  assert.equal(zhLegacy[0]?.summary, '请求更新密钥 API_KEY')
  assert.equal(t('Update existing secret'), '更新已有密钥')
  assert.equal(t('New value of {name}', { name: 'API_KEY' }), 'API_KEY 的新值')
  assert.equal(t('Update'), '更新')
  assert.equal(t('Updating…'), '正在更新…')
  setLang('system')
})
