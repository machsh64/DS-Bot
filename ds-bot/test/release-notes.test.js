import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import React, { act, useSyncExternalStore } from 'react'
import ReactDOM from 'react-dom'
import {
  buildReleaseNotesData,
  cleanChangelogLine,
  parseChangelog,
  validateReleaseNotes,
} from '../scripts/build-release-notes.mjs'
import {
  cleanSemver,
  compareSemver,
  filterReleaseCards,
  getReleaseEntry,
  pendingReleaseVersions,
  RELEASE_NOTES,
  selectReleaseNotes,
} from '../src/shared/release-notes.js'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const pluginDir = fileURLToPath(new URL('..', import.meta.url))
const req = createRequire(import.meta.url)
const harnessReq = createRequire(join(process.env.DSH_HARNESS ?? join(pluginDir, 'dev', 'harness'), 'package.json'))
const { JSDOM } = harnessReq('jsdom')

// ---------------------------------------------------------------------------
// 1. Data validation, CHANGELOG fallback parsing, and SemVer selection

test('validateReleaseNotes accepts string[] and { intro, items, outro } and rejects invalid entries', () => {
  const valid = validateReleaseNotes([
    {
      version: 'v0.3.10',
      date: '2026-11-22',
      notes: {
        zh: { intro: '你好。', items: ['一条亮点'], outro: '感谢支持。' },
        en: ['One concise highlight'],
      },
    },
  ])
  assert.equal(valid[0].version, '0.3.10')
  assert.deepEqual(valid[0].notes.zh, { intro: '你好。', items: ['一条亮点'], outro: '感谢支持。' })
  assert.deepEqual(valid[0].notes.en, { items: ['One concise highlight'] })

  assert.throws(() => validateReleaseNotes([]), /non-empty/)
  assert.throws(() => validateReleaseNotes([
    { version: '0.3.10', date: '2026-11-22', notes: { en: ['a'] } },
    { version: '0.3.10', date: '2026-11-23', notes: { en: ['b'] } },
  ]), /duplicated/)
  assert.throws(() => validateReleaseNotes([
    { version: 'not-semver', date: '2026-11-22', notes: { en: ['a'] } },
  ]), /semver/)
  assert.throws(() => validateReleaseNotes([
    { version: '0.3.10', date: '2026/11/22', notes: { en: ['a'] } },
  ]), /YYYY-MM-DD/)
  assert.throws(() => validateReleaseNotes([
    { version: '0.3.10', date: '2026-11-22', notes: { en: [] } },
  ]), /non-empty/)
})

test('validateReleaseNotes enforces plain, scannable user-facing copy for v0.4.7+ while keeping older entries untouched', () => {
  // Valid v0.4.7+ entry passes.
  const ok = validateReleaseNotes([
    {
      version: '0.4.7',
      date: '2026-12-04',
      notes: {
        zh: { intro: '更稳更快，新增托盘状态与多项改进。', items: ['系统托盘直接显示近期 Bot 状态与快捷操作'] },
        en: { intro: 'Faster and steadier with tray Bot status.', items: ['System tray now shows recent Bot status and quick actions'] },
      },
    },
  ])
  assert.equal(ok[0].version, '0.4.7')

  // Rejects internal technical jargon on v0.4.7+.
  assert.throws(() => validateReleaseNotes([
    { version: '0.4.7', date: '2026-12-04', notes: { zh: ['收口客户端 Blob/ObjectURL 内存并改走 kernel32 API'] } },
  ]), /internal technical jargon/)

  // Rejects semicolon-stacked multi-clause items on v0.4.7+.
  assert.throws(() => validateReleaseNotes([
    { version: '0.4.7', date: '2026-12-04', notes: { zh: ['新增托盘状态；升级排版并修复报错'] } },
  ]), /semicolons/)

  // Rejects overly long items or intros on v0.4.7+.
  assert.throws(() => validateReleaseNotes([
    { version: '0.4.7', date: '2026-12-04', notes: { zh: ['这是一条明显过长塞满太多信息的面向用户更新日志条目导致用户在弹窗里一屏看不完还要一直往下翻页滚动才能读完'] } },
  ]), /too long/)
  assert.throws(() => validateReleaseNotes([
    { version: '0.4.7', date: '2026-12-04', notes: { zh: { intro: '这是一段过长的开场介绍文字写了一大堆东西已经超过弹窗一屏简洁导语的上限了', items: ['短句'] } } },
  ]), /intro is too long/)

  // Rejects more than 20 items on v0.4.7+.
  assert.throws(() => validateReleaseNotes([
    {
      version: '0.4.7',
      date: '2026-12-04',
      notes: { zh: Array.from({ length: 21 }, (_, idx) => `条目 ${idx + 1}`) },
    },
  ]), /max 20/)

  // Historical entries <= 0.4.6 remain accepted without rewriting history.
  const legacy = validateReleaseNotes([
    { version: '0.4.6', date: '2026-12-03', notes: { zh: ['历史条目含分号；以及 SQLite 等技术词'] } },
  ])
  assert.equal(legacy[0].version, '0.4.6')
})

test('parseChangelog skips [Unreleased], strips download blocks/HTML/PR citations, and preserves angle-bracket tokens inside backticks', () => {
  const md = [
    '# Changelog',
    '',
    '## [Unreleased]',
    '- Should never appear (#999)',
    '',
    '## [0.3.11] - 2026-11-28',
    '<!-- downloads -->',
    '## Download / 下载',
    '| System | File |',
    '| --- | --- |',
    '| macOS | DS-Bot.zip |',
    '<!-- /downloads -->',
    '',
    '### Added',
    '- **Release notes**: Show concise [highlights](https://example.com) with `auto` popup. (by @alice; [#2341](https://github.com/Fei-Craft/DS-Bot/issues/2341), [#2350](https://github.com/Fei-Craft/DS-Bot/pull/2350))',
    '- Strip `</DSML ...>` leakage without eating code span and drop <b>HTML</b> tags (#1234)',
  ].join('\n')

  const parsed = parseChangelog(md)
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].version, '0.3.11')
  assert.equal(parsed[0].date, '2026-11-28')
  assert.deepEqual(parsed[0].notes.en.items, [
    'Release notes: Show concise highlights with auto popup.',
    'Strip </DSML ...> leakage without eating code span and drop HTML tags',
  ])
  assert.equal(cleanChangelogLine('**Bold** `code` (#42, reverts #41)'), 'Bold code')
  assert.equal(cleanChangelogLine('Fix `</DSML …>` leak and <br> break (#88)'), 'Fix </DSML …> leak and break')

  const merged = buildReleaseNotesData({
    sourceEntries: [{ version: '0.3.10', date: '2026-11-22', notes: { en: ['Hand-written'] } }],
    changelogText: md,
  })
  assert.deepEqual(merged.map(e => e.version), ['0.3.11', '0.3.10'])
})

test('SemVer comparison, current-only pending version selection, and locale fallbacks', () => {
  assert.equal(cleanSemver('v0.3.10+build.42'), '0.3.10')
  assert.equal(compareSemver('0.3.10+a', '0.3.10+b'), 0)
  assert.equal(compareSemver('0.3.10', '0.3.10-rc.1'), 1)
  assert.equal(compareSemver('0.3.10', '0.3.9'), 1)
  assert.equal(compareSemver('0.3.8', '0.3.10'), -1)

  const sample = [
    { version: '0.3.10', date: '2026-11-22', notes: { zh: { items: ['十'] }, en: { items: ['ten'] } } },
    { version: '0.3.9', date: '2026-11-21', notes: { zh: { items: ['九'] }, en: { items: ['nine'] } } },
    { version: '0.3.8', date: '2026-11-16', notes: { en: { items: ['eight'] } } },
  ]
  // Legacy upgrade without lastSeenVersion shows only current release.
  assert.deepEqual(pendingReleaseVersions({ current: '0.3.10', lastSeenVersion: null, releases: sample }), ['0.3.10'])
  // Multi-version upgrade also returns ONLY current release (never piles older versions).
  assert.deepEqual(pendingReleaseVersions({ current: '0.3.10', lastSeenVersion: '0.3.8', releases: sample }), ['0.3.10'])
  // Current version with no entry stays empty.
  assert.deepEqual(pendingReleaseVersions({ current: '0.3.11', lastSeenVersion: '0.3.8', releases: sample }), [])
  // Same version / build metadata only / downgrade stay silent.
  assert.deepEqual(pendingReleaseVersions({ current: '0.3.10+meta', lastSeenVersion: '0.3.10', releases: sample }), [])
  assert.deepEqual(pendingReleaseVersions({ current: '0.3.8', lastSeenVersion: '0.3.10', releases: sample }), [])

  // Prerelease lookup falls back to base release when no exact prerelease entry exists,
  // shows once when upgrading into the cycle, stays quiet across consecutive fallback alphas,
  // still shows for an exact prerelease entry or promotion to stable, and ignores downgrades.
  assert.equal(getReleaseEntry('0.3.10-alpha.4', sample)?.version, '0.3.10')
  assert.equal(getReleaseEntry('0.3.11-alpha.1', sample), null)
  assert.deepEqual(pendingReleaseVersions({ current: '0.3.10-alpha.4', lastSeenVersion: '0.3.9', releases: sample }), ['0.3.10-alpha.4'])
  assert.deepEqual(pendingReleaseVersions({ current: '0.3.10-alpha.5', lastSeenVersion: '0.3.10-alpha.4', releases: sample }), [])
  assert.deepEqual(pendingReleaseVersions({ current: '0.3.10', lastSeenVersion: '0.3.10-alpha.4', releases: sample }), ['0.3.10'])
  assert.deepEqual(pendingReleaseVersions({ current: '0.3.10-alpha.4', lastSeenVersion: '0.3.10', releases: sample }), [])
  const withExactAlpha = [
    { version: '0.3.10-alpha.5', date: '2026-11-22', notes: { en: { items: ['alpha 5 only'] } } },
    ...sample,
  ]
  assert.equal(getReleaseEntry('0.3.10-alpha.5', withExactAlpha)?.version, '0.3.10-alpha.5')
  assert.deepEqual(pendingReleaseVersions({ current: '0.3.10-alpha.5', lastSeenVersion: '0.3.10-alpha.4', releases: withExactAlpha }), ['0.3.10-alpha.5'])

  // Locale fallback: zh-TW -> zh -> en; unknown -> en.
  assert.equal(selectReleaseNotes(sample[0], 'zh-TW').locale, 'zh')
  assert.equal(selectReleaseNotes(sample[2], 'zh-TW').locale, 'en')
  assert.equal(selectReleaseNotes(sample[0], 'ja').locale, 'en')
  assert.equal(selectReleaseNotes(sample[0], 'zh-CN').locale, 'zh')
  assert.ok(RELEASE_NOTES.some(entry => entry.version === '0.3.10'))
  assert.equal(getReleaseEntry('0.4.10-alpha.4')?.version, '0.4.10')
})

test('host: upgrading from stable to prerelease alpha claims and persists the alpha version cleanly', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-rn-alpha-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  const prevEnv = process.env.DS_BOT_APP_VERSION
  delete process.env.DS_BOT_APP_VERSION
  t.after(() => { if (prevEnv === undefined) delete process.env.DS_BOT_APP_VERSION; else process.env.DS_BOT_APP_VERSION = prevEnv })

  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'state.json'), JSON.stringify({
    version: 1,
    lastSeenVersion: '0.4.9',
    mainBotIds: ['bot-1'],
    bots: { 'bot-1': { id: 'bot-1', name: 'Chief', role: '', instructions: '', capabilities: [], packs: [] } },
    rooms: {},
    agents: {},
    sections: [],
    capabilities: { items: {} },
    exchanges: [],
    exchangeTurns: {},
    prefs: {},
    revision: 3,
  }))

  const started = startHost({ home: dir, appVersion: '0.4.10-alpha.4' })
  ctx = started.ctx
  const { rt } = started
  const before = await rt.channelCall('state', {})
  assert.equal(before.ok, true)
  assert.deepEqual(before.value.releaseNotes, {
    current: '0.4.10-alpha.4',
    lastSeenVersion: '0.4.9',
    pending: ['0.4.10-alpha.4'],
  })

  const claimed = await rt.channelCall('release-notes-claim', { version: '0.4.10-alpha.4' })
  assert.equal(claimed.ok, true)
  assert.deepEqual(claimed.value, { claimed: true, version: '0.4.10-alpha.4' })

  const after = await rt.channelCall('state', {})
  assert.deepEqual(after.value.releaseNotes, {
    current: '0.4.10-alpha.4',
    lastSeenVersion: '0.4.10-alpha.4',
    pending: [],
  })
})

// ---------------------------------------------------------------------------
// 2. Host persistence, fresh-install silence, upgrade claim concurrency & ELOCKLOST

function startHost({ home, appVersion = '0.3.10' }) {
  let nextSession = 1
  const sessions = new Map()
  const sessionController = {
    create: async () => {
      const id = `sess-${nextSession++}`
      const session = { id, status: 'idle', title: '' }
      sessions.set(id, { id, session })
      return { sessionId: id }
    },
    resolveAgent: async id => ({ agent: { session: sessions.get(id)?.session ?? { id }, setModel: async () => {} } }),
    page: async () => ({ records: [], hasMore: false }),
  }
  const workspaces = new Map()
  const workspaceRegistry = {
    get: id => workspaces.get(id),
    resolveByPath: async path => [...workspaces.values()].find(w => w.path === path),
    create: async (path, name) => {
      const ws = { id: 'ws-1', path, name }
      workspaces.set(ws.id, ws)
      return ws
    },
    list: async () => [...workspaces.values()],
  }
  const sessionTitle = { rename: async (session, title) => { if (session) session.title = title } }
  const sessionStore = { get: id => sessions.get(id)?.session, list: () => [...sessions.values()].map(x => x.session) }
  const ctx = fakeContext({ services: { sessionController, workspaceRegistry, sessionTitle, sessions: sessionStore } })
  ctx.sessionController = sessionController
  ctx.workspaceRegistry = workspaceRegistry
  ctx.sessionTitle = sessionTitle
  ctx.sessions = sessionStore
  const rt = createRuntime(ctx, { home, workspace: join(home, 'workspace'), appVersion, github: false, diagnosticsFile: false })
  return { ctx, rt }
}

test('host: fresh install records lastSeenVersion silently without pending release notes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-rn-fresh-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  const prevEnv = process.env.DS_BOT_APP_VERSION
  delete process.env.DS_BOT_APP_VERSION
  t.after(() => { if (prevEnv === undefined) delete process.env.DS_BOT_APP_VERSION; else process.env.DS_BOT_APP_VERSION = prevEnv })

  const started = startHost({ home: dir, appVersion: '0.3.10' })
  ctx = started.ctx
  const { rt } = started
  const res = await rt.channelCall('state', {})
  assert.equal(res.ok, true)
  assert.deepEqual(res.value.releaseNotes, { current: '0.3.10', lastSeenVersion: '0.3.10', pending: [] })
  const saved = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
  assert.equal(saved.lastSeenVersion, '0.3.10')
})

test('host: legacy team without lastSeenVersion shows only current release and claims once across concurrent calls', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-rn-legacy-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['bot-1'],
    bots: { 'bot-1': { id: 'bot-1', name: 'Chief', role: '', instructions: '', capabilities: [], packs: [] } },
    rooms: {},
    agents: {},
    sections: [],
    capabilities: { items: {} },
    exchanges: [],
    exchangeTurns: {},
    prefs: {},
    revision: 3,
  }))

  const started = startHost({ home: dir, appVersion: '0.3.10' })
  ctx = started.ctx
  const { rt } = started
  const stateRes = await rt.channelCall('state', {})
  assert.equal(stateRes.ok, true)
  assert.deepEqual(stateRes.value.releaseNotes, { current: '0.3.10', lastSeenVersion: null, pending: ['0.3.10'] })

  // Remote/relay state must omit releaseNotes and reject release-notes-claim.
  const remoteState = await rt.channelCall('state', {}, undefined, true)
  assert.equal(remoteState.ok, true)
  assert.equal('releaseNotes' in remoteState.value, false)
  const remoteClaim = await rt.channelCall('release-notes-claim', { version: '0.3.10' }, undefined, true)
  assert.equal(remoteClaim.ok, false)

  // Concurrent local claims serialize so only one window wins.
  const [first, second] = await Promise.all([
    rt.channelCall('release-notes-claim', { version: '0.3.10' }),
    rt.channelCall('release-notes-claim', { version: '0.3.10' }),
  ])
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.deepEqual([first.value.claimed, second.value.claimed].sort(), [false, true])

  const afterState = await rt.channelCall('state', {})
  assert.deepEqual(afterState.value.releaseNotes, { current: '0.3.10', lastSeenVersion: '0.3.10', pending: [] })
  const saved = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
  assert.equal(saved.lastSeenVersion, '0.3.10')
})

test('host: multi-version upgrade reports only current release; downgrade stays silent and preserves lastSeenVersion', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-rn-multi-'))
  let ctx
  let down
  t.after(async () => {
    await down?.ctx.dispose()
    await ctx?.dispose()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  writeFileSync(join(dir, 'state.json'), JSON.stringify({
    version: 1,
    lastSeenVersion: '0.3.8',
    mainBotIds: ['bot-1'],
    bots: { 'bot-1': { id: 'bot-1', name: 'Chief', role: '', instructions: '', capabilities: [], packs: [] } },
    rooms: {},
    agents: {},
    sections: [],
    capabilities: { items: {} },
    exchanges: [],
    exchangeTurns: {},
    prefs: {},
    revision: 2,
  }))

  const prevEnv = process.env.DS_BOT_APP_VERSION
  process.env.DS_BOT_APP_VERSION = '0.3.10'
  t.after(() => { if (prevEnv === undefined) delete process.env.DS_BOT_APP_VERSION; else process.env.DS_BOT_APP_VERSION = prevEnv })

  const started = startHost({ home: dir, appVersion: '0.3.9' })
  ctx = started.ctx
  const { rt } = started
  const res = await rt.channelCall('state', {})
  assert.equal(res.ok, true)
  // DS_BOT_APP_VERSION takes precedence over package fallback, and pending holds only current.
  assert.deepEqual(res.value.releaseNotes, { current: '0.3.10', lastSeenVersion: '0.3.8', pending: ['0.3.10'] })
  // Version mismatch is rejected.
  const wrong = await rt.channelCall('release-notes-claim', { version: '0.3.9' })
  assert.equal(wrong.ok, false)
  assert.equal(wrong.error.code, 'bot/invalid')
  await ctx.dispose()

  // Downgrade check: lastSeenVersion 0.3.10 under current 0.3.9 stays silent and never rolls back.
  writeFileSync(join(dir, 'state.json'), JSON.stringify({
    version: 1,
    lastSeenVersion: '0.3.10',
    mainBotIds: ['bot-1'],
    bots: { 'bot-1': { id: 'bot-1', name: 'Chief', role: '', instructions: '', capabilities: [], packs: [] } },
    rooms: {},
    agents: {},
    sections: [],
    capabilities: { items: {} },
    exchanges: [],
    exchangeTurns: {},
    prefs: {},
    revision: 4,
  }))
  process.env.DS_BOT_APP_VERSION = '0.3.9'
  down = startHost({ home: dir, appVersion: '0.3.9' })
  const downRes = await down.rt.channelCall('state', {})
  assert.deepEqual(downRes.value.releaseNotes, { current: '0.3.9', lastSeenVersion: '0.3.10', pending: [] })
  const downClaim = await down.rt.channelCall('release-notes-claim', { version: '0.3.9' })
  assert.equal(downClaim.ok, true)
  assert.equal(downClaim.value.claimed, false)
  assert.equal(down.rt.state.lastSeenVersion, '0.3.10')
})

test('host: save failure rolls back lastSeenVersion, ELOCKLOST preserves disk value, read-only rejects claim', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-rn-fail-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  writeFileSync(join(dir, 'state.json'), JSON.stringify({
    version: 1,
    lastSeenVersion: '0.3.9',
    mainBotIds: ['bot-1'],
    bots: { 'bot-1': { id: 'bot-1', name: 'Chief', role: '', instructions: '', capabilities: [], packs: [] } },
    rooms: {},
    agents: {},
    sections: [],
    capabilities: { items: {} },
    exchanges: [],
    exchangeTurns: {},
    prefs: {},
    revision: 1,
  }))

  const started = startHost({ home: dir, appVersion: '0.3.10' })
  ctx = started.ctx
  const { rt } = started
  await rt.load()

  const realSave = rt.save
  rt.save = async () => { throw new Error('disk full') }
  const failed = await rt.channelCall('release-notes-claim', { version: '0.3.10' })
  assert.equal(failed.ok, false)
  assert.equal(rt.state.lastSeenVersion, '0.3.9')
  assert.deepEqual(rt.releaseNotesView().pending, ['0.3.10'])

  // ELOCKLOST: another process took the lock and save() adopted its newer state from disk.
  // claimReleaseNotes must NOT roll state.lastSeenVersion back over the adopted value.
  rt.save = async () => {
    rt.state.lastSeenVersion = '0.3.10'
    throw Object.assign(new Error('lock lost'), { code: 'ELOCKLOST' })
  }
  const lockLost = await rt.channelCall('release-notes-claim', { version: '0.3.10' })
  assert.equal(lockLost.ok, false)
  assert.equal(rt.state.lastSeenVersion, '0.3.10')

  // Reset to 0.3.9 on disk and verify retry succeeds once save works.
  rt.state.lastSeenVersion = '0.3.9'
  rt.save = realSave
  const retried = await rt.channelCall('release-notes-claim', { version: '0.3.10' })
  assert.equal(retried.ok, true)
  assert.equal(retried.value.claimed, true)
  assert.equal(rt.state.lastSeenVersion, '0.3.10')

  // A host against a home locked by another live process is read-only and blocked from claiming.
  const roDir = mkdtempSync(join(tmpdir(), 'dsb-rn-ro-'))
  let ro
  t.after(async () => {
    await ro?.ctx.dispose()
    rmSync(roDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  writeFileSync(join(roDir, 'state.json'), JSON.stringify({
    version: 1,
    lastSeenVersion: '0.3.9',
    mainBotIds: ['bot-1'],
    bots: { 'bot-1': { id: 'bot-1', name: 'Chief', role: '', instructions: '', capabilities: [], packs: [] } },
    rooms: {},
    agents: {},
    sections: [],
    capabilities: { items: {} },
    exchanges: [],
    exchangeTurns: {},
    prefs: {},
    revision: 1,
  }))
  writeFileSync(join(roDir, 'state.lock'), JSON.stringify({
    pid: process.ppid,
    host: hostname(),
    token: 'other-live-host',
    since: Date.now(),
  }))
  ro = startHost({ home: roDir, appVersion: '0.3.10' })
  const roClaim = await ro.rt.channelCall('release-notes-claim', { version: '0.3.10' })
  assert.equal(roClaim.ok, false)
  assert.equal(roClaim.error.code, 'bot/read-only')
})

// ---------------------------------------------------------------------------
// 3. Real React + JSDOM tests: AboutPage, ReleaseNotesDialog, Overlays, SettingsShell

const primitivesStub = new Proxy({}, {
  get: (_, key) => {
    if (key === 'Tooltip') return ({ children }) => children ?? null
    if (key === 'ConnectionIndicator' || key === 'Modal' || key === 'Button') return () => null
    return () => null
  },
})

async function buildBundle(contents) {
  const { outputFiles } = await build({
    stdin: { contents, resolveDir: pluginDir },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  return outputFiles[0].text
}

function loadWithRealReact(code) {
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, (id) => {
    if (id === 'react') return React
    if (id === 'react-dom') return ReactDOM
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitivesStub
    return req(id)
  })
  return mod.exports
}

function withDom(run) {
  return async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
    const prev = {
      window: globalThis.window,
      document: globalThis.document,
      navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
      HTMLElement: globalThis.HTMLElement,
      Element: globalThis.Element,
      Node: globalThis.Node,
      MutationObserver: globalThis.MutationObserver,
      ResizeObserver: globalThis.ResizeObserver,
      KeyboardEvent: globalThis.KeyboardEvent,
      Event: globalThis.Event,
      localStorage: globalThis.localStorage,
      getComputedStyle: globalThis.getComputedStyle,
      requestAnimationFrame: globalThis.requestAnimationFrame,
      cancelAnimationFrame: globalThis.cancelAnimationFrame,
      IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
      dsBotApp: globalThis.dsBotApp,
    }

    dom.window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} })
    Object.defineProperty(dom.window.document, 'hidden', { configurable: true, get: () => false })
    globalThis.window = dom.window
    globalThis.document = dom.window.document
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
    })
    globalThis.HTMLElement = dom.window.HTMLElement
    globalThis.Element = dom.window.Element
    globalThis.Node = dom.window.Node
    globalThis.MutationObserver = dom.window.MutationObserver
    globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
    globalThis.KeyboardEvent = dom.window.KeyboardEvent
    globalThis.Event = dom.window.Event
    globalThis.localStorage = dom.window.localStorage
    globalThis.getComputedStyle = dom.window.getComputedStyle
    globalThis.requestAnimationFrame = cb => setTimeout(cb, 0)
    globalThis.cancelAnimationFrame = id => clearTimeout(id)
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    delete globalThis.dsBotApp

    const { createRoot } = await import('react-dom/client')
    const container = dom.window.document.getElementById('root')
    const root = createRoot(container)
    try {
      await run({ dom, root, container })
    } finally {
      await act(async () => { root.unmount() })
      dom.window.close()
      globalThis.window = prev.window
      globalThis.document = prev.document
      if (prev.navigator) Object.defineProperty(globalThis, 'navigator', prev.navigator)
      globalThis.HTMLElement = prev.HTMLElement
      globalThis.Element = prev.Element
      globalThis.Node = prev.Node
      globalThis.MutationObserver = prev.MutationObserver
      globalThis.ResizeObserver = prev.ResizeObserver
      globalThis.KeyboardEvent = prev.KeyboardEvent
      globalThis.Event = prev.Event
      globalThis.localStorage = prev.localStorage
      globalThis.getComputedStyle = prev.getComputedStyle
      globalThis.requestAnimationFrame = prev.requestAnimationFrame
      globalThis.cancelAnimationFrame = prev.cancelAnimationFrame
      globalThis.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT
      if (prev.dsBotApp === undefined) delete globalThis.dsBotApp
      else globalThis.dsBotApp = prev.dsBotApp
    }
  }
}

function makeStore(initial) {
  let snap = initial
  const listeners = new Set()
  return {
    getSnapshot: () => snap,
    set: (next) => {
      snap = typeof next === 'function' ? next(snap) : next
      for (const listener of [...listeners]) listener()
    },
    use: (selector = v => v) => useSyncExternalStore(
      (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
      () => selector(snap),
    ),
  }
}

let uiBundlePromise = null
const getUiBundleCode = () => (uiBundlePromise ??= buildBundle(`
  export { AboutPage } from './src/client/about.js'
  export { ReleaseNotesDialog } from './src/client/release-notes-dialog.js'
  export { Overlays } from './src/client/overlays.js'
  export { SettingsShell } from './src/client/settings-shell.js'
  export { useEscape } from './src/client/overlay-hooks.js'
`))

test('AboutPage renders in-app Release notes button even without notesUrl', async () => {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('../src/client/about.js', import.meta.url))],
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const react = {
    createContext: initial => ({ value: initial, Provider: ({ children }) => children }),
    useContext: ctx => ctx.value,
    useMemo: make => make(),
    useCallback: fn => fn,
    useId: () => 'id',
    useSyncExternalStore: (_, get) => get(),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    Fragment: 'fragment',
    useState: initial => [initial, () => {}],
    useEffect: () => {},
    useRef: current => ({ current }),
    useLayoutEffect: () => {},
  }
  const mod = { exports: {} }
  runInNewContext(outputFiles[0].text, { module: mod, exports: mod.exports, URL, setTimeout, clearTimeout, require: name => (name === 'react' ? react : {}) })
  const opened = []
  const tree = mod.exports.AboutPage({
    useUpdate: s => s({ current: '0.3.10' }),
    actions: { repoStars: async () => null, openSettings() {}, openReleaseNotes: opts => opened.push(opts) },
    run: p => p,
    Section: 'section',
    Row: 'row',
  })
  const find = (node, pred) => {
    if (Array.isArray(node)) return node.flatMap(n => find(n, pred))
    if (node === null || node === undefined || typeof node === 'boolean') return []
    if (typeof node !== 'object') return pred(node) ? [node] : []
    if (typeof node.type === 'function') return find(node.type({ ...node.props, children: node.children }), pred)
    return [...(pred(node) ? [node] : []), ...find(node.children, pred)]
  }
  const [rnRow] = find(tree, n => n.type === 'row' && n.props?.label === 'Release notes')
  assert.ok(rnRow, 'Release notes row is always present offline')
  const [btn] = find(rnRow.children, n => n.type === 'button')
  assert.ok(btn)
  btn.props.onClick()
  assert.deepEqual(JSON.parse(JSON.stringify(opened)), [{ current: '0.3.10', notesUrl: null }])
})

test('ReleaseNotesDialog shows only current version (never older ones), renders empty state on missing version, and respects Escape priority & focus restore', withDom(async ({ dom, root }) => {
  const { ReleaseNotesDialog, useEscape } = loadWithRealReact(await getUiBundleCode())
  const sampleReleases = [
    { version: '0.3.10', date: '2026-11-22', notes: { en: { intro: 'Short intro.', items: ['Highlight A'], outro: 'Thanks!' } } },
    { version: '0.3.9', date: '2026-11-21', notes: { en: { items: ['Earlier B'] } } },
  ]

  const prevBtn = dom.window.document.createElement('button')
  dom.window.document.body.append(prevBtn)
  prevBtn.focus()

  const closed = []
  function Harness({ open, current }) {
    useEscape(() => closed.push('settings'), true, { priority: 0 })
    return open
      ? React.createElement(ReleaseNotesDialog, {
          current,
          releases: sampleReleases,
          onClose: () => closed.push('release-notes'),
        })
      : null
  }

  // Case 1: exact current version shows ONLY 0.3.10 (no older version, no Earlier versions toggle).
  await act(async () => {
    root.render(React.createElement(Harness, { open: true, current: '0.3.10' }))
  })
  const dialog = dom.window.document.querySelector('[role="dialog"]')
  assert.ok(dialog)
  assert.equal(dialog.getAttribute('aria-modal'), 'true')
  assert.match(dialog.textContent, /What's new in v0\.3\.10/)
  assert.match(dialog.textContent, /Short intro\./)
  assert.match(dialog.textContent, /Highlight A/)
  assert.match(dialog.textContent, /Thanks!/)
  assert.doesNotMatch(dialog.textContent, /Earlier B|Earlier versions|Hide earlier/)
  assert.ok(dialog.querySelector('a.bt-rn-link'))
  const scrim = dom.window.document.querySelector('[data-bt-dialog-mask]')
  assert.ok(scrim, 'ReleaseNotesDialog renders backdrop mask')
  assert.equal(Boolean(scrim.inert), false, 'scrim inside Dialog mask must stay non-inert so backdrop click-to-close works')
  assert.equal(prevBtn.inert, true, 'background sibling outside Dialog mask is isolated with inert')
  await act(async () => { scrim.click() })
  assert.deepEqual(closed, ['release-notes'])
  closed.length = 0

  // Escape closes only ReleaseNotesDialog, not underlying Settings layer.
  await act(async () => {
    dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  assert.deepEqual(closed, ['release-notes'])

  // Case 2: current version has no entry -> shows empty state and never substitutes older 0.3.10.
  await act(async () => {
    root.render(React.createElement(Harness, { open: true, current: '0.3.11' }))
  })
  const missingDialog = dom.window.document.querySelector('[role="dialog"]')
  assert.match(missingDialog.textContent, /What's new in v0\.3\.11/)
  assert.match(missingDialog.textContent, /No release notes for this version yet\./)
  assert.doesNotMatch(missingDialog.textContent, /Highlight A|Earlier B|2026-11-22/)
  assert.ok(missingDialog.querySelector('a.bt-rn-link'))

  // Closing restores focus to previous button.
  await act(async () => {
    root.render(React.createElement(Harness, { open: false, current: '0.3.10' }))
  })
  assert.equal(dom.window.document.activeElement, prevBtn)
}))

test('Overlays converges render count when ReleaseNotesDialog opens (no useLinger infinite re-render loop)', withDom(async ({ dom, root }) => {
  const { Overlays } = loadWithRealReact(await getUiBundleCode())
  const rosterStore = makeStore({
    ready: true,
    readOnly: false,
    telemetryPrompt: false,
    releaseNotes: { current: '0.3.10', lastSeenVersion: '0.3.10', pending: [] },
    bots: [],
    rooms: [],
    byId: {},
    roomsById: {},
    prefs: {},
  })
  const uiStore = makeStore({ releaseNotes: null, settings: null, memory: null, menu: null })
  const emptyStore = makeStore({})
  const sessionsStore = makeStore({ byId: {} })
  const statusStore = makeStore(new Map())
  const updateStore = makeStore({ notesUrl: 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.3.10' })
  const shellHeldStore = makeStore(false)

  let renders = 0
  function TrackedOverlays(props) {
    renders += 1
    return React.createElement(Overlays, props)
  }

  const actions = {
    closeReleaseNotes: () => uiStore.set(s => ({ ...s, releaseNotes: null })),
    claimReleaseNotes: async () => ({ claimed: false }),
  }
  const props = {
    useRoster: rosterStore.use,
    useUi: uiStore.use,
    useSessions: sessionsStore.use,
    useSessionStatus: statusStore.use,
    useActivity: emptyStore.use,
    useWork: emptyStore.use,
    useComputer: emptyStore.use,
    useRegistry: emptyStore.use,
    useBrowserPages: emptyStore.use,
    useBrowserTabs: emptyStore.use,
    useBrowserHolds: emptyStore.use,
    useBotCompletions: emptyStore.use,
    useUpdate: updateStore.use,
    useSettingsShellHeld: shellHeldStore.use,
    actions,
  }

  await act(async () => { root.render(React.createElement(TrackedOverlays, props)) })
  const beforeOpen = renders

  await act(async () => {
    uiStore.set(s => ({ ...s, releaseNotes: { mode: 'manual', current: '0.3.10', notesUrl: null } }))
  })
  await new Promise(resolve => setTimeout(resolve, 40))

  const afterOpen = renders
  assert.ok(dom.window.document.querySelector('.bt-rn-dialog'), 'ReleaseNotesDialog is mounted')
  assert.ok(afterOpen - beforeOpen <= 4, `Expected converged render count (<= 4), got ${afterOpen - beforeOpen}`)

  // Wait another tick to prove renders have completely stopped.
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(renders, afterOpen, 'No further renders occur while ReleaseNotesDialog stays open')
}))

test('Overlays triggers auto release notes when shellHeld is true (DSH plugin), suppresses under ui.settings, and never deadlocks TelemetryNotice', withDom(async ({ dom, root }) => {
  const { Overlays } = loadWithRealReact(await getUiBundleCode())

  const makeProps = ({ claimResult, uiSettings = null, includeClaimAction = true }) => {
    const claimCalls = []
    const rosterStore = makeStore({
      ready: true,
      readOnly: false,
      telemetryPrompt: true,
      releaseNotes: { current: '0.3.10', lastSeenVersion: '0.3.9', pending: ['0.3.10'] },
      bots: [],
      rooms: [],
      byId: {},
      roomsById: {},
      prefs: {},
    })
    const uiStore = makeStore({ releaseNotes: null, settings: uiSettings, memory: null, menu: null })
    const emptyStore = makeStore({})
    const sessionsStore = makeStore({ byId: {} })
    const statusStore = makeStore(new Map())
    const updateStore = makeStore({})
    // DSH plugin side always mounts SettingsShell, so shellHeld is true even when Settings is closed.
    const shellHeldStore = makeStore(true)
    const actions = {
      closeReleaseNotes: () => uiStore.set(s => ({ ...s, releaseNotes: null })),
      setPrefs: async () => {},
      ...(includeClaimAction ? {
        claimReleaseNotes: async (ver) => {
          claimCalls.push(ver)
          return claimResult
        },
      } : {}),
    }
    return {
      claimCalls,
      uiStore,
      rosterStore,
      props: {
        useRoster: rosterStore.use,
        useUi: uiStore.use,
        useSessions: sessionsStore.use,
        useSessionStatus: statusStore.use,
        useActivity: emptyStore.use,
        useWork: emptyStore.use,
        useComputer: emptyStore.use,
        useRegistry: emptyStore.use,
        useBrowserPages: emptyStore.use,
        useBrowserTabs: emptyStore.use,
        useBrowserHolds: emptyStore.use,
        useBotCompletions: emptyStore.use,
        useUpdate: updateStore.use,
        useSettingsShellHeld: shellHeldStore.use,
        actions,
      },
    }
  }

  // Subcase A: shellHeld === true, ui.settings === null, claim wins -> shows ReleaseNotesDialog first,
  // then TelemetryNotice appears after closing ReleaseNotesDialog.
  const caseA = makeProps({ claimResult: { claimed: true, version: '0.3.10' } })
  await act(async () => { root.render(React.createElement(Overlays, caseA.props)) })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  assert.deepEqual(caseA.claimCalls, ['0.3.10'])
  assert.ok(dom.window.document.querySelector('.bt-rn-dialog'), 'Auto release notes opens even when shellHeld === true')
  assert.equal(dom.window.document.querySelector('.bt-priv-dialog'), null, 'TelemetryNotice waits while release notes is open')

  const okBtn = dom.window.document.querySelector('.bt-rn-ok')
  await act(async () => { okBtn.click() })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  assert.equal(dom.window.document.querySelector('.bt-rn-dialog'), null)
  assert.ok(dom.window.document.querySelector('.bt-priv-dialog'), 'TelemetryNotice opens after release notes closes')

  // Subcase B: claim loses ({ claimed: false }) -> does NOT deadlock TelemetryNotice.
  await act(async () => { root.render(null) })
  const caseB = makeProps({ claimResult: { claimed: false, version: '0.3.10' } })
  await act(async () => { root.render(React.createElement(Overlays, caseB.props)) })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  assert.deepEqual(caseB.claimCalls, ['0.3.10'])
  assert.equal(dom.window.document.querySelector('.bt-rn-dialog'), null)
  assert.ok(dom.window.document.querySelector('.bt-priv-dialog'), 'TelemetryNotice is unlocked when claim returns claimed: false')

  // Subcase C: ui.settings is open while shellHeld === true -> suppresses both auto release notes and TelemetryNotice.
  await act(async () => { root.render(null) })
  const caseC = makeProps({ claimResult: { claimed: true, version: '0.3.10' }, uiSettings: { page: 'about', id: null } })
  await act(async () => { root.render(React.createElement(Overlays, caseC.props)) })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  assert.deepEqual(caseC.claimCalls, [], 'Auto release notes is suppressed while ui.settings is open')
  assert.equal(dom.window.document.querySelector('.bt-rn-dialog'), null)
  assert.equal(dom.window.document.querySelector('.bt-priv-dialog'), null)

  // Subcase D: claimReleaseNotes missing -> releaseNotesPendingHere stays false so TelemetryNotice is not deadlocked.
  await act(async () => { root.render(null) })
  const caseD = makeProps({ claimResult: { claimed: false }, includeClaimAction: false })
  await act(async () => { root.render(React.createElement(Overlays, caseD.props)) })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  assert.ok(dom.window.document.querySelector('.bt-priv-dialog'), 'TelemetryNotice is not blocked when claimReleaseNotes is absent')

  // Subcase E: an active foreign modal defers auto release notes until the modal closes, then resumes automatically.
  await act(async () => { root.render(null) })
  const foreignModal = dom.window.document.createElement('div')
  foreignModal.setAttribute('role', 'alertdialog')
  foreignModal.setAttribute('aria-modal', 'true')
  dom.window.document.body.appendChild(foreignModal)
  const caseE = makeProps({ claimResult: { claimed: true, version: '0.3.10' } })
  await act(async () => { root.render(React.createElement(Overlays, caseE.props)) })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 15)) })
  assert.deepEqual(caseE.claimCalls, [], 'Auto release notes waits while a foreign modal is open')
  assert.equal(dom.window.document.querySelector('.bt-rn-dialog'), null)

  await act(async () => { foreignModal.remove() })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  assert.deepEqual(caseE.claimCalls, ['0.3.10'], 'Auto release notes claims automatically once the foreign modal closes')
  assert.ok(dom.window.document.querySelector('.bt-rn-dialog'), 'ReleaseNotesDialog opens after the foreign modal leaves')
}))

test('SettingsShell renders manual ReleaseNotesDialog in Classic Agent mode (without Overlays), holds styles, and isolates Escape', withDom(async ({ dom, root }) => {
  const { SettingsShell } = loadWithRealReact(await getUiBundleCode())
  const uiStore = makeStore({ settings: { page: 'about', id: null }, releaseNotes: null })
  const rosterStore = makeStore({
    ready: true,
    bots: [],
    rooms: [],
    models: [],
    byId: {},
    roomsById: {},
    prefs: {},
    releaseNotes: { current: '0.3.10', lastSeenVersion: '0.3.10', pending: [] },
  })
  const updateStore = makeStore({ current: '0.3.10', notesUrl: 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.3.10' })
  const emptyList = makeStore([])
  const sessionsStore = makeStore({ phase: 'ready', byId: {} })
  const undefStore = makeStore(undefined)
  const connStore = makeStore('connected')
  const deskUpdateStore = makeStore({})

  let lookHeld = 0
  let lookReleases = 0
  const events = []
  const actions = {
    openSettings: () => {},
    closeSettings: () => { events.push('closeSettings'); uiStore.set(s => ({ ...s, settings: null })) },
    openReleaseNotes: opts => uiStore.set(s => ({ ...s, releaseNotes: { mode: 'manual', ...opts } })),
    closeReleaseNotes: () => { events.push('closeReleaseNotes'); uiStore.set(s => ({ ...s, releaseNotes: null })) },
    holdSettingsLook: () => { lookHeld += 1; return () => { lookReleases += 1 } },
    repoStars: async () => null,
    diagnostics: async () => ({}),
    surfaceMode: () => 'agent',
  }

  const props = {
    wide: true,
    renderSlot: () => null,
    actions,
    useUi: uiStore.use,
    useRoster: rosterStore.use,
    useUpdate: updateStore.use,
    useSessions: sessionsStore.use,
    useSections: emptyList.use,
    useGeneralItems: emptyList.use,
    useOnboardingSteps: emptyList.use,
    useOnboardingRequest: undefStore.use,
    useConnectionState: connStore.use,
    useDesktopUpdate: deskUpdateStore.use,
    useSettingsShortcut: undefStore.use,
    reconnect: () => {},
    openDesktopUpdate: () => {},
    openOnboarding: () => {},
    finishOnboarding: () => {},
    holdSeat: () => () => {},
  }

  // Mount SettingsShell alone (Overlays is unmounted in Classic Agent mode).
  await act(async () => { root.render(React.createElement(SettingsShell, props)) })
  assert.equal(lookHeld, 1)
  assert.equal(lookReleases, 0)

  // Open ReleaseNotesDialog from About page while Settings is open.
  await act(async () => {
    actions.openReleaseNotes({ current: '0.3.10', notesUrl: null })
  })
  const rnDialog = dom.window.document.querySelector('.bt-rn-dialog')
  assert.ok(rnDialog, 'SettingsShell renders ReleaseNotesDialog even when Overlays is not mounted')
  assert.match(rnDialog.textContent, /What's new in v0\.3\.10/)

  // Tab and Shift+Tab stay trapped inside ReleaseNotesDialog instead of reaching covered Settings controls.
  const rnClose = rnDialog.querySelector('.bt-rn-close')
  const rnOk = rnDialog.querySelector('.bt-rn-ok')
  assert.equal(dom.window.document.activeElement, rnDialog)
  await act(async () => {
    dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }))
  })
  assert.equal(dom.window.document.activeElement, rnOk, 'Shift+Tab from dialog wraps to last focusable control inside dialog')
  await act(async () => {
    dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
  })
  assert.equal(dom.window.document.activeElement, rnClose, 'Tab from last control wraps to first focusable control inside dialog')

  // Pressing Escape closes only ReleaseNotesDialog, leaving Settings open.
  await act(async () => {
    dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  assert.deepEqual(events, ['closeReleaseNotes'])

  // Even if Settings closes while ReleaseNotesDialog stays open, holdSettingsLook stays active until ReleaseNotesDialog closes.
  await act(async () => {
    uiStore.set({ settings: null, releaseNotes: { mode: 'manual', current: '0.3.10', notesUrl: null } })
  })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  assert.equal(lookReleases, 0, 'holdSettingsLook remains held while ReleaseNotesDialog is open')
  assert.ok(dom.window.document.querySelector('.bt-rn-dialog'))

  await act(async () => {
    uiStore.set({ settings: null, releaseNotes: null })
  })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  assert.equal(lookReleases, 1, 'holdSettingsLook releases once both Settings and ReleaseNotesDialog close')
}))

test('validateReleaseNotes and selectReleaseNotes validate and sanitize optional sponsor blocks', () => {
  const valid = validateReleaseNotes([
    {
      version: '0.4.10',
      date: '2026-12-11',
      notes: {
        zh: {
          intro: '新增热门服务商预设。',
          items: ['设置 → 模型新增热门服务商预设'],
          sponsor: {
            provider: 'modelgo',
            title: 'ModelGo 已内置',
            body: '一个 API Key 畅用主流顶尖模型，首充最高赠 $25。',
            url: 'https://modelgo.ai/?utm_source=dsbot&utm_content=release_notes',
          },
        },
        en: {
          intro: 'Built-in popular provider presets.',
          items: ['Settings → Models now includes popular provider presets'],
          sponsor: {
            provider: 'modelgo',
            title: 'ModelGo built in',
            body: 'One API key for leading models. Up to $25 bonus on first top-up.',
            url: 'https://modelgo.ai/?utm_source=dsbot&utm_content=release_notes',
          },
        },
      },
    },
  ])
  assert.equal(valid[0].notes.zh.sponsor.provider, 'modelgo')
  assert.equal(valid[0].notes.en.sponsor.title, 'ModelGo built in')

  // Reject invalid sponsor structures at build validation time.
  assert.throws(() => validateReleaseNotes([
    { version: '0.4.10', date: '2026-12-11', notes: { en: { items: ['a'], sponsor: { title: 'Only title' } } } },
  ]), /sponsor\.body/)
  assert.throws(() => validateReleaseNotes([
    { version: '0.4.10', date: '2026-12-11', notes: { en: { items: ['a'], sponsor: { title: 'A', body: 'B', url: 'javascript:alert(1)' } } } },
  ]), /https:\/\//)
  for (const rejectedUrl of [
    'https:modelgo.ai',
    'https:///modelgo.ai',
    'https://user:pass@modelgo.ai/',
    'https://modelgo.ai:broken/',
    'https://modelgo.ai:99999/',
    'https://modelgo.ai:0/',
    'https://modelgo.ai:/',
    'https://[:::]',
    'https://999.999.999.999/',
    'https://\u0301example.com/',
    'https://\u212a.example/',
    'https://\u017f.example/',
    'http\u017f://modelgo.ai/',
    'https://modelgo.ai/a\\b',
    'https://modelgo.ai/\r\nx',
    'https://modelgo.ai/\r\n',
    '\nhttps://modelgo.ai/',
  ]) {
    assert.throws(() => validateReleaseNotes([
      { version: '0.4.10', date: '2026-12-11', notes: { en: { items: ['a'], sponsor: { title: 'A', body: 'B', url: rejectedUrl } } } },
    ]), /https:\/\//, `validateReleaseNotes must reject ${JSON.stringify(rejectedUrl)}`)
  }
  assert.throws(() => validateReleaseNotes([
    { version: '0.4.10', date: '2026-12-11', notes: { en: { items: ['a'], sponsor: { title: 'A', body: 'B', provider: '../bad' } } } },
  ]), /provider/)
  assert.throws(() => validateReleaseNotes([
    { version: '0.4.10', date: '2026-12-11', notes: { en: { items: ['a'], sponsor: { title: 'A', body: 'B', provider: 'foo--bar' } } } },
  ]), /provider/)
  assert.throws(() => validateReleaseNotes([
    { version: '0.4.10', date: '2026-12-11', notes: { en: { items: ['a'], sponsor: { title: 'A', body: 'B', extra: 'nope' } } } },
  ]), /unknown field/)
  assert.throws(() => validateReleaseNotes([
    { version: '0.4.10', date: '2026-12-11', notes: { zh: { items: ['短句'], sponsor: { title: 'A', body: '含分号；以及 SQLite' } } } },
  ]), /semicolons/)

  // Runtime selectReleaseNotes normalizes valid URLs to parsed.href and drops unsafe URLs fail-closed.
  const canonical = selectReleaseNotes({
    version: '0.4.10',
    notes: {
      en: {
        items: ['Highlight'],
        sponsor: { provider: 'modelgo', title: 'ModelGo', body: 'One key.', url: 'https://modelgo.ai' },
      },
    },
  }, 'en')
  assert.equal(canonical.sponsor.url, 'https://modelgo.ai/')

  for (const badUrl of [
    'http://insecure.example',
    'https:modelgo.ai',
    'https:///modelgo.ai',
    'https://user:pass@modelgo.ai/',
    'https://modelgo.ai:broken/',
    'https://modelgo.ai:99999/',
    'https://modelgo.ai:0/',
    'https://modelgo.ai:/',
    'https://[:::]',
    'https://999.999.999.999/',
    'https://\u0301example.com/',
    'https://\u212a.example/',
    'https://\u017f.example/',
    'http\u017f://modelgo.ai/',
    'https://\\modelgo.ai',
    'https://modelgo.ai/a\\b',
    'https://modelgo.ai/\nfoo',
    'https://modelgo.ai/\r\n',
    '\nhttps://modelgo.ai/',
  ]) {
    const picked = selectReleaseNotes({
      version: '0.4.10',
      notes: {
        en: {
          items: ['Highlight'],
          sponsor: { provider: 'modelgo', title: 'ModelGo', body: 'One key.', url: badUrl },
        },
      },
    }, 'en')
    assert.equal(picked.sponsor.title, 'ModelGo')
    assert.equal(picked.sponsor.url, undefined, `expected ${JSON.stringify(badUrl)} to be rejected`)
  }

  // Parity with React Native 0.88 URL shim: path `@`, query+hash preservation, and invalid hosts/ports.
  const atInPath = selectReleaseNotes({
    version: '0.4.10',
    notes: {
      en: {
        items: ['Highlight'],
        sponsor: { provider: 'modelgo', title: 'ModelGo', body: 'One key.', url: 'https://modelgo.ai/a@b' },
      },
    },
  }, 'en')
  assert.equal(atInPath.sponsor.url, 'https://modelgo.ai/a@b')

  const queryHash = selectReleaseNotes({
    version: '0.4.10',
    notes: {
      en: {
        items: ['Highlight'],
        sponsor: { provider: 'modelgo', title: 'ModelGo', body: 'One key.', url: 'https://modelgo.ai?ref=dsbot#pricing' },
      },
    },
  }, 'en')
  assert.equal(queryHash.sponsor.url, 'https://modelgo.ai/?ref=dsbot#pricing')

  const RealURL = globalThis.URL
  globalThis.URL = class RnLikeURL {
    constructor(input) {
      const m = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)(.*)$/i.exec(input)
      if (!m) throw new TypeError('invalid url')
      this.protocol = `${m[1].toLowerCase()}:`
      const atIdx = input.indexOf('@')
      if (atIdx >= 0) {
        this.username = input.slice(m[1].length + 3, atIdx)
        this.password = ''
        this.hostname = input.slice(atIdx + 1)
      } else {
        this.username = ''
        this.password = ''
        this.hostname = m[2].split(':')[0]
      }
      // Mirror React Native 0.88 URL.js quirk: replaces `#` with `/#` when there is no `/` after `://` before `#`.
      const afterScheme = input.slice(m[1].length + 3)
      const rawHashIdx = afterScheme.indexOf('#')
      const mangled = rawHashIdx >= 0 && !afterScheme.slice(0, rawHashIdx).includes('/')
        ? `${input.slice(0, m[1].length + 3)}${afterScheme.replaceAll('#', '/#')}`
        : input
      const hIdx = mangled.indexOf('#')
      const beforeH = hIdx >= 0 ? mangled.slice(0, hIdx) : mangled
      const qIdx = beforeH.indexOf('?')
      this.search = qIdx >= 0 ? beforeH.slice(qIdx) : ''
      this.hash = hIdx >= 0 ? mangled.slice(hIdx) : ''
      this.href = mangled
    }
  }
  try {
    const rnAt = selectReleaseNotes({
      version: '0.4.10',
      notes: { en: { items: ['Highlight'], sponsor: { title: 'ModelGo', body: 'One key.', url: 'https://modelgo.ai/a@b' } } },
    }, 'en')
    assert.equal(rnAt.sponsor.url, 'https://modelgo.ai/a@b', 'RN URL shim must not misclassify @ in path as credentials')
    const rnQueryHash = selectReleaseNotes({
      version: '0.4.10',
      notes: { en: { items: ['Highlight'], sponsor: { title: 'ModelGo', body: 'One key.', url: 'https://modelgo.ai?ref=dsbot#pricing' } } },
    }, 'en')
    assert.equal(rnQueryHash.sponsor.url, 'https://modelgo.ai/?ref=dsbot#pricing', 'RN URL shim must not corrupt ?ref=dsbot#pricing into ?ref=dsbot/#pricing')
    for (const invalidOnRn of ['https://modelgo.ai:broken/', 'https://[:::]', 'https://999.999.999.999/', 'https://\u0301example.com/', 'https://\u212a.example/', 'https://\u017f.example/', 'http\u017f://modelgo.ai/']) {
      const rnBad = selectReleaseNotes({
        version: '0.4.10',
        notes: { en: { items: ['Highlight'], sponsor: { title: 'ModelGo', body: 'One key.', url: invalidOnRn } } },
      }, 'en')
      assert.equal(rnBad.sponsor.url, undefined, `RN URL shim must reject ${invalidOnRn}`)
    }
  } finally {
    globalThis.URL = RealURL
  }
})

test('ReleaseNotesDialog renders embedded sponsor block with logo, Sponsored badge, Configure route, and safe https link', withDom(async ({ dom, root }) => {
  const { ReleaseNotesDialog } = loadWithRealReact(await getUiBundleCode())
  const sampleReleases = [
    {
      version: '0.4.10',
      date: '2026-12-11',
      notes: {
        en: {
          intro: 'Built-in provider presets.',
          items: ['Highlight A'],
          sponsor: {
            provider: 'modelgo',
            title: 'ModelGo built in',
            body: 'One API key for leading models. Up to $25 bonus on first top-up.',
            url: 'https://modelgo.ai/?utm_source=dsbot&utm_content=release_notes',
          },
        },
      },
    },
    {
      version: '0.4.9',
      date: '2026-12-09',
      notes: { en: { items: ['Hotfix only'] } },
    },
  ]

  const setupCalls = []
  await act(async () => {
    root.render(React.createElement(ReleaseNotesDialog, {
      current: '0.4.10',
      releases: sampleReleases,
      onClose: () => {},
      onSetupProvider: id => setupCalls.push(id),
    }))
  })

  const sponsor = dom.window.document.querySelector('.bt-rn-sponsor')
  assert.ok(sponsor, 'renders sponsor block when configured on the current version')
  // Pinned structure (#3713): sponsor must live OUTSIDE the scrollable body and
  // directly above the footer — if release-notes-dialog.js moves it back inside
  // .bt-rn-body (the origin/dev layout), these assertions must go red.
  assert.equal(sponsor.closest('.bt-rn-body'), null, 'sponsor must sit outside the scrollable .bt-rn-body')
  const foot = dom.window.document.querySelector('.bt-rn-dialog .bt-rn-foot')
  assert.ok(foot, 'dialog renders footer')
  assert.equal(sponsor.nextElementSibling, foot, 'sponsor is the element immediately above .bt-rn-foot')
  assert.equal(foot.parentElement, sponsor.parentElement, 'sponsor and footer share the dialog as parent')
  assert.ok(sponsor.querySelector('.bt-rn-sponsor-logo svg'), 'renders built-in ModelGo vector logo')
  assert.match(sponsor.querySelector('.bt-rn-sponsor-tag').textContent, /Sponsored/)
  assert.match(sponsor.textContent, /ModelGo built in/)
  assert.match(sponsor.textContent, /Up to \$25 bonus/)

  const setupBtn = sponsor.querySelector('.bt-rn-sponsor-setup')
  assert.ok(setupBtn, 'renders Configure button when provider and onSetupProvider are present')
  await act(async () => { setupBtn.click() })
  assert.deepEqual(setupCalls, ['modelgo'])

  const extLink = sponsor.querySelector('a.bt-rn-sponsor-link')
  assert.ok(extLink, 'renders external https link')
  assert.equal(extLink.getAttribute('href'), 'https://modelgo.ai/?utm_source=dsbot&utm_content=release_notes')
  assert.equal(extLink.getAttribute('rel'), 'noopener noreferrer')
  assert.match(extLink.textContent, /Get API key/)

  // Version without sponsor omits the sponsor block entirely.
  await act(async () => {
    root.render(React.createElement(ReleaseNotesDialog, {
      current: '0.4.9',
      releases: sampleReleases,
      onClose: () => {},
      onSetupProvider: id => setupCalls.push(id),
    }))
  })
  assert.equal(dom.window.document.querySelector('.bt-rn-sponsor'), null, 'omits sponsor block on versions without sponsor')
}))

test('Overlays sponsor Configure verifies official preset via providerDetail, hides on custom collision/readOnly/missing providers, and routes new vs configured', withDom(async ({ dom, root }) => {
  const { Overlays } = loadWithRealReact(await getUiBundleCode())
  const makeHarness = ({ readOnly = false, detailResult = { id: 'modelgo', preset: true, isNew: true }, includeProviders = true } = {}) => {
    const opened = []
    const detailCalls = []
    const rosterStore = makeStore({
      ready: true,
      readOnly,
      telemetryPrompt: false,
      releaseNotes: { current: '0.4.10', lastSeenVersion: '0.4.10', pending: [] },
      bots: [],
      rooms: [],
      models: [],
      byId: {},
      roomsById: {},
      prefs: {},
    })
    const uiStore = makeStore({ releaseNotes: { mode: 'manual', current: '0.4.10', notesUrl: null }, settings: null, memory: null, menu: null })
    const emptyStore = makeStore({})
    const sessionsStore = makeStore({ byId: {} })
    const statusStore = makeStore(new Map())
    const updateStore = makeStore({})
    const shellHeldStore = makeStore(false)
    const actions = {
      closeReleaseNotes: () => uiStore.set(s => ({ ...s, releaseNotes: null })),
      openSettings: (page, id) => { opened.push([page, id]); uiStore.set(s => ({ ...s, settings: { page, id } })) },
      claimReleaseNotes: async () => ({ claimed: false }),
      ...(includeProviders ? {
        providers: async () => ({ available: true, providers: [], addable: [] }),
        providerDetail: async (id) => { detailCalls.push(id); return detailResult },
      } : {}),
    }
    return {
      opened,
      detailCalls,
      uiStore,
      props: {
        useRoster: rosterStore.use,
        useUi: uiStore.use,
        useSessions: sessionsStore.use,
        useSessionStatus: statusStore.use,
        useActivity: emptyStore.use,
        useWork: emptyStore.use,
        useComputer: emptyStore.use,
        useRegistry: emptyStore.use,
        useBrowserPages: emptyStore.use,
        useBrowserTabs: emptyStore.use,
        useBrowserHolds: emptyStore.use,
        useBotCompletions: emptyStore.use,
        useUpdate: updateStore.use,
        useSettingsShellHeld: shellHeldStore.use,
        actions,
      },
    }
  }

  // 1. Unconfigured official preset -> opens models / new:modelgo.
  const fresh = makeHarness({ detailResult: { id: 'modelgo', preset: true, isNew: true } })
  await act(async () => { root.render(React.createElement(Overlays, fresh.props)) })
  await act(async () => { await Promise.resolve() })
  assert.deepEqual(fresh.detailCalls, ['modelgo'])
  const btnFresh = dom.window.document.querySelector('.bt-rn-sponsor-setup')
  assert.ok(btnFresh, 'Configure button renders for verified official preset')
  await act(async () => { btnFresh.click() })
  assert.deepEqual(fresh.opened, [['models', 'new:modelgo']])
  assert.equal(fresh.uiStore.getSnapshot().releaseNotes, null)

  // 2. Already configured official preset -> opens models / provider:modelgo.
  await act(async () => { root.render(null) })
  const existing = makeHarness({ detailResult: { id: 'modelgo', preset: true } })
  await act(async () => { root.render(React.createElement(Overlays, existing.props)) })
  await act(async () => { await Promise.resolve() })
  const btnExisting = dom.window.document.querySelector('.bt-rn-sponsor-setup')
  assert.ok(btnExisting)
  await act(async () => { btnExisting.click() })
  assert.deepEqual(existing.opened, [['models', 'provider:modelgo']])
  assert.equal(existing.uiStore.getSnapshot().releaseNotes, null)

  // 3. Custom gateway colliding with provider id "modelgo" (no preset: true) -> hides Configure, keeps link.
  await act(async () => { root.render(null) })
  const collision = makeHarness({ detailResult: { id: 'modelgo', declared: true } })
  await act(async () => { root.render(React.createElement(Overlays, collision.props)) })
  await act(async () => { await Promise.resolve() })
  assert.equal(dom.window.document.querySelector('.bt-rn-sponsor-setup'), null, 'Configure hidden on custom provider ID collision')
  assert.ok(dom.window.document.querySelector('a.bt-rn-sponsor-link'), 'external sponsor link stays visible')

  // 4. Read-only window -> hides Configure without probing, keeps link.
  await act(async () => { root.render(null) })
  const ro = makeHarness({ readOnly: true })
  await act(async () => { root.render(React.createElement(Overlays, ro.props)) })
  await act(async () => { await Promise.resolve() })
  assert.deepEqual(ro.detailCalls, [])
  assert.equal(dom.window.document.querySelector('.bt-rn-sponsor-setup'), null, 'Configure hidden in read-only mode')
  assert.ok(dom.window.document.querySelector('a.bt-rn-sponsor-link'), 'external sponsor link stays visible in read-only mode')

  // 5. Missing provider API -> hides Configure, keeps link.
  await act(async () => { root.render(null) })
  const noProviders = makeHarness({ includeProviders: false })
  await act(async () => { root.render(React.createElement(Overlays, noProviders.props)) })
  await act(async () => { await Promise.resolve() })
  assert.equal(dom.window.document.querySelector('.bt-rn-sponsor-setup'), null, 'Configure hidden when providers API is unavailable')
  assert.ok(dom.window.document.querySelector('a.bt-rn-sponsor-link'))
}))

test('SettingsShell keeps keyboard focus inside Settings dialog after sponsor Configure navigates from About to configured provider', withDom(async ({ dom, root }) => {
  const { SettingsShell } = loadWithRealReact(await getUiBundleCode())
  const uiStore = makeStore({ settings: { page: 'about', id: null }, releaseNotes: null })
  const rosterStore = makeStore({
    ready: true,
    readOnly: false,
    bots: [],
    rooms: [],
    models: [],
    byId: {},
    roomsById: {},
    prefs: {},
    releaseNotes: { current: '0.4.10', lastSeenVersion: '0.4.10', pending: [] },
  })
  const updateStore = makeStore({ current: '0.4.10', notesUrl: null })
  const emptyList = makeStore([])
  const sessionsStore = makeStore({ phase: 'ready', byId: {} })
  const undefStore = makeStore(undefined)
  const connStore = makeStore('connected')
  const deskUpdateStore = makeStore({})
  const opened = []
  const configuredDetail = {
    id: 'modelgo', name: 'ModelGo', family: 'pi-ai', declared: true, preset: true, sponsored: true,
    writable: true, removable: true,
    key: { ref: 'MODELGO_API_KEY', configured: true, writable: true, masked: 'mgk_••••' },
    env: [], fields: ['displayName', 'baseURL', 'api', 'models', 'retryPolicy'],
    displayName: { value: 'ModelGo', placeholder: 'ModelGo' },
    baseURL: { value: 'https://api.modelgo.ai/v1', placeholder: 'https://api.modelgo.ai/v1' },
    api: { value: 'openai-completions', choices: ['openai-completions', 'anthropic-messages'] },
    models: { user: [{ id: 'claude-sonnet-4-5' }], overrides: null, inherited: [], installed: [], served: [{ id: 'claude-sonnet-4-5', ref: 'modelgo/claude-sonnet-4-5', name: 'Claude Sonnet 4.5' }], defaults: { contextWindow: 128000, maxTokens: 16384, input: ['text'] }, reasoningLevels: [], listable: true },
    retry: null,
  }
  const actions = {
    openSettings: (page, id) => { opened.push([page, id]); uiStore.set(s => ({ ...s, settings: { page, id } })) },
    closeSettings: () => uiStore.set(s => ({ ...s, settings: null })),
    openReleaseNotes: opts => uiStore.set(s => ({ ...s, releaseNotes: { mode: 'manual', ...opts } })),
    closeReleaseNotes: () => uiStore.set(s => ({ ...s, releaseNotes: null })),
    holdSettingsLook: () => () => {},
    providers: async () => ({ available: true, providers: [{ id: 'modelgo', name: 'ModelGo', preset: true, sponsored: true, models: configuredDetail.models.served, key: configuredDetail.key }], addable: [] }),
    providerDetail: async () => configuredDetail,
    repoStars: async () => null,
    diagnostics: async () => ({}),
    surfaceMode: () => 'bot',
  }
  const props = {
    wide: true,
    renderSlot: () => null,
    actions,
    useUi: uiStore.use,
    useRoster: rosterStore.use,
    useUpdate: updateStore.use,
    useSessions: sessionsStore.use,
    useSections: emptyList.use,
    useGeneralItems: emptyList.use,
    useOnboardingSteps: emptyList.use,
    useOnboardingRequest: undefStore.use,
    useConnectionState: connStore.use,
    useDesktopUpdate: deskUpdateStore.use,
    useSettingsShortcut: undefStore.use,
    reconnect: () => {},
    openDesktopUpdate: () => {},
    openOnboarding: () => {},
    finishOnboarding: () => {},
    holdSeat: () => () => {},
  }

  await act(async () => { root.render(React.createElement(SettingsShell, props)) })
  // Focus the About page's "Open" button for Release notes, then click it.
  const aboutButtons = [...dom.window.document.querySelectorAll('.bt-settings button')]
  const rnTrigger = aboutButtons.find(b => b.closest('.bt-set-row')?.textContent?.includes('Release notes'))
  assert.ok(rnTrigger, 'About page renders Release notes trigger')
  rnTrigger.focus()
  await act(async () => { rnTrigger.click() })
  await act(async () => { await Promise.resolve() })

  const setupBtn = dom.window.document.querySelector('.bt-rn-sponsor-setup')
  assert.ok(setupBtn, 'Configure button renders in SettingsShell ReleaseNotesDialog')
  await act(async () => { setupBtn.click() })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })

  assert.deepEqual(opened, [['models', 'provider:modelgo']])
  const settingsDialog = dom.window.document.querySelector('.bt-settings')?.closest('[role="dialog"]')
  assert.ok(settingsDialog, 'Settings dialog remains open')
  assert.notEqual(dom.window.document.activeElement, dom.window.document.body, 'focus must not drop to document.body')
  assert.ok(settingsDialog.contains(dom.window.document.activeElement), 'focus moves inside the underlying Settings dialog')
}))

test('validateReleaseNotes and filterReleaseCards validate interactive feature cards and enforce user-facing copy rules', () => {
  const valid = validateReleaseNotes([
    {
      version: '0.5.0',
      date: '2026-12-25',
      notes: {
        zh: {
          intro: '全新设置窗与扩展目录升级。',
          cards: [
            {
              id: 'settings-layout',
              title: '设置页更新',
              preview: 'settings-layout',
              platforms: ['desktop', 'plugin'],
              action: {
                type: 'choice',
                key: 'settingsLayout',
                options: [
                  { value: 'legacy', label: '保留旧版设置页', statusLabel: '已保留旧版' },
                  { value: 'intent', label: '启用新版设置页', statusLabel: '已启用新版' },
                ],
              },
            },
            {
              id: 'mobile-card',
              title: '随身同步',
              summary: '电脑端与手机端无缝衔接。',
              preview: 'code-mode',
              platforms: ['mobile'],
            },
            {
              id: 'alpha-channel',
              title: 'Alpha 抢先版',
              summary: '抢先体验最新功能，随时可在关于中切回稳定版。',
              preview: 'alpha-channel',
              platforms: ['desktop', 'plugin', 'mobile'],
              action: {
                type: 'choice',
                key: 'updateChannel',
                options: [
                  { value: 'stable', label: '保持稳定版', statusLabel: '当前稳定版' },
                  { value: 'alpha', label: '切换 Alpha 版', statusLabel: '已切至 Alpha' },
                ],
              },
            },
          ],
          items: ['全新设置窗现已上线'],
        },
      },
    },
  ])
  const picked = selectReleaseNotes(valid[0], 'zh-CN')
  assert.equal(picked.cards.length, 3)
  assert.deepEqual(filterReleaseCards(picked.cards, 'desktop').map(c => c.id), ['settings-layout', 'alpha-channel'])
  assert.deepEqual(filterReleaseCards(picked.cards, 'mobile').map(c => c.id), ['mobile-card', 'alpha-channel'])

  // Bundled v0.5.0 entry ships all 3 cards including alpha-channel in zh and en.
  const bundled050 = getReleaseEntry('0.5.0', RELEASE_NOTES)
  assert.ok(bundled050, 'bundled 0.5.0 entry exists')
  assert.deepEqual(selectReleaseNotes(bundled050, 'zh')?.cards?.map(c => c.id), ['settings-layout', 'extensions-hub', 'alpha-channel'])
  assert.deepEqual(selectReleaseNotes(bundled050, 'en')?.cards?.map(c => c.id), ['settings-layout', 'extensions-hub', 'alpha-channel'])

  // Rejects duplicate card ids, duplicate choice values, unknown platforms, jargon, and action cards scoped to mobile.
  assert.throws(() => validateReleaseNotes([{
    version: '0.5.0', date: '2026-12-25',
    notes: { en: { items: ['ok'], cards: [
      { id: 'dup', title: 'One', preview: 'settings-layout' },
      { id: 'dup', title: 'Two', preview: 'extensions-hub' },
    ] } },
  }]), /duplicated/)
  assert.throws(() => validateReleaseNotes([{
    version: '0.5.0', date: '2026-12-25',
    notes: { en: { items: ['ok'], cards: [{
      id: 'bad-choice', title: 'Bad', preview: 'settings-layout',
      platforms: ['desktop', 'plugin'],
      action: { type: 'choice', key: 'settingsLayout', options: [
        { value: 'same', label: 'A' },
        { value: 'same', label: 'B' },
      ] },
    }] } },
  }]), /duplicated/)
  assert.throws(() => validateReleaseNotes([{
    version: '0.5.0', date: '2026-12-25',
    notes: { en: { items: ['ok'], cards: [{ id: 'bad-plat', title: 'Bad', preview: 'settings-layout', platforms: ['fridge'] }] } },
  }]), /unknown platform/)
  assert.throws(() => validateReleaseNotes([{
    version: '0.5.0', date: '2026-12-25',
    notes: { en: { items: ['ok'], cards: [{
      id: 'mobile-action', title: 'Desktop Action', preview: 'settings-layout',
      action: { type: 'navigate', page: 'plugins', label: 'Open' },
    }] } },
  }]), /only supported on desktop\/plugin/)
  assert.throws(() => validateReleaseNotes([{
    version: '0.5.0', date: '2026-12-25',
    notes: { zh: { items: ['正常'], cards: [{ id: 'jargon', title: '升级', summary: '改用 SQLite 加速读取', preview: 'code-mode' }] } },
  }]), /internal technical jargon/)

  // Runtime normalization fails closed when explicit platforms contain only unknown values.
  const futureEntry = {
    version: '0.5.0',
    date: '2026-12-25',
    notes: {
      en: {
        items: ['ok'],
        cards: [
          { id: 'web-only', title: 'Web Only', preview: 'settings-layout', platforms: ['web'] },
          { id: 'all-plats', title: 'Universal', preview: 'code-mode' },
        ],
      },
    },
  }
  const normalizedFuture = selectReleaseNotes(futureEntry, 'en')
  assert.deepEqual(normalizedFuture.cards.map(c => c.id), ['all-plats'])
})

test('ReleaseNotesDialog renders swipeable feature card carousel, persists settingsLayout, rolls back on failure, and supports navigate & readOnly', withDom(async ({ dom, root }) => {
  const { ReleaseNotesDialog } = loadWithRealReact(await getUiBundleCode())
  const sampleReleases = [
    {
      version: '0.5.0',
      date: '2026-12-25',
      notes: {
        en: {
          intro: 'Redesigned settings and unified extensions.',
          cards: [
            {
              id: 'settings-layout',
              title: 'Redesigned settings',
              preview: 'settings-layout',
              platforms: ['desktop', 'plugin'],
              action: {
                type: 'choice',
                key: 'settingsLayout',
                options: [
                  { value: 'legacy', label: 'Keep classic settings', statusLabel: 'Classic active' },
                  { value: 'intent', label: 'Use new settings', statusLabel: 'New active' },
                ],
              },
            },
            {
              id: 'extensions-hub',
              title: 'Unified Extensions',
              summary: 'Plugins and Connectors together.',
              preview: 'extensions-hub',
              platforms: ['desktop', 'plugin'],
              action: { type: 'navigate', page: 'plugins', label: 'Open Extensions' },
            },
            {
              id: 'unknown-action',
              title: 'Future setting',
              preview: 'constructor',
              action: { type: 'choice', key: 'nonExistentPref', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] },
            },
          ],
          items: ['New Settings bar'],
        },
      },
    },
  ]

  const prefCalls = []
  const opened = []
  let closed = 0
  let failSave = false
  let setExternalPrefs = null
  const actions = {
    setPrefs: async (patch) => {
      prefCalls.push(patch)
      if (failSave) throw new Error('disk full')
      setExternalPrefs?.(prev => ({ ...prev, ...patch }))
    },
    openSettings: (page, targetId) => { opened.push([page, targetId]) },
  }

  function StatefulDialogHost({ initialPrefs = { settingsExpanded: false }, readOnly = false, leaving = false }) {
    const [prefs, setPrefs] = React.useState(initialPrefs)
    setExternalPrefs = setPrefs
    return React.createElement(ReleaseNotesDialog, {
      current: '0.5.0',
      releases: sampleReleases,
      prefs,
      platform: 'desktop',
      readOnly,
      leaving,
      actions,
      onClose: () => { closed += 1 },
    })
  }

  await act(async () => {
    root.render(React.createElement(StatefulDialogHost))
  })

  const dialog = dom.window.document.querySelector('.bt-rn-dialog')
  assert.ok(dialog.classList.contains('bt-rn-dialog-rich'), 'rich class applied when cards exist')
  const slides = [...dom.window.document.querySelectorAll('.bt-rn-slide')]
  assert.equal(slides.length, 3)
  assert.equal(slides[0].getAttribute('data-active'), 'true')
  assert.equal(slides[1].getAttribute('aria-hidden'), 'true')
  assert.equal(slides[1].querySelector('button').tabIndex, -1, 'inactive slide buttons are removed from tab order')

  // Prototype preview key ("constructor") safely renders without fake previews, and unknown action key fails closed.
  assert.equal(slides[2].querySelector('.bt-rn-preview'), null, 'no fake wireframe preview renders')
  assert.equal(slides[2].querySelector('.bt-rn-card-seg'), null, 'unknown action key renders no controls')

  // Initial state reflects prefs.settingsExpanded === false -> intent mode.
  assert.equal(slides[0].getAttribute('data-value'), 'intent')
  const [legacyBtn, intentBtn] = [...slides[0].querySelectorAll('.bt-rn-card-seg button')]
  assert.equal(intentBtn.getAttribute('aria-pressed'), 'true')
  assert.equal(legacyBtn.getAttribute('aria-pressed'), 'false')

  // Clicking "Keep classic settings" persists settingsExpanded: true and reconciles with updated authoritative prefs.
  await act(async () => { legacyBtn.click() })
  await act(async () => { await Promise.resolve() })
  assert.deepEqual(prefCalls, [{ settingsExpanded: true }])
  assert.equal(slides[0].getAttribute('data-value'), 'legacy')
  assert.equal(slides[0].querySelector('.bt-rn-card-status').textContent, 'Classic active')

  // Save failure rolls back optimistic state to authoritative prefs (legacy) and shows an inline error alert.
  failSave = true
  await act(async () => { intentBtn.click() })
  await act(async () => { await Promise.resolve() })
  assert.equal(slides[0].getAttribute('data-value'), 'legacy', 'reverts back to authoritative prefs on save error')
  assert.ok(slides[0].querySelector('.bt-rn-card-error'), 'renders inline save error alert')

  // Concurrent external prefs update after a settled write clears optimistic pending instead of sticking.
  failSave = false
  await act(async () => { setExternalPrefs({ settingsExpanded: false }) })
  assert.equal(slides[0].getAttribute('data-value'), 'intent', 'reflects external authoritative prefs change')

  // Next arrow switches carousel to slide 2 and navigate CTA closes dialog & opens Plugins.
  const nextBtn = dom.window.document.querySelector('.bt-rn-nav-next')
  const prevBtn = dom.window.document.querySelector('.bt-rn-nav-prev')
  assert.equal(prevBtn.disabled, true)
  assert.equal(nextBtn.disabled, false)
  await act(async () => { nextBtn.click() })
  assert.equal(slides[1].getAttribute('data-active'), 'true')
  assert.equal(prevBtn.disabled, false)

  const ctaBtn = slides[1].querySelector('.bt-rn-card-cta')
  await act(async () => { ctaBtn.click() })
  assert.equal(closed, 1)
  assert.deepEqual(opened, [['plugins', undefined]])

  // Unset prefs.settingsExpanded defaults to classic ('legacy') mode.
  await act(async () => {
    root.render(React.createElement(ReleaseNotesDialog, {
      current: '0.5.0',
      releases: sampleReleases,
      prefs: {},
      platform: 'desktop',
      actions,
      onClose: () => { closed += 1 },
    }))
  })
  const defaultSlides = [...dom.window.document.querySelectorAll('.bt-rn-slide')]
  assert.equal(defaultSlides[0].getAttribute('data-value'), 'legacy', 'unset settingsExpanded defaults to classic mode')
  assert.equal(defaultSlides[0].querySelectorAll('.bt-rn-card-seg button')[0].getAttribute('aria-pressed'), 'true')

  // Read-only mode disables choice & navigate controls while keeping carousel browsing enabled.
  await act(async () => {
    root.render(React.createElement(ReleaseNotesDialog, {
      current: '0.5.0',
      releases: sampleReleases,
      prefs: { settingsExpanded: true },
      platform: 'desktop',
      readOnly: true,
      actions,
      onClose: () => { closed += 1 },
    }))
  })
  const roSlides = [...dom.window.document.querySelectorAll('.bt-rn-slide')]
  assert.equal(roSlides[0].getAttribute('data-value'), 'legacy')
  for (const btn of roSlides[0].querySelectorAll('.bt-rn-card-seg button')) {
    assert.equal(btn.disabled, true)
  }
  assert.equal(dom.window.document.querySelector('.bt-rn-nav-next').disabled, false)

  // Exiting dialog (`leaving: true`) ignores choice mutations and navigate actions.
  prefCalls.length = 0
  opened.length = 0
  const closedBeforeLeaving = closed
  await act(async () => {
    root.render(React.createElement(ReleaseNotesDialog, {
      current: '0.5.0',
      releases: sampleReleases,
      prefs: { settingsExpanded: false },
      platform: 'desktop',
      leaving: true,
      actions,
      onClose: () => { closed += 1 },
    }))
  })
  const leavingLegacyBtn = dom.window.document.querySelectorAll('.bt-rn-slide[data-card-id="settings-layout"] .bt-rn-card-seg button')[0]
  await act(async () => { leavingLegacyBtn.click() })
  assert.deepEqual(prefCalls, [], 'leaving dialog ignores preference clicks')
  assert.equal(closed, closedBeforeLeaving)

  // React StrictMode double-effect mount must not freeze saving state after the first click.
  failSave = false
  prefCalls.length = 0
  await act(async () => { root.render(null) })
  await act(async () => {
    root.render(React.createElement(React.StrictMode, null,
      React.createElement(ReleaseNotesDialog, {
        current: '0.5.0',
        releases: sampleReleases,
        prefs: { settingsExpanded: false },
        platform: 'desktop',
        actions,
        onClose: () => { closed += 1 },
      })))
  })
  const [smLegacy, smIntent] = [...dom.window.document.querySelectorAll('.bt-rn-slide[data-card-id="settings-layout"] .bt-rn-card-seg button')]
  await act(async () => { smLegacy.click() })
  await act(async () => { await Promise.resolve() })
  assert.equal(smIntent.disabled, false, 'StrictMode remount keeps controls interactive after save settles')
  await act(async () => { smIntent.click() })
  await act(async () => { await Promise.resolve() })
  assert.deepEqual(prefCalls, [{ settingsExpanded: true }, { settingsExpanded: false }])

  // Keyboard ArrowRight from a focused choice button moves focus into the newly active slide.
  smIntent.focus()
  assert.equal(dom.window.document.activeElement, smIntent)
  await act(async () => {
    smIntent.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
  })
  const activeSlide2 = dom.window.document.querySelector('.bt-rn-slide[data-card-id="extensions-hub"]')
  assert.equal(activeSlide2.getAttribute('data-active'), 'true')
  assert.ok(activeSlide2.contains(dom.window.document.activeElement), 'focus moves to newly active slide instead of staying on hidden slide')
}))

test('Overlays passes roster.prefs and plugin platform into ReleaseNotesDialog for v0.5.0 cards', withDom(async ({ dom, root }) => {
  const { Overlays } = loadWithRealReact(await getUiBundleCode())
  const uiStore = makeStore({
    releaseNotes: { mode: 'manual', current: '0.5.0', notesUrl: null },
    settings: null, memory: null, menu: null,
  })
  const rosterStore = makeStore({
    ready: true, readOnly: false, telemetryPrompt: false,
    bots: [], rooms: [], models: [], byId: {}, roomsById: {},
    prefs: { settingsExpanded: true },
    releaseNotes: { current: '0.5.0', lastSeenVersion: '0.5.0', pending: [] },
  })
  const emptyStore = makeStore({})
  const sessionsStore = makeStore({ byId: {} })
  const statusStore = makeStore(new Map())
  const updateStore = makeStore({ current: '0.5.0', notesUrl: null })
  const shellHeldStore = makeStore(false)
  const prefCalls = []
  const actions = {
    closeReleaseNotes: () => uiStore.set(s => ({ ...s, releaseNotes: null })),
    setPrefs: async (patch) => { prefCalls.push(patch) },
    openSettings: () => {},
    claimReleaseNotes: async () => ({ claimed: false }),
  }
  await act(async () => {
    root.render(React.createElement(Overlays, {
      useRoster: rosterStore.use,
      useUi: uiStore.use,
      useSessions: sessionsStore.use,
      useSessionStatus: statusStore.use,
      useActivity: emptyStore.use,
      useWork: emptyStore.use,
      useComputer: emptyStore.use,
      useRegistry: emptyStore.use,
      useBrowserPages: emptyStore.use,
      useBrowserTabs: emptyStore.use,
      useBrowserHolds: emptyStore.use,
      useBotCompletions: emptyStore.use,
      useUpdate: updateStore.use,
      useSettingsShellHeld: shellHeldStore.use,
      actions,
    }))
  })
  const settingsSlide = dom.window.document.querySelector('.bt-rn-slide[data-card-id="settings-layout"]')
  assert.ok(settingsSlide, 'plugin Overlays renders settings-layout card for platform=plugin')
  assert.equal(settingsSlide.getAttribute('data-value'), 'legacy', 'reads roster.prefs.settingsExpanded === true')
  const intentBtn = dom.window.document.querySelectorAll('.bt-rn-slide[data-card-id="settings-layout"] .bt-rn-card-seg button')[1]
  await act(async () => { intentBtn.click() })
  await act(async () => { await Promise.resolve() })
  assert.deepEqual(prefCalls, [{ settingsExpanded: false }])
}))

test('teamActions.setPrefs updates local roster.prefs.settingsExpanded immediately after RPC success before pull finishes', async () => {
  const { teamActions } = await import('../src/client/team-core/actions.js')
  const roster = makeStore({ prefs: {}, byId: {}, roomsById: {} })
  const ui = makeStore({})
  let releaseAfter = null
  const afterGate = new Promise((resolve) => { releaseAfter = resolve })
  const actions = teamActions({
    call: async () => ({ ok: true }),
    after: async (promise) => {
      const res = await promise
      await afterGate
      return res
    },
    partFor: id => id,
    roster,
    ui,
    live: makeStore({}),
    cards: makeStore({}),
    heldCards: new Map(),
    turnClock: makeStore({}),
    panelFolded: () => false,
    questionDrafts: { get: () => null, set: () => {}, clear: () => {} },
    foldWrites: { note: () => {}, reconcile: s => s },
    earlierMounted: new Set(),
  })

  const pendingOff = actions.setPrefs({ settingsExpanded: false })
  // Let call('set-prefs') resolve while after() is still blocked on pull.
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(roster.getSnapshot().prefs.settingsExpanded, false)
  releaseAfter()
  await pendingOff

  let releaseAfterOn = null
  const afterGateOn = new Promise((resolve) => { releaseAfterOn = resolve })
  const actionsOn = teamActions({
    call: async () => ({ ok: true }),
    after: async (promise) => {
      const res = await promise
      await afterGateOn
      return res
    },
    partFor: id => id,
    roster,
    ui,
    live: makeStore({}),
    cards: makeStore({}),
    heldCards: new Map(),
    turnClock: makeStore({}),
    panelFolded: () => false,
    questionDrafts: { get: () => null, set: () => {}, clear: () => {} },
    foldWrites: { note: () => {}, reconcile: s => s },
    earlierMounted: new Set(),
  })
  const pendingOn = actionsOn.setPrefs({ settingsExpanded: true })
  await Promise.resolve()
  await Promise.resolve()
  assert.equal('settingsExpanded' in roster.getSnapshot().prefs, false, 'setting true restores default by deleting settingsExpanded')
  releaseAfterOn()
  await pendingOn
})

test('ReleaseNotesDialog alpha-channel card switches channel on desktop, rolls back on error, and falls back to releases link outside packaged app', withDom(async ({ dom, root }) => {
  const { ReleaseNotesDialog } = loadWithRealReact(await getUiBundleCode())
  const channelCalls = []
  let failSwitch = false
  let setExternalChannel = null
  const actions = {
    setPrefs: async () => {},
    openSettings: () => {},
    setOwnAppUpdateChannel: async (next) => {
      channelCalls.push(next)
      if (failSwitch) throw new Error('ipc failed')
      setExternalChannel?.(next)
    },
  }

  function DesktopChannelHost({ initialChannel = 'stable', readOnly = false }) {
    const [channel, setChannel] = React.useState(initialChannel)
    setExternalChannel = setChannel
    return React.createElement(ReleaseNotesDialog, {
      current: '0.5.0',
      releases: RELEASE_NOTES,
      prefs: { settingsExpanded: false },
      updateChannel: channel,
      platform: 'desktop',
      readOnly,
      actions,
      onClose: () => {},
    })
  }

  await act(async () => { root.render(React.createElement(DesktopChannelHost)) })
  const slides = [...dom.window.document.querySelectorAll('.bt-rn-slide')]
  assert.equal(slides.length, 3, 'v0.5.0 desktop dialog renders all 3 feature cards')
  const alphaSlide = dom.window.document.querySelector('.bt-rn-slide[data-card-id="alpha-channel"]')
  assert.ok(alphaSlide, 'alpha-channel slide is present')

  // Advance to card 3.
  const nextBtn = dom.window.document.querySelector('.bt-rn-nav-next')
  await act(async () => { nextBtn.click() })
  await act(async () => { nextBtn.click() })
  assert.equal(alphaSlide.getAttribute('data-active'), 'true')

  assert.equal(alphaSlide.getAttribute('data-value'), 'stable')
  assert.equal(alphaSlide.querySelector('.bt-rn-card-status').textContent, 'On Stable')

  // Switch Stable -> Alpha persists via setOwnAppUpdateChannel and updates active state.
  const [stableBtn, alphaBtn] = [...alphaSlide.querySelectorAll('.bt-rn-card-seg button')]
  await act(async () => { alphaBtn.click() })
  await act(async () => { await Promise.resolve() })
  assert.deepEqual(channelCalls, ['alpha'])
  assert.equal(alphaSlide.getAttribute('data-value'), 'alpha')
  assert.equal(alphaSlide.querySelector('.bt-rn-card-status').textContent, 'On Alpha')

  // Failure on switching back rolls back to authoritative 'alpha' and shows inline alert.
  failSwitch = true
  await act(async () => { stableBtn.click() })
  await act(async () => { await Promise.resolve() })
  assert.equal(alphaSlide.getAttribute('data-value'), 'alpha')
  assert.ok(alphaSlide.querySelector('.bt-rn-card-error'))

  // Successful switch back to Stable.
  failSwitch = false
  await act(async () => { stableBtn.click() })
  await act(async () => { await Promise.resolve() })
  assert.deepEqual(channelCalls, ['alpha', 'stable', 'stable'])
  assert.equal(alphaSlide.getAttribute('data-value'), 'stable')
  assert.equal(alphaSlide.querySelector('.bt-rn-card-status').textContent, 'On Stable')

  // Read-only desktop window shows real channel state with disabled controls.
  await act(async () => {
    root.render(React.createElement(ReleaseNotesDialog, {
      current: '0.5.0',
      releases: RELEASE_NOTES,
      prefs: { settingsExpanded: false },
      updateChannel: 'alpha',
      platform: 'desktop',
      readOnly: true,
      actions,
      onClose: () => {},
    }))
  })
  const roAlpha = dom.window.document.querySelector('.bt-rn-slide[data-card-id="alpha-channel"]')
  assert.equal(roAlpha.getAttribute('data-value'), 'alpha')
  for (const btn of roAlpha.querySelectorAll('.bt-rn-card-seg button')) {
    assert.equal(btn.disabled, true)
  }

  // Silent no-op resolution (authoritative channel unchanged) relinquishes optimistic state cleanly instead of sticking.
  await act(async () => {
    root.render(React.createElement(ReleaseNotesDialog, {
      current: '0.5.0',
      releases: RELEASE_NOTES,
      prefs: { settingsExpanded: false },
      updateChannel: 'stable',
      platform: 'desktop',
      actions: { ...actions, setOwnAppUpdateChannel: async () => undefined },
      onClose: () => {},
    }))
  })
  const silentAlpha = dom.window.document.querySelector('.bt-rn-slide[data-card-id="alpha-channel"]')
  const silentAlphaBtn = silentAlpha.querySelectorAll('.bt-rn-card-seg button')[1]
  await act(async () => { silentAlphaBtn.click() })
  await act(async () => { await Promise.resolve() })
  assert.equal(silentAlpha.getAttribute('data-value'), 'stable')
  assert.equal(silentAlpha.querySelector('.bt-rn-card-status').textContent, 'On Stable')

  // Outside packaged desktop (plugin / unpackaged, updateChannel === null):
  // offers a safe View releases link instead of dead buttons.
  await act(async () => {
    root.render(React.createElement(ReleaseNotesDialog, {
      current: '0.5.0',
      notesUrl: 'javascript:alert(1)',
      releases: RELEASE_NOTES,
      prefs: { settingsExpanded: false },
      updateChannel: null,
      platform: 'plugin',
      actions,
      onClose: () => {},
    }))
  })
  const pluginAlpha = dom.window.document.querySelector('.bt-rn-slide[data-card-id="alpha-channel"]')
  assert.equal(pluginAlpha.getAttribute('data-value'), 'alpha')
  assert.equal(pluginAlpha.querySelector('.bt-rn-card-seg'), null, 'no dead Segmented control outside packaged desktop')
  assert.equal(pluginAlpha.querySelector('.bt-rn-card-status'), null, 'no misleading channel status pill outside packaged desktop')
  const fallbackLink = pluginAlpha.querySelector('a.bt-rn-card-cta-link')
  assert.ok(fallbackLink, 'fallback View releases link renders')
  assert.equal(fallbackLink.getAttribute('href'), 'https://github.com/Fei-Craft/DS-Bot/releases')

  // Injected stylesheet disables transitions on animated card/control elements for effects=off and effects=reduced.
  const cardStyleText = [...dom.window.document.head.querySelectorAll('style')].map(s => s.textContent).join('\n')
  assert.match(cardStyleText, /body\[data-bt-effects=off\]\s+:is\(\.bt-rn-slide,\.bt-rn-nav,\.bt-rn-dot-pill,\.bt-rn-cast,\.bt-rn-shine\),body\[data-bt-effects=reduced\]\s+:is\(\.bt-rn-slide,\.bt-rn-nav,\.bt-rn-dot-pill,\.bt-rn-cast,\.bt-rn-shine\)\{transition:none\}/)
  assert.doesNotMatch(cardStyleText, /body\[data-bt-effects=off\]\s+\.bt-rn-track/)
}))

test('createUpdateController.setOwnAppUpdateChannel updates local ownApp immediately from returned state', async () => {
  const { createUpdateController } = await import('../src/client/team-core/actions.js')
  const update = makeStore({ source: 'app', ownApp: { phase: 'current', channel: 'stable', autoUpdate: true } })
  const calls = []
  const controller = createUpdateController({
    call: async () => null,
    update,
    getAppUpdates: () => null,
    getOwnAppUpdates: () => ({
      setChannel: async (channel) => {
        calls.push(channel)
        return { phase: 'checking', channel, autoUpdate: true }
      },
    }),
  })
  const next = await controller.actions.setOwnAppUpdateChannel('alpha')
  assert.deepEqual(calls, ['alpha'])
  assert.equal(next.channel, 'alpha')
  assert.equal(update.getSnapshot().ownApp.channel, 'alpha')
  assert.equal(update.getSnapshot().ownApp.phase, 'checking')

  // Rejects when own-app updater is missing or returns null so callers roll back optimistic UI.
  const unavailable = createUpdateController({
    call: async () => null,
    update,
    getAppUpdates: () => null,
    getOwnAppUpdates: () => null,
  })
  await assert.rejects(() => unavailable.actions.setOwnAppUpdateChannel('stable'), /unavailable/i)

  const nullReturning = createUpdateController({
    call: async () => null,
    update,
    getAppUpdates: () => null,
    getOwnAppUpdates: () => ({ setChannel: async () => null }),
  })
  await assert.rejects(() => nullReturning.actions.setOwnAppUpdateChannel('stable'), /unavailable/i)

  const undefinedReturning = createUpdateController({
    call: async () => null,
    update,
    getAppUpdates: () => null,
    getOwnAppUpdates: () => ({ setChannel: async () => undefined }),
  })
  await assert.rejects(() => undefinedReturning.actions.setOwnAppUpdateChannel('stable'), /unavailable/i)

  const unchangedReturning = createUpdateController({
    call: async () => null,
    update,
    getAppUpdates: () => null,
    getOwnAppUpdates: () => ({ setChannel: async () => ({ phase: 'current', channel: 'alpha', autoUpdate: true }) }),
  })
  await assert.rejects(() => unchangedReturning.actions.setOwnAppUpdateChannel('stable'), /unchanged/i)
})

test('the deck draws each feature once, returns to earlier cards and resets on version change without writing', withDom(async ({ dom, root }) => {
  const { ReleaseNotesDialog } = loadWithRealReact(await getUiBundleCode())
  const entry = getReleaseEntry('0.5.0', RELEASE_NOTES)
  const releases = [{ ...entry, version: '0.5.1' }, entry]
  const calls = []
  const actions = {
    setPrefs: prefs => calls.push(prefs),
    setOwnAppUpdateChannel: channel => calls.push(channel),
    openSettings: (...args) => calls.push(args),
  }
  const render = current => act(async () => {
    root.render(React.createElement(ReleaseNotesDialog, {
      current, releases, actions, updateChannel: 'stable', onClose: () => calls.push('close'),
    }))
  })
  const $ = selector => dom.window.document.querySelector(selector)
  const face = () => $('.bt-rn-slide[data-active=true]').dataset.cardId
  const click = selector => act(async () => { $(selector).click() })
  await render('0.5.0')
  assert.equal(face(), 'settings-layout')
  assert.equal($('.bt-rn-more').open, false)
  await click('.bt-rn-more summary')
  assert.ok($('.bt-rn-more .bt-rn-link'))
  assert.ok($('.bt-rn-more .bt-rn-list'))
  await click('.bt-rn-nav-next')
  assert.equal(face(), 'extensions-hub')
  await click('.bt-rn-nav-next')
  assert.equal(face(), 'alpha-channel')
  assert.equal($('.bt-rn-nav-next').textContent, 'Got it')
  await click('.bt-rn-nav-prev')
  assert.equal(face(), 'extensions-hub')
  await render('0.5.1')
  assert.equal(face(), 'settings-layout')
  assert.equal($('.bt-rn-more').open, false)
  assert.deepEqual(calls, [])
  await click('.bt-rn-settings')
  assert.deepEqual(calls, ['close', ['overview', null, { reopen: true }]])
}))

test('a single update has no draw controls and still exposes its notes and dismiss action', withDom(async ({ dom, root }) => {
  const { ReleaseNotesDialog } = loadWithRealReact(await getUiBundleCode())
  const entry = getReleaseEntry('0.5.0', RELEASE_NOTES)
  const en = entry.notes.en
  const one = { ...entry, notes: { en: { ...en, cards: en.cards.slice(0, 1) } } }
  let closed = 0
  await act(async () => {
    root.render(React.createElement(ReleaseNotesDialog, {
      current: entry.version, releases: [one], onClose: () => { closed += 1 },
    }))
  })
  assert.equal(dom.window.document.querySelector('.bt-rn-controls'), null)
  assert.ok(dom.window.document.querySelector('.bt-rn-link'))
  await act(async () => { dom.window.document.querySelector('.bt-rn-ok').click() })
  assert.equal(closed, 1)
}))

test('ReleaseNotesCardCarousel guards zero-size reflect rects and cleans up drags when pointerId is undefined', withDom(async ({ dom, root }) => {
  dom.window.matchMedia = query => ({
    matches: !String(query).includes('prefers-reduced-motion'),
    addEventListener() {},
    removeEventListener() {},
  })
  const { ReleaseNotesDialog } = loadWithRealReact(await getUiBundleCode())
  await act(async () => {
    root.render(React.createElement(ReleaseNotesDialog, {
      current: '0.5.0',
      releases: RELEASE_NOTES,
      prefs: { settingsExpanded: false },
      updateChannel: 'stable',
      platform: 'desktop',
      actions: { setPrefs: async () => {}, openSettings: () => {} },
      onClose: () => {},
    }))
  })

  const carousel = dom.window.document.querySelector('.bt-rn-carousel')
  assert.ok(carousel)
  const face = () => dom.window.document.querySelector('.bt-rn-slide[data-active="true"]').dataset.cardId
  const fire = (type, init = {}) => {
    const ev = new dom.window.Event(type, { bubbles: true, cancelable: true })
    Object.assign(ev, { button: 0, isPrimary: true, clientX: 0, clientY: 0 }, init)
    carousel.dispatchEvent(ev)
  }

  let rect = { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 }
  let rectCalls = 0
  carousel.getBoundingClientRect = () => { rectCalls += 1; return rect }
  const captureCalls = []
  carousel.hasPointerCapture = (id) => { captureCalls.push(['has', id]); return true }
  carousel.releasePointerCapture = (id) => { captureCalls.push(['release', id]) }

  // Zero-size bounding rect must not write NaN/Infinity into CSS custom properties.
  await act(async () => { fire('pointermove', { clientX: 50, clientY: 20, pointerId: 1 }) })
  assert.equal(rectCalls, 1)
  assert.equal(carousel.style.getPropertyValue('--rn-x'), '')
  assert.equal(carousel.style.getPropertyValue('--rn-y'), '')
  assert.equal(carousel.style.getPropertyValue('--rn-drag'), '')
  assert.equal('dragging' in carousel.dataset, false)

  // Non-zero rect writes valid numbers, and pointerup with undefined pointerId still clears drag without calling capture APIs.
  rect = { left: 0, top: 0, width: 200, height: 200, right: 200, bottom: 200 }
  await act(async () => { fire('pointerdown', { clientX: 120, clientY: 100, pointerId: 1 }) })
  await act(async () => { fire('pointermove', { clientX: 100, clientY: 100, pointerId: 1 }) })
  assert.equal(carousel.style.getPropertyValue('--rn-x'), '0')
  assert.equal(carousel.style.getPropertyValue('--rn-y'), '0')
  assert.ok(carousel.style.getPropertyValue('--rn-drag') !== '')
  assert.equal('dragging' in carousel.dataset, true)
  await act(async () => { fire('pointerup', { clientX: 100, clientY: 100, pointerId: undefined }) })
  assert.equal(carousel.style.getPropertyValue('--rn-x'), '')
  assert.equal(carousel.style.getPropertyValue('--rn-y'), '')
  assert.equal(carousel.style.getPropertyValue('--rn-drag'), '')
  assert.equal('dragging' in carousel.dataset, false)
  assert.deepEqual(captureCalls, [])

  // Mismatched defined pointerIds must not clear an active drag, while a follow-up drag after cleanup still advances.
  await act(async () => { fire('pointerdown', { clientX: 160, clientY: 100, pointerId: 2 }) })
  await act(async () => { fire('pointermove', { clientX: 70, clientY: 100, pointerId: 2 }) })
  await act(async () => { fire('pointerup', { clientX: 70, clientY: 100, pointerId: 3 }) })
  assert.equal(face(), 'settings-layout')
  assert.equal('dragging' in carousel.dataset, true)
  await act(async () => { fire('pointerup', { clientX: 70, clientY: 100, pointerId: 2 }) })
  assert.equal(face(), 'extensions-hub')
  assert.deepEqual(captureCalls, [['has', 2], ['release', 2]])

  // undefined pointerId on pointerdown is also cleared cleanly by a defined pointerup.
  await act(async () => { fire('pointerdown', { clientX: 160, clientY: 100, pointerId: undefined }) })
  await act(async () => { fire('pointerup', { clientX: 60, clientY: 100, pointerId: 4 }) })
  assert.equal(face(), 'alpha-channel')
  assert.equal('dragging' in carousel.dataset, false)
}))
