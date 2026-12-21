import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build as viteBuild } from 'vite'
import baseConfig, { toVitePath } from '../vite.config.js'

const appDir = fileURLToPath(new URL('..', import.meta.url))
const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const uiSrcDir = toVitePath(join(appDir, 'ui/src'))
const dsClientDir = toVitePath(join(repoRoot, 'ds-bot/src/client'))
const req = createRequire(join(appDir, 'package.json'))

test('real Chromium: virtualized Bot DM keeps tall Markdown, multi-image turns, EarlierParts, and silent tool rows free of blank gaps and scroll jumps', async (t) => {
  let chromium
  try {
    ({ chromium } = req('playwright-core'))
  } catch {
    if (process.env.DSB_REQUIRE_BROWSER === '1') throw new Error('playwright-core missing')
    t.skip('playwright-core not installed')
    return
  }
  let browser
  try {
    browser = await chromium.launch({ headless: true })
  } catch (err) {
    if (process.env.DSB_REQUIRE_BROWSER === '1') throw err
    t.skip(`Chromium unavailable: ${err?.message ?? err}`)
    return
  }

  const tmp = mkdtempSync(join(tmpdir(), 'dsb-tall-e2e-'))
  try {
    symlinkSync(join(appDir, 'node_modules'), join(tmp, 'node_modules'))
    const entry = join(tmp, 'harness.js')
    const outDir = join(tmp, 'dist')
    const appCss = readFileSync(join(appDir, 'ui/src/app.css'), 'utf8')
    const dsBotStyles = await import(pathToFileURL(join(repoRoot, 'ds-bot/src/client/styles.js')).href)

    writeFileSync(entry, `
import React, { useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { SessionTranscript } from ${JSON.stringify(`${uiSrcDir}/session-chat.js`)}
import { applyFrame, emptyLog } from ${JSON.stringify(`${dsClientDir}/session-log.js`)}

const h = React.createElement
const makeStoreHook = (initial) => (sel) => (typeof sel === 'function' ? sel(initial) : initial)

const HUGE_MD = Array.from({ length: 55 }, (_, i) =>
  \`### Section \${i + 1}: Video Director Production Spec\\n\\n\` +
  \`- Shot \${i + 1}.1: Establish warm natural lighting with soft camera push-in over 3.5 seconds.\\n\` +
  \`- Shot \${i + 1}.2: Voiceover pacing aligned to Seed Audio 1.5 with commercial cadence.\\n\` +
  \`- Shot \${i + 1}.3: Render spec check for Seedance 2.6 Flash 1080p24 output and bitrate budget.\\n\`
).join('\\n')

const BIG_MULTI_IMG_MD = Array.from({ length: 8 }, (_, i) => {
  const svg = encodeURIComponent(\`<svg xmlns="http://www.w3.org/2000/svg" width="700" height="460"><rect width="700" height="460" fill="#2c5282"/><text x="30" y="230" font-size="36" fill="#fff">Frame \${i + 1}</text></svg>\`)
  return \`![frame-\${i + 1}](data:image/svg+xml,\${svg})\`
}).join('\\n\\n')

function buildLog({ olderTurns = 30, trailingShellTools = 24, runningShellTools = 0, tallKind = 'md' }) {
  const records = []
  let seq = 0
  let turn = 1
  let time = Date.now() - 3600_000
  const push = (type, data, dt = 4000) => records.push({ event: { seq: seq++, time: (time += dt), type, data } })

  for (let i = 0; i < olderTurns; i += 1) {
    const t = turn++
    push('turn/start', { turn: t })
    push('user/message', { turn: t, source: { kind: 'user' }, content: [{ type: 'text', text: \`Earlier turn \${i + 1} prompt\` }] })
    push('assistant/message', { turn: t, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: \`Earlier turn \${i + 1} concise reply.\` }] } })
    push('turn/end', { turn: t, reason: { kind: 'completed' } })
  }

  if (tallKind === 'md' || tallKind === 'images') {
    const t = turn++
    push('turn/start', { turn: t })
    push('user/message', { turn: t, source: { kind: 'user' }, content: [{ type: 'text', text: 'Output full deliverable.' }] })
    push('assistant/message', { turn: t, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: tallKind === 'md' ? HUGE_MD : BIG_MULTI_IMG_MD }] } })
    push('turn/end', { turn: t, reason: { kind: 'completed' } })
  }

  const tLast = turn++
  push('turn/start', { turn: tLast })
  push('user/message', { turn: tLast, source: { kind: 'user' }, content: [{ type: 'text', text: '1. 所有的英文对白都用英文来配音。\\n2. 模型你用 seedance 2.6 flash 来评估。' }] })
  push('assistant/message', { turn: tLast, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Spark, 我会核对规格和报价，再调整旁白。' }] } })
  for (let i = 0; i < trailingShellTools; i += 1) {
    const callId = \`sh-\${i}\`
    push('tool/call', { turn: tLast, step: i + 2, callId, name: 'bash', arguments: JSON.stringify({ command: \`echo step \${i}\` }) }, 100)
    push('tool/result', { turn: tLast, step: i + 2, message: { toolCallId: callId, isError: false, content: [{ type: 'text', text: \`ok \${i}\` }] } }, 100)
  }
  if (runningShellTools > 0) {
    const runStep = trailingShellTools + 2
    for (let i = 0; i < runningShellTools; i += 1) {
      push('tool/call', { turn: tLast, step: runStep, callId: \`sh-run-\${i}\`, name: 'bash', arguments: JSON.stringify({ command: \`sleep \${i}\` }) }, 10)
    }
  }

  return applyFrame(emptyLog(), { type: 'snapshot', header: { id: 's-e2e', cwd: '/tmp' }, records, cursor: seq, hasMore: false }).log
}

const botObj = { id: 'b1', name: 'Video Director', sessionId: 's-e2e', parts: [] }
const roster = {
  byId: { b1: botObj, 's-e2e': botObj },
  bySession: { 's-e2e': botObj },
  byRoom: {},
  roomsById: {},
  exchangeTurns: {},
  bots: [botObj],
  rooms: [],
  prefs: {},
}

const useUi = makeStoreHook({ visits: {}, reactions: {}, views: {} })
const useRoster = makeStoreHook(roster)
const useTurnClock = () => 0

function Harness({ config }) {
  const scrollerRef = useRef(null)
  const beforeBreakFollowRef = useRef(null)
  const [following, setFollowing] = useState(config.following ?? true)
  const [log] = useState(() => buildLog(config))
  window.__breakFollow = () => { beforeBreakFollowRef.current?.(); setFollowing(false) }
  window.__setFollowing = setFollowing

  return h('div', { style: { height: '900px', width: '960px', display: 'flex', flexDirection: 'column', background: '#18181b', color: '#eee' } },
    h('div', {
      ref: scrollerRef,
      className: 'dsb-scroll',
      'data-bt-scroll': '',
      'data-bt-following-tail': following ? 'true' : 'false',
      style: { flex: '1 1 0%', minHeight: 0, overflowY: 'auto', padding: '76px 16px 16px' },
    },
      h('div', { className: 'dsb-column' },
        h('div', { className: 'dsb-flow', 'data-bt-flow': '' },
          (config.earlierHeight ?? 0) > 0
            ? h('div', { className: 'bt-earlier', style: { height: \`\${config.earlierHeight}px\`, background: '#222' } }, 'Earlier part')
            : null,
          h(SessionTranscript, {
            log,
            sessionId: 's-e2e',
            bot: botObj,
            roster,
            actions: { openSession() {}, openFile() {}, revealFolder() {}, noteLive() {} },
            useUi, useRoster, useTurnClock,
            scrollerRef,
            following,
            beforeBreakFollowRef,
            onTailHydrated: () => {
              const s = scrollerRef.current
              if (s && following) s.scrollTop = Math.max(0, s.scrollHeight - s.clientHeight)
            },
          }),
          h('div', { style: { height: '32px' } }, 'Running shell commands... 1m 7s'),
        ),
      ),
    ),
  )
}

window.__mount = (config) => {
  const rootEl = document.getElementById('root')
  if (window.__root) window.__root.unmount()
  window.__root = createRoot(rootEl)
  window.__root.render(h(Harness, { config }))
}
`)

    await viteBuild({
      ...baseConfig,
      root: tmp,
      logLevel: 'silent',
      build: {
        outDir,
        emptyOutDir: true,
        minify: false,
        rollupOptions: {
          input: entry,
          output: { entryFileNames: 'bundle.js', format: 'iife' },
        },
      },
    })

    const bundle = readFileSync(join(outDir, 'bundle.js'), 'utf8')
    const html = `<!doctype html><html><head><style>${dsBotStyles.CSS || ''}\n${appCss}</style></head><body style="margin:0;background:#18181b"><div id="root"></div><script>${bundle.replace(/<\/script>/gi, '<\\/script>')}</script></body></html>`

    const page = await browser.newPage({ viewport: { width: 1000, height: 960 } })
    const errors = []
    page.on('pageerror', e => errors.push(String(e)))
    await page.setContent(html, { waitUntil: 'load' })

    const waitFrames = () => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 50)))))
    const inspect = () => page.evaluate(() => {
      const scroller = document.querySelector('[data-bt-scroll]')
      const flow = document.querySelector('[data-bt-flow]')
      const sr = scroller.getBoundingClientRect()
      const topSpacer = flow.querySelector('[data-bt-vspacer="top"]')
      const topRect = topSpacer ? topSpacer.getBoundingClientRect() : null
      const topSpacerVisiblePx = topRect ? Math.max(0, Math.min(sr.bottom, topRect.bottom) - Math.max(sr.top, topRect.top)) : 0
      const botSpacer = [...flow.querySelectorAll('.dsb-vspacer')].find(el => el !== topSpacer)
      const botRect = botSpacer ? botSpacer.getBoundingClientRect() : null
      const botSpacerVisiblePx = botRect ? Math.max(0, Math.min(sr.bottom, botRect.bottom) - Math.max(sr.top, botRect.top)) : 0
      let visibleVrows = 0
      for (const el of flow.querySelectorAll('[data-bt-vrow]')) {
        const r = el.getBoundingClientRect()
        if (r.height > 0 && r.bottom > sr.top && r.top < sr.bottom) visibleVrows += 1
      }
      return {
        virtualAttr: scroller.hasAttribute('data-bt-virtual'),
        scrollTop: Math.round(scroller.scrollTop),
        scrollHeight: Math.round(scroller.scrollHeight),
        clientHeight: Math.round(scroller.clientHeight),
        topSpacerVisiblePx: Math.round(topSpacerVisiblePx),
        botSpacerVisiblePx: Math.round(botSpacerVisiblePx),
        visibleVrows,
      }
    })

    // 1. Huge whole-chunk Markdown doc (> 6000px) + 24 silent shell tools while following=true.
    await page.evaluate(() => window.__mount({ olderTurns: 30, trailingShellTools: 24, tallKind: 'md', following: true }))
    await waitFrames()
    await waitFrames()
    const c1 = await inspect()
    assert.equal(c1.virtualAttr, true)
    assert.equal(c1.topSpacerVisiblePx, 0, `Huge MD doc must stay mounted above user message when following=true: ${JSON.stringify(c1)}`)
    assert.ok(c1.visibleVrows >= 3, 'tall MD doc + latest user + assistant rows visible')

    // 2. Multi-image tall bubble (8 big images > 2600px) + 24 silent shell tools while following=true.
    await page.evaluate(() => window.__mount({ olderTurns: 30, trailingShellTools: 24, tallKind: 'images', following: true }))
    await waitFrames()
    await waitFrames()
    const c2 = await inspect()
    assert.equal(c2.virtualAttr, true)
    assert.equal(c2.topSpacerVisiblePx, 0, `Tall multi-image turn must stay mounted when following=true: ${JSON.stringify(c2)}`)

    // 3. EarlierParts (3000px) + tall MD doc: sweep 25 scroll positions from bottom to top and back.
    await page.evaluate(() => window.__mount({ olderTurns: 30, trailingShellTools: 24, tallKind: 'md', earlierHeight: 3000, following: true }))
    await waitFrames()
    await waitFrames()
    await page.evaluate(() => window.__breakFollow())
    await waitFrames()
    const maxScroll = await page.evaluate(() => {
      const s = document.querySelector('[data-bt-scroll]')
      return Math.max(0, s.scrollHeight - s.clientHeight)
    })
    for (let i = 0; i <= 24; i += 1) {
      const target = Math.round((maxScroll * (24 - i)) / 24)
      await page.evaluate((y) => {
        const s = document.querySelector('[data-bt-scroll]')
        s.scrollTop = y
        s.dispatchEvent(new Event('scroll'))
      }, target)
      await waitFrames()
      const snap = await inspect()
      assert.equal(snap.topSpacerVisiblePx, 0, `top spacer leaked into viewport at step ${i} (scrollTop=${target}): ${JSON.stringify(snap)}`)
      assert.equal(snap.botSpacerVisiblePx, 0, `bottom spacer leaked into viewport at step ${i} (scrollTop=${target}): ${JSON.stringify(snap)}`)
    }

    // 4. Running silent tool vrows must be display:none so they leak 0px of flex gap.
    await page.evaluate(() => window.__mount({ olderTurns: 30, trailingShellTools: 0, runningShellTools: 30, tallKind: 'none', following: true }))
    await waitFrames()
    await waitFrames()
    const c4 = await page.evaluate(() => {
      const flow = document.querySelector('[data-bt-flow]')
      const toolWraps = [...flow.querySelectorAll('.dsb-tool-wrap')]
      const hiddenToolVrows = [...flow.querySelectorAll('.dsb-vrow')].filter(el => el.querySelector(':scope > .dsb-tool-wrap > [data-bt-empty]'))
      const leakedGap = hiddenToolVrows.filter(el => getComputedStyle(el).display !== 'none').length
      return {
        totalToolWraps: toolWraps.length,
        lastChildren: [...flow.children].slice(-6).map(el => el.outerHTML.slice(0, 140)),
        totalHiddenToolVrows: hiddenToolVrows.length,
        leakedGap,
      }
    })
    assert.ok(c4.totalHiddenToolVrows >= 20, `expected mounted running silent tool vrows: ${JSON.stringify(c4)}`)
    assert.equal(c4.leakedGap, 0, `silent tool .dsb-vrow must be display:none to avoid phantom 6px flex gaps: ${JSON.stringify(c4)}`)

    assert.deepEqual(errors, [], `unexpected page errors: ${errors.join('; ')}`)
  } finally {
    await browser?.close()
    rmSync(tmp, { recursive: true, force: true })
  }
})
