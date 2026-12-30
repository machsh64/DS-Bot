import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { createRuntime } from '../index.js'
import {
  DEFAULT_ANNOUNCEMENT_URLS,
  MAX_ANNOUNCEMENTS_BYTES,
  MAX_DISMISSED_IDS,
  detectAnnouncementChannel,
  filterEligibleAnnouncements,
  mergeDismissedIds,
  parseAnnouncementSourceUrls,
  parseAnnouncementsDocument,
  selectAnnouncementLocale,
  splitAnnouncementParagraphs,
} from '../src/shared/announcements.js'
import { manifestEntry } from '../src/host/storage-manifest.js'
import { proxyConnectOptions } from '../src/host/announcements.js'
import { indexRoster } from '../src/client/sources.js'
import { createTeamPull, createTeamStore, diffLiveRosterFields } from '../src/client/team-core/index.js'
import { isSessionNavigationBlocked } from '../src/client/session-history.js'
import { fakeContext } from './fake-ctx.js'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

const SAMPLE_FEED = {
  schemaVersion: 1,
  announcements: [
    {
      id: '2026-12-25-maintenance',
      publishedAt: '2026-12-25',
      startsAt: '2026-12-25T00:00:00Z',
      expiresAt: '2026-12-31T23:59:59Z',
      severity: 'warning',
      platforms: ['desktop', 'plugin'],
      channels: ['stable', 'alpha'],
      minVersion: '0.4.0',
      maxVersion: '0.5.0',
      locales: {
        zh: {
          title: '中转服务例行维护',
          body: '今晚 23:00–23:30 将进行例行升级。\n\n本地 Bot 对话不受影响。',
          items: ['升级期间手机远控可能短暂重连', '升级后无需重启客户端'],
          footer: '感谢理解。',
          action: { label: '查看状态', url: 'https://dsbot.app/status' },
        },
        en: {
          title: 'Scheduled relay maintenance',
          body: 'Routine maintenance runs tonight.\n\nLocal Bots stay unaffected.',
          items: ['Phone remote link may reconnect briefly'],
          footer: 'Thanks for your patience.',
          action: { label: 'Status page', url: 'https://dsbot.app/status' },
        },
      },
    },
    {
      id: '2026-12-25-critical',
      publishedAt: '2026-12-25',
      severity: 'critical',
      locales: {
        en: {
          title: 'Urgent security update',
          body: 'Please upgrade to the latest release.',
        },
      },
    },
  ],
}

function makeTeam() {
  return {
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    whaleStored: true,
    bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }
}

function startHost(t, config = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-announcements-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(makeTeam()))
  const ctx = fakeContext()
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  const rt = createRuntime(ctx, {
    home,
    memoryReview: false,
    announcementsStartupDelayMs: -1,
    announcementsPollIntervalMs: 0,
    ...config,
  })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const call = async (endpoint, payload = {}, { remote = false } = {}) => {
    if (remote) {
      return rt.handleChannelCall?.(endpoint, payload, { remote: true })
    }
    const res = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return res.json()
  }
  return { ctx, home, rt, call }
}

test('repository root announcements.json passes strict schema and byte-size checks', () => {
  const path = join(REPO_ROOT, 'announcements.json')
  const rawText = readFileSync(path, 'utf8')
  assert.ok(Buffer.byteLength(rawText, 'utf8') <= MAX_ANNOUNCEMENTS_BYTES)
  const doc = parseAnnouncementsDocument(JSON.parse(rawText), { strict: true })
  assert.equal(doc.schemaVersion, 1)
  assert.ok(Array.isArray(doc.announcements))
})

test('shared schema validates, strips unsafe inputs, and enforces strict mode errors', () => {
  const doc = parseAnnouncementsDocument(SAMPLE_FEED, { strict: true })
  assert.equal(doc.announcements.length, 2)
  assert.equal(doc.announcements[0].severity, 'warning')
  assert.equal(doc.announcements[0].locales.zh.action.url, 'https://dsbot.app/status')

  // Lenient mode skips bad entries without discarding good entries.
  const mixed = parseAnnouncementsDocument({
    schemaVersion: 1,
    announcements: [
      { id: 'bad id with spaces', locales: { en: { title: 'Bad', body: 'x' } } },
      { id: 'bad-window', startsAt: '2026-12-26T00:00:00Z', expiresAt: '2026-12-25T00:00:00Z', locales: { en: { title: 'Bad', body: 'x' } } },
      { id: 'bad-action', locales: { en: { title: 'Ok entry', body: 'Safe text', action: { label: 'Bad', url: 'javascript:alert(1)' } } } },
      { id: 'dup', locales: { en: { title: 'First', body: 'One' } } },
      { id: 'dup', locales: { en: { title: 'Second', body: 'Two' } } },
    ],
  })
  assert.deepEqual(mixed.announcements.map(a => a.id), ['bad-action', 'dup'])
  assert.equal(mixed.announcements[0].locales.en.action, undefined, 'non-HTTPS action URL must be dropped')
  assert.equal(mixed.announcements[1].locales.en.title, 'First', 'duplicate id keeps first occurrence')

  // Strict mode rejects unsafe URLs, duplicates, and bad version ranges.
  assert.throws(() => parseAnnouncementsDocument({
    schemaVersion: 1,
    announcements: [{ id: 'x1', locales: { en: { title: 'Hi', body: 'Body', action: { label: 'Go', url: 'http://insecure.example' } } } }],
  }, { strict: true }), /https/i)
  assert.throws(() => parseAnnouncementsDocument({
    schemaVersion: 1,
    announcements: [{ id: 'x2', minVersion: '0.6.0', maxVersion: '0.5.0', locales: { en: { title: 'Hi', body: 'Body' } } }],
  }, { strict: true }), /minVersion/i)
  assert.throws(() => parseAnnouncementsDocument({
    schemaVersion: 1,
    announcements: [
      { id: 'same', locales: { en: { title: 'A', body: 'A' } } },
      { id: 'same', locales: { en: { title: 'B', body: 'B' } } },
    ],
  }, { strict: true }), /Duplicate/)
})

test('shared filtering handles time windows, platforms, channels, semver, sorting, and locales', () => {
  const doc = parseAnnouncementsDocument(SAMPLE_FEED, { strict: true })
  const now = Date.parse('2026-12-25T12:00:00Z')

  const eligible = filterEligibleAnnouncements(doc.announcements, {
    platform: 'desktop',
    version: '0.4.15',
    now,
    dismissedIds: [],
  })
  // Critical sorts ahead of warning.
  assert.deepEqual(eligible.map(a => a.id), ['2026-12-25-critical', '2026-12-25-maintenance'])

  // Dismissed items excluded by default, preserved with includeDismissed.
  const afterDismiss = filterEligibleAnnouncements(doc.announcements, {
    platform: 'desktop',
    version: '0.4.15',
    now,
    dismissedIds: ['2026-12-25-critical'],
  })
  assert.deepEqual(afterDismiss.map(a => a.id), ['2026-12-25-maintenance'])
  const allActive = filterEligibleAnnouncements(doc.announcements, {
    platform: 'desktop',
    version: '0.4.15',
    now,
    dismissedIds: ['2026-12-25-critical'],
    includeDismissed: true,
  })
  assert.equal(allActive.length, 2)

  // Platform and version filtering.
  const mobileList = filterEligibleAnnouncements(doc.announcements, {
    platform: ['mobile', 'ios'],
    version: '0.4.15',
    now,
  })
  assert.deepEqual(mobileList.map(a => a.id), ['2026-12-25-critical'])

  const tooNew = filterEligibleAnnouncements(doc.announcements, {
    platform: 'desktop',
    version: '0.6.0',
    now,
  })
  assert.deepEqual(tooNew.map(a => a.id), ['2026-12-25-critical'])

  // Expiration window removes expired announcement.
  const afterExpiry = filterEligibleAnnouncements(doc.announcements, {
    platform: 'desktop',
    version: '0.4.15',
    now: Date.parse('2027-01-01T00:00:00Z'),
  })
  assert.deepEqual(afterExpiry.map(a => a.id), ['2026-12-25-critical'])

  // Locale resolution and paragraph splitting.
  assert.equal(selectAnnouncementLocale(doc.announcements[0], 'zh-CN').title, '中转服务例行维护')
  assert.equal(selectAnnouncementLocale(doc.announcements[0], 'fr-FR').title, 'Scheduled relay maintenance')
  assert.deepEqual(splitAnnouncementParagraphs('Line 1\n\nLine 2\n\n\nLine 3'), ['Line 1', 'Line 2', 'Line 3'])
  assert.equal(detectAnnouncementChannel('0.5.0-alpha.3'), 'alpha')
  assert.equal(detectAnnouncementChannel('0.5.0'), 'stable')
  assert.deepEqual(parseAnnouncementSourceUrls(''), [...DEFAULT_ANNOUNCEMENT_URLS])
  assert.deepEqual(
    parseAnnouncementSourceUrls('https://example.com/a.json, http://bad.test/b.json, https://example.com/a.json'),
    ['https://example.com/a.json'],
  )

  // Bounded dismissed FIFO.
  const many = Array.from({ length: MAX_DISMISSED_IDS + 10 }, (_, idx) => `id-${idx}`)
  const merged = mergeDismissedIds([], many)
  assert.equal(merged.length, MAX_DISMISSED_IDS)
  assert.equal(merged[0], 'id-10')
  assert.equal(merged.at(-1), `id-${MAX_DISMISSED_IDS + 9}`)
})

test('host announcements falls back to mirror on failure, honors empty primary, supports ETag 304, persists dismiss, and respects toggles', async (t) => {
  const calls = []
  let mode = 'primary-fail'
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, ifNoneMatch: init.headers?.['If-None-Match'] ?? null })
    if (mode === 'primary-fail') {
      if (url.includes('primary.example')) {
        return new Response('unavailable', { status: 503 })
      }
      return new Response(JSON.stringify(SAMPLE_FEED), {
        status: 200,
        headers: { 'content-type': 'application/json', etag: '"v1"' },
      })
    }
    if (mode === 'etag-304') {
      if (url.includes('primary.example')) return new Response('unavailable', { status: 503 })
      if (init.headers?.['If-None-Match'] === '"v1"') {
        return new Response(null, { status: 304, headers: { etag: '"v1"' } })
      }
      return new Response('unexpected', { status: 500 })
    }
    if (mode === 'primary-empty') {
      if (url.includes('primary.example')) {
        return new Response(JSON.stringify({ schemaVersion: 1, announcements: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json', etag: '"empty"' },
        })
      }
      throw new Error('mirror must not be queried when primary returns valid empty feed')
    }
    return new Response('err', { status: 500 })
  }

  let clock = Date.parse('2026-12-25T12:00:00Z')
  const { rt, call, home } = startHost(t, {
    ownWindow: true,
    appVersion: '0.4.15',
    announcementsUrl: 'https://primary.example/announcements.json,https://mirror.example/announcements.json',
    announcementsFetch: fetchImpl,
    announcementsEnv: { DS_BOT_APP: '1' },
    announcementsNow: () => clock,
  })

  // 1. Primary fails -> mirror succeeds.
  const refreshed = await call('announcement-refresh', { force: true })
  assert.equal(refreshed.ok, true)
  assert.equal(refreshed.value.pending.length, 2)
  assert.equal(refreshed.value.pending[0].id, '2026-12-25-critical')
  assert.equal(calls.length, 2)
  assert.equal(calls[0].url, 'https://primary.example/announcements.json')
  assert.equal(calls[1].url, 'https://mirror.example/announcements.json')

  // State snapshot exposes announcements for local windows.
  const stateRes = await call('state', {})
  assert.equal(stateRes.ok, true)
  assert.equal(stateRes.value.announcements.pending.length, 2)

  // 2. Conditional GET 304 preserves items and sends ETag to the cached mirror.
  mode = 'etag-304'
  clock += 10_000
  const notMod = await call('announcement-refresh', { force: true })
  assert.equal(notMod.ok, true)
  assert.equal(notMod.value.pending.length, 2)
  assert.equal(calls.at(-1).ifNoneMatch, '"v1"')

  // 3. Dismiss persists to announcements.json and clears from pending while staying in active.
  const dismissed = await call('announcement-dismiss', { id: '2026-12-25-critical' })
  assert.equal(dismissed.ok, true)
  assert.deepEqual(dismissed.value.pending.map(a => a.id), ['2026-12-25-maintenance'])
  assert.equal(dismissed.value.active.length, 2)
  const disk = JSON.parse(readFileSync(join(home, 'announcements.json'), 'utf8'))
  assert.deepEqual(disk.dismissedIds, ['2026-12-25-critical'])

  // 4. Primary returning valid empty list withdraws notices immediately without hitting mirror.
  mode = 'primary-empty'
  clock += 10_000
  const withdrawn = await call('announcement-refresh', { force: true })
  assert.equal(withdrawn.ok, true)
  assert.deepEqual(withdrawn.value.pending, [])
  assert.deepEqual(withdrawn.value.active, [])
  assert.equal(calls.at(-1).url, 'https://primary.example/announcements.json')

  // 5. Turning off the toggle suppresses fetching and pending items.
  const countBeforeOff = calls.length
  const offRes = await call('announcement-set', { enabled: false })
  assert.equal(offRes.ok, true)
  assert.equal(offRes.value.enabled, false)
  assert.equal(offRes.value.effectiveEnabled, false)
  clock += 10_000
  await call('announcement-refresh', { force: true })
  assert.equal(calls.length, countBeforeOff, 'disabled toggle must never issue network fetches')

  // 6. Storage manifest fences announcements.json from Bots without breaking workspace files.
  const entry = manifestEntry('announcements.json', 'bot-home')
  assert.ok(entry)
  assert.equal(entry.hideFromBots, true)
  assert.equal(entry.privacyClass, 'home-generic')
  assert.equal(rt.announcements.status().enabled, false)
})

test('DS_BOT_ANNOUNCEMENTS_DISABLED hard-disables host fetching and exposes reason', async (t) => {
  let fetchCount = 0
  const { call } = startHost(t, {
    appVersion: '0.4.15',
    announcementsUrl: 'https://primary.example/announcements.json',
    announcementsFetch: async () => {
      fetchCount += 1
      return new Response(JSON.stringify(SAMPLE_FEED), { status: 200 })
    },
    announcementsEnv: { DS_BOT_APP: '1', DS_BOT_ANNOUNCEMENTS_DISABLED: '1' },
  })
  const st = await call('announcement-status', {})
  assert.equal(st.ok, true)
  assert.equal(st.value.disabledByEnv, 'DS_BOT_ANNOUNCEMENTS_DISABLED')
  assert.equal(st.value.effectiveEnabled, false)
  await call('announcement-refresh', { force: true })
  assert.equal(fetchCount, 0)
})

test('host announcements blocks unsafe redirects, handles corrupt disk state, and enforces readOnly/remote boundaries', async (t) => {
  let redirectTarget = 'http://insecure.example/announcements.json'
  const { home, rt, call } = startHost(t, {
    appVersion: '0.4.15',
    announcementsUrl: 'https://primary.example/announcements.json',
    announcementsFetch: async (url) => {
      if (url.includes('primary.example')) {
        return new Response(null, { status: 302, headers: { location: redirectTarget } })
      }
      throw new Error(`unsafe target should never be requested: ${url}`)
    },
    announcementsEnv: { DS_BOT_APP: '1' },
  })

  // 1. HTTPS -> HTTP redirect is rejected safely.
  const r1 = await call('announcement-refresh', { force: true })
  assert.equal(r1.ok, true)
  assert.deepEqual(r1.value.pending, [])

  // 2. HTTPS -> loopback private IP redirect is rejected safely.
  redirectTarget = 'https://127.0.0.1/announcements.json'
  const r2 = await call('announcement-refresh', { force: true })
  assert.equal(r2.ok, true)
  assert.deepEqual(r2.value.pending, [])

  // 3. Remote boundary refuses announcement-* routes and strips announcements from remote state.
  const remoteRes = await rt.handleChannelCall?.('announcement-status', {}, { remote: true })
  if (remoteRes) {
    assert.equal(remoteRes.ok, false)
    assert.equal(remoteRes.error.code, 'bot/refused')
  }

  // 4. Read-only mode allows status/refresh reads and blocks dismiss/set writes.
  const origReadOnly = rt.readOnly
  rt.readOnly = () => 'Another DS Bot window is open'
  try {
    const st = await call('announcement-status', {})
    assert.equal(st.ok, true)
    const dismissRes = await call('announcement-dismiss', { id: '2026-12-25-critical' })
    assert.equal(dismissRes.ok, false)
    assert.equal(dismissRes.error.code, 'bot/read-only')
    const setRes = await call('announcement-set', { enabled: false })
    assert.equal(setRes.ok, false)
    assert.equal(setRes.error.code, 'bot/read-only')
  } finally {
    rt.readOnly = origReadOnly
  }

  // 5. Corrupt persisted announcements.json degrades safely on fresh boot.
  writeFileSync(join(home, 'announcements.json'), '{not valid json')
  const ctx2 = fakeContext()
  const rt2 = createRuntime(ctx2, {
    home,
    memoryReview: false,
    announcementsStartupDelayMs: -1,
    announcementsPollIntervalMs: 0,
  })
  t.after(async () => { await ctx2.dispose() })
  assert.equal(rt2.announcements.status().enabled, true)
  assert.deepEqual(rt2.announcements.status().pending, [])
})

test('AnnouncementDialog renders severity badge, multi-notice queue, and manual empty state cleanly', async () => {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL('../src/client/announcement-dialog.js', import.meta.url))],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    write: false,
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })

  let stateSlots = []
  let refSlots = []
  let cursor = 0
  let refCursor = 0
  const react = {
    createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
    useContext: ctx => ctx.value,
    useMemo: make => make(),
    useCallback: fn => fn,
    useId: () => 'an-id',
    useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    Fragment: 'fragment',
    useState: (initial) => {
      const idx = cursor++
      if (!(idx in stateSlots)) stateSlots[idx] = typeof initial === 'function' ? initial() : initial
      const set = next => { stateSlots[idx] = typeof next === 'function' ? next(stateSlots[idx]) : next }
      return [stateSlots[idx], set]
    },
    useEffect: (fn) => { fn() },
    useLayoutEffect: () => {},
    useRef: (initial) => {
      const idx = refCursor++
      if (!(idx in refSlots)) refSlots[idx] = { current: initial }
      return refSlots[idx]
    },
  }
  const mod = { exports: {} }
  runInNewContext(bundle.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    require: (name) => {
      if (name === 'react') return react
      if (name === 'react-dom') return { createPortal: node => node }
      return {}
    },
  })
  const { AnnouncementDialog } = mod.exports

  const walk = (node, pred) => {
    if (Array.isArray(node)) return node.flatMap(child => walk(child, pred))
    if (!node || typeof node !== 'object') return []
    const hits = pred(node) ? [node] : []
    const fromProps = [node.props?.header, node.props?.footer].flatMap(child => walk(child, pred))
    const fromChildren = walk(node.children, pred)
    return [...hits, ...fromProps, ...fromChildren]
  }
  const textOf = node => {
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textOf).join('')
    if (!node || typeof node !== 'object') return ''
    return [textOf(node.props?.header), textOf(node.children), textOf(node.props?.footer)].join('')
  }

  const doc = parseAnnouncementsDocument(SAMPLE_FEED, { strict: true })
  const ordered = filterEligibleAnnouncements(doc.announcements, {
    platform: 'desktop',
    version: '0.4.15',
    now: Date.parse('2026-12-25T12:00:00Z'),
  })

  // Render auto mode with 2 announcements.
  stateSlots = []
  refSlots = []
  cursor = 0
  refCursor = 0
  const dismissed = []
  let closed = 0
  let tree = AnnouncementDialog({
    mode: 'auto',
    announcements: ordered,
    onDismiss: id => dismissed.push(id),
    onClose: () => { closed += 1 },
  })
  assert.ok(textOf(tree).includes('Urgent security update'))
  assert.ok(textOf(tree).includes('Urgent'))
  const [primaryBtn] = walk(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('bt-an-ok'))
  assert.equal(textOf(primaryBtn), 'Next')

  // Clicking Next dismisses first and advances to second without closing.
  primaryBtn.props.onClick()
  assert.deepEqual(dismissed, ['2026-12-25-critical'])
  assert.equal(closed, 0)

  cursor = 0
  refCursor = 0
  tree = AnnouncementDialog({
    mode: 'auto',
    announcements: ordered,
    onDismiss: id => dismissed.push(id),
    onClose: () => { closed += 1 },
  })
  assert.ok(textOf(tree).includes('Scheduled relay maintenance'))
  assert.ok(textOf(tree).includes('Important'))
  const [actionLink] = walk(tree, n => n.type === 'a' && n.props?.href === 'https://dsbot.app/status')
  assert.ok(actionLink, 'HTTPS action link must render')
  const [finalBtn] = walk(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('bt-an-ok'))
  assert.equal(textOf(finalBtn), 'Got it')
  finalBtn.props.onClick()
  assert.deepEqual(dismissed, ['2026-12-25-critical', '2026-12-25-maintenance'])
  assert.equal(closed, 1)

  // Manual mode with 2+ announcements keeps Check now visible alongside pager.
  stateSlots = []
  refSlots = []
  cursor = 0
  refCursor = 0
  let refreshedManual = 0
  tree = AnnouncementDialog({
    mode: 'manual',
    announcements: ordered,
    enabled: true,
    onRefresh: () => { refreshedManual += 1 },
    onClose: () => {},
  })
  const [manualCheckBtn] = walk(tree, n => n.type === 'button' && textOf(n) === 'Check now')
  const [manualNextArrow] = walk(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Next announcement')
  assert.ok(manualCheckBtn, 'Check now button must stay visible with 2+ announcements')
  assert.ok(manualNextArrow, 'Pager must stay visible alongside Check now')
  manualCheckBtn.props.onClick()
  assert.equal(refreshedManual, 1)

  // Auto mode paging forward via chevron then clicking Got it dismisses all visited items.
  stateSlots = []
  refSlots = []
  cursor = 0
  refCursor = 0
  const batchDismissed = []
  let closedBatch = 0
  tree = AnnouncementDialog({
    mode: 'auto',
    announcements: ordered,
    onDismiss: ids => batchDismissed.push(ids),
    onClose: () => { closedBatch += 1 },
  })
  const [autoNextArrow] = walk(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Next announcement')
  autoNextArrow.props.onClick()
  cursor = 0
  refCursor = 0
  tree = AnnouncementDialog({
    mode: 'auto',
    announcements: ordered,
    onDismiss: ids => batchDismissed.push(ids),
    onClose: () => { closedBatch += 1 },
  })
  const [batchGotIt] = walk(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('bt-an-ok'))
  assert.equal(textOf(batchGotIt), 'Got it')
  batchGotIt.props.onClick()
  assert.equal(closedBatch, 1)
  assert.deepEqual(batchDismissed.flat(), ['2026-12-25-critical', '2026-12-25-maintenance'])

  // Manual mode empty state when disabled by env or user switch (even if stale items were passed).
  stateSlots = []
  refSlots = []
  cursor = 0
  refCursor = 0
  tree = AnnouncementDialog({
    mode: 'manual',
    announcements: ordered,
    enabled: true,
    disabledByEnv: 'DS_BOT_ANNOUNCEMENTS_DISABLED',
    onClose: () => {},
  })
  assert.ok(textOf(tree).includes('DS_BOT_ANNOUNCEMENTS_DISABLED'))

  stateSlots = []
  refSlots = []
  cursor = 0
  refCursor = 0
  tree = AnnouncementDialog({
    mode: 'manual',
    announcements: ordered,
    enabled: false,
    onClose: () => {},
  })
  assert.ok(textOf(tree).includes('Official notices are turned off.'))

  // Peeking ahead to item 2, returning to item 1, and clicking Next dismisses ONLY item 1 (not item 2).
  stateSlots = []
  refSlots = []
  cursor = 0
  refCursor = 0
  const peekDismissed = []
  let peekClosed = 0
  tree = AnnouncementDialog({
    mode: 'auto',
    announcements: ordered,
    onDismiss: id => peekDismissed.push(id),
    onClose: () => { peekClosed += 1 },
  })
  const [peekNext] = walk(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Next announcement')
  peekNext.props.onClick()
  cursor = 0
  refCursor = 0
  tree = AnnouncementDialog({
    mode: 'auto',
    announcements: ordered,
    onDismiss: id => peekDismissed.push(id),
    onClose: () => { peekClosed += 1 },
  })
  const [peekPrev] = walk(tree, n => n.type === 'button' && n.props?.['aria-label'] === 'Previous announcement')
  peekPrev.props.onClick()
  cursor = 0
  refCursor = 0
  tree = AnnouncementDialog({
    mode: 'auto',
    announcements: ordered,
    onDismiss: id => peekDismissed.push(id),
    onClose: () => { peekClosed += 1 },
  })
  const [peekPrimary] = walk(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('bt-an-ok'))
  assert.equal(textOf(peekPrimary), 'Next')
  peekPrimary.props.onClick()
  assert.deepEqual(peekDismissed, ['2026-12-25-critical'])
  assert.equal(peekClosed, 0)
})

test('host announcements classifies bare DS_BOT_APP without ownWindow as plugin and starts fresh fetch after toggle OFF->ON', async (t) => {
  // Bare DS_BOT_APP=1 without ownWindow/ds-bot profileContext fails closed to plugin platform.
  const desktopOnlyFeed = {
    schemaVersion: 1,
    announcements: [
      { id: 'desk-only', platforms: ['desktop'], locales: { en: { title: 'Desk', body: 'Only desktop' } } },
      { id: 'plug-only', platforms: ['plugin'], locales: { en: { title: 'Plug', body: 'Only plugin' } } },
    ],
  }
  const { call: pluginCall } = startHost(t, {
    appVersion: '0.4.15',
    announcementsUrl: 'https://primary.example/announcements.json',
    announcementsFetch: async () => new Response(JSON.stringify(desktopOnlyFeed), { status: 200 }),
    announcementsEnv: { DS_BOT_APP: '1' },
  })
  const plugRes = await pluginCall('announcement-refresh', { force: true })
  assert.deepEqual(plugRes.value.pending.map(a => a.id), ['plug-only'])

  // Toggle OFF during an in-flight fetch then ON immediately triggers a fresh request.
  let fetchCalls = 0
  let releaseFirst
  const firstStarted = new Promise(resolve => { releaseFirst = resolve })
  const { rt } = startHost(t, {
    ownWindow: true,
    appVersion: '0.4.15',
    announcementsUrl: 'https://primary.example/announcements.json',
    announcementsFetch: (_url, init) => {
      fetchCalls += 1
      if (fetchCalls === 1) {
        releaseFirst()
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      }
      return Promise.resolve(new Response(JSON.stringify(desktopOnlyFeed), { status: 200 }))
    },
    announcementsEnv: { DS_BOT_APP: '1' },
  })
  const firstRefresh = rt.announcements.refresh({ force: true })
  await firstStarted
  await rt.announcements.setEnabled(false)
  await firstRefresh
  await rt.announcements.setEnabled(true)
  // Wait for the follow-up refresh triggered by setEnabled(true) to complete.
  for (let i = 0; i < 40 && rt.announcements.view().pending.length === 0; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(fetchCalls, 2)
  assert.deepEqual(rt.announcements.view().pending.map(a => a.id), ['desk-only'])
})

test('team-core pull propagates announcements on unchanged-revision polls, indexRoster shares identity, and session-history blocks mouse nav', async () => {
  const initialAnnouncements = {
    enabled: true,
    effectiveEnabled: true,
    disabledByEnv: null,
    checkedAt: null,
    pending: [],
    active: [],
  }
  const updatedAnnouncements = {
    enabled: true,
    effectiveEnabled: true,
    disabledByEnv: null,
    checkedAt: 1798156800000,
    pending: [{ id: '2026-12-25-critical', severity: 'critical', locales: { en: { title: 'Alert', body: 'Act now' } } }],
    active: [{ id: '2026-12-25-critical', severity: 'critical', locales: { en: { title: 'Alert', body: 'Act now' } } }],
  }

  // diffLiveRosterFields detects announcements changes directly.
  assert.deepEqual(
    diffLiveRosterFields({ announcements: updatedAnnouncements }, { announcements: initialAnnouncements }),
    { announcements: updatedAnnouncements },
  )

  // End-to-end createTeamPull: unchanged revision with a new liveKey delivers background announcements immediately.
  const store = createTeamStore()
  const responses = [
    {
      revision: 1,
      modelsKey: 'm1',
      liveKey: 'run:1',
      bots: [],
      rooms: [],
      agents: [],
      sections: [],
      prefs: {},
      announcements: initialAnnouncements,
    },
    {
      unchanged: true,
      revision: 1,
      modelsKey: 'm1',
      liveKey: 'run:2',
      announcements: updatedAnnouncements,
    },
  ]
  const storage = { getItem: () => null, setItem: () => {} }
  const { pull } = createTeamPull({ call: async () => responses.shift(), store, storage })
  await pull()
  assert.deepEqual(store.roster.getSnapshot().announcements.pending, [])
  await pull()
  assert.deepEqual(store.roster.getSnapshot().announcements.pending.map(a => a.id), ['2026-12-25-critical'])

  // indexRoster keeps structural reference identity for unchanged announcements across revision bumps.
  const r1 = indexRoster({ bots: [], rooms: [], agents: [], sections: [], announcements: updatedAnnouncements }, null)
  const r2 = indexRoster({
    bots: [],
    rooms: [],
    agents: [],
    sections: [],
    announcements: structuredClone(updatedAnnouncements),
  }, r1)
  assert.equal(r2.announcements, r1.announcements)

  // Mouse side-button session navigation is blocked while AnnouncementDialog is open.
  assert.equal(isSessionNavigationBlocked({ ui: { announcements: { mode: 'manual' } }, doc: null, isRecording: () => false }), true)
  assert.equal(isSessionNavigationBlocked({ ui: { announcements: null }, doc: null, isRecording: () => false }), false)
})

test('host announcements blocks IPv6 transition prefixes (NAT64, 6to4, IPv4-compatible) in DNS and literals', async (t) => {
  for (const addr of ['64:ff9b::7f00:1', '64:ff9b:1::1', '2002:7f00:1::', '::7f00:1']) {
    const { call } = startHost(t, {
      appVersion: '0.4.15',
      announcementsUrl: 'https://notices.example/announcements.json',
      announcementsDnsLookup: async () => [{ address: addr, family: 6 }],
    })
    const res = await call('announcement-refresh', { force: true })
    assert.equal(res.value.checkedAt, null, `expected ${addr} to be blocked`)
    assert.deepEqual(res.value.pending, [])
  }
})

test('proxyConnectOptions sets proxy TLS servername for https:// proxies and omits SNI for IP literals', () => {
  const domainOpts = proxyConnectOptions(new URL('https://proxy.corp.example:8443'), 'dsbot.app:443', 'Basic dXNlcjpwYXNz')
  assert.equal(domainOpts.hostname, 'proxy.corp.example')
  assert.equal(domainOpts.port, 8443)
  assert.equal(domainOpts.servername, 'proxy.corp.example')
  assert.equal(domainOpts.checkServerIdentity, undefined)
  assert.equal(domainOpts.headers.Host, 'dsbot.app:443')
  assert.equal(domainOpts.headers['Proxy-Authorization'], 'Basic dXNlcjpwYXNz')

  const ipv4Opts = proxyConnectOptions(new URL('https://93.184.216.34:8443'), 'dsbot.app:443')
  assert.equal(ipv4Opts.hostname, '93.184.216.34')
  assert.equal(ipv4Opts.servername, '')
  assert.equal(typeof ipv4Opts.checkServerIdentity, 'function')

  const ipv6Opts = proxyConnectOptions(new URL('https://[2606:4700:4700::1111]:8443'), 'dsbot.app:443')
  assert.equal(ipv6Opts.hostname, '2606:4700:4700::1111')
  assert.equal(ipv6Opts.servername, '')
  assert.equal(typeof ipv6Opts.checkServerIdentity, 'function')

  const httpOpts = proxyConnectOptions(new URL('http://proxy.corp.example:8080'), 'dsbot.app:443')
  assert.equal(httpOpts.hostname, 'proxy.corp.example')
  assert.equal(httpOpts.port, 8080)
  assert.equal(httpOpts.servername, undefined)
  assert.equal(httpOpts.checkServerIdentity, undefined)
})

test('host announcements publishes local live feed on changes and clears ETag after cross-origin redirect', async (t) => {
  const feedEvents = []
  const { rt, home } = startHost(t, {
    ownWindow: true,
    appVersion: '0.4.15',
    announcementsUrl: 'https://primary.example/announcements.json',
    announcementsFetch: async (url) => {
      if (url === 'https://primary.example/announcements.json') {
        return new Response('', { status: 302, headers: { location: 'https://cdn.other.example/announcements.json' } })
      }
      return new Response(JSON.stringify(SAMPLE_FEED), {
        status: 200,
        headers: { etag: '"cdn-etag-1"' },
      })
    },
    announcementsEnv: { DS_BOT_APP: '1' },
  })
  const origPublish = rt.publishLocalFeed
  rt.publishLocalFeed = (event, data) => {
    feedEvents.push({ event, data })
    origPublish?.(event, data)
  }

  const versionBeforeRefresh = rt.liveVersions.versionOf('announcements')
  await rt.announcements.refresh({ force: true })
  assert.equal(feedEvents.some(e => e.event === 'live'), true)
  assert.equal(rt.liveVersions.versionOf('announcements'), versionBeforeRefresh + 1)
  // Cross-origin redirect must NOT persist target origin's ETag under primary.example.
  const disk = JSON.parse(readFileSync(join(home, 'announcements.json'), 'utf8'))
  assert.equal(disk.cached.sourceUrl, 'https://primary.example/announcements.json')
  assert.equal(disk.cached.etag, null)

  feedEvents.length = 0
  const versionBeforeDismiss = rt.liveVersions.versionOf('announcements')
  await rt.announcements.dismiss('2026-12-25-critical')
  assert.equal(feedEvents.some(e => e.event === 'live'), true)
  assert.equal(rt.liveVersions.versionOf('announcements'), versionBeforeDismiss + 1)

  feedEvents.length = 0
  await rt.announcements.setEnabled(false)
  assert.equal(feedEvents.some(e => e.event === 'live'), true)
  assert.deepEqual(rt.announcements.view().active, [])
})

test('shared timestamp validation enforces canonical RFC 3339 timezone and rejects calendar rollover', () => {
  for (const bad of ['2026-12-25 10:00:00Z', '2026-12-25T10:00:00+0800', '2026-12-25T10:00:00', '2026-02-31', '2026-02-29T00:00:00Z']) {
    assert.throws(() => parseAnnouncementsDocument({
      schemaVersion: 1,
      announcements: [{ id: 'bad-ts', startsAt: bad, locales: { en: { title: 'T', body: 'B' } } }],
    }, { strict: true }), `expected ${bad} to be rejected`)
  }
  const ok = parseAnnouncementsDocument({
    schemaVersion: 1,
    announcements: [{
      id: 'good-ts',
      publishedAt: '2024-02-29',
      startsAt: '2026-12-25T10:00:00+08:00',
      expiresAt: '2026-12-31T23:59:59.500Z',
      locales: { en: { title: 'OK', body: 'Valid timestamps' } },
    }],
  }, { strict: true })
  assert.equal(ok.announcements.length, 1)
  assert.equal(ok.announcements[0].publishedAt, '2024-02-29')
})
