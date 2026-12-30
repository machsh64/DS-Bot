import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import { bumpShapeRevision } from '../src/shared/characters.js'
import { collectArchivedTaskSessionIds, isTerminalTaskStatus, TERMINAL_TASK_STATUSES } from '../src/shared/task-status.js'
import { botAvatarSvg, botLiveSessionIds, botRecentOrderKey, botSessionIds, botUnreadSessionIds, selectTrayBots, trayIconKey, workSummaryKey } from '../src/client/tray-status.js'

describe('tray status selection', () => {
  test('ranks waiting > working > unread > idle and falls back to recent activity', () => {
    const roster = {
      mainBotId: 'main',
      bots: [
        { id: 'main', name: 'Main', role: 'Coordinator', sessionId: 's-main', color: 'deepseek', avatar: { shape: 'whale' } },
        { id: 'b-idle-old', name: 'Old', role: 'Archive', sessionId: 's-old' },
        { id: 'b-idle-new', name: 'New', role: 'Notes', sessionId: 's-new' },
        { id: 'b-unread', name: 'Helm', role: 'Design', sessionId: 's-unread' },
        { id: 'b-work', name: 'Lark', role: 'Ops', sessionId: 's-work' },
        { id: 'b-wait', name: 'Rate', role: 'QA', sessionId: 's-wait' },
        { id: 'b-hidden', name: 'Secret', sessionId: 's-hidden', hidden: true },
      ],
      inbox: { items: [{ id: 'in-1', botId: 'b-wait', group: 'decide', kind: 'approval' }] },
      botTails: {
        'b-idle-old': { lastAt: 1000 },
        'b-idle-new': { lastAt: 5000 },
        main: { lastAt: 3000 },
      },
    }
    const statuses = new Map([
      ['s-unread', { completionUnread: true }],
      ['s-work', { running: true }],
    ])
    const rows = selectTrayBots({ roster, statuses })
    assert.deepEqual(
      rows.map(row => [row.id, row.state]),
      [
        ['b-wait', 'waiting'],
        ['b-work', 'working'],
        ['b-unread', 'unread'],
        ['b-idle-new', 'idle'],
        ['main', 'idle'],
        ['b-idle-old', 'idle'],
      ],
    )
    assert.equal(rows.some(row => row.id === 'b-hidden'), false, 'hidden non-main Bots are excluded')
  })

  test('detects group-chat working state and completion unread map', () => {
    const roster = {
      mainBotId: 'main',
      bots: [
        { id: 'main', name: 'Main', sessionId: 's-main' },
        { id: 'b1', name: 'Worker', sessionId: 's-b1' },
        { id: 'b2', name: 'Replied', sessionId: 's-b2' },
      ],
    }
    const rows = selectTrayBots({
      roster,
      statuses: new Map(),
      completions: { 's-b2': true },
      work: { rooms: { r1: [{ botId: 'b1', tool: 'bash' }] } },
    })
    assert.deepEqual(
      rows.map(row => [row.id, row.state]),
      [
        ['b1', 'working'],
        ['b2', 'unread'],
        ['main', 'idle'],
      ],
    )
  })

  test('expands past default max up to maxActive when many Bots are active', () => {
    const bots = Array.from({ length: 10 }, (_, i) => ({
      id: `b${i}`,
      name: `Bot ${i}`,
      sessionId: `s${i}`,
    }))
    const statuses = new Map(bots.slice(0, 9).map(bot => [bot.sessionId, { running: true }]))
    const rows = selectTrayBots({ roster: { bots }, statuses, max: 6, maxActive: 8 })
    assert.equal(rows.length, 8)
  })

  test('tracks live task Sessions, read-only live work/approvals, and ignores stale static task.status snapshots', () => {
    const roster = {
      mainBotId: 'main',
      bots: [
        { id: 'main', name: 'Main', sessionId: 's-main' },
        {
          id: 'bg-stale',
          name: 'StaleSnapshot',
          sessionId: 's-fg-idle-0',
          tasks: [{ id: 't0', sessionId: 's-task-0', status: 'running', updatedAt: 4000 }],
        },
        {
          id: 'bg-runner',
          name: 'Scheduler',
          sessionId: 's-fg-idle',
          tasks: [{ id: 't1', sessionId: 's-task-run-p2', parts: ['s-task-run'], segments: [{ sessionId: 's-task-run' }] }],
        },
        {
          id: 'bg-done',
          name: 'Reporter',
          sessionId: 's-fg-idle-2',
          tasks: [{ id: 't2', sessionId: 's-task-done' }],
        },
        { id: 'ro-wait', name: 'ReadOnlyWait', sessionId: 's-fg-idle-5' },
        { id: 'work-bot', name: 'Worker', sessionId: 's-fg-idle-3' },
      ],
    }
    const statuses = new Map([
      ['s-fg-idle', { running: false }],
      ['s-task-0', { running: false }],
      ['s-task-run-p2', { running: true }],
      ['s-task-done', { completionUnread: true }],
    ])
    const rows = selectTrayBots({
      roster,
      statuses,
      work: {
        bots: { 'work-bot': { sessionId: 's-ro-task', taskId: 'ro-t1' } },
        approvals: [{ botId: 'ro-wait', answerable: false }],
      },
    })
    assert.deepEqual(
      rows.map(row => [row.id, row.state]),
      [
        ['ro-wait', 'waiting'],
        ['bg-runner', 'working'],
        ['work-bot', 'working'],
        ['bg-done', 'unread'],
        ['bg-stale', 'idle'],
        ['main', 'idle'],
      ],
    )
    assert.equal(
      workSummaryKey({ bots: { 'work-bot': { taskId: 'ro-t1' } }, approvals: [{ botId: 'ro-wait', answerable: false }] }),
      'work-bot|ro-wait',
    )
  })

  test('botRecentOrderKey stays stable while the top Bot streams and updates when another Bot overtakes it', () => {
    const roster = {
      mainBotId: 'main',
      bots: [
        { id: 'main', name: 'Main', sessionId: 's-main' },
        { id: 'b1', name: 'One', sessionId: 's-1', tasks: [{ id: 't1', sessionId: 's-1-task' }] },
      ],
    }
    const k1 = botRecentOrderKey(roster, { 's-main': { updatedAt: 2000 }, 's-1': { updatedAt: 1000 } })
    const k2 = botRecentOrderKey(roster, { 's-main': { updatedAt: 2500 }, 's-1': { updatedAt: 1000 } })
    const k3 = botRecentOrderKey(roster, { 's-main': { updatedAt: 2500 }, 's-1-task': { updatedAt: 3000 } })
    assert.equal(k1, k2, 'streaming updates on already-top Bot keep order key unchanged')
    assert.notEqual(k2, k3, 'newer activity on another Bot task updates order key')
    assert.equal(k3, 'b1,main')
  })

  test('ignores stale running, waiting, and unread flags on archived foreground parts while keeping recency order', () => {
    const bot = {
      id: 'b-switched',
      name: 'Switched',
      sessionId: 'b-switched-p3',
      parts: ['b-switched', 'b-switched-p1', 'b-switched-p2'],
      tasks: [{ id: 't1', sessionId: 'b-switched-task' }],
    }
    assert.deepEqual(botLiveSessionIds(bot), ['b-switched-p3', 'b-switched-task'])
    assert.deepEqual(botSessionIds(bot), ['b-switched-p3', 'b-switched', 'b-switched-p1', 'b-switched-p2', 'b-switched-task'])

    const roster = {
      mainBotId: 'main',
      bots: [
        { id: 'main', name: 'Main', sessionId: 's-main' },
        bot,
        { id: 'b-older', name: 'Older', sessionId: 's-older' },
      ],
    }
    const statuses = new Map([
      ['b-switched', { pendingInteraction: { id: 'old-ask' } }],
      ['b-switched-p1', { running: true }],
      ['b-switched-p2', { completionUnread: true }],
      ['b-switched-p3', { running: false }],
    ])
    const rows = selectTrayBots({
      roster,
      statuses,
      updatedAtBySession: {
        'b-switched-p2': 5000,
        's-main': 2000,
        's-older': 1000,
      },
    })
    assert.deepEqual(
      rows.map(row => [row.id, row.state]),
      [
        ['b-switched', 'idle'],
        ['main', 'idle'],
        ['b-older', 'idle'],
      ],
    )
  })

  test('ignores stale flags on archived task parts/segments and live flags on terminal tasks while surfacing terminal task unread', () => {
    const bot = {
      id: 'b-task-rotated',
      name: 'RotatedTask',
      sessionId: 'b-fg-p2',
      parts: ['b-fg-p1'],
      tasks: [
        {
          id: 't-active',
          sessionId: 't-active-p3',
          status: 'running',
          parts: ['t-active-p1', 't-active-p2'],
          segments: [{ sessionId: 't-active-p0' }],
        },
        {
          id: 't-finished',
          sessionId: 't-finished-p2',
          status: 'completed',
          parts: ['t-finished-p1'],
          segments: [{ sessionId: 't-finished-p0' }],
        },
      ],
    }

    assert.deepEqual(botLiveSessionIds(bot), ['b-fg-p2', 't-active-p3'])
    assert.deepEqual(botUnreadSessionIds(bot), ['b-fg-p2', 't-active-p3', 't-finished-p2'])
    assert.deepEqual(botSessionIds(bot), [
      'b-fg-p2',
      'b-fg-p1',
      't-active-p3',
      't-active-p1',
      't-active-p2',
      't-active-p0',
      't-finished-p2',
      't-finished-p1',
      't-finished-p0',
    ])

    const roster = {
      mainBotId: 'main',
      bots: [
        { id: 'main', name: 'Main', sessionId: 's-main' },
        bot,
        { id: 'b-older', name: 'Older', sessionId: 's-older' },
      ],
    }
    // Stale running/waiting/unread flags on archived foreground/task parts & segments, plus
    // stale running/waiting flags on a terminal task leaf, must NOT pin the tray when unread is clear.
    const statuses = new Map([
      ['b-fg-p2', { running: false }],
      ['b-fg-p1', { completionUnread: true }],
      ['t-active-p3', { running: false }],
      ['t-active-p2', { running: true }],
      ['t-active-p1', { pendingInteraction: { id: 'stale-task-ask' } }],
      ['t-active-p0', { completionUnread: true }],
      ['t-finished-p2', { running: true, pendingInteraction: { id: 'stale-done-leaf-ask' } }],
      ['t-finished-p1', { pendingInteraction: { id: 'stale-done-ask' }, completionUnread: true }],
      ['t-finished-p0', { running: true, completionUnread: true }],
    ])
    const rows = selectTrayBots({
      roster,
      statuses,
      completions: { 'b-fg-p1': true, 't-active-p2': true, 't-finished-p1': true, 't-finished-p0': true },
      updatedAtBySession: {
        't-active-p2': 6000,
        's-main': 2000,
        's-older': 1000,
      },
    })
    assert.deepEqual(
      rows.map(row => [row.id, row.state]),
      [
        ['b-task-rotated', 'idle'],
        ['main', 'idle'],
        ['b-older', 'idle'],
      ],
    )
    assert.equal(
      botRecentOrderKey(roster, {
        't-active-p2': { updatedAt: 6000 },
        's-main': { updatedAt: 2000 },
        's-older': { updatedAt: 1000 },
      }),
      'b-task-rotated,main,b-older',
    )

    // Unread completion on the terminal task's current leaf surfaces `unread` even while
    // stale running/pendingInteraction on that terminal leaf stay ignored.
    statuses.set('t-finished-p2', { running: true, pendingInteraction: { id: 'stale-done-leaf-ask' }, completionUnread: true })
    assert.equal(
      selectTrayBots({ roster, statuses }).find(row => row.id === 'b-task-rotated')?.state,
      'unread',
    )

    // `completions` map on the terminal task leaf also surfaces `unread`.
    statuses.set('t-finished-p2', { running: false })
    assert.equal(
      selectTrayBots({ roster, statuses, completions: { 't-finished-p2': true } }).find(row => row.id === 'b-task-rotated')?.state,
      'unread',
    )

    // Live activity on the active task's CURRENT sessionId still reports working over unread.
    statuses.set('t-active-p3', { running: true })
    const liveRows = selectTrayBots({ roster, statuses, completions: { 't-finished-p2': true } })
    assert.equal(liveRows.find(row => row.id === 'b-task-rotated')?.state, 'working')
  })

  test('surfaces unread for finished background tasks across every TERMINAL_TASK_STATUSES value without reporting running or waiting', () => {
    for (const status of TERMINAL_TASK_STATUSES) {
      const bot = {
        id: `bot-${status}`,
        name: `Bot ${status}`,
        sessionId: `fg-${status}`,
        parts: [`fg-old-${status}`],
        tasks: [{
          id: `t-${status}`,
          sessionId: `task-leaf-${status}`,
          status,
          parts: [`task-old-${status}`],
          segments: [{ sessionId: `task-seg-${status}` }],
        }],
      }
      assert.deepEqual(botLiveSessionIds(bot), [`fg-${status}`], `terminal status ${status} must be excluded from live sessions`)
      assert.deepEqual(botUnreadSessionIds(bot), [`fg-${status}`, `task-leaf-${status}`], `terminal status ${status} leaf must stay in unread sessions`)

      const roster = { bots: [bot] }
      const unreadStatuses = new Map([
        [`fg-${status}`, { running: false }],
        [`task-leaf-${status}`, { running: true, pendingInteraction: { id: 'stale' }, completionUnread: true }],
      ])
      assert.equal(
        selectTrayBots({ roster, statuses: unreadStatuses })[0]?.state,
        'unread',
        `terminal status ${status} with completionUnread must report unread, never working or waiting`,
      )

      const clearedStatuses = new Map([
        [`fg-${status}`, { running: false }],
        [`task-leaf-${status}`, { running: true, pendingInteraction: { id: 'stale' }, completionUnread: false }],
        [`task-old-${status}`, { completionUnread: true }],
        [`task-seg-${status}`, { completionUnread: true }],
      ])
      assert.equal(
        selectTrayBots({ roster, statuses: clearedStatuses, completions: { [`task-old-${status}`]: true, [`task-seg-${status}`]: true } })[0]?.state,
        'idle',
        `terminal status ${status} must ignore archived task parts/segments once leaf unread clears`,
      )
    }
  })

  test('shared task-status module stays single source of truth across host and client', () => {
    assert.deepEqual(
      [...TERMINAL_TASK_STATUSES].sort(),
      ['cancelled', 'completed', 'done', 'failed', 'interrupted', 'stopped'],
    )
    for (const status of TERMINAL_TASK_STATUSES) assert.equal(isTerminalTaskStatus(status), true)
    for (const active of ['running', 'waiting_work', 'waiting_approval', undefined, null, '']) {
      assert.equal(isTerminalTaskStatus(active), false)
    }

    assert.equal(collectArchivedTaskSessionIds(null), null)
    assert.equal(collectArchivedTaskSessionIds({ sessionId: 'leaf' }), null)
    const archived = collectArchivedTaskSessionIds({
      sessionId: 'leaf',
      parts: ['p1', '', null, 'p2'],
      segments: ['s1', { sessionId: 's2' }, { sessionId: '' }, null],
    })
    assert.deepEqual([...archived], ['p1', 'p2', 's1', 's2'])

    for (const rel of [
      '../src/host/bot-tasks.js',
      '../src/host/resume.js',
      '../src/client/team-core/sessions.js',
      '../src/client/tray-status.js',
    ]) {
      const source = readFileSync(new URL(rel, import.meta.url), 'utf8')
      assert.match(source, /shared\/task-status\.js/, `${rel} must import shared/task-status.js`)
      assert.doesNotMatch(source, /const\s+TERMINAL_TASK_STATUSES\s*=/, `${rel} must not hardcode a local TERMINAL_TASK_STATUSES`)
      assert.doesNotMatch(source, /'interrupted',\s*'stopped'/, `${rel} must not inline terminal task status arrays`)
    }
  })
})

describe('tray avatar SVG and cache keys', () => {
  test('renders standalone SVG with concrete colors and no CSS variables', () => {
    const light = botAvatarSvg('whale', 'black', { dark: false })
    const dark = botAvatarSvg('whale', 'black', { dark: true })
    const grad = botAvatarSvg('star', 'aurora', { dark: false })
    const custom = botAvatarSvg('bear', '#12ab34', { dark: false })

    for (const svg of [light, dark, grad, custom]) {
      assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/)
      assert.doesNotMatch(svg, /var\(--/, 'standalone SVG must not use CSS variables')
    }
    assert.match(light, /fill="#000000"/)
    assert.match(dark, /fill="#FFFFFF"/)
    assert.match(grad, /linearGradient id="g"/)
    assert.match(custom, /fill="#12ab34"/)
  })

  test('shape revision invalidates character icon keys and photo keys use compact fingerprints', () => {
    const before = trayIconKey({ shape: 'whale', color: 'deepseek' }, { dark: false })
    bumpShapeRevision()
    const after = trayIconKey({ shape: 'whale', color: 'deepseek' }, { dark: false })
    assert.notEqual(before, after)

    const hugePhoto = `data:image/webp;base64,${'A'.repeat(20000)}`
    const photoKey = trayIconKey({ image: hugePhoto })
    assert.ok(photoKey.startsWith('img:'), 'photo key uses img prefix')
    assert.ok(photoKey.length < 64, 'photo key stays compact instead of duplicating the data URL')
  })
})
