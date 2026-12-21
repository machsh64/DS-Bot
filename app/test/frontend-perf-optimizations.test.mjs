// Regression tests for the frontend performance optimization pass:
// 1. Immutable Cache-Control + stat-validated memory cache for Vite hashed assets in app/engine/index.js
// 2. Eager first-load bundle size/request budgets and lazy chunk separation in ui/dist
// 3. Structural sharing in indexRoster() & deepEqual() in ds-bot/src/client/sources.js
// 4. Cached Intl.DateTimeFormat helpers in ds-bot/src/client/text.js
// 5. Boot state + opening DM session prefetch handoff in app/ui/src/boot-prefetch.js
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createUiResource } from '../engine/index.js'
import { openingModel } from '../../ds-bot/src/client/opening-model.js'
import { deepEqual, indexRoster } from '../../ds-bot/src/client/sources.js'
import { STORAGE } from '../../ds-bot/src/client/storage.js'
import { persistPrefs } from '../../ds-bot/src/client/team-core/store.js'
import { clockLabel, clockTime, messageClock, relativeShort } from '../../ds-bot/src/client/text.js'
import { claimPrefetchedSessionFollow, consumeInitialStatePrefetch } from '../ui/src/boot-prefetch.js'

const distDir = fileURLToPath(new URL('../ui/dist', import.meta.url))

test('createUiResource serves hashed Vite assets with immutable caching and invalidates memory cache on file change', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-engine-cache-'))
  try {
    mkdirSync(join(dir, 'assets'), { recursive: true })
    writeFileSync(join(dir, 'index.html'), '<!doctype html><div id="root"></div>')
    const hashedFile = join(dir, 'assets', 'index-AbCd1234.js')
    const unhashedFile = join(dir, 'assets', 'app.js')
    writeFileSync(hashedFile, 'console.log("v1")')
    writeFileSync(unhashedFile, 'console.log("plain")')

    const serve = createUiResource({ distDir: dir, authorizeIndex: () => undefined })
    const r1 = await serve(new Request('http://127.0.0.1/assets/index-AbCd1234.js'), { principal: { kind: 'owner' } })
    assert.equal(r1.status, 200)
    assert.equal(r1.headers.get('cache-control'), 'public, max-age=31536000, immutable')
    const etag1 = r1.headers.get('etag')
    assert.ok(etag1)
    assert.equal(await r1.text(), 'console.log("v1")')

    // Conditional 304 on matching ETag
    const r304 = await serve(
      new Request('http://127.0.0.1/assets/index-AbCd1234.js', { headers: { 'if-none-match': etag1 } }),
      { principal: { kind: 'owner' } },
    )
    assert.equal(r304.status, 304)
    assert.equal(r304.headers.get('cache-control'), 'public, max-age=31536000, immutable')

    // Unhashed assets keep no-cache
    const rPlain = await serve(new Request('http://127.0.0.1/assets/app.js'), { principal: { kind: 'owner' } })
    assert.equal(rPlain.status, 200)
    assert.equal(rPlain.headers.get('cache-control'), 'no-cache')

    // Modifying file on disk invalidates the cached buffer immediately via stat stamp
    writeFileSync(hashedFile, 'console.log("v2-updated-content")')
    const r2 = await serve(new Request('http://127.0.0.1/assets/index-AbCd1234.js'), { principal: { kind: 'owner' } })
    assert.equal(r2.status, 200)
    assert.equal(await r2.text(), 'console.log("v2-updated-content")')
    assert.notEqual(r2.headers.get('etag'), etag1)

    // Moving a cached asset's parent directory outside distDir and replacing it with a symlink
    // must still be blocked with 403 rather than served from memory cache.
    const outsideDir = mkdtempSync(join(tmpdir(), 'dsb-engine-escape-'))
    try {
      const movedAssets = join(outsideDir, 'moved-assets')
      renameSync(join(dir, 'assets'), movedAssets)
      symlinkSync(movedAssets, join(dir, 'assets'))
      const rEscape = await serve(new Request('http://127.0.0.1/assets/index-AbCd1234.js'), { principal: { kind: 'owner' } })
      assert.equal(rEscape.status, 403)
    } finally {
      rmSync(outsideDir, { recursive: true, force: true })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('built ui/dist stays within eager JS budget, extracts ds-bot CSS into static stylesheet, and splits optional lazy chunks', () => {
  const html = readFileSync(join(distDir, 'index.html'), 'utf8')
  const assetRefs = [...html.matchAll(/(?:src|href)="\.\/assets\/([^"]+)"/g)].map(m => m[1])
  const eagerJs = assetRefs.filter(name => name.endsWith('.js'))
  const eagerCss = assetRefs.filter(name => name.endsWith('.css'))

  assert.ok(eagerJs.length > 0 && eagerJs.length <= 12, `expected <= 12 eager JS files, got ${eagerJs.length}: ${eagerJs.join(', ')}`)
  assert.equal(eagerCss.length, 1, `expected 1 consolidated eager CSS file, got ${eagerCss.length}`)

  const totalEagerJsBytes = eagerJs.reduce((sum, file) => sum + statSync(join(distDir, 'assets', file)).size, 0)
  const eagerJsBudgetKiB = 1350
  assert.ok(
    totalEagerJsBytes < eagerJsBudgetKiB * 1024,
    `eager JS budget regression: ${(totalEagerJsBytes / 1024).toFixed(1)} KiB (must stay < ${eagerJsBudgetKiB} KiB)`,
  )

  const cssText = readFileSync(join(distDir, 'assets', eagerCss[0]), 'utf8')
  assert.match(cssText, /\.bt-leftcol/, 'build-time extracted ds-bot sidebar CSS must live in static index.css')
  assert.match(cssText, /\.bt-bubble/, 'build-time extracted ds-bot conversation CSS must live in static index.css')

  const allAssets = readdirSync(join(distDir, 'assets'))
  for (const prefix of ['settings-', 'right-panel-', 'browser-pane-', 'bot-browsers-', 'classic-adapter-', 'deep-view-', 'engine-settings-bridge-', 'mouse-navigation-', 'live-', 'model-menu-', 'secret-card-', 'session-recovery-card-', 'connectors-', 'goal-', 'member-status-', 'widget-cell-', 'computer-', 'learning-card-', 'questions-', 'approval-tail-', 'agent-badge-', 'image-lightbox-', 'queue-dock-', 'failed-send-bar-', 'side-app-card-', 'reload-recovery-', 'classic-session-ui-', 'feedback-', 'text-annotation-', 'turn-error-', 'btw-', 'speech-', 'tool-card-', 'deepseek-account-modal-', 'notification-watcher-', 'dsh-session-services-']) {
    assert.ok(
      allAssets.some(f => f.startsWith(prefix) && f.endsWith('.js')),
      `expected lazy chunk starting with "${prefix}" in ui/dist/assets/`,
    )
    assert.ok(
      !eagerJs.some(f => f.startsWith(prefix)),
      `lazy chunk "${prefix}" leaked into eager index.html preloads`,
    )
  }
  const termChunk = allAssets.find(f => f.startsWith('workspace-terminal-') && f.endsWith('.js'))
  assert.ok(termChunk, 'expected workspace-terminal lazy chunk in ui/dist/assets/')
  const termSource = readFileSync(join(distDir, 'assets', termChunk), 'utf8')
  assert.doesNotMatch(termSource, /shortcuts-[^"'\s]+\.js/, 'workspace-terminal chunk must not import ShortcutsDialog chunk')
})

test('indexRoster preserves object identity of unchanged bots, rooms, and prefs via structural sharing', () => {
  const base = indexRoster({
    revision: 1,
    bots: [
      { id: 'b1', sessionId: 's1', name: 'Alpha', parts: ['s0'], avatar: { shape: 'whale', color: 'blue' } },
      { id: 'b2', sessionId: 's2', name: 'Beta', parts: [], avatar: { shape: 'fox', color: 'amber' } },
    ],
    rooms: [
      { id: 'r1', sessionId: 'sr1', name: 'Team', members: ['b1', 'b2'], parts: [] },
    ],
    agents: [{ id: 'a1', name: 'Agent 1', sessions: ['as1'] }],
    prefs: { theme: 'deepseek', layout: 'bubble', effects: 'full' },
    ready: true,
  })

  const updated = indexRoster({
    revision: 2,
    bots: [
      { id: 'b1', sessionId: 's1', name: 'Alpha', parts: ['s0'], avatar: { shape: 'whale', color: 'blue' } },
      { id: 'b2', sessionId: 's2', name: 'Beta Renamed', parts: [], avatar: { shape: 'fox', color: 'amber' } },
    ],
    rooms: [
      { id: 'r1', sessionId: 'sr1', name: 'Team', members: ['b1', 'b2'], parts: [] },
    ],
    agents: [{ id: 'a1', name: 'Agent 1', sessions: ['as1'] }],
    prefs: { theme: 'deepseek', layout: 'bubble', effects: 'full' },
    ready: true,
  }, base)

  assert.equal(updated.bots[0], base.bots[0], 'unchanged bot b1 must retain exact object identity')
  assert.notEqual(updated.bots[1], base.bots[1], 'changed bot b2 must produce a new object')
  assert.equal(updated.rooms, base.rooms, 'unchanged rooms array must retain identity')
  assert.equal(updated.agents, base.agents, 'unchanged agents array must retain identity')
  assert.equal(updated.prefs, base.prefs, 'unchanged prefs object must retain identity')
  assert.equal(deepEqual({ a: [1, NaN], b: { c: true } }, { a: [1, NaN], b: { c: true } }), true)
  assert.equal(deepEqual({ a: 1 }, { a: 2 }), false)
})

test('cached Intl date formatters in text.js return consistent formatted strings', () => {
  const now = new Date(2026, 11, 2, 14, 30, 0).getTime()
  const sameDay = new Date(2026, 11, 2, 9, 5, 0).getTime()
  const olderDay = new Date(2025, 5, 15, 16, 45, 0).getTime()

  assert.equal(clockTime(sameDay), clockTime(sameDay))
  assert.equal(messageClock(sameDay, now), clockTime(sameDay))
  assert.ok(clockLabel(olderDay, now).includes('2025'))
  assert.ok(relativeShort(olderDay).length > 0)
  // Invalid or out-of-range timestamps must never throw RangeError
  assert.equal(clockTime(Number.NaN), 'Invalid Date')
  assert.equal(clockTime(undefined), 'Invalid Date')
  assert.equal(clockTime(1e100), 'Invalid Date')
  assert.equal(clockTime(-8.64e15 - 1), 'Invalid Date')
})

test('boot-prefetch consumer handles empty/unmatched state safely', () => {
  assert.equal(consumeInitialStatePrefetch('en'), null)
  assert.equal(claimPrefetchedSessionFollow('s-none', { onEvent: () => {} }), null)
})

test('openingModel matches opening.js target dismissal, rollover suppression, and failure reason', () => {
  const roster = {
    byId: {
      b1: { id: 'b1', name: 'Chief', sessionId: 's2', parts: ['s1'] },
      s1: { id: 'b1', name: 'Chief', sessionId: 's2', parts: ['s1'] },
      s2: { id: 'b1', name: 'Chief', sessionId: 's2', parts: ['s1'] },
    },
    roomsById: {},
  }
  assert.equal(openingModel({ pending: { id: 'b1', target: 's2' }, current: 's2', roster }), null)
  // Same-bot part rollover suppresses full-screen cover when not failed
  assert.equal(openingModel({ pending: { id: 'b1', target: 's2' }, current: 's1', roster }), null)
  // Failed rollover surfaces cover with failure reason
  const failed = openingModel({ pending: { id: 'b1', target: 's2', failed: true, reason: 'timeout' }, current: 's1', roster })
  assert.equal(failed?.name, 'Chief')
  assert.equal(failed?.failed, true)
  assert.equal(failed?.reason, 'timeout')
})

test('persistPrefs re-writes after external storage clear', () => {
  const backing = new Map()
  const storage = {
    getItem: k => (backing.has(k) ? backing.get(k) : null),
    setItem: (k, v) => { backing.set(k, v) },
    clear: () => { backing.clear() },
  }
  const prefs = { theme: 'deepseek', layout: 'bubble' }
  persistPrefs(prefs, storage)
  assert.ok(backing.has(STORAGE.prefs))
  storage.clear()
  assert.equal(backing.has(STORAGE.prefs), false)
  persistPrefs(prefs, storage)
  assert.ok(backing.has(STORAGE.prefs), 'persistPrefs must write again after storage.clear()')
})
