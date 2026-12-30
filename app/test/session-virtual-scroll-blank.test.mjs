import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build as viteBuild } from 'vite'
import baseConfig, { toVitePath } from '../vite.config.js'
import { pageByMessageBudget } from './helpers/page-by-message-budget.mjs'
import { launchTestBrowser, NO_TEST_BROWSER } from './helpers/test-browser.mjs'

const appDir = fileURLToPath(new URL('..', import.meta.url))
const uiSrcDir = toVitePath(join(appDir, 'ui/src'))
const pageBudgetHelper = toVitePath(join(appDir, 'test/helpers/page-by-message-budget.mjs'))

const LONG_REPLY = [
  'Batch alignment run v1 completed with an initial summary at 75% strict accuracy, one step below the 80% target.',
  '',
  'The pipeline scores sentence pairs first and merges them back into source-to-target paragraph units.',
  '',
  '**Coverage**',
  '- 4,493 units total; source **4,493 / 4,561 (98.5%)**; target **7,560 / 7,589 (99.6%)**.',
  '- Unmatched source **68 blocks**, target **29 blocks**, exported to the side report.',
  '',
  '**Sample Audit (20 groups)**',
  '- 15 exact, 2 borderline, 3 mismatched -> **75%** strict, **85%** usable.',
  '- All 3 mismatches sit at section boundaries where merged blocks drift across headings.',
  '',
  '**Unmatched Breakdown**',
  '- Section 22: 22 blocks (Part 15)',
  '- Section 14: 19 blocks (Part 11) -- dense dialogue',
  '- Section 26: 19 blocks (Part 17) -- candidate merges',
  '- Remaining 8 blocks spread across Sections 12/16/18/20/23/27',
  '',
  '**Known Gaps**',
  '- Boundary splits group two sections per part, so edge paragraphs can spill across.',
  '- 35 wide-span units are tagged `suspect=true`.',
  '- 29 unmatched target items are mostly chapter titles and section headings.',
  '',
  '**Next Steps**',
  'Sample 44 benchmark groups covering random, boundary, and wide-span units, then refine boundary anchors.',
  '',
  'Files:',
  '- Report: `output/report-v1.md`',
  '- Alignment: `output/paragraph-align.json`',
  '- Unmatched: `output/unaligned.csv`',
].join('\n')

const PREV_REPLY = [
  '1. Reference omissions: whole block skipped with zero keyword hits.',
  '2. Heading pairs: replaced by a single section summary.',
  '3. Short filler phrases compressed inside the paragraph.',
  '',
  '**Boundary:** This pass only checked section-level ratios; a per-block list needs paragraph alignment first.',
].join('\n')

function buildTurnRecords({
  olderTurns = 20,
  toolCount = 120,
  toolName = 'bash',
  includeFinal = true,
  trailingToolCount = 0,
  withLeadingHandoff = false,
  withLeadingContextBeforeHandoff = false,
  includeVisibleBotTool = false,
  pauseBeforeFirstEmptyTool = false,
  omitLongTurnUser = false,
}) {
  const records = []
  let seq = 0
  let turn = 1
  let time = Date.now() - 7200_000
  const push = (type, data, dt = 5000) => records.push({ event: { seq: seq++, time: (time += dt), type, data } })
  if (withLeadingContextBeforeHandoff) {
    push('developer/message', { turn: 0, message: { source: { kind: 'developer' }, content: [{ type: 'text', text: 'system prompt' }] } })
  }
  if (withLeadingHandoff) {
    push('user/message', { turn: turn++, source: { kind: 'bot', handoff: true }, content: [{ type: 'text', text: '' }] })
  }
  for (let i = 0; i < olderTurns; i += 1) {
    const t = turn++
    push('turn/start', { turn: t })
    push('user/message', { turn: t, source: { kind: 'user' }, content: [{ type: 'text', text: `历史消息 ${i + 1}` }] })
    push('assistant/message', {
      turn: t,
      step: 1,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: i === olderTurns - 1 ? PREV_REPLY : `历史回复 ${i + 1}\n\n${'这是一段较长的历史回复文本。'.repeat(12)}` }],
      },
    })
    push('turn/end', { turn: t, reason: { kind: 'completed' } })
  }
  const longTurn = turn++
  push('turn/start', { turn: longTurn })
  if (!omitLongTurnUser) {
    push('user/message', { turn: longTurn, source: { kind: 'user' }, content: [{ type: 'text', text: 'Run the batch paragraph alignment pass now.' }] })
  }
  for (let j = 0; j < toolCount; j += 1) {
    const callId = `c-${j}`
    const stepDt = pauseBeforeFirstEmptyTool && j === 0 ? 35 * 60_000 : 5000
    push('assistant/message', {
      turn: longTurn,
      step: j + 1,
      message: { role: 'assistant', content: [{ type: 'tool-call', id: callId, name: toolName, arguments: { command: `echo ${j}` } }] },
    }, stepDt)
    push('tool/call', { turn: longTurn, step: j + 1, callId, name: toolName, arguments: { command: `echo ${j}` } })
    if (includeFinal || j < toolCount - 1) {
      push('tool/result', { turn: longTurn, step: j + 1, callId, message: { source: { callId }, content: [{ type: 'text', text: 'ok' }] } })
    }
  }
  if (includeVisibleBotTool) {
    const callId = 'vis-msg-bot'
    push('assistant/message', {
      turn: longTurn,
      step: toolCount + 1,
      message: { role: 'assistant', content: [{ type: 'tool-call', id: callId, name: 'message_bot', arguments: { to: 'helper-bot', text: 'sync' } }] },
    })
    push('tool/call', { turn: longTurn, step: toolCount + 1, callId, name: 'message_bot', arguments: { to: 'helper-bot', text: 'sync' } })
    push('tool/result', { turn: longTurn, step: toolCount + 1, callId, message: { source: { callId }, content: [{ type: 'text', text: 'sent' }] } })
  }
  if (includeFinal) {
    const replyStep = toolCount + (includeVisibleBotTool ? 2 : 1)
    push('assistant/message', { turn: longTurn, step: replyStep, message: { role: 'assistant', content: [{ type: 'text', text: LONG_REPLY }] } })
    for (let k = 0; k < trailingToolCount; k += 1) {
      const callId = `tail-${k}`
      push('assistant/message', {
        turn: longTurn,
        step: replyStep + 1 + k,
        message: { role: 'assistant', content: [{ type: 'tool-call', id: callId, name: 'bash', arguments: { command: `echo tail ${k}` } }] },
      })
      push('tool/call', { turn: longTurn, step: replyStep + 1 + k, callId, name: 'bash', arguments: { command: `echo tail ${k}` } })
      push('tool/result', { turn: longTurn, step: replyStep + 1 + k, callId, message: { source: { callId }, content: [{ type: 'text', text: 'ok' }] } })
    }
    push('turn/end', { turn: longTurn, reason: { kind: 'completed' } })
  }
  return records
}

function buildEarlierItems(count = 40) {
  return Array.from({ length: count }, (_, i) => ({
    kind: i % 2 === 0 ? 'user' : 'bot',
    seq: i + 1,
    time: Date.now() - 10800_000 + i * 60000,
    text: i % 2 === 0 ? `早前消息 ${i}` : `早前回复 ${i}\n\n${'这是一段早前会话中的较长文本。'.repeat(18)}`,
  }))
}

test('virtualized Bot DM transcript avoids blank gaps from empty tool vrows, EarlierParts offsets, trailing hidden rows, and leading part-start unmounts', async (t) => {
  const browser = await launchTestBrowser()
  if (!browser) return t.skip(NO_TEST_BROWSER)

  let scratch = null
  try {
    scratch = mkdtempSync(join(tmpdir(), 'dsb-vscroll-test-'))
    const outDir = join(scratch, 'dist')
    const entryFile = join(scratch, 'entry.js')
    const htmlFile = join(scratch, 'index.html')
    symlinkSync(join(appDir, 'node_modules'), join(scratch, 'node_modules'), 'junction')

    writeFileSync(entryFile, `
      import { createElement as h } from 'react'
      import { createRoot } from 'react-dom/client'
      import { Transcript } from ${JSON.stringify(`${uiSrcDir}/chat-transcript.js`)}
      import { pageByMessageBudget } from ${JSON.stringify(pageBudgetHelper)}
      import ${JSON.stringify(`${uiSrcDir}/composer.css`)}
      import ${JSON.stringify(`${uiSrcDir}/app.css`)}
      import ${JSON.stringify(`${uiSrcDir}/sidebar-slots.css`)}
      import ${JSON.stringify(`${uiSrcDir}/composer-classic.css`)}
      import ${JSON.stringify(`${uiSrcDir}/message-parity.css`)}
      import 'virtual:ds-bot-eager.css'

      const root = createRoot(document.getElementById('root'))
      const scrollerRef = { current: null }
      const feedListeners = new Set()
      const feed = {
        on: (fn) => {
          feedListeners.add(fn)
          return () => feedListeners.delete(fn)
        },
      }
      window.emitFeed = (event, data) => {
        for (const fn of [...feedListeners]) fn(event, data)
      }
      let currentRoster = null
      let currentEarlier = []
      let currentSessionStatus = new Map()
      window.__earlierCalls = 0
      window.__sessionPageRequests = []
      window.__roomChatRequests = []

      const hooks = {
        useRoster: pick => pick(currentRoster),
        useUi: pick => pick({ messageJump: null, reactions: {}, visits: {} }),
        useSessionStatus: pick => pick(currentSessionStatus),
      }

      window.fetch = async (url, init) => {
        const parsed = new URL(url, location.href)
        if (parsed.pathname.endsWith('/api/bot')) {
          let body = null
          try { body = init?.body ? JSON.parse(String(init.body)) : null } catch { body = null }
          const payload = body?.payload ?? null
          if (body?.endpoint === 'session-page') {
            window.__sessionPageCalls = (window.__sessionPageCalls || 0) + 1
            window.__sessionPageRequests.push(payload)
            if (window.__gateSessionPage) {
              window.__sessionPagePending = true
              await new Promise((resolve) => { window.__releaseSessionPage = resolve })
              window.__sessionPagePending = false
            }
            let nextPage = null
            if (Array.isArray(window.__fullRecords)) {
              const beforeSeq = payload?.beforeSeq ?? Infinity
              const maxMessages = payload?.maxMessages ?? 40
              const older = window.__fullRecords.filter(r => r.event.seq < beforeSeq)
              nextPage = pageByMessageBudget(older, maxMessages)
            } else {
              nextPage = Array.isArray(window.__sessionPages) ? window.__sessionPages.shift() : null
            }
            window.__sessionPageDone = (window.__sessionPageDone || 0) + 1
            return new Response(JSON.stringify({
              ok: true,
              value: nextPage ?? { records: [], hasMore: false },
            }), { headers: { 'Content-Type': 'application/json' } })
          }
          if (body?.endpoint === 'room-chat') {
            window.__roomChatRequests.push(payload)
            if (window.__gateRoomChat) {
              window.__roomChatPending = true
              await new Promise((resolve) => { window.__releaseRoomChat = resolve })
              window.__roomChatPending = false
            }
            let value = { items: [], cursor: null }
            if (payload?.cursor) {
              const key = payload.cursor.part + ':' + (payload.cursor.beforeSeq ?? 'start')
              value = window.__roomEarlierByCursor?.[key] ?? { items: [], cursor: null }
            } else if (Array.isArray(window.__roomPages) && window.__roomPages.length > 0) {
              value = window.__roomPages.shift()
            }
            return new Response(JSON.stringify({ ok: true, value }), { headers: { 'Content-Type': 'application/json' } })
          }
          return new Response(JSON.stringify({ ok: true, value: { items: [] } }), { headers: { 'Content-Type': 'application/json' } })
        }
        const id = parsed.searchParams.get('id')
        return new Response(new ReadableStream({
          start(controller) {
            if (window.__pendingRecords) {
              const records = window.__pendingRecords
              const hasMore = Boolean(window.__pendingHasMore)
              window.__pendingRecords = null
              window.__pendingHasMore = false
              const cursor = records.length ? records[records.length - 1].event.seq : -1
              window.__lastSeq = cursor
              const frame = { type: 'snapshot', header: { id }, records, cursor, hasMore }
              controller.enqueue(new TextEncoder().encode('event: frame\\ndata: ' + JSON.stringify(frame) + '\\n\\n'))
            }
            window.__pushFrame = (frame) => {
              controller.enqueue(new TextEncoder().encode('event: frame\\ndata: ' + JSON.stringify(frame) + '\\n\\n'))
            }
          },
        }), { headers: { 'Content-Type': 'text/event-stream' } })
      }

      window.mountChat = ({
        sessionId,
        records,
        fullRecords = null,
        hasMore = false,
        sessionPages = [],
        gateSessionPage = false,
        botParts = [],
        earlierPages = [],
        running = false,
        runningLabel = '',
        classic = false,
      }) => {
        currentEarlier = earlierPages
        currentSessionStatus = running ? new Map([[sessionId, { running: true }]]) : new Map()
        window.__earlierCalls = 0
        window.__sessionPageCalls = 0
        window.__sessionPageDone = 0
        window.__sessionPagePending = false
        window.__releaseSessionPage = null
        window.__gateSessionPage = gateSessionPage
        window.__sessionPages = Array.isArray(sessionPages) ? sessionPages.slice() : []
        window.__sessionPageRequests = []
        window.__fullRecords = Array.isArray(fullRecords) ? fullRecords : null
        window.__pendingHasMore = hasMore
        const bot = { id: sessionId, sessionId, name: 'TestBot', parts: botParts, avatar: { shape: 'whale', color: '#4d6bfe' } }
        const helper = { id: 'helper-bot', sessionId: 'helper-bot', name: 'HelperBot', parts: [], avatar: { shape: 'whale', color: '#f59e0b' } }
        currentRoster = {
          bots: [bot, helper],
          byId: { [sessionId]: bot, 'helper-bot': helper },
          rooms: [],
          roomsById: {},
          prefs: { showThinking: false },
          exchangeTurns: {},
          closedCards: {},
          questions: {},
        }
        window.__pendingRecords = records
        const actions = {
          earlier: (botParts.length > 0 || earlierPages.length > 0) ? async (_sid, cursor) => {
            window.__earlierCalls += 1
            const idx = cursor?.part ?? 0
            return currentEarlier[idx] ?? { items: [], cursor: null, startedAt: Date.now() - 3600000 }
          } : undefined,
          openFile: () => {},
          revealFolder: () => {},
          openSession: () => {},
          openExchange: () => {},
          noteLive: () => {},
          noteTurnFacts: () => {},
          noteTurnTime: () => {},
          noteReplyArrival: () => {},
          noteEarlierMounted: () => {},
        }
        root.render(
          h('div', { className: 'dsb-frame', style: { gridTemplateColumns: '1fr' } },
            h('main', { className: 'dsb-main' },
              h('div', { className: 'dsb-conversation-seat' },
                h('div', { className: 'dsb-head' },
                  h('div', { className: 'bt-head' }, h('button', { type: 'button', className: 'bt-pill' }, 'TestBot'))),
                h('div', { className: classic ? 'dsb-chat dsb-classic-chat' : 'dsb-chat', 'data-classic': classic ? '' : undefined },
                  h(Transcript, {
                    sessionId,
                    activeSessionId: sessionId,
                    viewedSessionId: sessionId,
                    isRoom: false,
                    isAgent: classic,
                    isClassic: classic,
                    bot,
                    roster: currentRoster,
                    actions,
                    scrollerRef,
                    hooks,
                    feed,
                    pending: [],
                    transcriptPending: [],
                    name: 'TestBot',
                    tail: runningLabel ? h('div', { className: 'bt-activity', 'data-test-running': '' }, runningLabel) : null,
                  }),
                  h('div', { className: 'dsb-composer-root', style: { height: '64px' } },
                    h('textarea', { className: 'dsb-input', placeholder: 'Message TestBot' }))))))
        )
      }

      window.mountRoom = ({
        roomId,
        roomName = '全栈开发群',
        roomPages = [],
        roomEarlierByCursor = {},
        gateRoomChat = false,
        transcriptPending = [],
      }) => {
        currentEarlier = []
        currentSessionStatus = new Map()
        window.__roomChatRequests = []
        window.__roomPages = Array.isArray(roomPages) ? roomPages.slice() : []
        window.__roomEarlierByCursor = roomEarlierByCursor
        window.__gateRoomChat = gateRoomChat
        window.__roomChatPending = false
        window.__releaseRoomChat = null
        const memberA = { id: 'bot-a', sessionId: 'bot-a', name: 'Builder', parts: [], avatar: { shape: 'whale', color: '#4d6bfe' } }
        const memberB = { id: 'bot-b', sessionId: 'bot-b', name: 'Reviewer', parts: [], avatar: { shape: 'whale', color: '#10b981' } }
        const room = { id: roomId, sessionId: roomId, name: roomName, members: ['bot-a', 'bot-b'] }
        currentRoster = {
          bots: [memberA, memberB],
          byId: { 'bot-a': memberA, 'bot-b': memberB },
          rooms: [room],
          roomsById: { [roomId]: room },
          prefs: { showThinking: false },
          exchangeTurns: {},
          closedCards: {},
          questions: {},
        }
        const actions = {
          openFile: () => {},
          revealFolder: () => {},
          openSession: () => {},
          openExchange: () => {},
          openGroupSearch: () => {},
          noteLive: () => {},
          noteTurnFacts: () => {},
          noteTurnTime: () => {},
          noteReplyArrival: () => {},
          noteEarlierMounted: () => {},
        }
        root.render(
          h('div', { className: 'dsb-frame', style: { gridTemplateColumns: '1fr' } },
            h('main', { className: 'dsb-main' },
              h('div', { className: 'dsb-conversation-seat' },
                h('div', { className: 'dsb-head' },
                  h('div', { className: 'bt-head' },
                    h('button', { type: 'button', className: 'bt-pill' },
                      h('span', { className: 'bt-pill-name' }, roomName)),
                    h('button', { type: 'button', className: 'bt-icon-btn bt-head-search', 'aria-label': 'Search' }, 'S'))),
                h('div', { className: 'dsb-chat' },
                  h(Transcript, {
                    sessionId: roomId,
                    activeSessionId: roomId,
                    viewedSessionId: roomId,
                    isRoom: true,
                    isAgent: false,
                    isClassic: false,
                    room,
                    roster: currentRoster,
                    actions,
                    scrollerRef,
                    hooks,
                    feed,
                    pending: transcriptPending,
                    transcriptPending,
                    name: roomName,
                  }),
                  h('div', { className: 'dsb-composer-root', style: { height: '64px' } },
                    h('textarea', { className: 'dsb-input', placeholder: '给 全栈开发群 发消息' }))))))
        )
      }

      window.inspect = () => {
        const scroller = scrollerRef.current
        if (!scroller) return null
        const flow = scroller.querySelector('[data-bt-flow]')
        const sRect = scroller.getBoundingClientRect()
        const vrows = Array.from(flow?.querySelectorAll(':scope > .dsb-vrow') ?? [])
        const zeroFlexVrows = vrows.filter((el) => {
          const cs = getComputedStyle(el)
          return cs.display !== 'none' && Math.round(el.getBoundingClientRect().height) === 0
        }).length
        const bubbles = Array.from(flow?.querySelectorAll('.bt-bubble, .bt-ubody, .bt-ububble') ?? []).map((b) => {
          const r = b.getBoundingClientRect()
          return {
            top: Math.round(r.top - sRect.top),
            bot: Math.round(r.bottom - sRect.top),
            h: Math.round(r.height),
            cv: getComputedStyle(b).contentVisibility,
            txt: (b.textContent || '').trim().slice(0, 24),
          }
        })
        const visibleEvents = Array.from(flow?.querySelectorAll('.bt-event') ?? []).filter(
          el => getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0,
        ).length
        const visibleTimeSeps = Array.from(flow?.querySelectorAll('.bt-time-sep') ?? []).filter(
          el => getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0,
        ).length
        const earlier = flow?.querySelector(':scope > .bt-earlier')
        const topSpacer = flow?.querySelector(':scope > [data-bt-vspacer="top"]')
        const bottomSpacer = flow?.querySelector(':scope > [data-bt-vspacer="bottom"]')
        const pill = document.querySelector('.bt-pill')
        const searchBtn = document.querySelector('.bt-head-search')
        const composerRoot = document.querySelector('.dsb-composer-root')
        const seat = document.querySelector('.dsb-conversation-seat')
        const runningEl = flow?.querySelector('[data-test-running]')
        const earlierTop = scroller.querySelector('.bt-earlier-top')
        return {
          scrollTop: Math.round(scroller.scrollTop),
          scrollHeight: Math.round(scroller.scrollHeight),
          clientHeight: Math.round(scroller.clientHeight),
          virtual: scroller.hasAttribute('data-bt-virtual'),
          following: scroller.getAttribute('data-bt-following-tail'),
          reading: Boolean(document.querySelector('.bt-reading')),
          zeroFlexVrows,
          visibleEvents,
          visibleTimeSeps,
          earlierHeight: earlier ? Math.round(earlier.getBoundingClientRect().height) : 0,
          earlierBubbleCount: earlier ? earlier.querySelectorAll('.bt-bubble').length : 0,
          topSpacerH: topSpacer ? Math.round(topSpacer.getBoundingClientRect().height) : 0,
          bottomSpacerH: bottomSpacer ? Math.round(bottomSpacer.getBoundingClientRect().height) : 0,
          earlierCalls: window.__earlierCalls,
          earlierTopText: earlierTop ? (earlierTop.textContent || '').trim() : '',
          runningTop: runningEl ? Math.round(runningEl.getBoundingClientRect().top - sRect.top) : null,
          pillRect: pill ? { top: Math.round(pill.getBoundingClientRect().top), bottom: Math.round(pill.getBoundingClientRect().bottom), h: Math.round(pill.getBoundingClientRect().height) } : null,
          searchRect: searchBtn ? { top: Math.round(searchBtn.getBoundingClientRect().top), bottom: Math.round(searchBtn.getBoundingClientRect().bottom) } : null,
          composerRect: composerRoot ? { top: Math.round(composerRoot.getBoundingClientRect().top), bottom: Math.round(composerRoot.getBoundingClientRect().bottom) } : null,
          seatOverflowY: seat ? getComputedStyle(seat).overflowY : null,
          htmlOverscroll: getComputedStyle(document.documentElement).overscrollBehavior,
          scrollerOverscroll: getComputedStyle(scroller).overscrollBehavior,
          outerScrollTops: {
            window: Math.round(window.scrollY),
            doc: Math.round(document.scrollingElement?.scrollTop ?? 0),
            root: Math.round(document.getElementById('root')?.scrollTop ?? 0),
            frame: Math.round(document.querySelector('.dsb-frame')?.scrollTop ?? 0),
            main: Math.round(document.querySelector('.dsb-main')?.scrollTop ?? 0),
            seat: Math.round(seat?.scrollTop ?? 0),
            chat: Math.round(document.querySelector('.dsb-chat')?.scrollTop ?? 0),
          },
          bubbles,
        }
      }

      window.setScrollTop = (top) => {
        if (scrollerRef.current) scrollerRef.current.scrollTop = top
      }
    `)

    writeFileSync(htmlFile, `<!doctype html><html><head><meta charset="utf-8"><style>:root{--bt-main:#f5f7fa;--bt-pane:#f5f7fa;--bt-ink:#111;--bt-ink-2:#555;--bt-ink-3:#888;--bt-bubble:#eef2f8;--bt-user:#1e3a8a;--bt-user-ink:#fff;--bt-line:#e2e8f0;--bt-line-2:#cbd5e1;--bt-card:#fff;--bt-accent:#4d6bfe;--bt-glass-bg:rgba(255,255,255,.88);--bt-glass-rim:rgba(0,0,0,.08);--bt-glass-shadow:0 4px 16px rgba(0,0,0,.08);}</style></head><body><div id="root"></div><script type="module" src="/entry.js"></script></body></html>`)

    await viteBuild({
      ...baseConfig,
      root: scratch,
      logLevel: 'silent',
      build: { outDir, emptyOutDir: true, rolldownOptions: { input: htmlFile } },
    })

    const page = await browser.newPage({ viewport: { width: 1000, height: 800 } })
    const errors = []
    page.on('pageerror', err => errors.push(err))
    await page.route('http://vscroll.local/**', async (route) => {
      const p = new URL(route.request().url()).pathname
      const fp = join(outDir, p === '/' ? 'index.html' : p.slice(1))
      try {
        const buf = readFileSync(fp)
        const ct = fp.endsWith('.js') ? 'application/javascript' : fp.endsWith('.css') ? 'text/css' : 'text/html'
        await route.fulfill({ status: 200, contentType: ct, body: buf })
      } catch {
        await route.fulfill({ status: 404, body: 'not found' })
      }
    })

    const waitFrames = async (count = 3) => {
      await page.evaluate(n => new Promise((resolve) => {
        let left = n
        const step = () => {
          left -= 1
          if (left <= 0) resolve()
          else requestAnimationFrame(step)
        }
        requestAnimationFrame(step)
      }), count)
    }

    const waitStableLayout = async () => {
      // Wait until consecutive rAF frames report identical scrollHeight and scrollTop.
      let prev = null
      for (let attempt = 0; attempt < 20; attempt += 1) {
        await waitFrames(2)
        const cur = await page.evaluate(() => {
          const s = window.inspect()
          return s ? { st: s.scrollTop, sh: s.scrollHeight, eh: s.earlierHeight, v: s.virtual } : null
        })
        if (cur && prev && cur.st === prev.st && cur.sh === prev.sh && cur.eh === prev.eh && cur.v === prev.v) break
        prev = cur
      }
    }

    const mount = async (payload, readyPredicate) => {
      await page.goto('http://vscroll.local/')
      await page.evaluate(p => window.mountChat(p), payload)
      await page.waitForFunction(() => {
        const s = window.inspect()
        return Boolean(s && s.virtual && s.bubbles.length > 0)
      }, { timeout: 10_000 })
      if (readyPredicate) {
        await page.waitForFunction(readyPredicate, { timeout: 10_000 })
      }
      await waitStableLayout()
      if (errors.length > 0) throw errors[0]
      return page.evaluate(() => window.inspect())
    }

    const earlierPages = [{ items: buildEarlierItems(40), cursor: null, startedAt: Date.now() - 3600_000 }]

    await t.test('empty tool vrows collapse without flex gaps while keeping visible Bot tool events and time separators intact', async () => {
      const emptyRunning = await mount({
        sessionId: 'bot-empty-run',
        records: buildTurnRecords({ olderTurns: 20, toolCount: 120, toolName: 'read_group_chat', includeFinal: false }),
      })
      assert.equal(emptyRunning.zeroFlexVrows, 0, 'running empty tool vrows must collapse to display:none without 6px flex gaps')
      const userRun = emptyRunning.bubbles.find(b => b.txt.includes('Run the batch paragraph'))
      assert.ok(userRun && userRun.bot > emptyRunning.clientHeight - 120, `user bubble should sit near the running tail without a blank void (bot=${userRun?.bot}, vh=${emptyRunning.clientHeight})`)

      const emptyDone = await mount({
        sessionId: 'bot-empty-done',
        records: buildTurnRecords({
          olderTurns: 20,
          toolCount: 120,
          toolName: 'read_group_chat',
          includeFinal: true,
          includeVisibleBotTool: true,
          pauseBeforeFirstEmptyTool: true,
        }),
      })
      assert.equal(emptyDone.zeroFlexVrows, 0, 'settled empty tool vrows must collapse to display:none')
      assert.ok(emptyDone.visibleEvents >= 1, 'non-empty Bot tool event (message_bot) must remain visible inside .dsb-vrow > .dsb-tool-wrap')
      assert.ok(emptyDone.visibleTimeSeps >= 1, 'time separator sibling next to an empty .dsb-tool-wrap must remain visible')
      const userDone = emptyDone.bubbles.find(b => b.txt.includes('Run the batch paragraph'))
      const finalDone = emptyDone.bubbles.find(b => b.txt.includes('Batch alignment run v1'))
      assert.ok(userDone && finalDone)
      assert.ok(finalDone.top - userDone.bot < 200, `gap between user message and final reply must not accumulate empty tool gaps (got ${finalDone.top - userDone.bot}px)`)
    })

    await t.test('tall EarlierParts above a virtualized current part keeps rows mounted and scrollHeight steady on upward wheel', async () => {
      await mount({
        sessionId: 'bot-earlier',
        records: buildTurnRecords({ olderTurns: 20, toolCount: 120, toolName: 'bash', includeFinal: true }),
        botParts: ['old-part-1'],
        earlierPages,
      })
      // Scroll to top once so EarlierParts mounts & loads, then return to bottom to exercise loaded EarlierParts + virtualization.
      await page.evaluate(() => window.setScrollTop(0))
      await page.waitForFunction(() => (window.inspect()?.earlierBubbleCount ?? 0) > 0, { timeout: 10_000 })
      await page.evaluate(() => window.setScrollTop(1e9))
      await waitStableLayout()

      const withEarlier = await page.evaluate(() => window.inspect())
      assert.ok(withEarlier.earlierHeight > 2000, `EarlierParts should be mounted and tall (got ${withEarlier.earlierHeight}px)`)
      const initialHeight = withEarlier.scrollHeight
      await page.mouse.move(500, 400)
      for (let step = 1; step <= 8; step += 1) {
        const beforeTop = (await page.evaluate(() => window.inspect())).scrollTop
        await page.mouse.wheel(0, -45)
        await page.waitForFunction(prev => (window.inspect()?.scrollTop ?? prev) < prev, beforeTop, { timeout: 5000 })
        await waitFrames(3)
        const snap = await page.evaluate(() => window.inspect())
        assert.equal(snap.scrollHeight, initialHeight, `scrollHeight must stay steady on wheel up #${step} (no content-visibility collapse)`)
        assert.ok(snap.bubbles.find(b => b.txt.includes('Reference omissions')), `preceding reply must remain mounted on wheel up #${step}`)
        assert.ok(snap.bubbles.find(b => b.txt.includes('Batch alignment run v1')), `final reply must remain mounted on wheel up #${step}`)
      }
    })

    await t.test('tall EarlierParts plus trailing hidden rows keeps tall final reply and ReplyGuide mounted across follow break and rejoin', async () => {
      const withTrailing = await mount({
        sessionId: 'bot-trailing',
        records: buildTurnRecords({ olderTurns: 4, toolCount: 120, toolName: 'read_group_chat', includeFinal: true, trailingToolCount: 25 }),
        botParts: ['old-part-1'],
        earlierPages,
      }, () => {
        const s = window.inspect()
        return Boolean(s && s.earlierBubbleCount > 0 && s.reading)
      })
      assert.equal(withTrailing.zeroFlexVrows, 0)
      assert.equal(withTrailing.reading, true, 'ReplyGuide should be active for tall final reply')
      const initEnd = withTrailing.scrollHeight - withTrailing.clientHeight
      await page.mouse.move(500, 400)
      let sawReadingWhileUnfollowed = false
      for (let step = 1; step <= 5; step += 1) {
        const beforeTop = (await page.evaluate(() => window.inspect())).scrollTop
        await page.mouse.wheel(0, -45)
        await page.waitForFunction(prev => (window.inspect()?.scrollTop ?? prev) < prev, beforeTop, { timeout: 5000 })
        await waitFrames(3)
        const snap = await page.evaluate(() => window.inspect())
        assert.equal(snap.following, 'false', `follow should be broken on wheel up #${step}`)
        assert.equal(snap.scrollHeight - snap.clientHeight, initEnd, `scroll range must stay steady on wheel up #${step}`)
        const fin = snap.bubbles.find(b => b.txt.includes('Batch alignment run v1'))
        assert.ok(fin, `final reply must never unmount into blank void on wheel up #${step}`)
        assert.ok(fin.top < snap.clientHeight && fin.bot > 0, `final reply must stay intersecting viewport on wheel up #${step}`)
        if (fin.top < 40) {
          assert.equal(snap.reading, true, `ReplyGuide must stay active while reply top (${fin.top}px) is still above header on wheel up #${step}`)
          sawReadingWhileUnfollowed = true
        }
      }
      assert.equal(sawReadingWhileUnfollowed, true, 'expected ReplyGuide to stay active during at least one unfollowed upward wheel step')
      for (let step = 1; step <= 6; step += 1) {
        await page.mouse.wheel(0, 60)
        await waitFrames(2)
      }
      await page.waitForFunction(() => window.inspect()?.following === 'true', { timeout: 5000 })
      const backBottom = await page.evaluate(() => window.inspect())
      assert.ok(backBottom.bubbles.find(b => b.txt.includes('Batch alignment run v1')), 'final reply stays mounted upon returning to bottom')
    })

    await t.test('leading part-start preceded by hidden context is hoisted persistently across start > 0 scrolling', async () => {
      await mount({
        sessionId: 'bot-handoff',
        records: buildTurnRecords({
          olderTurns: 25,
          toolCount: 80,
          toolName: 'bash',
          includeFinal: true,
          withLeadingHandoff: true,
          withLeadingContextBeforeHandoff: true,
        }),
        earlierPages,
      })
      await page.evaluate(() => window.setScrollTop(0))
      await page.waitForFunction(() => (window.inspect()?.earlierBubbleCount ?? 0) > 0, { timeout: 10_000 })
      await waitStableLayout()
      const atTop = await page.evaluate(() => window.inspect())
      const loadedCalls = atTop.earlierCalls
      const loadedHeight = atTop.earlierHeight

      await page.evaluate(() => window.setScrollTop(1e9))
      await waitStableLayout()
      const backDown = await page.evaluate(() => window.inspect())
      assert.equal(backDown.earlierBubbleCount, atTop.earlierBubbleCount, 'EarlierParts pages must stay mounted when scrolling back down')
      assert.equal(backDown.earlierHeight, loadedHeight, 'EarlierParts height must not reset when scrolling back down')
      assert.equal(backDown.earlierCalls, loadedCalls, 'EarlierParts must not refetch after scrolling back down')
    })

    await t.test('virtualized session-page prepend preserves anchored bubble without jumping into blank spacer', async () => {
      const olderRecords = []
      const recentRecords = []
      let seq = 1
      let time = Date.now() - 10_800_000
      const pushTo = (arr, type, data) => arr.push({ event: { seq: seq++, time: (time += 5000), type, data } })
      for (let i = 1; i <= 30; i += 1) {
        pushTo(olderRecords, 'turn/start', { turn: i })
        pushTo(olderRecords, 'user/message', { turn: i, source: { kind: 'user' }, content: [{ type: 'text', text: `早页提问 #${i}` }] })
        pushTo(olderRecords, 'assistant/message', {
          turn: i,
          step: 1,
          message: { role: 'assistant', content: [{ type: 'text', text: `早页回复 #${i}：${'这是一段较长的更早历史内容。'.repeat(6)}` }] },
        })
        pushTo(olderRecords, 'turn/end', { turn: i, reason: { kind: 'completed' } })
      }
      for (let i = 31; i <= 70; i += 1) {
        pushTo(recentRecords, 'turn/start', { turn: i })
        pushTo(recentRecords, 'user/message', { turn: i, source: { kind: 'user' }, content: [{ type: 'text', text: `当前页提问 #${i}` }] })
        pushTo(recentRecords, 'assistant/message', {
          turn: i,
          step: 1,
          message: { role: 'assistant', content: [{ type: 'text', text: `当前页回复 #${i}：${'这是一段用于锚点验证的回复内容。'.repeat(6)}` }] },
        })
        pushTo(recentRecords, 'turn/end', { turn: i, reason: { kind: 'completed' } })
      }

      await mount({
        sessionId: 'bot-prepend',
        records: recentRecords,
        hasMore: true,
        gateSessionPage: true,
        sessionPages: [{ records: olderRecords, hasMore: false }],
      })
      // Break follow and scroll near the top of the current page (within 600px auto-load zone,
      // past the temporary first-row time separator on Turn 31) while session-page response is gated.
      await page.mouse.move(500, 400)
      await page.mouse.wheel(0, -120)
      await page.waitForFunction(() => window.inspect()?.following === 'false', { timeout: 5000 })
      await page.evaluate(() => window.setScrollTop(320))
      await waitStableLayout()

      const beforePrepend = await page.evaluate(() => {
        const s = window.inspect()
        const visible = s.bubbles.filter(b => b.top >= 80 && b.bot < s.clientHeight - 40)
        return {
          scrollTop: s.scrollTop,
          scrollHeight: s.scrollHeight,
          anchor: visible[0] ?? null,
          pageDone: window.__sessionPageDone,
          pagePending: window.__sessionPagePending,
        }
      })
      assert.equal(beforePrepend.pageDone, 0, 'session-page must not have resolved before capturing pre-prepend anchor')
      assert.ok(beforePrepend.anchor && beforePrepend.anchor.txt.startsWith('当前页'), `pre-prepend anchor must belong to current page (got ${beforePrepend.anchor?.txt})`)

      if (!beforePrepend.pagePending) {
        const btn = page.locator('.bt-earlier-top button.bt-soft')
        if (await btn.count()) await btn.click()
        await page.waitForFunction(() => window.__sessionPagePending === true, { timeout: 10_000 })
      }
      await page.evaluate(() => window.__releaseSessionPage?.())
      await page.waitForFunction(() => (window.__sessionPageDone || 0) >= 1, { timeout: 10_000 })
      await waitStableLayout()

      const afterPrepend = await page.evaluate((anchorTxt) => {
        const s = window.inspect()
        const match = s.bubbles.find(b => b.txt === anchorTxt)
        const visibleCount = s.bubbles.filter(b => b.bot > 0 && b.top < s.clientHeight).length
        return { match, visibleCount, scrollTop: s.scrollTop, scrollHeight: s.scrollHeight }
      }, beforePrepend.anchor.txt)
      assert.ok(afterPrepend.scrollHeight > beforePrepend.scrollHeight + 500, `prepend must grow scrollHeight (before=${beforePrepend.scrollHeight}, after=${afterPrepend.scrollHeight})`)
      assert.ok(afterPrepend.scrollTop > beforePrepend.scrollTop + 500, `scrollTop must advance to compensate prepended page (before=${beforePrepend.scrollTop}, after=${afterPrepend.scrollTop})`)
      assert.ok(afterPrepend.visibleCount >= 2, `viewport must show real bubbles after prepend (not blank spacer), got ${afterPrepend.visibleCount}`)
      assert.ok(afterPrepend.match, `anchored bubble "${beforePrepend.anchor.txt}" must remain mounted after prepend`)
      assert.ok(
        Math.abs(afterPrepend.match.top - beforePrepend.anchor.top) <= 40,
        `anchored bubble should stay near viewport y=${beforePrepend.anchor.top}px after prepend (got ${afterPrepend.match.top}px)`,
      )
    })

    await t.test('rolled-over virtualized DM with only invisible/running tool rows mounts EarlierParts on frame 1 above running indicator', async () => {
      const rolledOverRecords = buildTurnRecords({
        olderTurns: 0,
        toolCount: 65,
        toolName: 'read_group_chat',
        includeFinal: false,
        withLeadingHandoff: true,
        omitLongTurnUser: true,
      })
      await page.goto('http://vscroll.local/')
      await page.evaluate(p => window.mountChat(p), {
        sessionId: 'bot-rolled-empty-running',
        records: rolledOverRecords,
        hasMore: false,
        botParts: ['old-part-1'],
        earlierPages,
        running: true,
        runningLabel: '在做了… · 6m 49s',
      })
      await page.waitForFunction(() => (window.inspect()?.earlierBubbleCount ?? 0) > 0, { timeout: 10_000 })
      await waitStableLayout()
      if (errors.length > 0) throw errors[0]

      const snap = await page.evaluate(() => window.inspect())
      assert.equal(snap.zeroFlexVrows, 0, 'invisible tool vrows must collapse to display:none without flex gaps')
      assert.ok(snap.earlierCalls >= 1, 'EarlierParts must fetch immediately on frame 1 without manual scrolling')
      assert.ok(snap.earlierBubbleCount > 0 && snap.earlierHeight > 1000, `EarlierParts must render prior-part history (count=${snap.earlierBubbleCount}, h=${snap.earlierHeight})`)
      assert.ok(snap.runningTop !== null && snap.runningTop > snap.clientHeight - 140, `running indicator must sit at bottom below loaded history, not pinned alone at top (runningTop=${snap.runningTop}, vh=${snap.clientHeight})`)
      const visibleAboveRunning = snap.bubbles.filter(b => b.bot > 0 && b.top < snap.runningTop)
      assert.ok(visibleAboveRunning.length >= 2, `earlier bubbles must fill the viewport above running indicator (got ${visibleAboveRunning.length})`)
    })

    await t.test('long-running DM with >500 invisible tool events auto-fills via EMPTY_AUTO_FILL_PAGE_SIZE and shows history above running row', async () => {
      const fullRecords = buildTurnRecords({
        olderTurns: 4,
        toolCount: 190,
        toolName: 'bash',
        includeFinal: false,
      })
      // Initial snapshot mirrors the host's last-40 event tail (all invisible tool events).
      const tailSnapshot = fullRecords.slice(-40)
      await page.goto('http://vscroll.local/')
      await page.evaluate(p => window.mountChat(p), {
        sessionId: 'bot-deep-running-turn',
        records: tailSnapshot,
        fullRecords,
        hasMore: true,
        running: true,
        runningLabel: '在做了… · 6m 49s',
      })
      await page.waitForFunction(() => {
        const s = window.inspect()
        return Boolean(s && s.bubbles.some(b => b.txt.includes('Run the batch paragraph')))
      }, { timeout: 10_000 })
      await waitStableLayout()
      if (errors.length > 0) throw errors[0]

      const { snap, reqs } = await page.evaluate(() => ({ snap: window.inspect(), reqs: window.__sessionPageRequests }))
      assert.equal(snap.zeroFlexVrows, 0)
      assert.ok(reqs.length >= 1 && reqs.length <= 4, `expected <=4 enlarged empty auto-fill fetches across 570 invisible events (got ${reqs.length})`)
      assert.ok(reqs.every(r => r?.maxMessages === 200), `empty auto-fill must pass maxMessages=200 (got ${JSON.stringify(reqs.map(r => r?.maxMessages))})`)
      const promptBubble = snap.bubbles.find(b => b.txt.includes('Run the batch paragraph'))
      assert.ok(promptBubble && promptBubble.bot > 0 && promptBubble.top < snap.clientHeight, `recovered user prompt must be visible in viewport (top=${promptBubble?.top}, bot=${promptBubble?.bot})`)
      assert.ok(snap.runningTop !== null && snap.runningTop > promptBubble.top, `running row must sit below recovered prompt (prompt=${promptBubble.top}, running=${snap.runningTop})`)
    })

    await t.test('non-empty underfilled DM above >500 invisible tool events escalates to 200/page, fills viewport, and scrolls smoothly on wheel up', async () => {
      const fullRecords = []
      let seq = 1
      let time = Date.now() - 7200_000
      const push = (type, data, dt = 4000) => fullRecords.push({ event: { seq: seq++, time: (time += dt), type, data } })
      for (let i = 1; i <= 4; i += 1) {
        push('turn/start', { turn: i })
        push('user/message', { turn: i, source: { kind: 'user' }, content: [{ type: 'text', text: `Earlier prompt #${i}: check backend module and align API fields.` }] })
        push('assistant/message', {
          turn: i,
          step: 1,
          message: { role: 'assistant', content: [{ type: 'text', text: `Earlier reply #${i}\n\n${'Verified module fields and updated endpoint contracts. '.repeat(6)}` }] },
        })
        push('turn/end', { turn: i, reason: { kind: 'completed' } })
      }
      push('turn/start', { turn: 5 })
      push('user/message', { turn: 5, source: { kind: 'user' }, content: [{ type: 'text', text: 'Update all import/export handlers and reconcile the UI pages.' }] })
      for (let j = 0; j < 420; j += 1) {
        const callId = `uf-tc-${j}`
        push('assistant/message', {
          turn: 5,
          step: j + 1,
          message: { role: 'assistant', content: [{ type: 'tool-call', id: callId, name: 'edit_file', arguments: { path: `src/Module${j}.java`, old_text: 'a', new_text: 'b' } }] },
        })
        push('tool/call', { turn: 5, step: j + 1, callId, name: 'edit_file', arguments: { path: `src/Module${j}.java`, old_text: 'a', new_text: 'b' } })
        push('tool/result', { turn: 5, step: j + 1, callId, message: { source: { callId }, content: [{ type: 'text', text: 'ok' }] } })
      }
      push('assistant/message', {
        turn: 5,
        step: 421,
        message: { role: 'assistant', content: [{ type: 'text', text: 'Starting the backend import/export updates before reconciling the UI pages.' }] },
      }, 35 * 60_000)
      push('assistant/message', {
        turn: 5,
        step: 422,
        message: { role: 'assistant', content: [{ type: 'tool-call', id: 'uf-live', name: 'write_file', arguments: { path: 'ImportExportHandler.java', content: 'class ImportExportHandler {}' } }] },
      })
      push('tool/call', { turn: 5, step: 422, callId: 'uf-live', name: 'write_file', arguments: { path: 'ImportExportHandler.java', content: 'class ImportExportHandler {}' } })
      const tailSnapshot = pageByMessageBudget(fullRecords, 40).records
      await page.goto('http://vscroll.local/')
      await page.evaluate(p => window.mountChat(p), {
        sessionId: 'bot-underfilled-nonempty',
        records: tailSnapshot,
        fullRecords,
        hasMore: true,
        running: true,
        runningLabel: 'Editing ImportExportHandler.java…',
      })
      await page.waitForFunction(() => {
        const s = window.inspect()
        return Boolean(s && s.bubbles.length > 0)
      }, { timeout: 10_000 })
      await waitStableLayout()
      // Give the auto-fill loop time to finish all chained fetches (either filled or hit MAX_AUTO_FILL_PAGES).
      await page.waitForFunction(() => !window.__sessionPagePending, { timeout: 10_000 })
      await page.waitForTimeout(400)
      await waitStableLayout()
      if (errors.length > 0) throw errors[0]

      const { snap, reqs } = await page.evaluate(() => ({ snap: window.inspect(), reqs: window.__sessionPageRequests }))
      const maxMsgs = reqs.map(r => r?.maxMessages ?? 40)
      assert.equal(maxMsgs[0], 40, `first non-empty underfilled page must keep default 40 (got ${JSON.stringify(maxMsgs)})`)
      assert.ok(maxMsgs.slice(1).includes(200), `stalled underfilled DM must escalate to maxMessages=200 (got ${JSON.stringify(maxMsgs)})`)
      assert.ok(snap.bubbles.some(b => b.txt.includes('Update all import/export') || b.txt.includes('Earlier reply')), `older history must load across >320 counted messages (bubbles=${JSON.stringify(snap.bubbles.map(b => b.txt))})`)
      const scrollablePx = snap.scrollHeight - snap.clientHeight
      assert.ok(scrollablePx > 0, `transcript must become scrollable after escalation (scrollHeight=${snap.scrollHeight}, clientHeight=${snap.clientHeight}, pages=${JSON.stringify(maxMsgs)})`)
      assert.equal(snap.earlierTopText.includes('Load earlier'), false, `must not stop stuck on Load earlier while underfilled (got "${snap.earlierTopText}")`)

      await page.mouse.move(500, 400)
      await page.mouse.wheel(0, -120)
      await page.waitForTimeout(200)
      const afterWheel = await page.evaluate(() => window.inspect())
      assert.ok(afterWheel.scrollTop < snap.scrollTop, `upward wheel must move scrollTop (before=${snap.scrollTop}, after=${afterWheel.scrollTop})`)
      assert.equal(afterWheel.following, 'false')
    })

    await t.test('completed classic turn with collapsed TurnProcessBar and text progress rows escalates from 40 to 200 and becomes scrollable', async () => {
      const fullRecords = []
      let seq = 1
      let time = Date.now() - 7200_000
      const push = (type, data, dt = 4000) => fullRecords.push({ event: { seq: seq++, time: (time += dt), type, data } })
      for (let i = 1; i <= 4; i += 1) {
        push('turn/start', { turn: i })
        push('user/message', { turn: i, source: { kind: 'user' }, content: [{ type: 'text', text: `Earlier classic prompt #${i}: check module contracts.` }] })
        push('assistant/message', {
          turn: i,
          step: 1,
          message: { role: 'assistant', content: [{ type: 'text', text: `Earlier classic reply #${i}\n\n${'Verified module fields and updated endpoint contracts. '.repeat(6)}` }] },
        })
        push('turn/end', { turn: i, reason: { kind: 'completed' } })
      }
      push('turn/start', { turn: 5 })
      push('user/message', { turn: 5, source: { kind: 'user' }, content: [{ type: 'text', text: 'Reconcile all classic handlers and verify output.' }] })
      for (let j = 0; j < 420; j += 1) {
        if (j > 0 && j % 10 === 0) {
          push('assistant/message', {
            turn: 5,
            step: j + 1,
            message: { role: 'assistant', content: [{ type: 'text', text: `Intermediate classic progress note #${j}` }] },
          })
        }
        const callId = `clf-tc-${j}`
        push('assistant/message', {
          turn: 5,
          step: j + 1,
          message: { role: 'assistant', content: [{ type: 'tool-call', id: callId, name: 'edit_file', arguments: { path: `src/Classic${j}.js`, old_text: 'a', new_text: 'b' } }] },
        })
        push('tool/call', { turn: 5, step: j + 1, callId, name: 'edit_file', arguments: { path: `src/Classic${j}.js`, old_text: 'a', new_text: 'b' } })
        push('tool/result', { turn: 5, step: j + 1, callId, message: { source: { callId }, content: [{ type: 'text', text: 'ok' }] } })
      }
      push('assistant/message', {
        turn: 5,
        step: 421,
        message: { role: 'assistant', content: [{ type: 'text', text: 'Finished reconciling all handlers.' }] },
      })
      push('turn/end', { turn: 5, reason: { kind: 'completed' } })
      const tailSnapshot = pageByMessageBudget(fullRecords, 40).records
      await page.goto('http://vscroll.local/')
      await page.evaluate(p => window.mountChat(p), {
        sessionId: 'classic-collapsed-underfilled',
        records: tailSnapshot,
        fullRecords,
        hasMore: true,
        running: false,
        classic: true,
      })
      await page.waitForFunction(() => {
        const s = window.inspect()
        return Boolean(s && document.querySelector('[data-turn-process="5"]'))
      }, { timeout: 10_000 })
      await waitStableLayout()
      await page.waitForFunction(() => !window.__sessionPagePending, { timeout: 10_000 })
      await page.waitForTimeout(400)
      await waitStableLayout()
      if (errors.length > 0) throw errors[0]

      const { snap, reqs, procState, flowText } = await page.evaluate(() => {
        const proc = document.querySelector('[data-turn-process="5"]')
        const btn = proc?.querySelector('.dsb-turn-proc-head')
        const flow = document.querySelector('[data-bt-flow]')
        return {
          snap: window.inspect(),
          reqs: window.__sessionPageRequests,
          flowText: flow?.textContent ?? '',
          procState: {
            exists: Boolean(proc),
            open: proc?.hasAttribute('data-open') ?? null,
            expanded: btn?.getAttribute('aria-expanded') ?? null,
          },
        }
      })
      const maxMsgs = reqs.map(r => r?.maxMessages ?? 40)
      assert.equal(procState.exists, true, 'completed turn 5 must render TurnProcessBar')
      assert.equal(procState.open, false, 'completed error-free TurnProcessBar must stay collapsed')
      assert.equal(procState.expanded, 'false', 'aria-expanded must be false')
      assert.equal(maxMsgs[0], 40, `first underfilled classic page must keep default 40 (got ${JSON.stringify(maxMsgs)})`)
      assert.ok(maxMsgs.slice(1).includes(200), `collapsed turn-process text progress rows must not block escalation to 200 (got ${JSON.stringify(maxMsgs)})`)
      assert.ok(flowText.includes('Reconcile all classic handlers') || flowText.includes('Earlier classic reply'), `older history must load across collapsed turn-process progress rows (flowTextLen=${flowText.length})`)
      const scrollablePx = snap.scrollHeight - snap.clientHeight
      assert.ok(scrollablePx > 0, `classic transcript must become scrollable after escalation (scrollHeight=${snap.scrollHeight}, clientHeight=${snap.clientHeight}, pages=${JSON.stringify(maxMsgs)})`)
      assert.equal(snap.earlierTopText.includes('Load earlier'), false, `must not stop stuck on Load earlier while underfilled (got "${snap.earlierTopText}")`)

      await page.mouse.move(500, 400)
      await page.mouse.wheel(0, -120)
      await page.waitForTimeout(200)
      const afterWheel = await page.evaluate(() => window.inspect())
      assert.ok(afterWheel.scrollTop < snap.scrollTop, `upward wheel must move scrollTop (before=${snap.scrollTop}, after=${afterWheel.scrollTop})`)
      assert.equal(afterWheel.following, 'false')
    })

    await t.test('group chat shows delayed Loading shimmer, recovers after empty-tail full refresh, and locks floating pill unclipped', async () => {
      const now = Date.now()
      const roomHistory = Array.from({ length: 18 }, (_, i) => ({
        id: `m-${i + 1}`,
        kind: i % 3 === 0 ? 'user' : 'bot',
        botId: i % 3 === 1 ? 'bot-a' : 'bot-b',
        name: i % 3 === 1 ? 'Builder' : 'Reviewer',
        color: i % 3 === 1 ? '#4d6bfe' : '#10b981',
        text: i % 3 === 0 ? `群聊需求 #${i + 1}` : `群成员回复 #${i + 1}：${'这是一段完整的群聊上下文讨论内容。'.repeat(4)}`,
        time: now - (20 - i) * 60_000,
      }))
      const recoveredHistory = Array.from({ length: 12 }, (_, i) => ({
        id: `rec-${i + 1}`,
        kind: i % 2 === 0 ? 'user' : 'bot',
        botId: 'bot-a',
        name: 'Builder',
        color: '#4d6bfe',
        text: i % 2 === 0 ? `恢复后用户消息 #${i + 1}` : `恢复后群聊回复 #${i + 1}：${'历史消息在空页刷新后应自动补拉回来。'.repeat(4)}`,
        time: now - (40 - i) * 60_000,
      }))

      await page.goto('http://vscroll.local/')
      await page.evaluate(p => window.mountRoom(p), {
        roomId: 'room-fullstack',
        roomName: '全栈开发群',
        gateRoomChat: true,
        transcriptPending: [{ id: 'p-1', text: '继续', time: now }],
        roomPages: [
          { items: roomHistory, cursor: null, tip: { sessionId: 'room-part-1', seq: 100 } },
          // Next full refresh returns empty intra-part scan checkpoint (`beforeSeq: 1200`),
          // simulating a 9-bot tool storm that fills the newest 8 host scan pages.
          { items: [], cursor: { part: 0, beforeSeq: 1200 }, tip: { sessionId: 'room-part-1', seq: 1500 } },
        ],
        roomEarlierByCursor: {
          '0:1200': { items: recoveredHistory, cursor: null },
        },
      })

      // Delayed Loading… shimmer must appear above pending `继续` while initial room-chat is in flight.
      await page.waitForFunction(() => {
        const s = window.inspect()
        return Boolean(s && s.earlierTopText.length > 0)
      }, { timeout: 5000 })
      const loadingSnap = await page.evaluate(() => window.inspect())
      assert.ok(loadingSnap.bubbles.some(b => b.txt.includes('继续')), 'optimistic pending 继续 bubble must remain visible during loading')

      // Release initial page -> history renders above `继续`.
      await page.evaluate(() => {
        window.__gateRoomChat = false
        window.__releaseRoomChat?.()
      })
      await page.waitForFunction(() => (window.inspect()?.bubbles.length ?? 0) >= 10, { timeout: 10_000 })
      await waitStableLayout()

      // Trigger a room event whose response falls back to a full scan returning an empty tail + resumable cursor,
      // and assert automatic backfill recovers history via windowEpoch reset.
      await page.evaluate(() => window.emitFeed('room', { roomId: 'room-fullstack' }))
      await page.waitForFunction(() => {
        const s = window.inspect()
        return Boolean(s && s.bubbles.some(b => b.txt.includes('恢复后群聊回复')))
      }, { timeout: 10_000 })
      await waitStableLayout()

      // Stress header/layout containment: focus composer, attempt scrollIntoView and outer scroll mutations.
      await page.evaluate(() => {
        const input = document.querySelector('.dsb-composer-root textarea')
        input?.focus()
        input?.scrollIntoView({ block: 'end' })
        window.scrollTo(0, 40)
        for (const sel of ['#root', '.dsb-frame', '.dsb-main', '.dsb-conversation-seat', '.dsb-chat']) {
          const el = document.querySelector(sel)
          if (el) el.scrollTop = 40
        }
      })
      await page.mouse.move(500, 400)
      await page.mouse.wheel(0, -120)
      await waitFrames(4)
      await page.mouse.wheel(0, 240)
      await waitStableLayout()
      if (errors.length > 0) throw errors[0]

      const finalSnap = await page.evaluate(() => window.inspect())
      assert.ok(finalSnap.bubbles.some(b => b.txt.includes('恢复后群聊回复')), 'room history must recover automatically after empty-tail full refresh')
      assert.ok(finalSnap.pillRect && finalSnap.pillRect.top >= 14 && finalSnap.pillRect.top <= 18, `floating pill must stay unclipped near top=16px (got ${JSON.stringify(finalSnap.pillRect)})`)
      assert.ok(finalSnap.pillRect.h >= 34, `floating pill height must remain intact (got ${finalSnap.pillRect.h})`)
      assert.ok(finalSnap.searchRect && finalSnap.searchRect.top >= 12, `group search button must stay unclipped inside header (got ${JSON.stringify(finalSnap.searchRect)})`)
      assert.ok(finalSnap.composerRect && finalSnap.composerRect.bottom === 800, `composer must remain pinned at viewport bottom (got ${JSON.stringify(finalSnap.composerRect)})`)
      assert.deepEqual(finalSnap.outerScrollTops, { window: 0, doc: 0, root: 0, frame: 0, main: 0, seat: 0, chat: 0 }, 'no outer ancestor container may scroll and clip the floating header')
      assert.ok(finalSnap.seatOverflowY === 'clip' || finalSnap.seatOverflowY === 'hidden', `conversation seat must clip overflow (got ${finalSnap.seatOverflowY})`)
      assert.equal(finalSnap.htmlOverscroll, 'none', 'root document must set overscroll-behavior:none')
      assert.equal(finalSnap.scrollerOverscroll, 'contain', '.dsb-scroll must contain overscroll chaining')
    })

    await t.test('widening viewport past 780px column cap keeps reading position and measured heights intact', async () => {
      await page.setViewportSize({ width: 1000, height: 800 })
      await mount({
        sessionId: 'bot-wide-resize',
        records: buildTurnRecords({ olderTurns: 30, toolCount: 0, includeFinal: true }),
      })
      const target = await page.evaluate(() => {
        const s = document.querySelector('.dsb-scroll')
        const flow = s.querySelector('[data-bt-flow]')
        s.scrollTop = Math.round(s.scrollHeight * 0.45)
        s.dispatchEvent(new Event('scroll'))
        return { flowWidth: flow.clientWidth }
      })
      await waitStableLayout()
      const before = await page.evaluate(() => {
        const s = document.querySelector('.dsb-scroll')
        const sr = s.getBoundingClientRect()
        const flow = s.querySelector('[data-bt-flow]')
        const midRow = [...flow.querySelectorAll('.dsb-vrow')].find((el) => {
          const r = el.getBoundingClientRect()
          return r.bottom > sr.top + 80 && r.top < sr.bottom - 80 && el.textContent.trim().length > 0
        })
        return {
          key: midRow?.getAttribute('data-bt-vrow') ?? null,
          relTop: midRow ? midRow.getBoundingClientRect().top - sr.top : null,
          flowWidth: flow.clientWidth,
          scrollTop: s.scrollTop,
        }
      })
      assert.ok(before.key && before.flowWidth === target.flowWidth, JSON.stringify(before))
      // Widen window from 1000 -> 1440 while .dsb-column stays capped at 780px.
      await page.setViewportSize({ width: 1440, height: 800 })
      await waitStableLayout()
      const after = await page.evaluate((key) => {
        const s = document.querySelector('.dsb-scroll')
        const sr = s.getBoundingClientRect()
        const flow = s.querySelector('[data-bt-flow]')
        const row = flow.querySelector(`[data-bt-vrow="${CSS.escape(key)}"]`)
        return {
          found: Boolean(row),
          relTop: row ? row.getBoundingClientRect().top - sr.top : null,
          flowWidth: flow.clientWidth,
          scrollTop: s.scrollTop,
        }
      }, before.key)
      assert.equal(after.flowWidth, before.flowWidth, `message column must stay capped at same width: ${JSON.stringify({ before, after })}`)
      assert.equal(after.found, true, `anchored row must stay mounted after widening viewport: ${JSON.stringify({ before, after })}`)
      assert.ok(Math.abs(after.relTop - before.relTop) <= 4 && Math.abs(after.scrollTop - before.scrollTop) <= 4,
        `reading position must stay steady when column width is unchanged: ${JSON.stringify({ before, after })}`)
      // Verify the Overlays chunk-load fallback renders fixed inside viewport rather than clipped below .dsb-frame.
      const overlayFallback = await page.evaluate(() => {
        const frame = document.querySelector('.dsb-frame')
        if (!frame) return null
        const el = document.createElement('div')
        el.className = 'dsb-card-error dsb-card-error-compact'
        el.setAttribute('data-boundary', 'overlays')
        el.setAttribute('role', 'alert')
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.textContent = 'Retry'
        el.appendChild(btn)
        frame.appendChild(el)
        const cs = getComputedStyle(el)
        const r = btn.getBoundingClientRect()
        const out = { position: cs.position, top: r.top, bottom: r.bottom, left: r.left, right: r.right, vw: window.innerWidth, vh: window.innerHeight }
        el.remove()
        return out
      })
      assert.ok(overlayFallback && overlayFallback.position === 'fixed', JSON.stringify(overlayFallback))
      assert.ok(overlayFallback.top >= 0 && overlayFallback.bottom <= overlayFallback.vh && overlayFallback.left >= 0 && overlayFallback.right <= overlayFallback.vw,
        `overlay recovery Retry button must sit inside viewport: ${JSON.stringify(overlayFallback)}`)
      await page.setViewportSize({ width: 1000, height: 800 })
    })

    await t.test('unfollowed mid-stream commit with paused rAF syncs viewportMetrics immediately instead of turning blank', async () => {
      const longRecords = buildTurnRecords({ olderTurns: 55, toolCount: 0, includeFinal: true })
      await mount({
        sessionId: 'bot-stale-viewport',
        records: longRecords,
      })
      // Break follow and settle near the top so scrollTopSynced=true and activeMetrics.scrollTop is small.
      await page.mouse.move(500, 400)
      await page.mouse.wheel(0, -120)
      await page.waitForFunction(() => window.inspect()?.following === 'false', null, { timeout: 5000 })
      await page.evaluate(() => {
        const s = document.querySelector('.dsb-scroll')
        s.scrollTop = 600
        s.dispatchEvent(new Event('scroll'))
      })
      await waitStableLayout()

      const settled = await page.evaluate(() => window.inspect())
      assert.equal(settled.following, 'false')
      assert.ok(settled.scrollHeight > settled.clientHeight + 4500, `expected tall transcript (sh=${settled.scrollHeight}, vh=${settled.clientHeight})`)

      // Pause requestAnimationFrame to emulate a background/occluded Electron window where SSE
      // event frames still flush synchronously while rAF callbacks wait.
      const jumpTarget = Math.min(settled.scrollHeight - settled.clientHeight - 400, settled.scrollTop + 4800)
      await page.evaluate((nextTop) => {
        window.__origRAF = window.requestAnimationFrame
        window.__origCAF = window.cancelAnimationFrame
        window.__queuedRAFs = []
        window.requestAnimationFrame = (cb) => {
          window.__queuedRAFs.push(cb)
          return window.__queuedRAFs.length
        }
        window.cancelAnimationFrame = () => {}
        const s = document.querySelector('.dsb-scroll')
        s.scrollTop = nextTop
        s.dispatchEvent(new Event('scroll'))
        const seq = (window.__lastSeq ?? 0) + 1
        window.__lastSeq = seq
        window.__pushFrame({
          type: 'event',
          event: {
            seq,
            time: Date.now(),
            type: 'turn/start',
            data: { turn: 999 },
          },
        })
      }, jumpTarget)
      await page.waitForTimeout(100)

      const midStream = await page.evaluate(() => {
        const s = window.inspect()
        const visible = s.bubbles.filter(b => b.bot > 0 && b.top < s.clientHeight)
        return {
          scrollTop: s.scrollTop,
          clientHeight: s.clientHeight,
          topSpacerH: s.topSpacerH,
          bottomSpacerH: s.bottomSpacerH,
          mounted: s.bubbles.length,
          visibleCount: visible.length,
          following: s.following,
        }
      })

      // Restore rAF cleanly before asserting so later subtests remain unaffected.
      await page.evaluate(() => {
        if (window.__origRAF) {
          window.requestAnimationFrame = window.__origRAF
          window.__origRAF = null
        }
        if (window.__origCAF) {
          window.cancelAnimationFrame = window.__origCAF
          window.__origCAF = null
        }
        window.__queuedRAFs = []
      })

      assert.ok(
        midStream.visibleCount >= 1,
        `unfollowed streaming commit must keep visible rows inside viewport even while rAF is paused (got ${JSON.stringify(midStream)})`,
      )
    })

    await t.test('returning from hidden document resyncs stale unfollowed scrollTop even while rAF is paused', async () => {
      const longRecords = buildTurnRecords({ olderTurns: 55, toolCount: 0, includeFinal: true })
      await mount({
        sessionId: 'bot-visibility-resync',
        records: longRecords,
      })
      await page.mouse.move(500, 400)
      await page.mouse.wheel(0, -120)
      await page.waitForFunction(() => window.inspect()?.following === 'false', null, { timeout: 5000 })
      await page.evaluate(() => {
        const s = document.querySelector('.dsb-scroll')
        s.scrollTop = 400
        s.dispatchEvent(new Event('scroll'))
      })
      await waitStableLayout()

      const settled = await page.evaluate(() => window.inspect())
      const jumpTarget = Math.min(settled.scrollHeight - settled.clientHeight - 400, settled.scrollTop + 4800)
      await page.evaluate((nextTop) => {
        window.__origRAF = window.requestAnimationFrame
        window.__origCAF = window.cancelAnimationFrame
        window.__queuedRAFs = []
        window.requestAnimationFrame = (cb) => {
          window.__queuedRAFs.push(cb)
          return window.__queuedRAFs.length
        }
        window.cancelAnimationFrame = () => {}
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
        const s = document.querySelector('.dsb-scroll')
        s.scrollTop = nextTop
        s.dispatchEvent(new Event('scroll'))
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
        document.dispatchEvent(new Event('visibilitychange'))
      }, jumpTarget)
      await page.waitForTimeout(100)

      const afterVis = await page.evaluate(() => {
        const s = window.inspect()
        const visible = s.bubbles.filter(b => b.bot > 0 && b.top < s.clientHeight)
        delete document.hidden
        delete document.visibilityState
        if (window.__origRAF) {
          window.requestAnimationFrame = window.__origRAF
          window.__origRAF = null
        }
        if (window.__origCAF) {
          window.cancelAnimationFrame = window.__origCAF
          window.__origCAF = null
        }
        window.__queuedRAFs = []
        return {
          scrollTop: s.scrollTop,
          clientHeight: s.clientHeight,
          topSpacerH: s.topSpacerH,
          bottomSpacerH: s.bottomSpacerH,
          visibleCount: visible.length,
        }
      })
      assert.ok(
        afterVis.visibleCount >= 1,
        `visibilitychange back to visible must resync stale unfollowed viewport even while rAF is paused (got ${JSON.stringify(afterVis)})`,
      )
    })

    await t.test('switching into a long unfollowed chat near the bottom keeps rows and newly sent messages visible', async () => {
      const longChatB = buildTurnRecords({ olderTurns: 50, toolCount: 20, includeFinal: true })
      await mount({
        sessionId: 'bot-switch-b',
        records: longChatB,
      })
      await page.mouse.move(500, 400)
      await page.mouse.wheel(0, -120)
      await page.waitForFunction(() => window.inspect()?.following === 'false', null, { timeout: 5000 })
      await page.evaluate(() => {
        const s = document.querySelector('.dsb-scroll')
        s.scrollTop = Math.max(0, s.scrollHeight - s.clientHeight - 120)
        s.dispatchEvent(new Event('scroll'))
      })
      await waitStableLayout()

      // Switch to a second chat, then switch back into bot-switch-b so cached scrollTop near bottom restores.
      await page.evaluate(p => window.mountChat(p), {
        sessionId: 'bot-switch-a',
        records: buildTurnRecords({ olderTurns: 5, toolCount: 0, includeFinal: true }),
      })
      await page.waitForTimeout(80)
      await page.evaluate(p => window.mountChat(p), {
        sessionId: 'bot-switch-b',
        records: longChatB,
      })
      await page.waitForFunction(() => {
        const s = window.inspect()
        return Boolean(s && s.virtual && s.following === 'false')
      }, null, { timeout: 10_000 })
      await waitStableLayout()

      // Simulate sending a new user message / starting a turn while still unfollowed near bottom.
      await page.evaluate(() => {
        const seq = (window.__lastSeq ?? 0) + 1
        window.__lastSeq = seq
        window.__pushFrame({
          type: 'event',
          event: {
            seq,
            time: Date.now(),
            type: 'user/message',
            data: { turn: 1001, source: { kind: 'user' }, content: [{ type: 'text', text: 'Follow-up after switch' }] },
          },
        })
      })
      await waitStableLayout()
      const afterSwitch = await page.evaluate(() => {
        const s = window.inspect()
        const visible = s.bubbles.filter(b => b.bot > 0 && b.top < s.clientHeight)
        return {
          following: s.following,
          scrollTop: s.scrollTop,
          scrollHeight: s.scrollHeight,
          clientHeight: s.clientHeight,
          topSpacerH: s.topSpacerH,
          bottomSpacerH: s.bottomSpacerH,
          visibleCount: visible.length,
        }
      })
      assert.ok(
        afterSwitch.visibleCount >= 1,
        `switching back near bottom and sending a message must render visible rows (got ${JSON.stringify(afterSwitch)})`,
      )
    })

    await t.test('PR #4710 R5: downward large jump across bottomSpacer refreshes negative-offset anchor and preserves position across seat switch', async () => {
      const longChat = buildTurnRecords({ olderTurns: 60, toolCount: 20, includeFinal: true })
      await mount({
        sessionId: 'bot-r5-down',
        records: longChat,
      })
      // Unfollow and scroll to top so rows 0..~20 are mounted above a tall bottomSpacer.
      await page.mouse.move(500, 400)
      await page.mouse.wheel(0, -120)
      await page.waitForFunction(() => window.inspect()?.following === 'false', null, { timeout: 5000 })
      await page.evaluate(() => {
        const s = document.querySelector('.dsb-scroll')
        s.scrollTop = 0
        s.dispatchEvent(new Event('scroll'))
      })
      await waitStableLayout()

      // Jump downward across bottomSpacer in one step with synchronous scroll before rAF hydrates.
      const targetTop = await page.evaluate(() => {
        const s = document.querySelector('.dsb-scroll')
        const target = Math.min(5000, Math.floor((s.scrollHeight - s.clientHeight) * 0.65))
        s.scrollTop = target
        s.dispatchEvent(new Event('scroll'))
        return target
      })
      await waitStableLayout()

      // Switch away to a short chat, then back to bot-r5-down -> must restore near targetTop (not jump back near top!).
      await page.evaluate(p => window.mountChat(p), {
        sessionId: 'bot-r5-other',
        records: buildTurnRecords({ olderTurns: 4, toolCount: 0, includeFinal: true }),
      })
      await page.waitForTimeout(80)
      await page.evaluate(p => window.mountChat(p), {
        sessionId: 'bot-r5-down',
        records: longChat,
      })
      await page.waitForFunction(() => {
        const s = window.inspect()
        return Boolean(s && s.virtual && s.following === 'false')
      }, null, { timeout: 10_000 })
      await waitStableLayout()
      const restored = await page.evaluate(() => {
        const s = window.inspect()
        const visible = s.bubbles.filter(b => b.bot > 0 && b.top < s.clientHeight)
        return { scrollTop: s.scrollTop, visibleCount: visible.length }
      })
      assert.ok(restored.visibleCount >= 1, `restored viewport must have visible rows (got ${JSON.stringify(restored)})`)
      assert.ok(
        Math.abs(restored.scrollTop - targetTop) <= 400,
        `downward large jump across bottomSpacer must refresh cached anchor and restore near ${targetTop} (got ${restored.scrollTop})`,
      )
    })

    assert.equal(errors.length, 0, `unexpected page errors: ${errors.map(e => e.message).join('; ')}`)
    await page.close()
  } finally {
    await browser.close()
    if (scratch) rmSync(scratch, { recursive: true, force: true })
  }
})
