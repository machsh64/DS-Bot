import assert from 'node:assert/strict'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { build } from 'vite'
import config from '../vite.config.js'
import { launchTestBrowser, NO_TEST_BROWSER } from './helpers/test-browser.mjs'

// Use the desktop renderer, including its CSS, virtual window, session log and scroll cache.
// Only the host is simulated. Hold the next snapshot to distinguish a cached mount from
// a new load, without racing a timer against React's layout effects.
const entry = `
  import { createElement as h } from 'react'
  import { createRoot } from 'react-dom/client'
  import { Transcript, getCachedScrollPosition } from './chat-transcript.js'
  import './composer.css'
  import './app.css'
  import './sidebar-slots.css'
  import './composer-classic.css'
  import './message-parity.css'
  import 'virtual:ds-bot-eager.css'

  const root = createRoot(document.getElementById('root'))
  const scrollerRef = { current: null }
  const makeFeed = () => {
    const listeners = new Set()
    return {
      on: fn => { listeners.add(fn); return () => listeners.delete(fn) },
      emit: (event, data) => { for (const fn of [...listeners]) fn(event, data) },
    }
  }
  window.emitFeed = (event, data) => feed.emit(event, data)
  let feed = makeFeed()
  let jump = null
  let roster
  let hidden = false
  let currentProps = null
  let paged = null
  let holdPages = false
  let holdEarlier = false
  const heldPages = []
  const heldEarlier = []
  const jsonReply = value => new Response(JSON.stringify({ ok: true, value }), { headers: { 'Content-Type': 'application/json' } })
  // Mirrors chat-transcript.js MAX_RESTORE_PAGES; local so the test also compiles on the
  // pre-fix baseline and fails for behavior rather than a missing export.
  window.MAX_RESTORE_PAGES = 20
  window.pageCalls = []
  window.earlierCalls = []
  window.setHoldPages = value => {
    holdPages = Boolean(value)
    if (!holdPages) for (const release of heldPages.splice(0)) release()
  }
  window.heldPageCount = () => heldPages.length
  window.setHoldEarlier = value => {
    holdEarlier = Boolean(value)
    if (!holdEarlier) for (const release of heldEarlier.splice(0)) release()
  }
  window.heldEarlierCount = () => heldEarlier.length
  const hooks = {
    useRoster: pick => pick(roster),
    useUi: pick => pick({ messageJump: jump }),
    useSessionStatus: pick => pick(new Map()),
  }
  window.cached = getCachedScrollPosition
  window.fetch = async (url, init) => {
    const parsed = new URL(url, location.href)
    if (parsed.pathname.endsWith('/api/bot')) {
      const req = JSON.parse(init?.body ?? '{}')
      if (req.endpoint === 'session-page') {
        window.pageCalls.push(req.payload ?? {})
        const source = paged
        if (!source) return jsonReply({ records: [], hasMore: false })
        const beforeSeq = req.payload?.beforeSeq
        const limit = Math.max(1, Math.min(req.payload?.maxMessages ?? source.pageSize, source.pageSize))
        let stop = source.records.length
        if (Number.isInteger(beforeSeq)) {
          const found = source.records.findIndex(record => record.event.seq >= beforeSeq)
          if (found >= 0) stop = found
        }
        const start = Math.max(0, stop - limit)
        const payload = { records: source.records.slice(start, stop), hasMore: start > 0 }
        const respond = () => jsonReply(payload)
        if (holdPages) {
          return new Promise(resolve => {
            heldPages.push(() => resolve(respond()))
            window.onPageHeld?.()
            window.onPageHeld = null
          })
        }
        return respond()
      }
      if (req.endpoint === 'room-chat') {
        return new Promise(resolve => {
          window.roomRequest = req.payload ?? {}
          window.deliverRoom = (items, extra = {}) => {
            window.deliverRoom = null
            resolve(jsonReply({ items, tip: { sessionId: req.payload?.roomId }, ...extra }))
          }
        })
      }
      return jsonReply({ items: [] })
    }
    const id = parsed.searchParams.get('id')
    return new Response(new ReadableStream({
      start(controller) {
        window.deliver = (records, extra = {}) => {
          const frame = { type: 'snapshot', header: { id }, records, cursor: records.length, hasMore: false, ...extra }
          controller.enqueue(new TextEncoder().encode('event: frame\\ndata: ' + JSON.stringify(frame) + '\\n\\n'))
          window.deliver = null
        }
      },
    }), { headers: { 'Content-Type': 'text/event-stream' } })
  }

  const renderCurrent = () => {
    if (!currentProps) return
    const style = hidden ? { display: 'none' } : undefined
    root.render(h('main', { className: 'dsb-main' },
      h('div', { className: 'dsb-conversation-seat', style },
        h('div', { className: 'dsb-chat' }, h(Transcript, {
          key: currentProps.remountKey ?? 'transcript',
          ...currentProps,
          scrollerRef,
          hooks,
          feed,
          pending: [],
          transcriptPending: [],
        })))))
  }
  window.setHidden = value => {
    hidden = Boolean(value)
    const seat = document.querySelector('.dsb-conversation-seat')
    if (seat) seat.style.display = hidden ? 'none' : ''
  }
  window.deliverPaged = (records, options = {}) => {
    const pageSize = Math.max(1, options.pageSize ?? 40)
    const tail = Math.max(1, Math.min(options.tail ?? pageSize, records.length))
    paged = { records, pageSize }
    window.pageCalls = []
    const tailRecords = records.slice(-tail)
    const lastSeq = tailRecords.at(-1)?.event?.seq ?? tailRecords.length
    window.deliver(tailRecords, { cursor: lastSeq, hasMore: records.length > tail, ...(options.extra ?? {}) })
  }
  window.openChat = (id, cold, opts = {}) => {
    if (cold) feed = makeFeed()
    if (typeof opts.hidden === 'boolean') hidden = opts.hidden
    window.deliver = null
    window.deliverRoom = null
    paged = null
    const isRoom = opts.isRoom === true
    const isClassic = opts.isClassic === true
    const parts = Array.isArray(opts.parts) ? opts.parts : []
    const bot = isRoom ? null : { id, sessionId: id, name: 'Bot', parts }
    const room = isRoom ? { id, sessionId: id, name: 'Room', members: ['b1'], parts: [] } : null
    roster = {
      bots: bot ? [bot] : [{ id: 'b1', sessionId: 'b1', name: 'Bot', parts: [] }],
      byId: bot ? { [id]: bot } : { b1: { id: 'b1', sessionId: 'b1', name: 'Bot', parts: [] } },
      rooms: room ? [room] : [],
      roomsById: room ? { [id]: room } : {},
      prefs: { thinking: opts.thinking === true },
      exchangeTurns: {},
    }
    const actions = {
      finishMessageJump() { jump = null; renderCurrent() },
      ...(parts.length > 0 && opts.earlier ? {
        earlier(sessionId, cursor) {
          window.earlierCalls.push({ sessionId, cursor })
          const fn = typeof window.__earlierLoader === 'function' ? window.__earlierLoader : null
          const payload = fn ? fn(sessionId, cursor) : (typeof opts.earlier === 'function' ? opts.earlier(sessionId, cursor) : opts.earlier)
          if (!holdEarlier) return Promise.resolve(payload)
          return new Promise(resolve => { heldEarlier.push(() => resolve(payload)) })
        },
      } : {}),
    }
    currentProps = {
      key: id,
      sessionId: id,
      viewedSessionId: id,
      activeSessionId: id,
      bot,
      room,
      isRoom,
      isClassic,
      remountKey: opts.remount ? id : 'transcript',
      actions,
    }
    window.jumpTo = messageId => { jump = { sessionId: id, messageId, role: 'prompt' }; renderCurrent() }
    window.setThinking = value => { roster = { ...roster, prefs: { ...roster.prefs, thinking: Boolean(value) } }; renderCurrent() }
    renderCurrent()
  }
`

// Serve Vite's in-memory output via Playwright, without a dev server or app/dist.
let browser
const files = new Map()
before(async () => {
  browser = await launchTestBrowser()
  if (!browser) return
  const input = join(config.root, 'src', 'scroll-fixture.js').replaceAll('\\', '/')
  const bundle = await build({
    ...config,
    configFile: false,
    logLevel: 'error',
    plugins: [{
      name: 'scroll-fixture',
      resolveId: id => id === input ? input : null,
      load: id => id === input ? entry : null,
    }, ...config.plugins],
    build: {
      write: false, minify: false, cssCodeSplit: false,
      rolldownOptions: { input, output: { entryFileNames: 'entry.js', assetFileNames: 'assets/[name][extname]' } },
    },
  })
  for (const file of bundle.output) files.set('/' + file.fileName, file.code ?? file.source)
  assert.ok(files.has('/assets/style.css'))
})
after(() => browser?.close())

async function fixture(t) {
  if (!browser) {
    t.skip(NO_TEST_BROWSER)
    return null
  }
  const page = await browser.newPage({ viewport: { width: 900, height: 600 } })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  t.after(async () => {
    await page.close()
    assert.deepEqual(errors, [])
  })
  page.__chunkGate = { match: null, mode: 'allow', held: [], requests: 0, fulfilled: 0 }
  await page.route('**/*', route => {
    const { origin, pathname } = new URL(route.request().url())
    if (origin !== 'http://transcript.test') return route.abort()
    if (pathname === '/') return route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><link rel="stylesheet" href="/assets/style.css"><div id="root"></div><script type="module" src="/entry.js"></script>',
    })
    const gate = page.__chunkGate
    if (gate?.match?.test(pathname)) {
      gate.requests += 1
      if (gate.mode === 'abort') return route.abort()
      if (gate.mode === 'hold') { gate.held.push(route); return }
      gate.fulfilled += 1
    }
    const body = files.get(pathname)
    if (!body) return route.abort()
    return route.fulfill({ body, contentType: pathname.endsWith('.css') ? 'text/css' : 'text/javascript' })
  })
  await page.goto('http://transcript.test/')
  return page
}

function historyOf(count, kind, kindForTurn = null) {
  const records = []
  const push = (type, data) => {
    const seq = records.length + 1
    records.push({ type: 'event', event: { type, data, seq, time: 1700000000000 + seq * 1000 } })
  }
  for (let turn = 1; turn <= count; turn++) {
    const prompt = 'Sample prompt ' + turn + '.'
    push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] })
    const turnKind = typeof kindForTurn === 'function' ? kindForTurn(turn) : kind
    if (!turnKind) continue
    push('turn/start', { turn })
    const text = turnKind === 'tall-code'
      ? '**Answer ' + turn + '**\n\n'
        + Array.from({ length: 18 }, (_, p) => `Paragraph ${p + 1}: ` + 'Detailed explanation with inline `code` and **bold text** spanning multiple wrapped lines. '.repeat(3)).join('\n\n')
        + '\n\n```text\n' + 'const sampleLineWithLongContent = 1234567890;\n'.repeat(24) + '```'
      : turnKind === 'code'
        ? '**Answer ' + turn + '**\n\n' + 'A long Markdown paragraph with inline `code` and **emphasis**. '.repeat(5)
          + '\n\n```text\n' + 'const sample = 123;\n'.repeat(18 + (turn - 1) % 8) + '```'
        : 'Reply number ' + turn
    push('assistant/message', { turn, step: 1, message: { content: [{ type: 'text', text }] } })
    push('turn/end', { turn, reason: { kind: 'done' } })
  }
  return records
}

const chat = historyOf(20, 'text') // 20 prompts, 20 replies and 20 turn tails
const code = historyOf(20, 'code')
const prompts = historyOf(120)

async function openChat(page, id, cold = false, opts = {}) {
  await page.evaluate(([key, fresh, options]) => window.openChat(key, fresh, options), [id, cold, opts])
  if (opts.isRoom) {
    await page.waitForFunction(() => typeof window.deliverRoom === 'function')
  } else {
    await page.waitForFunction(() => typeof window.deliver === 'function')
  }
}

async function deliver(page, records, extra = {}) {
  await page.evaluate(([data, opts]) => window.deliver(data, opts), [records, extra])
  await page.waitForSelector('.dsb-flow[aria-busy="false"] .bt-umsg, .dsb-flow[aria-busy="false"] .dsb-dsh-user')
}

// Allow scroll events and ResizeObservers to settle across successive animation frames.
async function position(page, messageId) {
  return page.evaluate(async id => {
    const node = document.querySelector('.dsb-scroll')
    let prev = ''
    let stable = 0
    for (let i = 0; i < 120; i++) {
      await new Promise(resolve => requestAnimationFrame(resolve))
      const row = id ? node.querySelector('[data-bt-message-id="' + id + '"]') : null
      const state = {
        top: node.scrollTop, end: node.scrollHeight - node.clientHeight,
        following: node.dataset.btFollowingTail === 'true',
        y: row?.getBoundingClientRect().top ?? null,
      }
      const key = JSON.stringify(state)
      stable = key === prev ? stable + 1 : 0
      if (stable >= 6) return state
      prev = key
    }
    throw new Error('Transcript did not settle')
  }, messageId)
}

async function visibleRowId(page) {
  return page.evaluate(() => {
    const node = document.querySelector('.dsb-scroll')
    const box = node.getBoundingClientRect()
    const rows = [...node.querySelectorAll('[data-bt-message-id]')].filter((el) => {
      const rect = el.getBoundingClientRect()
      return rect.height > 0 && rect.bottom > box.top + 60 && rect.top < box.bottom - 60
    })
    return rows[0]?.dataset.btMessageId ?? null
  })
}

async function leaveChat(page, records, top, messageId, id = 'A', { sweep = false, extra = {} } = {}) {
  await openChat(page, id)
  await deliver(page, records, extra)
  await page.waitForSelector('[data-bt-virtual]')
  let initial = await position(page)
  if (sweep) {
    // Walk through the transcript like a real reader so real row heights above the target are measured.
    const steps = 10
    for (let s = 0; s <= steps; s += 1) {
      const y = Math.round((initial.end * s) / steps)
      await page.locator('.dsb-scroll').evaluate((node, pos) => { node.scrollTop = pos }, y)
      initial = await position(page)
    }
  }
  const targetTop = typeof top === 'function' ? Math.round(top(initial.end)) : top
  if (targetTop !== undefined) await page.locator('.dsb-scroll').evaluate((node, y) => { node.scrollTop = y }, targetTop)
  let before = await position(page, messageId)
  // Font metrics vary across systems. Keep the same message identity on both sides.
  if (messageId && (before.y === null || before.y < 0 || before.y >= 600)) {
    messageId = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('[data-bt-message-id]')]
      return rows.find(el => {
        const rect = el.getBoundingClientRect()
        return rect.bottom > 0 && rect.top < 600
      })?.dataset.btMessageId
    })
    assert.ok(messageId)
    before = await position(page, messageId)
  }
  await openChat(page, 'B')
  await deliver(page, historyOf(4))
  const cached = await page.evaluate(key => window.cached(key), id)
  assert.equal(cached.atBottom, targetTop === undefined)
  if (targetTop !== undefined) {
    // Unmeasured rows above targetTop may shift both scrollHeight (`end`) and scrollTop by the
    // same anchor-compensated delta, while changes below targetTop only change `end`.
    const measuredDelta = before.end - initial.end
    const lo = Math.min(targetTop, targetTop + measuredDelta) - 8
    const hi = Math.max(targetTop, targetTop + measuredDelta) + 8
    assert.ok(
      Math.abs(cached.scrollTop - before.top) <= 2
        && cached.scrollTop >= lo && cached.scrollTop <= hi,
      `cached scrollTop ${cached.scrollTop} vs before.top ${before.top} / targetTop ${targetTop} (measuredDelta ${measuredDelta})`,
    )
  }
  return { ...before, messageId, targetTop }
}

for (const [label, records, top, id] of [
  ['60 projected rows', chat, 1100, 'event:33'],
  ['long code blocks', code, 5800, 'event:57'],
  ['120 prompts', prompts, 3000, 'event:45'],
]) {
  test('return to a cached chat restores the reader across ' + label, async t => {
    const page = await fixture(t)
    if (!page) return
    const saved = await leaveChat(page, records, top, id)
    assert.ok(saved.y !== null && !saved.following)
    await openChat(page, 'A')
    await page.waitForSelector('[data-bt-virtual]')
    const check = async () => {
      const restored = await position(page, saved.messageId)
      assert.ok(!restored.following && Math.abs(restored.top - saved.top) <= 2
        && restored.y !== null && Math.abs(restored.y - saved.y) <= 2,
        `saved top ${saved.top} (target ${top}), message y ${saved.y}, restored ${JSON.stringify(restored)}`)
    }
    await check()
    await deliver(page, records)
    await check()
  })
}

for (const [label, records] of [['60 projected rows', chat], ['120 prompts', prompts]]) {
  test('first virtual window preserves the tail and scroll range for ' + label, async t => {
    const page = await fixture(t)
    if (!page) return
    await openChat(page, 'A')
    await page.evaluate(() => {
      const node = document.querySelector('.dsb-scroll')
      let initial
      const heights = []
      const observer = new MutationObserver(() => {
        const rows = [...node.querySelectorAll('.bt-umsg')]
        if (!rows.length) return
        initial ??= rows
        if (heights.at(-1) !== node.scrollHeight) heights.push(node.scrollHeight)
      })
      window.firstWindow = () => {
        observer.disconnect()
        const replaced = initial.filter(row => !row.isConnected || !row.closest('.dsb-vrow'))
        return { mounted: initial.length, replaced: replaced.length, heights }
      }
      observer.observe(node, { childList: true, subtree: true })
    })
    await deliver(page, records)
    await page.waitForSelector('[data-bt-virtual]')
    await position(page)
    const result = await page.evaluate(() => window.firstWindow())
    assert.ok(result.mounted > 0)
    // Some height correction is expected. A jump larger than a viewport is not.
    assert.ok(result.replaced === 0 && Math.max(...result.heights) - Math.min(...result.heights) <= 600, JSON.stringify(result))
  })
}

test('Windows keeps mounted offscreen transcript text laid out for accessibility (#4644)', async t => {
  const page = await fixture(t)
  if (!page) return
  const styles = await page.evaluate(() => {
    // Exercise both desktop rows and the shared DM/room bubble rules with the production cascade.
    const classes = ['bt-ubody', 'dsb-dsh-user-bubble', 'bt-ububble', 'bt-bubble', 'dsb-dsh-asst-body', 'dsb-tool', 'dsb-deliverables']
    const history = document.createElement('div')
    history.className = 'dsb-scroll'
    history.style.position = 'absolute'
    history.style.top = '10000px'
    document.body.append(history)
    const rows = classes.map(name => {
      const row = document.createElement('div')
      row.className = name
      row.textContent = 'Earlier message'
      history.append(row)
      return row
    })
    const read = () => rows.map(row => getComputedStyle(row).contentVisibility)
    const normal = read()
    document.documentElement.dataset.dsbWindows = ''
    const windows = read()
    return classes.map((name, i) => ({ name, normal: normal[i], windows: windows[i] }))
  })
  for (const { name, normal, windows } of styles) {
    assert.equal(normal, 'auto', name)
    assert.equal(windows, 'visible', name)
  }
})

test('a new chat and a cached chat left at the end both follow the tail', async t => {
  const page = await fixture(t)
  if (!page) return
  const first = await leaveChat(page, chat)
  assert.ok(first.following && first.end > 0 && first.end - first.top <= 1)
  await openChat(page, 'A')
  await deliver(page, chat)
  const back = await position(page)
  assert.ok(back.following && back.end > 0 && back.end - back.top <= 1)
})

test('a wheel gesture on the returning cached view wins over the incoming snapshot', async t => {
  const page = await fixture(t)
  if (!page) return
  await leaveChat(page, prompts, 3000)
  await openChat(page, 'A')
  const scroller = page.locator('.dsb-scroll')
  await page.waitForFunction(() => document.querySelector('.dsb-scroll').scrollTop > 120)
  const from = await scroller.evaluate(node => node.scrollTop)
  await page.mouse.move(350, 320)
  await page.mouse.wheel(0, -120)
  await page.waitForFunction(start => document.querySelector('.dsb-scroll').scrollTop < start, from)
  const reader = await position(page)
  assert.ok(!reader.following && reader.top < from)
  await deliver(page, historyOf(121))
  const afterLoad = await position(page)
  assert.ok(!afterLoad.following && Math.abs(afterLoad.top - reader.top) <= 2, JSON.stringify({ reader, afterLoad }))
})

// A fresh feed drops the log cache while retaining the session's scroll entry.
// This keeps restoration pending until the first snapshot arrives.
async function pending(t) {
  const page = await fixture(t)
  if (!page) return null
  await leaveChat(page, prompts, 3000)
  await openChat(page, 'A', true)
  await page.waitForSelector('[data-bt-to-bottom]')
  assert.equal(await page.locator('.bt-umsg').count(), 0)
  return page
}

test('scrolling up while the log is loading cancels the pending restore even before overflow', async t => {
  const page = await pending(t)
  if (!page) return
  await page.evaluate(() => {
    const node = document.querySelector('.dsb-scroll')
    window.wheelSeen = new Promise(resolve => node.addEventListener('wheel', () => resolve(true), { once: true }))
  })
  await page.mouse.move(350, 320)
  await page.mouse.wheel(0, -120)
  await page.evaluate(() => window.wheelSeen)
  const reader = await position(page)
  assert.equal(reader.end, 0)
  await deliver(page, prompts)
  const afterLoad = await position(page)
  assert.ok(!afterLoad.following && afterLoad.top === reader.top,
    `user scrolled up before the snapshot, but the restored offset moved from ${reader.top} to ${afterLoad.top}`)
})

test('back to bottom cancels a pending restore before the log arrives', async t => {
  const page = await pending(t)
  if (!page) return
  await page.locator('[data-bt-to-bottom]').click()
  await deliver(page, prompts)
  const end = await position(page)
  assert.ok(end.following && end.end > 3000 && end.end - end.top <= 1)
})

for (const count of [24, 40]) {
  test('a shorter log clamps an unreachable offset after mounting ' + count + ' rows', async t => {
    const page = await pending(t)
    if (!page) return
    await deliver(page, historyOf(count))
    await page.waitForFunction(n => document.querySelectorAll('.bt-umsg').length === n, count)
    const state = await position(page)
    assert.ok(state.end > 0 && state.end < 3000 && state.end - state.top <= 1, JSON.stringify(state))
    await page.mouse.move(350, 320)
    await page.mouse.wheel(0, -180)
    await page.waitForSelector('[data-bt-to-bottom]')
    const reader = await position(page)
    assert.ok(reader.top < state.top)
    await openChat(page, 'B')
    assert.equal(await page.evaluate(() => window.cached('A').scrollTop), reader.top)
  })
}

test('a message jump takes precedence over an outstanding restore', async t => {
  const page = await pending(t)
  if (!page) return
  await page.evaluate(() => window.jumpTo('event:22'))
  await deliver(page, prompts)
  const row = page.locator('[data-bt-message-id="event:22"].bt-message-jump')
  await row.waitFor()
  const state = await position(page)
  const center = await row.evaluate(el => {
    const rect = el.getBoundingClientRect()
    return rect.top + rect.height / 2
  })
  // `.dsb-scroll:not([data-empty-hero])` sets `scroll-padding-top: 80px` under the floating header pill,
  // so `scrollIntoView({ block: 'center' })` centers inside [80, 600] -> 340.
  assert.ok(!state.following && Math.abs(center - 340) <= 2, JSON.stringify({ center, state }))
  await openChat(page, 'B')
  assert.equal(await page.evaluate(() => window.cached('A').scrollTop), state.top)
})

test('PR #3859 R1: long code session exceeding 250 events restores exact scrollTop and message anchor', async t => {
  const page = await fixture(t)
  if (!page) return
  const longCode = historyOf(70, 'tall-code') // 280 raw events > 250, rows far exceed 584px estimation cap
  assert.ok(longCode.length > 250)
  const saved = await leaveChat(page, longCode, end => end * 0.85, 'event:221', 'A', { sweep: true })
  assert.ok(saved.y !== null && !saved.following)
  await openChat(page, 'A')
  await deliver(page, longCode)
  await page.waitForSelector('[data-bt-virtual]')
  const restored = await position(page, saved.messageId)
  assert.ok(!restored.following && Math.abs(restored.top - saved.top) <= 2
    && restored.y !== null && Math.abs(restored.y - saved.y) <= 2,
    `expected long code restore top ${saved.top} y ${saved.y}, got ${JSON.stringify(restored)}`)
})

test('PR #3859 R1: leaving during active streaming (log.writing) and returning with incremental new events restores exact anchor', async t => {
  const page = await fixture(t)
  if (!page) return
  const baseCode = historyOf(30, 'tall-code')
  const seqStart = baseCode.length + 1
  const streamingRecords = [
    ...baseCode,
    { type: 'event', event: { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Streaming prompt' }] }, seq: seqStart, time: 1700000000000 + seqStart * 1000 } },
    { type: 'event', event: { type: 'turn/start', data: { turn: 31 }, seq: seqStart + 1, time: 1700000000000 + (seqStart + 1) * 1000 } },
  ]
  const activeStream = {
    assistantStream: {
      revision: 1,
      activeAttempt: {
        attemptId: 'att-3859-1',
        turn: 31,
        step: 1,
        nextIndex: 0,
        stream: [],
      },
    },
  }
  const saved = await leaveChat(page, streamingRecords, end => end * 0.85, 'event:97', 'A', { sweep: true, extra: activeStream })
  assert.ok(saved.y !== null && !saved.following)

  // Return with a brand-new log reference containing an additional completed turn.
  const grownCode = historyOf(31, 'tall-code')
  await openChat(page, 'A')
  await deliver(page, grownCode)
  await page.waitForSelector('[data-bt-virtual]')
  const restored = await position(page, saved.messageId)
  assert.ok(!restored.following && Math.abs(restored.top - saved.top) <= 2
    && restored.y !== null && Math.abs(restored.y - saved.y) <= 2,
    `expected streaming+incremental restore top ${saved.top} y ${saved.y}, got ${JSON.stringify(restored)}`)
})

test('PR #3859 R1: cold load (cold=true) of long code session reuses per-session row height LRU without clamp drift', async t => {
  const page = await fixture(t)
  if (!page) return
  const longCode = historyOf(30, 'tall-code')
  const saved = await leaveChat(page, longCode, end => end * 0.85, 'event:97', 'A', { sweep: true })
  assert.ok(saved.y !== null && !saved.following)

  await openChat(page, 'A', true)
  await deliver(page, longCode)
  await page.waitForSelector('[data-bt-virtual]')
  const restored = await position(page, saved.messageId)
  assert.ok(!restored.following && Math.abs(restored.top - saved.top) <= 2
    && restored.y !== null && Math.abs(restored.y - saved.y) <= 2,
    `expected cold restore top ${saved.top} y ${saved.y}, got ${JSON.stringify(restored)}`)
})

test('PR #3859 R1: container width resize updates row height cache width without polluting or mismatching on return', async t => {
  const page = await fixture(t)
  if (!page) return
  const longCode = historyOf(30, 'code')
  await openChat(page, 'A')
  await deliver(page, longCode)
  await page.waitForSelector('[data-bt-virtual]')
  await position(page)
  await page.locator('.dsb-scroll').evaluate(node => { node.scrollTop = 8000 })
  await position(page)

  // Resize viewport narrower so ResizeObserver measures rows at the new width.
  await page.setViewportSize({ width: 520, height: 600 })
  await position(page)
  await page.locator('.dsb-scroll').evaluate(node => { node.scrollTop = 9500 })
  const msgId = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('[data-bt-message-id]')]
    return rows.find(el => {
      const rect = el.getBoundingClientRect()
      return rect.bottom > 0 && rect.top < 600
    })?.dataset.btMessageId
  })
  assert.ok(msgId)
  const before520 = await position(page, msgId)
  assert.ok(before520.y !== null && !before520.following)

  await openChat(page, 'B')
  await deliver(page, historyOf(4))
  await openChat(page, 'A')
  await page.waitForSelector('[data-bt-virtual]')
  const after520 = await position(page, msgId)
  assert.ok(!after520.following && Math.abs(after520.top - before520.top) <= 2
    && after520.y !== null && Math.abs(after520.y - before520.y) <= 2,
    `expected 520px width restore top ${before520.top} y ${before520.y}, got ${JSON.stringify(after520)}`)
})

test('PR #3859 R1: hidden zero-height mount transitioning to visible restores saved offset and tail-follow cleanly', async t => {
  const page = await fixture(t)
  if (!page) return
  const longCode = historyOf(30, 'tall-code')
  const saved = await leaveChat(page, longCode, end => end * 0.85, 'event:97', 'A', { sweep: true })
  assert.ok(saved.y !== null && !saved.following)

  // Mount returning session while container is collapsed to 0px height, then reveal to 600px.
  await openChat(page, 'A', false, { hidden: true })
  await page.evaluate(async () => {
    for (let i = 0; i < 4; i += 1) await new Promise(resolve => requestAnimationFrame(resolve))
  })
  assert.equal(await page.evaluate(() => document.querySelector('.dsb-scroll').clientHeight), 0)
  await page.evaluate(() => window.setHidden(false))
  await page.waitForSelector('[data-bt-virtual]')
  const restored = await position(page, saved.messageId)
  assert.ok(!restored.following && Math.abs(restored.top - saved.top) <= 2
    && restored.y !== null && Math.abs(restored.y - saved.y) <= 2,
    `expected 0->600px restore top ${saved.top} y ${saved.y}, got ${JSON.stringify(restored)}`)

  // Also verify a tail-following chat mounted at 0px height lands pinned at the bottom once visible.
  await leaveChat(page, chat, undefined, undefined, 'A2')
  await openChat(page, 'A2', false, { hidden: true })
  await page.evaluate(async () => {
    for (let i = 0; i < 4; i += 1) await new Promise(resolve => requestAnimationFrame(resolve))
  })
  await page.evaluate(() => window.setHidden(false))
  await page.waitForSelector('[data-bt-virtual]')
  const tailState = await position(page)
  assert.ok(tailState.following && tailState.end > 0 && tailState.end - tailState.top <= 1, JSON.stringify(tailState))
})

test('PR #3859 R1: wheel up before overflow cancels pending restore in both Room and Classic modes', async t => {
  const page = await fixture(t)
  if (!page) return

  // 1) Classic mode
  await openChat(page, 'C1', false, { isClassic: true })
  await deliver(page, chat)
  await position(page)
  await page.locator('.dsb-scroll').evaluate(node => { node.scrollTop = 600 })
  await position(page)
  await openChat(page, 'B')
  await deliver(page, historyOf(4))
  await openChat(page, 'C1', true, { isClassic: true })
  await page.waitForSelector('[data-bt-to-bottom]')
  await page.evaluate(() => {
    const node = document.querySelector('.dsb-scroll')
    window.wheelSeen = new Promise(resolve => node.addEventListener('wheel', () => resolve(true), { once: true }))
  })
  await page.mouse.move(350, 320)
  await page.mouse.wheel(0, -120)
  await page.evaluate(() => window.wheelSeen)
  const classicBefore = await position(page)
  assert.equal(classicBefore.end, 0)
  await deliver(page, chat)
  const classicAfter = await position(page)
  assert.ok(!classicAfter.following && classicAfter.top === classicBefore.top,
    `classic wheel-up before overflow must cancel pending restore, got ${JSON.stringify({ classicBefore, classicAfter })}`)

  // 2) Room mode
  const roomItems = Array.from({ length: 60 }, (_, idx) => ({
    id: String(idx + 1),
    seq: idx + 1,
    kind: 'user',
    text: `Room message ${idx + 1}\n\n` + 'Line of room history. '.repeat(8),
    time: 1700000000000 + (idx + 1) * 1000,
  }))
  await openChat(page, 'R1', false, { isRoom: true })
  await page.evaluate(items => window.deliverRoom(items), roomItems)
  await page.waitForSelector('.dsb-flow[aria-busy="false"] .bt-urow')
  await position(page)
  await page.locator('.dsb-scroll').evaluate(node => { node.scrollTop = 1200 })
  await position(page)
  await openChat(page, 'B')
  await deliver(page, historyOf(4))
  await openChat(page, 'R1', true, { isRoom: true })
  await page.waitForSelector('[data-bt-to-bottom]')
  await page.evaluate(() => {
    const node = document.querySelector('.dsb-scroll')
    window.wheelSeen = new Promise(resolve => node.addEventListener('wheel', () => resolve(true), { once: true }))
  })
  await page.mouse.move(350, 320)
  await page.mouse.wheel(0, -120)
  await page.evaluate(() => window.wheelSeen)
  const roomBefore = await position(page)
  assert.equal(roomBefore.end, 0)
  await page.evaluate(items => window.deliverRoom(items), roomItems)
  await page.waitForSelector('.dsb-flow[aria-busy="false"] .bt-urow')
  const roomAfter = await position(page)
  assert.ok(!roomAfter.following && roomAfter.top === roomBefore.top,
    `room wheel-up before overflow must cancel pending restore, got ${JSON.stringify({ roomBefore, roomAfter })}`)
})

async function deliverPaged(page, records, options = {}) {
  await page.evaluate(([data, opts]) => window.deliverPaged(data, opts), [records, options])
  await page.waitForFunction(() => document.querySelector('.dsb-flow .bt-umsg, .dsb-flow .dsb-dsh-user'))
}

test('PR #3859 R3: >250 event session restores a deep anchor after log-cache eviction by paging from the bounded tail window', async t => {
  const page = await fixture(t)
  if (!page) return
  // The long tail (10 tall turns) makes the tail window taller than the saved deep offset,
  // so the old numeric clamp would "succeed" at the wrong place and clear the restore.
  const mixed = historyOf(70, 'text', turn => turn > 60 ? 'tall-code' : 'text')
  assert.ok(mixed.length > 250)
  const saved = await leaveChat(page, mixed, end => Math.round(end * 0.1), 'event:197', 'A', { sweep: true })
  assert.ok(saved.messageId && saved.messageId.startsWith('event:'))
  assert.ok(Number(saved.messageId.slice('event:'.length)) < 241, `deep anchor ${saved.messageId} must be outside the last 40 events`)

  await openChat(page, 'A')
  await page.evaluate(() => window.setHoldPages(true))
  await deliverPaged(page, mixed, { tail: 40, pageSize: 40 })
  await page.waitForFunction(() => window.heldPageCount() > 0, null, { timeout: 5000 })
  const cached = await page.evaluate(() => window.cached('A'))
  assert.ok(cached.anchor && cached.anchor.key, JSON.stringify(cached))
  const tailEnd = await page.evaluate(() => {
    const node = document.querySelector('.dsb-scroll')
    return node.scrollHeight - node.clientHeight
  })
  assert.ok(saved.top < tailEnd, `saved offset ${saved.top} must fall inside the tail window end ${tailEnd}`)
  await page.evaluate(() => window.setHoldPages(false))
  await page.waitForSelector('[data-bt-message-id="' + saved.messageId + '"]', { timeout: 15000 })
  await page.waitForSelector('[data-bt-virtual]')
  const restored = await position(page, saved.messageId)
  assert.ok(!restored.following
    && restored.y !== null && Math.abs(restored.y - saved.y) <= 2,
    `expected deep anchor viewport y ${saved.y}, got ${JSON.stringify(restored)}`)
  const pages = await page.evaluate(() => window.pageCalls.length)
  assert.ok(pages >= 1, 'deep restore must page earlier session records instead of clamping the tail window')
})

test('PR #3859 R3: a missing anchor pages to exhaustion, then falls back and stops without looping', async t => {
  const page = await fixture(t)
  if (!page) return
  const full = historyOf(70, 'text')
  const saved = await leaveChat(page, full, 0, 'event:1', 'A')
  assert.equal(saved.messageId, 'event:1')
  const trimmed = full.slice(40)

  await openChat(page, 'A')
  await deliverPaged(page, trimmed, { tail: 40, pageSize: 40 })
  await page.waitForFunction(() => window.pageCalls.length >= 5, null, { timeout: 15000 })
  await page.waitForTimeout(300)
  const calls = await page.evaluate(() => window.pageCalls.length)
  const maxPages = await page.evaluate(() => window.MAX_RESTORE_PAGES)
  assert.ok(calls <= maxPages, `expected bounded paging, got ${calls} calls (max ${maxPages})`)
  const settled = await page.evaluate(() => {
    const node = document.querySelector('.dsb-scroll')
    return { top: node.scrollTop, following: node.dataset.btFollowingTail }
  })
  assert.ok(Number.isFinite(settled.top) && settled.following === 'false')
  await page.waitForTimeout(300)
  assert.equal(await page.evaluate(() => window.pageCalls.length), calls)
})

test('PR #3859 R3: anchor paging stops at MAX_RESTORE_PAGES when the anchor never enters the loaded window', async t => {
  const page = await fixture(t)
  if (!page) return
  const full = historyOf(70, 'tall-code')
  await leaveChat(page, full, 2000, 'event:1', 'A')
  // Keep the saved numeric target deep, but return a shifted sequence range so the saved
  // anchor can never appear; the fallback must stop at the restore page limit, not loop.
  const shifted = full.map(record => ({ ...record, event: { ...record.event, seq: record.event.seq + 1000 } }))

  await openChat(page, 'A')
  await page.evaluate(data => window.deliverPaged(data, { tail: 1, pageSize: 1 }), shifted)
  await page.waitForFunction(() => window.pageCalls.length >= window.MAX_RESTORE_PAGES, null, { timeout: 15000 })
  await page.waitForTimeout(300)
  const calls = await page.evaluate(() => window.pageCalls.length)
  const maxPages = await page.evaluate(() => window.MAX_RESTORE_PAGES)
  assert.equal(calls, maxPages, `expected exactly ${maxPages} bounded paging requests, got ${calls}`)
  const state = await page.evaluate(() => {
    const node = document.querySelector('.dsb-scroll')
    return { top: node.scrollTop, following: node.dataset.btFollowingTail }
  })
  assert.ok(Number.isFinite(state.top) && state.following === 'false')
})

test('PR #3859 R3: wheel-up during anchor paging cancels the restore and stops issuing pages', async t => {
  const page = await fixture(t)
  if (!page) return
  const mixed = historyOf(70, 'text', turn => turn > 60 ? 'tall-code' : 'text')
  await leaveChat(page, mixed, end => Math.round(end * 0.1), 'event:197', 'A', { sweep: true })

  await openChat(page, 'A')
  await page.evaluate(() => window.setHoldPages(true))
  await page.evaluate(data => window.deliverPaged(data, { tail: 40, pageSize: 40 }), mixed)
  await page.waitForFunction(() => window.heldPageCount() > 0, null, { timeout: 5000 })
  assert.equal(await page.evaluate(() => window.heldPageCount()), 1)
  await page.evaluate(() => {
    const node = document.querySelector('.dsb-scroll')
    node.scrollTop = Math.min(1200, node.scrollHeight - node.clientHeight)
  })
  await page.waitForTimeout(100)
  await page.locator('.dsb-scroll').dispatchEvent('wheel', { deltaY: -120 })
  await page.evaluate(() => window.setHoldPages(false))
  await page.waitForTimeout(400)
  const calls = await page.evaluate(() => window.pageCalls.length)
  assert.equal(calls, 1, `wheel-up must stop further anchor paging, got ${calls} requests`)
})

test('PR #3859 R3: switching session during anchor paging stops further pages for the old session', async t => {
  const page = await fixture(t)
  if (!page) return
  const mixed = historyOf(70, 'text', turn => turn > 60 ? 'tall-code' : 'text')
  await leaveChat(page, mixed, end => Math.round(end * 0.1), 'event:197', 'A', { sweep: true })

  await openChat(page, 'A')
  await page.evaluate(() => window.setHoldPages(true))
  await page.evaluate(data => window.deliverPaged(data, { tail: 40, pageSize: 40 }), mixed)
  await page.waitForFunction(() => window.heldPageCount() > 0, null, { timeout: 5000 })
  await openChat(page, 'B')
  await deliver(page, historyOf(4))
  await page.evaluate(() => window.setHoldPages(false))
  await page.waitForTimeout(400)
  const calls = await page.evaluate(() => window.pageCalls.length)
  assert.equal(calls, 1, `switch must stop further anchor paging for the old session, got ${calls} requests`)
})

test('PR #3859 R4: hiding the conversation seat before switching preserves the cached scroll position and anchor', async t => {
  const page = await fixture(t)
  if (!page) return
  const saved = await leaveChat(page, prompts, 3000, 'event:45')
  assert.ok(saved.messageId)
  await openChat(page, 'A')
  await deliver(page, prompts)
  const restored = await position(page, saved.messageId)
  assert.ok(!restored.following && Math.abs(restored.top - saved.top) <= 2
    && restored.y !== null && Math.abs(restored.y - saved.y) <= 2, JSON.stringify({ saved, restored }))

  // Simulate the conversation seat hidden by an open side panel before switching sessions.
  await page.evaluate(() => window.setHidden(true))
  await page.waitForFunction(() => document.querySelector('.dsb-scroll').clientHeight === 0)
  await openChat(page, 'B')
  await page.waitForTimeout(100)
  await openChat(page, 'A', false, { hidden: false })
  await deliver(page, prompts)
  const after = await position(page, saved.messageId)
  assert.ok(!after.following && Math.abs(after.top - saved.top) <= 2
    && after.y !== null && Math.abs(after.y - saved.y) <= 2,
    `hidden seat switch must preserve A cache, expected top ${saved.top} y ${saved.y}, got ${JSON.stringify(after)}`)
})

test('PR #3859 R4: a non-wheel upward scroll during anchor paging cancels the restore and stops issuing pages', async t => {
  const page = await fixture(t)
  if (!page) return
  const mixed = historyOf(70, 'text', turn => turn > 60 ? 'tall-code' : 'text')
  await leaveChat(page, mixed, end => Math.round(end * 0.1), 'event:197', 'A', { sweep: true })

  await openChat(page, 'A')
  await page.evaluate(() => window.setHoldPages(true))
  await page.evaluate(data => window.deliverPaged(data, { tail: 40, pageSize: 40 }), mixed)
  await page.waitForFunction(() => window.heldPageCount() > 0, null, { timeout: 5000 })
  assert.equal(await page.evaluate(() => window.heldPageCount()), 1)
  await page.evaluate(() => {
    const node = document.querySelector('.dsb-scroll')
    node.scrollTop = Math.min(1200, node.scrollHeight - node.clientHeight)
  })
  await page.waitForTimeout(100)
  // Move up without a wheel event (scrollbar drag / non-wheel gesture), then dispatch scroll.
  await page.evaluate(() => {
    const node = document.querySelector('.dsb-scroll')
    node.scrollTop = Math.max(0, node.scrollTop - 300)
    node.dispatchEvent(new Event('scroll'))
  })
  await page.waitForTimeout(100)
  await page.evaluate(() => window.setHoldPages(false))
  await page.waitForTimeout(400)
  const calls = await page.evaluate(() => window.pageCalls.length)
  assert.equal(calls, 1, `scrollbar drag must stop further anchor paging, got ${calls} requests`)
})

test('PR #3859 R5: hiding then revealing the same virtualized session preserves scroll position and anchor', async t => {
  const page = await fixture(t)
  if (!page) return
  await openChat(page, 'A')
  await deliver(page, prompts)
  await page.waitForSelector('[data-bt-virtual]')
  await page.evaluate(() => {
    const node = document.querySelector('.dsb-scroll')
    node.scrollTop = 3000
    node.dispatchEvent(new Event('scroll'))
  })
  await page.waitForTimeout(200)
  const before = await position(page, 'event:45')
  assert.ok(!before.following && before.top > 100 && before.y !== null, JSON.stringify(before))

  await page.evaluate(() => window.setHidden(true))
  await page.waitForFunction(() => document.querySelector('.dsb-scroll').clientHeight === 0)
  await page.waitForTimeout(150)
  await page.evaluate(() => window.setHidden(false))
  await page.waitForFunction(() => document.querySelector('.dsb-scroll').clientHeight > 0)
  await page.waitForTimeout(250)
  const after = await position(page, 'event:45')
  assert.ok(!after.following && Math.abs(after.top - before.top) <= 2
    && after.y !== null && Math.abs(after.y - before.y) <= 2,
    `same-session hide/reveal must preserve position, before=${JSON.stringify(before)} after=${JSON.stringify(after)}`)
})

test('PR #3859 R5: restoring top anchor (scrollTop=0) on evicted tall DM clears livePrependDelta spacer', async t => {
  const page = await fixture(t)
  if (!page) return
  const tall = historyOf(70, 'tall-code')
  assert.ok(tall.length > 250)
  const saved = await leaveChat(page, tall, 0, 'event:1', 'A')
  assert.equal(saved.top, 0)
  assert.equal(saved.messageId, 'event:1')

  await openChat(page, 'A')
  await deliverPaged(page, tall, { tail: 40, pageSize: 40 })
  await page.waitForSelector('[data-bt-message-id="event:1"]', { timeout: 15000 })
  await page.waitForTimeout(250)
  const topState = await page.evaluate(() => {
    const node = document.querySelector('.dsb-scroll')
    const spacer = document.querySelector('[data-bt-vspacer="top"]')
    const row = document.querySelector('[data-bt-message-id="event:1"]')
    return {
      top: node.scrollTop,
      spacerHeight: spacer ? parseFloat(spacer.style.height || '0') : 0,
      rowTop: row ? row.getBoundingClientRect().top - node.getBoundingClientRect().top : null,
    }
  })
  assert.ok(topState.top <= 1 && topState.spacerHeight <= 1 && topState.rowTop !== null && topState.rowTop >= -2 && topState.rowTop < 200,
    `top anchor must mount without stale top spacer: ${JSON.stringify(topState)}`)
})

test('PR #3859 R5: opening a cached paginated DM while hidden issues 0 paging RPCs until revealed', async t => {
  const page = await fixture(t)
  if (!page) return
  const mixed = historyOf(70, 'text')
  const saved = await leaveChat(page, mixed, 0, 'event:1', 'A')
  assert.equal(saved.messageId, 'event:1')

  await openChat(page, 'A', false, { hidden: true })
  await deliverPaged(page, mixed, { tail: 40, pageSize: 40 })
  await page.waitForTimeout(300)
  assert.equal(await page.evaluate(() => window.pageCalls.length), 0, 'hidden seat must not issue anchor paging RPCs')

  await page.evaluate(() => window.setHidden(false))
  await page.waitForSelector('[data-bt-message-id="event:1"]', { timeout: 15000 })
  const restored = await position(page, 'event:1')
  assert.ok(!restored.following && restored.top <= 2, JSON.stringify(restored))
})

test('PR #3859 R5: returning to recent tail of evicted >250-event DM matches vrow anchor via msgKey without paging', async t => {
  const page = await fixture(t)
  if (!page) return
  const full = historyOf(70, 'text')
  assert.ok(full.length > 250)
  const lastUser = [...full].reverse().find(r => r.event?.type === 'user/message')
  const lastMsgId = `event:${lastUser.event.seq}`
  // Steps shorter than a row, over more than a turn: the anchor is your message on some and
  // the Bot's reply on others, whatever the fonts and paddings make of their heights.
  const kinds = new Set()
  for (const up of [300, 325, 350, 375, 400, 425]) {
    const saved = await leaveChat(page, full, end => Math.max(0, end - up), lastMsgId, 'A')
    const savedAnchor = await page.evaluate(() => window.cached('A')?.anchor)
    assert.ok(savedAnchor && savedAnchor.kind === 'vrow' && savedAnchor.msgKey, JSON.stringify({ saved, savedAnchor }))
    kinds.add(savedAnchor.key.split(':')[0])

    await page.evaluate(() => { window.pageCalls.length = 0 })
    await openChat(page, 'A')
    await deliverPaged(page, full, { tail: 40, pageSize: 40, extra: { hasMore: false } })
    await page.waitForTimeout(300)
    assert.equal(await page.evaluate(() => window.pageCalls.length), 0, 'recent tail anchor must match via msgKey with 0 paging RPCs')
    // The message the reader saw is back where it was, measured on the page itself.
    const restored = await position(page, saved.messageId)
    assert.ok(!restored.following && restored.top < restored.end - 100 && restored.y !== null && Math.abs(restored.y - saved.y) <= 2,
      `expected msgKey fallback restore y=${saved.y} (unclamped), got ${JSON.stringify({ up, savedAnchor, restored })}`)
    await openChat(page, 'B')
  }
  assert.ok(kinds.has('user') && kinds.has('assistant'), `both kinds of anchor row are covered: ${[...kinds]}`)
})

test('PR #3859 R6: deep negative anchor.offset on an unmeasured tall row clamps seekOffset so the row mounts and restores', async t => {
  const page = await fixture(t)
  if (!page) return
  const mega = historyOf(60, 'text', turn => turn === 30 ? 'tall-code' : 'text')
  const hugeReply = mega.find(r => r.event?.type === 'assistant/message' && r.event.data?.turn === 30)
  assert.ok(hugeReply)
  const targetVrow = `assistant:${hugeReply.event.seq}`
  // Force one row far taller than est (<=6070px) + overscan (1600px) across both warm and cold
  // mounts (mirroring an expanded card/diff or narrow-wrapped reply whose estimate under-shoots).
  await page.addStyleTag({ content: `[data-bt-vrow="${targetVrow}"] { min-height: 9500px; }` })
  await openChat(page, 'A')
  await deliver(page, mega)
  await page.waitForSelector('[data-bt-virtual]')
  await page.evaluate(async (vrowKey) => {
    const node = document.querySelector('.dsb-scroll')
    for (let i = 0; i < 8; i += 1) {
      const el = document.querySelector(`[data-bt-vrow="${vrowKey}"]`)
      if (el) {
        const y = el.getBoundingClientRect().top - node.getBoundingClientRect().top
        node.scrollTop += y + Math.min(8200, Math.max(0, el.getBoundingClientRect().height - 300))
        node.dispatchEvent(new Event('scroll'))
        break
      }
      node.scrollTop = Math.round(node.scrollHeight * 0.5)
      node.dispatchEvent(new Event('scroll'))
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
    }
  }, targetVrow)
  await page.waitForTimeout(250)
  const saved = await page.evaluate(() => {
    const node = document.querySelector('.dsb-scroll')
    const cached = window.cached('A')
    const el = cached?.anchor?.key ? document.querySelector(`[data-bt-vrow="${cached.anchor.key}"]`) : null
    return {
      cached,
      y: el ? el.getBoundingClientRect().top - node.getBoundingClientRect().top : null,
      h: el ? el.getBoundingClientRect().height : null,
    }
  })
  assert.ok(saved.cached?.anchor?.kind === 'vrow' && saved.cached.anchor.offset < -7800 && saved.h > 8500,
    `expected deep negative intra-row anchor (>7800px inside tall row), got ${JSON.stringify(saved)}`)

  // Switch away, change viewport width (>1px) to force row-height cache miss, and return cold.
  await openChat(page, 'B')
  await page.waitForTimeout(100)
  await page.setViewportSize({ width: 1020, height: 800 })
  await openChat(page, 'A', true)
  await deliver(page, mega)
  await page.waitForSelector(`[data-bt-vrow="${saved.cached.anchor.key}"]`, { timeout: 10000 })
  await page.waitForTimeout(300)
  const restored = await page.evaluate((vrowKey) => {
    const node = document.querySelector('.dsb-scroll')
    const el = document.querySelector(`[data-bt-vrow="${vrowKey}"]`)
    return {
      top: node.scrollTop,
      following: node.dataset.btFollowingTail === 'true',
      y: el ? el.getBoundingClientRect().top - node.getBoundingClientRect().top : null,
      h: el ? el.getBoundingClientRect().height : null,
    }
  }, saved.cached.anchor.key)
  assert.ok(!restored.following && restored.y !== null && Math.abs(restored.y - saved.cached.anchor.offset) <= 4,
    `expected clamped seek to mount tall row and restore offset=${saved.cached.anchor.offset}, got ${JSON.stringify(restored)}`)
})

test('PR #3859 R7: non-wheel downward scroll during anchor paging cancels restore and stops issuing pages', async t => {
  const page = await fixture(t)
  if (!page) return
  const mixed = historyOf(70, 'text', turn => turn > 60 ? 'tall-code' : 'text')
  await leaveChat(page, mixed, end => Math.round(end * 0.1), 'event:197', 'A', { sweep: true })

  await openChat(page, 'A')
  await page.evaluate(() => window.setHoldPages(true))
  await page.evaluate(data => window.deliverPaged(data, { tail: 40, pageSize: 40 }), mixed)
  await page.waitForFunction(() => window.heldPageCount() > 0, null, { timeout: 5000 })
  await page.evaluate(() => {
    const node = document.querySelector('.dsb-scroll')
    node.scrollTop = 200
    node.dispatchEvent(new Event('scroll'))
  })
  await page.waitForTimeout(100)
  // Drag scrollbar thumb downward without reaching bottom.
  await page.evaluate(() => {
    const node = document.querySelector('.dsb-scroll')
    node.scrollTop = Math.min(node.scrollHeight - node.clientHeight - 200, node.scrollTop + 400)
    node.dispatchEvent(new Event('scroll'))
  })
  await page.waitForTimeout(100)
  await page.evaluate(() => window.setHoldPages(false))
  await page.waitForTimeout(400)
  const calls = await page.evaluate(() => window.pageCalls.length)
  assert.equal(calls, 1, `downward scrollbar drag must stop further anchor paging, got ${calls} requests`)
})

test('PR #3859 R7: cross-part event:N anchor requires matching data-bt-message-session', async t => {
  const page = await fixture(t)
  if (!page) return
  const full = historyOf(70, 'text')
  await leaveChat(page, full, 0, 'event:1', 'A')
  const savedAnchor = await page.evaluate(() => window.cached('A')?.anchor)
  assert.equal(savedAnchor?.msgSession, 'A', `vrow anchor should capture msgSession, got ${JSON.stringify(savedAnchor)}`)

  // Returning to a different session part that reuses seq=1 must NOT treat part-2's event:1 as found;
  // it must keep paging instead of short-circuiting on the wrong part's seq.
  await openChat(page, 'A')
  await page.evaluate(() => window.setHoldPages(true))
  await page.evaluate((data) => {
    window.deliverPaged(data.slice(-40).map((r, i) => ({ ...r, event: { ...r.event, seq: 1 + i } })), { tail: 40, pageSize: 40, extra: { header: { id: 'part-2' }, hasMore: true } })
  }, full)
  await page.waitForFunction(() => window.heldPageCount() > 0, null, { timeout: 5000 })
  assert.equal(await page.evaluate(() => window.heldPageCount()), 1, 'part-2 event:1 must not falsely match session A anchor')
  await page.evaluate(() => window.setHoldPages(false))
})

test('PR #3859 R8: EarlierParts cross-part anchor defers exhaustion until earlier part settles and restores row', async t => {
  const page = await fixture(t)
  if (!page) return
  const current = historyOf(8, 'text')
  const earlierPage = {
    items: Array.from({ length: 12 }, (_, idx) => ({
      kind: 'user',
      sessionId: 'part-0',
      seq: idx + 1,
      turn: idx + 1,
      time: 1699990000000 + idx * 1000,
      text: `Earlier part message ${idx + 1}: ` + 'Long context paragraph spanning several lines. '.repeat(8),
    })),
    btw: [],
    cursor: null,
    startedAt: 1699990000000,
  }
  await page.evaluate((payload) => {
    window.__earlierPayload = payload
    window.openChat('A', false, { parts: ['part-0'], earlier: payload })
  }, earlierPage)
  await page.waitForFunction(() => typeof window.deliver === 'function')
  await deliver(page, current)
  await page.waitForSelector('.bt-earlier [data-bt-message-session="part-0"][data-bt-message-id="event:5"]', { timeout: 10000 })
  await position(page)
  const before = await page.evaluate(async () => {
    const node = document.querySelector('.dsb-scroll')
    const el = node.querySelector('.bt-earlier [data-bt-message-session="part-0"][data-bt-message-id="event:5"]')
    node.scrollTop = Math.max(0, node.scrollTop + (el.getBoundingClientRect().top - node.getBoundingClientRect().top) + 12)
    node.dispatchEvent(new Event('scroll'))
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
    const rect = el.getBoundingClientRect()
    return {
      top: node.scrollTop,
      y: rect.top - node.getBoundingClientRect().top,
      cached: window.cached('A'),
    }
  })
  assert.equal(before.cached?.anchor?.session, 'part-0', `expected cross-part anchor session=part-0, got ${JSON.stringify(before)}`)
  assert.equal(before.cached?.anchor?.key, 'event:5')

  // Switch away, return with EarlierParts held in aria-busy="true", then release.
  await openChat(page, 'B')
  await page.waitForTimeout(80)
  await page.evaluate(() => {
    window.setHoldEarlier(true)
    window.openChat('A', true, { parts: ['part-0'], earlier: window.__earlierPayload })
  })
  await page.waitForFunction(() => typeof window.deliver === 'function')
  await deliver(page, current)
  await page.waitForFunction(() => document.querySelector('.bt-earlier')?.getAttribute('aria-busy') === 'true', null, { timeout: 5000 })
  await page.waitForTimeout(250)
  await page.evaluate(() => window.setHoldEarlier(false))
  await page.waitForSelector('.bt-earlier[aria-busy="false"] [data-bt-message-session="part-0"][data-bt-message-id="event:5"]', { timeout: 10000 })
  await page.waitForTimeout(250)
  const after = await page.evaluate(() => {
    const node = document.querySelector('.dsb-scroll')
    const el = node.querySelector('.bt-earlier [data-bt-message-session="part-0"][data-bt-message-id="event:5"]')
    return {
      top: node.scrollTop,
      following: node.dataset.btFollowingTail === 'true',
      y: el ? el.getBoundingClientRect().top - node.getBoundingClientRect().top : null,
    }
  })
  assert.ok(!after.following && after.y !== null && Math.abs(after.y - before.y) <= 4,
    `cross-part EarlierParts anchor must wait for aria-busy=false and restore exact row offset: before=${JSON.stringify(before)} after=${JSON.stringify(after)}`)
})

test('PR #3859 R9: EarlierParts multi-page cross-part anchor pages past page 1 into page 2 and restores exact row', async t => {
  const page = await fixture(t)
  if (!page) return
  const current = historyOf(8, 'text')
  const makeItems = (from, count) => Array.from({ length: count }, (_, idx) => {
    const seq = from + idx
    return {
      kind: 'user',
      sessionId: 'part-0',
      seq,
      turn: seq,
      time: 1699990000000 + seq * 1000,
      text: `Earlier page message ${seq}: ` + 'Long context paragraph spanning several lines. '.repeat(8),
    }
  })
  const page1 = { items: makeItems(13, 12), btw: [], cursor: { part: 0, beforeSeq: 13 }, startedAt: 1699990000000 }
  const page2 = { items: makeItems(1, 12), btw: [], cursor: null, startedAt: 1699980000000 }
  await page.evaluate(([p1, p2]) => {
    window.__earlierLoader = (_sessionId, cursor) => (cursor?.beforeSeq === 13 ? p2 : p1)
    window.openChat('A', false, { parts: ['part-0'], earlier: p1 })
  }, [page1, page2])
  await page.waitForFunction(() => typeof window.deliver === 'function')
  await deliver(page, current)
  await page.waitForSelector('.bt-earlier [data-bt-message-session="part-0"][data-bt-message-id="event:13"]', { timeout: 10000 })
  // Load page 2 by clicking "Load earlier" like a real reader scrolling deep into part-0.
  await page.evaluate(() => {
    const btn = document.querySelector('.bt-earlier .bt-earlier-top button')
    if (btn) btn.click()
  })
  await page.waitForSelector('.bt-earlier [data-bt-message-session="part-0"][data-bt-message-id="event:5"]', { timeout: 10000 })
  await position(page)
  const before = await page.evaluate(async () => {
    const node = document.querySelector('.dsb-scroll')
    const el = node.querySelector('.bt-earlier [data-bt-message-session="part-0"][data-bt-message-id="event:5"]')
    node.scrollTop = Math.max(0, node.scrollTop + (el.getBoundingClientRect().top - node.getBoundingClientRect().top) + 12)
    node.dispatchEvent(new Event('scroll'))
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
    const rect = el.getBoundingClientRect()
    return {
      top: node.scrollTop,
      y: rect.top - node.getBoundingClientRect().top,
      cached: window.cached('A'),
    }
  })
  assert.equal(before.cached?.anchor?.session, 'part-0', JSON.stringify(before))
  assert.equal(before.cached?.anchor?.key, 'event:5')

  // Switch away and cold-return: page 1 misses event:5, so restore must drive EarlierParts to page 2.
  await openChat(page, 'B')
  await page.waitForTimeout(80)
  await page.evaluate(() => {
    window.earlierCalls = []
    window.openChat('A', true, { parts: ['part-0'], earlier: true })
  })
  await page.waitForFunction(() => typeof window.deliver === 'function')
  await deliver(page, current)
  await page.waitForSelector('.bt-earlier [data-bt-message-session="part-0"][data-bt-message-id="event:5"]', { timeout: 10000 })
  await page.waitForTimeout(250)
  const after = await page.evaluate(() => {
    const node = document.querySelector('.dsb-scroll')
    const el = node.querySelector('.bt-earlier [data-bt-message-session="part-0"][data-bt-message-id="event:5"]')
    return {
      top: node.scrollTop,
      following: node.dataset.btFollowingTail === 'true',
      y: el ? el.getBoundingClientRect().top - node.getBoundingClientRect().top : null,
      calls: window.earlierCalls.length,
      cached: window.cached('A'),
    }
  })
  assert.ok(after.calls >= 2, `expected EarlierParts restore to load page 2 automatically, calls=${after.calls}`)
  assert.equal(after.cached?.anchor?.key, 'event:5', `page 1 prepend must not overwrite saved anchor: ${JSON.stringify(after)}`)
  assert.equal(after.cached?.anchor?.session, 'part-0', `page 1 prepend must preserve anchor session: ${JSON.stringify(after)}`)
  assert.ok(!after.following && after.y !== null && Math.abs(after.y - before.y) <= 4,
    `multi-page EarlierParts restore must match exact row offset: before=${JSON.stringify(before)} after=${JSON.stringify(after)}`)
})

test('PR #3859 R11: virtualized DM with inline part-start captures inner EarlierParts message and mounts it on >overscan restore', async t => {
  const page = await fixture(t)
  if (!page) return
  const base = historyOf(60, 'text')
  const partStartRec = { type: 'event', event: { type: 'part/start', data: { part: 1 }, seq: 0, time: 1700000000000 } }
  const current = [partStartRec, ...base]
  const earlierPage = {
    items: Array.from({ length: 24 }, (_, idx) => ({
      kind: 'user',
      sessionId: 'part-0',
      seq: idx + 1,
      turn: idx + 1,
      time: 1699990000000 + idx * 1000,
      text: `Inline earlier message ${idx + 1}: ` + 'Detailed earlier context spanning multiple lines. '.repeat(10),
    })),
    btw: [],
    cursor: null,
    startedAt: 1699990000000,
  }
  await page.evaluate((payload) => {
    window.__earlierLoader = () => payload
    window.openChat('A', false, { parts: ['part-0'], earlier: payload })
  }, earlierPage)
  await page.waitForFunction(() => typeof window.deliver === 'function')
  await deliver(page, current)
  await page.waitForSelector('[data-bt-virtual]', { timeout: 10000 })
  // Scroll to top so the virtualized inline part-start row mounts EarlierParts.
  await page.evaluate(async () => {
    const node = document.querySelector('.dsb-scroll')
    node.scrollTop = 0
    node.dispatchEvent(new Event('scroll'))
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
  })
  await page.waitForSelector('.bt-earlier [data-bt-message-session="part-0"][data-bt-message-id="event:18"]', { timeout: 10000 })
  await position(page)
  const before = await page.evaluate(async () => {
    const node = document.querySelector('.dsb-scroll')
    const el = node.querySelector('.bt-earlier [data-bt-message-session="part-0"][data-bt-message-id="event:18"]')
    node.scrollTop = Math.max(0, node.scrollTop + (el.getBoundingClientRect().top - node.getBoundingClientRect().top) + 12)
    node.dispatchEvent(new Event('scroll'))
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
    return {
      top: node.scrollTop,
      y: el.getBoundingClientRect().top - node.getBoundingClientRect().top,
      cached: window.cached('A'),
    }
  })
  assert.ok(before.top > 1800, `expected scrollTop > 1650px overscan inside inline EarlierParts, got ${JSON.stringify(before)}`)
  assert.equal(before.cached?.anchor?.kind, 'msg', `must capture inner msg anchor instead of outer part-start vrow: ${JSON.stringify(before)}`)
  assert.equal(before.cached?.anchor?.session, 'part-0', JSON.stringify(before))
  assert.equal(before.cached?.anchor?.key, 'event:18', JSON.stringify(before))

  // Cold-return with a viewport width change so cached row heights miss and part-start falls back to estimate.
  await openChat(page, 'B')
  await page.waitForTimeout(80)
  await page.setViewportSize({ width: 1020, height: 600 })
  await page.evaluate(() => {
    window.openChat('A', true, { parts: ['part-0'], earlier: true })
  })
  await page.waitForFunction(() => typeof window.deliver === 'function')
  await deliver(page, current)
  await page.waitForSelector('.bt-earlier [data-bt-message-session="part-0"][data-bt-message-id="event:18"]', { timeout: 10000 })
  await page.waitForTimeout(250)
  const after = await page.evaluate(() => {
    const node = document.querySelector('.dsb-scroll')
    const el = node.querySelector('.bt-earlier [data-bt-message-session="part-0"][data-bt-message-id="event:18"]')
    return {
      top: node.scrollTop,
      following: node.dataset.btFollowingTail === 'true',
      y: el ? el.getBoundingClientRect().top - node.getBoundingClientRect().top : null,
    }
  })
  assert.ok(!after.following && after.y !== null && Math.abs(after.y - before.y) <= 4,
    `inline part-start cross-part restore must mount EarlierParts and match inner msg offset: before=${JSON.stringify(before)} after=${JSON.stringify(after)}`)

  // Scrolling far down into the current part after cross-part restore finishes must NOT leave a
  // blank viewport from stale forceEarlierParts clamping virtualLayout to partStartIdx.
  await page.evaluate(async () => {
    const node = document.querySelector('.dsb-scroll')
    node.scrollTop = Math.round((node.scrollHeight - node.clientHeight) * 0.7)
    node.dispatchEvent(new Event('scroll'))
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
  })
  await page.waitForTimeout(200)
  const midCurrent = await page.evaluate(() => {
    const node = document.querySelector('.dsb-scroll')
    const box = node.getBoundingClientRect()
    const visibleRows = [...node.querySelectorAll('[data-bt-vrow]')].filter((el) => {
      const r = el.getBoundingClientRect()
      return r.height > 0 && r.bottom > box.top && r.top < box.bottom
    })
    return { top: node.scrollTop, visibleCount: visibleRows.length }
  })
  assert.ok(midCurrent.visibleCount > 0, `scrolling down after cross-part restore must render visible rows, got ${JSON.stringify(midCurrent)}`)
})

test('PR #3859 R12: revealing a hidden virtualized DM after upward layout growth restores position instead of jumping to drift', async t => {
  const page = await fixture(t)
  if (!page) return
  const tall = historyOf(70, 'tall-code')
  await openChat(page, 'A')
  await deliver(page, tall)
  await page.waitForSelector('[data-bt-virtual]', { timeout: 10000 })
  await page.evaluate(async () => {
    const node = document.querySelector('.dsb-scroll')
    node.scrollTop = Math.round((node.scrollHeight - node.clientHeight) * 0.5)
    node.dispatchEvent(new Event('scroll'))
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
  })
  await page.waitForTimeout(250)
  const before = await position(page)
  assert.ok(!before.following && before.top > 1000, JSON.stringify(before))

  // Hide seat, insert extra height above the viewport while hidden, reset scrollTop to 0, then reveal.
  await page.evaluate(() => window.setHidden(true))
  await page.waitForFunction(() => document.querySelector('.dsb-scroll').clientHeight === 0)
  await page.evaluate(() => {
    const node = document.querySelector('.dsb-scroll')
    const flow = node.querySelector('[data-bt-flow]')
    const bump = document.createElement('div')
    bump.style.height = '120px'
    flow.parentNode.insertBefore(bump, flow)
    node.scrollTop = 0
    window.setHidden(false)
  })
  await page.waitForFunction(() => document.querySelector('.dsb-scroll').clientHeight > 0)
  await page.waitForTimeout(250)
  const after = await position(page)
  assert.ok(!after.following && after.top > 500,
    `reveal after upward layout shift must not jump near scrollTop=drift: before=${JSON.stringify(before)} after=${JSON.stringify(after)}`)
})

test('PR #3859 R8: Classic, Room, and non-virtualized DM preserve scroll position across same-session hide/reveal', async t => {
  const modes = [
    { name: 'classic', opts: { isClassic: true } },
    { name: 'room', opts: { isRoom: true } },
    { name: 'non-virtual-dm', opts: {} },
  ]
  for (const mode of modes) {
    const page = await fixture(t)
    if (!page) return
    await openChat(page, 'S-' + mode.name, false, mode.opts)
    if (mode.opts.isRoom) {
      const items = Array.from({ length: 18 }, (_, i) => ({
        kind: 'user',
        sessionId: 'S-' + mode.name,
        seq: i + 1,
        turn: i + 1,
        time: 1700000000000 + i * 1000,
        text: `Room message ${i + 1}: ` + 'Long wrapped body paragraph for scrolling. '.repeat(12),
      }))
      await page.evaluate(data => window.deliverRoom(data), items)
      await page.waitForSelector('[data-bt-message-id="event:8"]', { timeout: 10000 })
    } else {
      const shortTall = historyOf(10, 'tall-code')
      await deliver(page, shortTall)
      await page.waitForSelector('[data-bt-message-id="event:13"]', { timeout: 10000 })
      const isVirtual = await page.evaluate(() => Boolean(document.querySelector('[data-bt-virtual]')))
      assert.equal(isVirtual, false, `${mode.name} fixture must exercise non-virtualized path`)
    }
    const targetMsg = mode.opts.isRoom ? 'event:8' : 'event:13'
    const before = await page.evaluate(async (msgId) => {
      const node = document.querySelector('.dsb-scroll')
      const el = node.querySelector(`[data-bt-message-id="${msgId}"]`)
      node.scrollTop = Math.max(0, node.scrollTop + (el.getBoundingClientRect().top - node.getBoundingClientRect().top) - 60)
      node.dispatchEvent(new Event('scroll'))
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
      return {
        top: node.scrollTop,
        y: el.getBoundingClientRect().top - node.getBoundingClientRect().top,
      }
    }, targetMsg)
    assert.ok(before.top > 200, `${mode.name} must start scrolled away from top: ${JSON.stringify(before)}`)
    // Hide seat and simulate browser resetting scrollTop to 0 during display:none -> reveal.
    await page.evaluate(() => window.setHidden(true))
    await page.waitForFunction(() => document.querySelector('.dsb-scroll').clientHeight === 0)
    await page.evaluate(() => {
      const node = document.querySelector('.dsb-scroll')
      node.scrollTop = 0
      window.setHidden(false)
    })
    await page.waitForFunction(() => document.querySelector('.dsb-scroll').clientHeight > 0)
    await page.waitForTimeout(250)
    const after = await position(page, targetMsg)
    assert.ok(!after.following && Math.abs(after.top - before.top) <= 4 && after.y !== null && Math.abs(after.y - before.y) <= 4,
      `${mode.name} hide/reveal must restore position: before=${JSON.stringify(before)} after=${JSON.stringify(after)}`)
    await page.close()
  }
})

test('PR #3859 R13: preparing guards prevent premature EarlierParts latch and hidden deferHead auto-fill RPC', async t => {
  const page = await fixture(t)
  if (!page) return
  const longHistory = historyOf(60, 'text')
  const earlierPage = {
    items: Array.from({ length: 6 }, (_, idx) => ({
      kind: 'user',
      sessionId: 'part-0',
      seq: idx + 1,
      turn: idx + 1,
      time: 1699990000000 + idx * 1000,
      text: `Earlier part message ${idx + 1}`,
    })),
    btw: [],
    cursor: null,
    startedAt: 1699990000000,
  }
  // 1) Multi-part >48-row virtualized DM opened at tail must not latch earlierPartsMountedRef during preparing.
  await page.evaluate((payload) => {
    window.openChat('A', false, { parts: ['part-0'], earlier: payload })
  }, earlierPage)
  await page.waitForFunction(() => typeof window.deliver === 'function')
  await deliver(page, longHistory)
  await page.waitForSelector('[data-bt-vspacer="top"]', { timeout: 10000 })
  await page.waitForTimeout(250)
  const part1 = await page.evaluate(() => ({
    hasTopSpacer: Boolean(document.querySelector('[data-bt-vspacer="top"]')),
    hasEarlier: Boolean(document.querySelector('.bt-earlier')),
  }))
  assert.equal(part1.hasTopSpacer, true, JSON.stringify(part1))
  assert.equal(part1.hasEarlier, false, `virtualized DM must not mount EarlierParts while start > 0: ${JSON.stringify(part1)}`)

  // 2) Hidden >48-row paginated DM kept hidden past 180ms must not advance deferHead and trigger loadEarlier on reveal.
  const pagedHistory = historyOf(90, 'text')
  const page2 = await fixture(t)
  if (!page2) return
  await page2.evaluate(() => window.openChat('B', false, { hidden: true }))
  await page2.waitForFunction(() => typeof window.deliverPaged === 'function')
  await page2.evaluate(([data, opts]) => window.deliverPaged(data, opts), [pagedHistory, { tail: 220, pageSize: 40 }])
  await page2.waitForTimeout(350)
  assert.equal(await page2.evaluate(() => window.pageCalls.length), 0, 'hidden seat must not page while hidden')
  await page2.evaluate(() => window.setHidden(false))
  await page2.waitForSelector('[data-bt-vspacer="top"]', { timeout: 10000 })
  await page2.waitForTimeout(250)
  assert.equal(await page2.evaluate(() => window.pageCalls.length), 0, 'reveal during preparing must not trigger spurious auto-fill loadEarlier')
  await page2.close()
})

test('PR #3859 R11b: Classic rows stay visible while the rare-rows chunk is pending, fails, and retries', async t => {
  const page = await fixture(t)
  if (!page) return
  const records = historyOf(8, 'text')
  page.__chunkGate.match = /session-rare-rows/
  page.__chunkGate.mode = 'hold'
  await openChat(page, 'C1', false, { isClassic: true })
  await page.evaluate(([data, opts]) => window.deliver(data, opts), [records, {}])
  const classicRows = () => page.evaluate(() => document.querySelectorAll('.dsb-flow .dsb-dsh-asst, .dsb-flow .dsb-dsh-user').length)
  await page.waitForSelector('.dsb-flow .dsb-dsh-asst, .dsb-flow .dsb-dsh-user', { timeout: 5000 })
  const pendingRows = await classicRows()
  assert.ok(pendingRows > 0, `Classic rows must render while the chunk is pending, got ${pendingRows}`)

  // The chunk fails: the eager fallback must keep the conversation on screen.
  for (const route of page.__chunkGate.held.splice(0)) await route.abort()
  await page.waitForTimeout(250)
  const failedRows = await classicRows()
  assert.ok(failedRows > 0, `Classic rows must stay after a chunk failure, got ${failedRows}`)

  // A transient failure retries (attempt 1) and the grouping chunk then loads.
  page.__chunkGate.mode = 'allow'
  for (const route of page.__chunkGate.held.splice(0)) await route.abort()
  const deadline = Date.now() + 5000
  while (!page.__chunkGate.fulfilled && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50))
  assert.ok(page.__chunkGate.fulfilled > 0, 'Classic grouping chunk should retry after a transient failure')
  await page.waitForTimeout(250)
  assert.ok(await classicRows() > 0)
})

test('PR #3859 R11b: toggling showThinking keeps measured heights for unaffected rows', async t => {
  const page = await fixture(t)
  if (!page) return
  const records = historyOf(30, 'tall-code')
  await openChat(page, 'A', false, { thinking: false })
  await deliver(page, records)
  await page.waitForSelector('[data-bt-virtual]', { timeout: 10000 })
  const initial = await position(page)
  for (let s = 0; s <= 10; s += 1) {
    await page.locator('.dsb-scroll').evaluate((node, pos) => { node.scrollTop = pos }, Math.round((initial.end * s) / 10))
    await position(page)
  }
  await page.locator('.dsb-scroll').evaluate(node => { node.scrollTop = Math.round(node.scrollHeight * 0.5) })
  await position(page)
  const rowId = await visibleRowId(page)
  assert.ok(rowId)
  const before = await position(page, rowId)
  await page.evaluate(() => window.setThinking(true))
  await page.waitForTimeout(300)
  const after = await position(page, rowId)
  assert.ok(Math.abs(after.top - before.top) <= 2 && after.y !== null && Math.abs(after.y - before.y) <= 2,
    `showThinking toggle must not bounce the window: before=${JSON.stringify(before)} after=${JSON.stringify(after)}`)
})

test('PR #3859 R11b: a synchronous programmatic scroll event does not cancel the pending restore', async t => {
  const page = await fixture(t)
  if (!page) return
  const installSyncScroll = () => page.evaluate(() => {
    const node = document.querySelector('.dsb-scroll')
    if (!node || node.__syncScroll) return
    const desc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')
    Object.defineProperty(node, 'scrollTop', {
      configurable: true,
      get() { return desc.get.call(node) },
      set(value) { desc.set.call(node, value); node.dispatchEvent(new Event('scroll')) },
    })
    node.__syncScroll = true
  })
  const records = historyOf(120, 'text')
  await openChat(page, 'A')
  await page.waitForSelector('.dsb-scroll')
  await installSyncScroll()
  await deliver(page, records)
  await page.waitForSelector('[data-bt-virtual]', { timeout: 10000 })
  const initial = await position(page)
  for (let s = 0; s <= 10; s += 1) {
    await page.locator('.dsb-scroll').evaluate((node, pos) => { node.scrollTop = pos }, Math.round((initial.end * s) / 10))
    await position(page)
  }
  await page.locator('.dsb-scroll').evaluate(node => { node.scrollTop = Math.round(node.scrollHeight * 0.5) })
  await position(page)
  // A far jump saves its anchor before the rows there mount. This test is about restoring, so end
  // with the small scroll a reader makes and start from an anchor that is on screen.
  await page.locator('.dsb-scroll').evaluate(node => { node.scrollTop += 1 })
  await position(page)
  const cachedBefore = await page.evaluate(() => window.cached('A'))
  assert.ok(cachedBefore?.anchor, `expected a saved anchor: ${JSON.stringify(cachedBefore)}`)
  const anchor = cachedBefore.anchor
  assert.ok(Math.abs(anchor.offset) < 600, `the saved anchor must be on screen: ${JSON.stringify(anchor)}`)
  await openChat(page, 'B')
  await deliver(page, historyOf(4))
  await page.setViewportSize({ width: 520, height: 600 })
  await page.evaluate(() => { window.__oldScroller = document.querySelector('.dsb-scroll') })
  await openChat(page, 'A', true)
  await page.waitForFunction(() => {
    const node = document.querySelector('.dsb-scroll')
    return node && node !== window.__oldScroller
  })
  await installSyncScroll()
  await page.evaluate(([data]) => window.deliver(data), [records])
  await page.waitForSelector('[data-bt-virtual]', { timeout: 10000 })
  await page.waitForTimeout(350)
  const after = await page.evaluate((saved) => {
    const node = document.querySelector('.dsb-scroll')
    const attr = saved.kind === 'vrow' ? 'data-bt-vrow' : 'data-bt-message-id'
    const el = node.querySelector(`[${attr}="${saved.key}"]`)
    return {
      y: el ? el.getBoundingClientRect().top - node.getBoundingClientRect().top : null,
      following: node.dataset.btFollowingTail === 'true',
      cached: window.cached('A'),
    }
  }, anchor)
  assert.ok(!after.following && after.y !== null && Math.abs(after.y - anchor.offset) <= 4,
    `a sync programmatic scroll must keep the pending restore: before=${JSON.stringify(anchor)} after=${JSON.stringify(after)}`)
  assert.equal(after.cached?.anchor?.key, anchor.key, `programmatic restore must preserve the saved anchor: ${JSON.stringify(after.cached)}`)
})

test('PR #3859 R11b: a cross-part anchor catches up more than 20 pages of the current segment', async t => {
  const page = await fixture(t)
  if (!page) return
  const small = historyOf(8, 'text')
  const earlierPage = {
    items: Array.from({ length: 12 }, (_, idx) => ({
      kind: 'user',
      sessionId: 'part-0',
      seq: idx + 1,
      turn: idx + 1,
      time: 1699990000000 + idx * 1000,
      text: `Earlier part message ${idx + 1}: ` + 'Long context paragraph spanning several lines. '.repeat(8),
    })),
    btw: [],
    cursor: null,
    startedAt: 1699990000000,
  }
  await page.evaluate((payload) => {
    window.__earlierPayload = payload
    window.openChat('A', false, { parts: ['part-0'], earlier: payload })
  }, earlierPage)
  await page.waitForFunction(() => typeof window.deliver === 'function')
  await deliver(page, small)
  await page.waitForSelector('.bt-earlier [data-bt-message-session="part-0"][data-bt-message-id="event:5"]', { timeout: 10000 })
  await position(page)
  const before = await page.evaluate(async () => {
    const node = document.querySelector('.dsb-scroll')
    const el = node.querySelector('.bt-earlier [data-bt-message-session="part-0"][data-bt-message-id="event:5"]')
    node.scrollTop = Math.max(0, node.scrollTop + (el.getBoundingClientRect().top - node.getBoundingClientRect().top) + 12)
    node.dispatchEvent(new Event('scroll'))
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    return {
      y: el.getBoundingClientRect().top - node.getBoundingClientRect().top,
      cached: window.cached('A'),
    }
  })
  assert.equal(before.cached?.anchor?.session, 'part-0', JSON.stringify(before))
  assert.equal(before.cached?.anchor?.key, 'event:5', JSON.stringify(before))

  await openChat(page, 'B')
  await page.waitForTimeout(80)
  const big = historyOf(260, 'text')
  await page.evaluate(() => window.openChat('A', true, { parts: ['part-0'], earlier: window.__earlierPayload }))
  await page.waitForFunction(() => typeof window.deliver === 'function')
  await page.evaluate(([data, opts]) => window.deliverPaged(data, opts), [big, { pageSize: 40, tail: 40 }])
  await page.waitForSelector('.bt-earlier [data-bt-message-session="part-0"][data-bt-message-id="event:5"]', { timeout: 15000 })
  await page.waitForTimeout(250)
  const after = await page.evaluate(() => {
    const node = document.querySelector('.dsb-scroll')
    const el = node.querySelector('.bt-earlier [data-bt-message-session="part-0"][data-bt-message-id="event:5"]')
    return {
      y: el.getBoundingClientRect().top - node.getBoundingClientRect().top,
      pages: window.pageCalls.length,
    }
  })
  assert.ok(after.pages > 20, `cross-part catch-up must page past the 20-page restore budget, got ${after.pages}`)
  assert.ok(after.y !== null && Math.abs(after.y - before.y) <= 4,
    `cross-part anchor must restore the exact row offset: before=${JSON.stringify(before)} after=${JSON.stringify(after)}`)
})

test('PR #3859 R14: ClassicGroupedRows caches module across remounts and defers cold restore until folded', async t => {
  const page = await fixture(t)
  if (!page) return
  const classicToolHistory = (turns, callsPerTurn = 6) => {
    const records = []
    const push = (type, data) => {
      const seq = records.length + 1
      records.push({ type: 'event', event: { type, data, seq, time: 1700000000000 + seq * 1000 } })
    }
    for (let turn = 1; turn <= turns; turn += 1) {
      push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: `Classic prompt ${turn}: ` + 'Detailed user question line. '.repeat(6) }] })
      push('turn/start', { turn })
      for (let call = 1; call <= callsPerTurn; call += 1) {
        const callId = `c-${turn}-${call}`
        push('tool/call', { turn, step: call, id: callId, name: 'read_file', arguments: { path: `src/file-${turn}-${call}.js` } })
        push('tool/result', { turn, step: call, id: callId, name: 'read_file', output: `Content for ${callId}\n`.repeat(6) })
      }
      push('assistant/message', { turn, step: callsPerTurn + 1, message: { content: [{ type: 'text', text: `Classic reply ${turn}: ` + 'Summary paragraph after tool calls. '.repeat(8) }] } })
      push('turn/end', { turn, reason: { kind: 'done' } })
    }
    return records
  }
  const recordsA = classicToolHistory(10, 6)
  const recordsB = classicToolHistory(4, 2)

  // First load Classic session A, wait for TurnProcessBar folding, scroll to mid-history.
  await openChat(page, 'CA', false, { isClassic: true, remount: true })
  await page.evaluate(([data, opts]) => window.deliver(data, opts), [recordsA, {}])
  await page.waitForSelector('.dsb-turn-proc', { timeout: 10000 })
  await position(page)
  const before = await page.evaluate(async () => {
    const node = document.querySelector('.dsb-scroll')
    node.scrollTop = Math.round((node.scrollHeight - node.clientHeight) * 0.45)
    node.dispatchEvent(new Event('scroll'))
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const cached = window.cached('CA')
    const el = cached?.anchor?.key ? node.querySelector(`[data-bt-message-id="${cached.anchor.key}"]`) : null
    return {
      top: node.scrollTop,
      end: node.scrollHeight - node.clientHeight,
      y: el ? el.getBoundingClientRect().top - node.getBoundingClientRect().top : null,
      cached,
      procCount: document.querySelectorAll('.dsb-turn-proc').length,
    }
  })
  assert.ok(before.procCount >= 10, `expected folded TurnProcessBars, got ${before.procCount}`)
  assert.equal(before.cached?.atBottom, false, JSON.stringify(before))
  assert.ok(before.cached?.anchor?.key, JSON.stringify(before))

  // Switch to Classic session B (keyed remount) and back to CA (keyed remount).
  // Watch the DOM across remount to prove ungrouped fallback tool cards never flash.
  await openChat(page, 'CB', false, { isClassic: true, remount: true })
  await page.evaluate(([data, opts]) => window.deliver(data, opts), [recordsB, {}])
  await page.waitForSelector('.dsb-turn-proc', { timeout: 5000 })

  await page.evaluate(() => {
    window.__sawUngroupedTool = false
    window.__remountObserver = new MutationObserver(() => {
      const flow = document.querySelector('.dsb-flow')
      if (!flow) return
      for (const tool of flow.querySelectorAll('.dsb-tool')) {
        if (!tool.closest('.dsb-turn-proc')) window.__sawUngroupedTool = true
      }
    })
    window.__remountObserver.observe(document.body, { childList: true, subtree: true })
  })
  await openChat(page, 'CA', false, { isClassic: true, remount: true })
  await page.waitForSelector('.dsb-turn-proc', { timeout: 5000 })
  await page.waitForTimeout(200)
  const after = await page.evaluate((anchorKey) => {
    window.__remountObserver?.disconnect()
    const node = document.querySelector('.dsb-scroll')
    const el = node.querySelector(`[data-bt-message-id="${anchorKey}"]`)
    return {
      top: node.scrollTop,
      end: node.scrollHeight - node.clientHeight,
      y: el ? el.getBoundingClientRect().top - node.getBoundingClientRect().top : null,
      cached: window.cached('CA'),
      procCount: document.querySelectorAll('.dsb-turn-proc').length,
      sawUngroupedTool: window.__sawUngroupedTool,
    }
  }, before.cached.anchor.key)
  assert.equal(after.sawUngroupedTool, false, `cached ClassicGroupedRows must render folded on frame 1 without ungrouped flash: ${JSON.stringify(after)}`)
  assert.ok(after.procCount >= 10, `remounted Classic chat must keep folded TurnProcessBars: ${JSON.stringify(after)}`)
  assert.equal(after.cached?.atBottom, false, `Classic session switch must not snap to bottom: ${JSON.stringify(after)}`)
  assert.equal(after.cached?.anchor?.key, before.cached.anchor.key, `Classic remount must preserve anchor key: before=${JSON.stringify(before)} after=${JSON.stringify(after)}`)
  assert.ok(after.y !== null && Math.abs(after.y - before.y) <= 4,
    `Classic remount must restore mid-history anchor: before=${JSON.stringify(before)} after=${JSON.stringify(after)}`)
})

test('keyed remount restores mid-history position for short 1:1 DM without frame-1 pinTail flash', async t => {
  const page = await fixture(t)
  if (!page) return
  // 10 turns = 40 committed rows (<= VIRTUAL_THRESHOLD 48), so bubbles use content-visibility: auto.
  const shortDm = historyOf(10, 'tall-code')
  await openChat(page, 'SD', false, { remount: true })
  await deliver(page, shortDm)
  await position(page)
  const before = await page.evaluate(async () => {
    const node = document.querySelector('.dsb-scroll')
    const target = Math.round((node.scrollHeight - node.clientHeight) * 0.72)
    node.scrollTop = target
    node.dispatchEvent(new Event('scroll'))
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    return { top: node.scrollTop, end: node.scrollHeight - node.clientHeight }
  })
  assert.ok(before.end > 1000 && before.top > 500, JSON.stringify(before))
  await page.waitForTimeout(100)
  const settledBefore = await page.evaluate(() => {
    const node = document.querySelector('.dsb-scroll')
    const rows = [...node.querySelectorAll('[data-bt-message-id]')]
    const box = node.getBoundingClientRect()
    const vis = rows.find((el) => {
      const r = el.getBoundingClientRect()
      return r.height > 0 && r.bottom > box.top && r.top < box.bottom
    })
    return {
      top: node.scrollTop,
      end: node.scrollHeight - node.clientHeight,
      msgId: vis?.dataset.btMessageId ?? null,
      y: vis ? vis.getBoundingClientRect().top - box.top : null,
    }
  })
  assert.ok(settledBefore.msgId, JSON.stringify(settledBefore))

  await openChat(page, 'B', false, { remount: true })
  await deliver(page, historyOf(4, 'text'))
  const cached = await page.evaluate(() => window.cached('SD'))
  assert.equal(cached?.atBottom, false, JSON.stringify(cached))

  // Spy on scrollTop assignments across the keyed remount so we catch a frame-1 pinTail jump
  // inside child SessionTranscript useLayoutEffect before parent Transcript useLayoutEffect runs.
  await page.evaluate(() => {
    window.__scrollWritesOnRemount = []
    window.__followAttrWritesOnRemount = []
    const desc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')
    window.__origScrollTopDesc = desc
    Object.defineProperty(Element.prototype, 'scrollTop', {
      configurable: true,
      get() { return desc.get.call(this) },
      set(value) {
        if (this.classList?.contains('dsb-scroll')) {
          const end = Math.max(0, this.scrollHeight - this.clientHeight)
          window.__scrollWritesOnRemount.push({ value, end, following: this.dataset.btFollowingTail })
        }
        return desc.set.call(this, value)
      },
    })
    const origSetAttr = Element.prototype.setAttribute
    window.__origSetAttr = origSetAttr
    Element.prototype.setAttribute = function (name, val) {
      if (name === 'data-bt-following-tail' && this.classList?.contains('dsb-scroll')) {
        window.__followAttrWritesOnRemount.push(val)
      }
      return origSetAttr.call(this, name, val)
    }
  })
  await openChat(page, 'SD', false, { remount: true })
  await page.waitForSelector('.dsb-flow[aria-busy="false"] .bt-umsg')
  const restored = await position(page, settledBefore.msgId)
  const spy = await page.evaluate(() => {
    if (window.__origScrollTopDesc) Object.defineProperty(Element.prototype, 'scrollTop', window.__origScrollTopDesc)
    if (window.__origSetAttr) Element.prototype.setAttribute = window.__origSetAttr
    return { writes: window.__scrollWritesOnRemount, attrs: window.__followAttrWritesOnRemount }
  })
  assert.equal(
    spy.attrs.includes('true'),
    false,
    `short DM keyed remount must initialize follow=false from cache on render 1 (got ${JSON.stringify(spy.attrs)})`,
  )
  assert.equal(
    spy.writes.some(w => w.following === 'true' && w.end > 0 && Math.abs(w.value - w.end) <= 2),
    false,
    `short DM keyed remount must not call pinTail on frame 1 before restoring cache: ${JSON.stringify(spy)}`,
  )
  assert.ok(
    !restored.following
      && Math.abs(restored.top - settledBefore.top) <= 6
      && restored.y !== null
      && Math.abs(restored.y - settledBefore.y) <= 6,
    `short DM keyed remount drifted: before=${JSON.stringify(settledBefore)} restored=${JSON.stringify(restored)}`,
  )
})

test('keyed remount restores mid-history position for long virtualized 1:1 DM without follow-true flash', async t => {
  const page = await fixture(t)
  if (!page) return
  const longDm = historyOf(70, 'tall-code')
  await openChat(page, 'LD', false, { remount: true })
  await deliver(page, longDm)
  await page.waitForSelector('[data-bt-virtual]')
  let initial = await position(page)
  for (let s = 0; s <= 10; s += 1) {
    await page.locator('.dsb-scroll').evaluate((node, pos) => { node.scrollTop = pos }, Math.round((initial.end * s) / 10))
    initial = await position(page)
  }
  await page.locator('.dsb-scroll').evaluate((node, pos) => { node.scrollTop = pos }, Math.round(initial.end * 0.45))
  await position(page)
  const midId = await page.evaluate(() => {
    const node = document.querySelector('.dsb-scroll')
    const box = node.getBoundingClientRect()
    const rows = [...node.querySelectorAll('[data-bt-message-id]')].filter((el) => {
      const r = el.getBoundingClientRect()
      return r.height > 0 && r.bottom > box.top && r.top < box.bottom
    })
    return rows[0]?.dataset.btMessageId ?? null
  })
  assert.ok(midId)
  const before = await position(page, midId)
  assert.ok(!before.following && before.y !== null)

  await openChat(page, 'B', false, { remount: true })
  await deliver(page, historyOf(4, 'text'))
  const cached = await page.evaluate(() => window.cached('LD'))
  assert.equal(cached?.atBottom, false, JSON.stringify(cached))

  await page.evaluate(() => {
    window.__followAttrWritesOnRemount = []
    const origSetAttr = Element.prototype.setAttribute
    window.__origSetAttr = origSetAttr
    Element.prototype.setAttribute = function (name, val) {
      if (name === 'data-bt-following-tail' && this.classList?.contains('dsb-scroll')) {
        window.__followAttrWritesOnRemount.push(val)
      }
      return origSetAttr.call(this, name, val)
    }
  })
  await openChat(page, 'LD', false, { remount: true })
  await deliver(page, longDm)
  await page.waitForSelector('[data-bt-virtual]')
  const restored = await position(page, midId)
  const attrs = await page.evaluate(() => {
    if (window.__origSetAttr) Element.prototype.setAttribute = window.__origSetAttr
    return window.__followAttrWritesOnRemount
  })
  assert.equal(attrs.includes('true'), false, `long DM keyed remount must initialize follow=false from cache on render 1 (got ${JSON.stringify(attrs)})`)
  assert.ok(
    !restored.following
      && Math.abs(restored.top - before.top) <= 6
      && restored.y !== null
      && Math.abs(restored.y - before.y) <= 6,
    `long DM keyed remount failed: before=${JSON.stringify(before)} restored=${JSON.stringify(restored)}`,
  )
})

test('keyed remount restores mid-history position for short and long group chats without follow-true flash', async t => {
  for (const [label, count] of [['short room (12)', 12], ['long room (40)', 40]]) {
    const page = await fixture(t)
    if (!page) return
    const roomItems = Array.from({ length: count }, (_, idx) => ({
      id: `rm-${idx + 1}`,
      seq: idx + 1,
      kind: idx % 2 === 0 ? 'user' : 'bot',
      botId: 'b1',
      name: 'Bot',
      text: idx % 2 === 0
        ? `Room prompt ${idx + 1}\n\n` + 'Detailed room context line with formatting. '.repeat(8)
        : `Room reply ${idx + 1}\n\n` + Array.from({ length: 6 }, (_, p) => `Paragraph ${p + 1}: ` + 'Long room reply text for intrinsic height delta. '.repeat(4)).join('\n\n'),
      time: 1700000000000 + (idx + 1) * 1000,
    }))
    await openChat(page, 'RM', false, { isRoom: true, remount: true })
    await page.evaluate(items => window.deliverRoom(items), roomItems)
    await page.waitForSelector('.dsb-flow[aria-busy="false"] .bt-urow')
    const init = await position(page)
    await page.locator('.dsb-scroll').evaluate((node, pos) => { node.scrollTop = pos }, Math.round(init.end * 0.4))
    await position(page)
    const midId = await page.evaluate(() => {
      const node = document.querySelector('.dsb-scroll')
      const box = node.getBoundingClientRect()
      const rows = [...node.querySelectorAll('[data-bt-message-id]')].filter((el) => {
        const r = el.getBoundingClientRect()
        return r.height > 0 && r.bottom > box.top && r.top < box.bottom
      })
      return rows[0]?.dataset.btMessageId ?? null
    })
    assert.ok(midId, `${label}: expected visible anchor`)
    const before = await position(page, midId)
    assert.ok(!before.following && before.y !== null, `${label}: ${JSON.stringify(before)}`)

    await openChat(page, 'B', false, { remount: true })
    await deliver(page, historyOf(4, 'text'))
    const cached = await page.evaluate(() => window.cached('RM'))
    assert.equal(cached?.atBottom, false, `${label}: ${JSON.stringify(cached)}`)

    await page.evaluate(() => {
      window.__followAttrWritesOnRemount = []
      const origSetAttr = Element.prototype.setAttribute
      window.__origSetAttr = origSetAttr
      Element.prototype.setAttribute = function (name, val) {
        if (name === 'data-bt-following-tail' && this.classList?.contains('dsb-scroll')) {
          window.__followAttrWritesOnRemount.push(val)
        }
        return origSetAttr.call(this, name, val)
      }
    })
    await openChat(page, 'RM', false, { isRoom: true, remount: true })
    await page.waitForSelector('.dsb-flow[aria-busy="false"] .bt-urow')
    const restored = await position(page, midId)
    const attrs = await page.evaluate(() => {
      if (window.__origSetAttr) Element.prototype.setAttribute = window.__origSetAttr
      return window.__followAttrWritesOnRemount
    })
    assert.equal(attrs.includes('true'), false, `${label}: keyed remount must initialize follow=false from cache on render 1 (got ${JSON.stringify(attrs)})`)
    assert.ok(
      !restored.following
        && Math.abs(restored.top - before.top) <= 6
        && restored.y !== null
        && Math.abs(restored.y - before.y) <= 6,
      `${label} keyed remount drifted: before=${JSON.stringify(before)} restored=${JSON.stringify(restored)}`,
    )
    await page.close()
  }
})

test('steady live group messages during anchor paging do not abandon or starve the restore', async t => {
  const page = await fixture(t)
  if (!page) return
  const items = Array.from({ length: 40 }, (_, idx) => ({
    id: `rm-${idx + 1}`,
    seq: idx + 1,
    kind: idx % 2 === 0 ? 'user' : 'bot',
    botId: 'b1',
    name: 'Bot',
    text: `Room message ${idx + 1}\n\n` + 'Detailed room context line with formatting. '.repeat(12),
    time: 1700000000000 + (idx + 1) * 1000,
  }))
  const reply = async (slice, extra = {}) => {
    await page.waitForFunction(() => typeof window.deliverRoom === 'function')
    return page.evaluate(([data, opts]) => {
      const request = window.roomRequest
      window.deliverRoom(data, opts)
      return request
    }, [slice, extra])
  }
  const cursorAt = beforeSeq => ({ cursor: { part: 0, beforeSeq } })

  await openChat(page, 'RL', false, { isRoom: true, remount: true })
  await reply(items)
  await page.waitForSelector('.dsb-flow[aria-busy="false"] .bt-urow')
  const init = await position(page)
  await page.locator('.dsb-scroll').evaluate((node, pos) => { node.scrollTop = pos }, Math.round(init.end * 0.2))
  await position(page)
  const anchorId = await visibleRowId(page)
  const before = await position(page, anchorId)
  assert.ok(!before.following && before.y !== null, JSON.stringify({ anchorId, before }))

  await openChat(page, 'B', false, { remount: true })
  await deliver(page, historyOf(4, 'text'))
  // Come back with only the newest page loaded, so the restore has to page backward.
  await openChat(page, 'RL', true, { isRoom: true, remount: true })
  await reply(items.slice(30), cursorAt(31))
  await page.waitForFunction(() => typeof window.deliverRoom === 'function')
  await page.evaluate(() => window.emitFeed('room', { roomId: 'RL' }))
  assert.equal((await reply(items.slice(20, 30), cursorAt(21))).cursor?.beforeSeq, 31)
  // Messages keep arriving, so every refresh already has another one queued behind it.
  // Older pages must still get their turn in between.
  for (const [from, to] of [[10, 20], [0, 10]]) {
    await page.waitForFunction(() => typeof window.deliverRoom === 'function')
    await page.waitForTimeout(150)
    await page.evaluate(() => window.emitFeed('room', { roomId: 'RL' }))
    const refresh = await reply([], { incremental: true, ...cursorAt(to + 1) })
    assert.equal(refresh.cursor, undefined, JSON.stringify(refresh))
    const older = await reply(items.slice(from, to), from > 0 ? cursorAt(from + 1) : {})
    assert.equal(older.cursor?.beforeSeq, to + 1, `live refreshes starved the restore: ${JSON.stringify(older)}`)
  }
  await page.waitForSelector(`[data-bt-message-id="${anchorId}"]`)
  const restored = await position(page, anchorId)
  assert.ok(
    !restored.following && restored.y !== null && Math.abs(restored.y - before.y) <= 6,
    `restore was abandoned: ${JSON.stringify({ anchorId, before, restored })}`,
  )
})

test('evicted long DM whose missing anchor exhausts MAX_RESTORE_PAGES falls back to oldest loaded edge instead of bottom', async t => {
  const page = await fixture(t)
  if (!page) return
  const full = historyOf(70, 'tall-code')
  await openChat(page, 'EX', false, { remount: true })
  await deliver(page, full)
  await page.waitForSelector('[data-bt-virtual]')
  await page.locator('.dsb-scroll').evaluate(() => { document.querySelector('.dsb-scroll').scrollTop = 2000 })
  await position(page)
  const saved = await page.evaluate(() => {
    const node = document.querySelector('.dsb-scroll')
    return { top: node.scrollTop, end: node.scrollHeight - node.clientHeight }
  })
  assert.ok(saved.top >= 1500 && saved.end > saved.top + 500, JSON.stringify(saved))

  await openChat(page, 'B', false, { remount: true })
  await deliver(page, historyOf(4, 'text'))
  // Return with a shifted partial tail window (>20 pages remaining) whose saved anchor is missing
  // so paging exhausts MAX_RESTORE_PAGES while hasMore is still true.
  const shifted = historyOf(30, 'text').map(r => ({ ...r, event: { ...r.event, seq: r.event.seq + 5000 } }))
  await openChat(page, 'EX', true, { remount: true })
  await page.evaluate(data => window.deliverPaged(data, { tail: 4, pageSize: 1 }), shifted)
  await page.waitForFunction(() => window.pageCalls.length >= window.MAX_RESTORE_PAGES, null, { timeout: 15000 })
  await page.waitForTimeout(300)
  const settled = await position(page)
  assert.ok(
    !settled.following && settled.top <= 1,
    `partial-tail exhaustion must land at the oldest loaded edge (0) instead of bottom (end=${settled.end}): ${JSON.stringify(settled)}`,
  )
})

test('a missing cross-part anchor lands at the oldest loaded edge when earlier parts still have pages', async t => {
  const page = await fixture(t)
  if (!page) return
  const current = historyOf(8, 'text')
  await page.evaluate(() => {
    const items = from => Array.from({ length: 12 }, (_, idx) => ({
      kind: 'user',
      sessionId: 'part-0',
      seq: from + idx,
      turn: from + idx,
      time: 1699990000000 + (from + idx) * 1000,
      text: `Earlier message ${from + idx}: ` + 'Long context paragraph spanning several lines. '.repeat(8),
    }))
    // Every page has another one behind it, so the restore always runs out of budget first.
    window.__earlierPageFrom = (_sessionId, cursor) => {
      const from = (cursor?.beforeSeq ?? 9000) - 12
      return { items: items(from), btw: [], cursor: { part: 0, beforeSeq: from }, startedAt: 1699990000000 }
    }
    window.__earlierLoader = window.__earlierPageFrom
    window.openChat('A', false, { parts: ['part-0'], earlier: true })
  })
  await page.waitForFunction(() => typeof window.deliver === 'function')
  await deliver(page, current)
  await page.waitForSelector('.bt-earlier [data-bt-message-id="event:8994"]', { timeout: 10000 })
  await position(page)
  const cached = await page.evaluate(async () => {
    const node = document.querySelector('.dsb-scroll')
    const el = node.querySelector('.bt-earlier [data-bt-message-id="event:8994"]')
    node.scrollTop += el.getBoundingClientRect().top - node.getBoundingClientRect().top + 12
    node.dispatchEvent(new Event('scroll'))
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
    return window.cached('A')
  })
  assert.equal(cached?.anchor?.key, 'event:8994', JSON.stringify(cached))
  assert.ok(cached.scrollTop > 200, JSON.stringify(cached))

  await openChat(page, 'B')
  await page.waitForTimeout(80)
  await page.evaluate(() => {
    window.earlierCalls = []
    // The saved message is gone from the history that comes back.
    // Landing at the top asks for one more page; hold it so the landing position itself is checked.
    window.__earlierLoader = (id, cursor) => (window.earlierCalls.length > 21
      ? new Promise(() => {})
      : window.__earlierPageFrom(id, { beforeSeq: cursor?.beforeSeq ?? 5000 }))
    window.openChat('A', true, { parts: ['part-0'], earlier: true })
  })
  await page.waitForFunction(() => typeof window.deliver === 'function')
  await deliver(page, current)
  await page.waitForFunction(() => window.earlierCalls.length >= 21, null, { timeout: 20000 })
  await page.waitForTimeout(250)
  const after = await position(page)
  assert.ok(!after.following && after.top <= 4, `expected the oldest loaded edge: ${JSON.stringify({ cached, after })}`)
})

test('keyed remount preserves messageJump priority over cached scroll restore', async t => {
  const page = await fixture(t)
  if (!page) return
  const longDm = historyOf(60, 'text')
  await openChat(page, 'MJ', false, { remount: true })
  await deliver(page, longDm)
  await page.waitForSelector('[data-bt-virtual]')
  await page.locator('.dsb-scroll').evaluate(() => { document.querySelector('.dsb-scroll').scrollTop = 2200 })
  await position(page)
  await openChat(page, 'B', false, { remount: true })
  await deliver(page, historyOf(4, 'text'))

  // In historyOf(60, 'text'), turn 6 user/message is event:21 (4 events per turn).
  await openChat(page, 'MJ', true, { remount: true })
  await page.evaluate(() => window.jumpTo('event:21'))
  await deliver(page, longDm)
  const row = page.locator('[data-bt-message-id="event:21"].bt-message-jump')
  await row.waitFor()
  const jumped = await position(page, 'event:21')
  assert.ok(!jumped.following && jumped.y !== null, JSON.stringify(jumped))
})
