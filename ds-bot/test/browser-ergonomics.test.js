import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { isCoreMutablePromptSection } from '../src/host/cache-prefix.js'
import { runToolLoop } from '../src/host/browser/loop.js'
import { runIsolatedScript } from '../src/host/browser/script-runner.js'
import { compactAriaSnapshot, createSession } from '../src/host/browser/session.js'

function mockPage({ yaml, url = 'https://example.test/app', title = 'App', onHover, onSelect, onFill, onInsertText, onEvaluate } = {}) {
  let currentYaml = typeof yaml === 'function' ? yaml() : (yaml ?? '- button "Go" [ref=e1]')
  let currentUrl = url
  let closed = false
  const page = new EventEmitter()
  Object.assign(page, {
    setYaml(next) { currentYaml = next },
    setUrl(next) { currentUrl = next },
    setDefaultTimeout() {},
    setDefaultNavigationTimeout() {},
    isClosed: () => closed,
    url: () => currentUrl,
    title: async () => title,
    ariaSnapshot: async () => (typeof currentYaml === 'function' ? currentYaml() : currentYaml),
    waitForLoadState: async () => {},
    goto: async (nextUrl) => { currentUrl = nextUrl },
    locator: (selector) => ({
      count: async () => 1,
      evaluate: async (fn, arg) => (onEvaluate ? onEvaluate(fn, arg, selector) : null),
      click: async () => {},
      hover: async () => { onHover?.() },
      fill: async (text) => {
        if (onFill) return onFill(text)
      },
      press: async () => {},
      selectOption: async (values) => {
        if (onSelect) return onSelect(values)
      },
    }),
    keyboard: {
      press: async () => {},
      insertText: async (text) => { onInsertText?.(text) },
    },
    mouse: { wheel: async () => {} },
    screenshot: async () => Buffer.from('fake-jpeg'),
    close: async () => { closed = true; page.emit('close') },
  })
  const context = new EventEmitter()
  context.pages = () => (closed ? [] : [page])
  context.cookies = async () => []
  context.close = async () => { await page.close() }
  return { page, context }
}

test('compactAriaSnapshot trims pointer noise, folds links, unwraps bare generics, and preserves interactive refs', () => {
  const raw = [
    '- generic [ref=e1]:',
    '  - generic [ref=e2]:',
    '    - heading "Catalog" [level=1] [ref=e3]',
    '    - paragraph [ref=e4]: Hello world',
    '    - generic [ref=e5]: Direct text node',
    '    - generic [ref=e6] [cursor=pointer]: Clickable card',
    '    - link "Next" [ref=e7] [cursor=pointer]:',
    '      - /url: /page/2',
    '    - button "Submit" [ref=e8] [cursor=pointer]',
    '    - region "Accordion" [expanded=false] [ref=e9]',
    '    - listitem "Current" [active] [ref=e10]',
  ].join('\n')
  const compacted = compactAriaSnapshot(raw)
  assert.doesNotMatch(compacted, /\[cursor=pointer\]/)
  assert.doesNotMatch(compacted, /- generic:/)
  assert.doesNotMatch(compacted, /\[ref=e3\]/)
  assert.doesNotMatch(compacted, /\[ref=e4\]/)
  assert.match(compacted, /- generic \[ref=e5\]: Direct text node/)
  assert.match(compacted, /- generic \[ref=e6\]: Clickable card/)
  assert.match(compacted, /- link "Next" \[ref=e7\] -> \/page\/2/)
  assert.match(compacted, /- button "Submit" \[ref=e8\]/)
  assert.match(compacted, /- region "Accordion" \[expanded=false\] \[ref=e9\]/)
  assert.match(compacted, /- listitem "Current" \[active\] \[ref=e10\]/)
})

test('snapshotText supports query search (including multi-word cross-line) and from pagination', async () => {
  const fillers = Array.from({ length: 1200 }, (_, i) => `- paragraph: Filler entry ${i} ${'x'.repeat(30)}`)
  const fullYaml = [
    ...fillers,
    '- heading "Bottom Member Offer" [level=2]',
    '- paragraph: Bottom Coupon Code DEEP-904',
    '- button "Claim Offer" [ref=e999]',
  ].join('\n')
  const { page, context } = mockPage({ yaml: fullYaml })
  const session = createSession({ context, page, botId: 'b1' })

  const head = await session.snapshotText()
  assert.match(head, /snapshot cut at 40000 characters/)
  assert.match(head, /from: \d+/)
  assert.doesNotMatch(head, /DEEP-904/)

  const exactHit = await session.snapshotText({ query: 'DEEP-904' })
  assert.match(exactHit, /DEEP-904/)
  assert.match(exactHit, /\[ref=e999\]/)

  const crossLineHit = await session.snapshotText({ query: 'Coupon Code Claim Offer' })
  assert.match(crossLineHit, /DEEP-904/)
  assert.match(crossLineHit, /Claim Offer/)

  const tail = await session.snapshotText({ from: fullYaml.length - 500 })
  assert.match(tail, /snapshot characters \d+/)
  assert.match(tail, /DEEP-904/)
  await session.close()
})

test('same-URL in-page action on a large page returns an incremental diff instead of re-sending the whole page', async () => {
  const baseLines = Array.from({ length: 220 }, (_, i) => `- button "Item ${i}" [ref=e${i + 1}] ${'a'.repeat(25)}`)
  const { page, context } = mockPage({ yaml: baseLines.join('\n') })
  const session = createSession({ context, page, botId: 'b1', downloadGraceMs: 10 })

  const initial = await session.open('https://example.test/big')
  assert.ok(initial.length > 6_000)

  page.setYaml([...baseLines, '- paragraph: CLAIMED-618'].join('\n'))
  const afterClick = await session.click('e1')
  assert.match(afterClick, /incremental update on same page/)
  assert.match(afterClick, /CLAIMED-618/)
  assert.ok(afterClick.length < 1_500, `expected concise diff, got ${afterClick.length} chars`)
  await session.close()
})

test('hover, custom text widget guidance, and custom dropdown guidance work cleanly without focus-based typing', async () => {
  let hovered = false
  let inserted = ''
  const { page, context } = mockPage({
    yaml: '- button "Menu" [ref=e1]\n- combobox "Region" [ref=e2]\n- textbox "Note" [ref=e3]',
    onHover: () => { hovered = true },
    onSelect: () => { throw new Error('locator.selectOption: Error: Element is not a <select> element') },
    onFill: () => { throw new Error('locator.fill: Error: Element is not an <input>, <textarea> or [contenteditable] element') },
    onInsertText: text => { inserted = text },
    onEvaluate: (fn) => (fn.name === 'inspectWrappedEditable' ? 'custom-widget' : null),
  })
  const session = createSession({ context, page, botId: 'b1', downloadGraceMs: 10 })

  await session.click('e1', { hover: true })
  assert.equal(hovered, true)

  await assert.rejects(
    session.type('e3', 'Priority note'),
    /custom text widget, not a native input/,
  )
  assert.equal(inserted, '')

  await assert.rejects(
    session.select('e2', ['Osaka']),
    /custom dropdown, not a native <select>.*browser_click/,
  )
  await session.close()
})

test('runToolLoop nudges zero-tool preamble, locks tools after handoff, and wraps up on maxSteps', async () => {
  const calls = []
  let turn = 0
  const result = await runToolLoop({
    goal: 'Check page',
    system: 'Browse',
    maxSteps: 4,
    tools: [
      { name: 'browser_open', description: '', parameters: {}, execute: async () => 'opened' },
      { name: 'browser_handoff', description: '', parameters: {}, execute: async () => 'Waiting for the user (login).' },
    ],
    complete: async ({ tools }) => {
      turn += 1
      calls.push(tools.length)
      if (turn === 1) return { choices: [{ message: { content: "I'll start by opening the page." } }] }
      if (turn === 2) return { choices: [{ message: { tool_calls: [{ id: 'c1', function: { name: 'browser_open', arguments: '{}' } }] } }] }
      if (turn === 3) return { choices: [{ message: { tool_calls: [{ id: 'c2', function: { name: 'browser_handoff', arguments: '{}' } }] } }] }
      return { choices: [{ message: { content: 'Please sign in in the browser.' } }] }
    },
  })
  assert.equal(result.stopped, 'answer')
  assert.equal(result.answer, 'Please sign in in the browser.')
  assert.equal(result.trace.map(t => t.name).join(','), 'browser_open,browser_handoff')
  // Post-handoff turn must have no tools so the model cannot call browser_resume.
  assert.equal(calls.at(-1), 0)

  // maxSteps graceful wrap-up returns a synthesized answer instead of empty string.
  let wrapTurn = 0
  const wrapped = await runToolLoop({
    goal: 'Loop',
    system: 'Browse',
    maxSteps: 1,
    tools: [{ name: 'browser_open', description: '', parameters: {}, execute: async () => 'price 999' }],
    complete: async ({ tools }) => {
      wrapTurn += 1
      if (wrapTurn === 1) return { choices: [{ message: { tool_calls: [{ id: 'c1', function: { name: 'browser_open', arguments: '{}' } }] } }] }
      assert.equal(tools.length, 0)
      return { choices: [{ message: { content: 'Observed price 999.' } }] }
    },
  })
  assert.equal(wrapped.stopped, 'max-steps')
  assert.equal(wrapped.answer, 'Observed price 999.')
})

test('script runner serializes returned objects as JSON, captures console.log, and rejects unknown tabs actions without closing tabs', async () => {
  assert.equal(await runIsolatedScript('return { a: 1, b: [2, 3] }', {}), '{"a":1,"b":[2,3]}')
  assert.equal(await runIsolatedScript('JSON.stringify = () => "hacked"; return { ok: true }', {}), '{"ok":true}')
  assert.equal(await runIsolatedScript('console.log("line1"); console.log({ x: 2 })', {}), 'line1\n{"x":2}')

  const { page: tab0, context } = mockPage({ yaml: '- link "Alpha" [ref=e1]', url: 'https://a.test/' })
  const { page: tab1 } = mockPage({ yaml: '- link "Beta" [ref=e2]', url: 'https://b.test/' })
  let tab0Closed = false
  let tab1Closed = false
  tab0.close = async () => { tab0Closed = true }
  tab1.close = async () => { tab1Closed = true }
  context.pages = () => [tab0, tab1]
  const session = createSession({ context, page: tab1, botId: 'b1', downloadGraceMs: 10 })

  const switched = await session.runScript('return await tabs("switch", 0)')
  assert.match(switched, /Alpha/)
  assert.equal(tab0Closed, false)
  assert.equal(tab1Closed, false)

  await assert.rejects(
    session.runScript('await tabs("bogus", 0)'),
    /Unknown tabs action "bogus"/,
  )
  assert.equal(tab0Closed, false)
  assert.equal(tab1Closed, false)

  const found = await session.runScript('return await findRef("Alpha", "link")')
  assert.equal(found, 'e1')

  const fallbackSnap = await session.runScript('await snapshot()')
  assert.match(fallbackSnap, /Alpha/)

  const shotFallback = await session.runScript('await screenshot()')
  assert.match(shotFallback, /Screenshot captured/)
  await session.close()
})

test('cache-prefix treats plugin slot prompt sections as volatile pinnable', () => {
  assert.equal(isCoreMutablePromptSection('ds-bot-plugin-slot-browser'), false)
})

test('script runner isolates wait helper from setTimeout and survives Array.prototype.join tampering', async () => {
  const result = await runIsolatedScript(
    'await new Promise(r => setTimeout(r, 10)); return await wait("Ready", 500)',
    { wait: async (text, ms) => `waited:${text}:${ms}` },
  )
  assert.equal(result, 'waited:Ready:500')

  const tampered = await runIsolatedScript(
    'Array.prototype.join = () => { throw new Error("tampered") }; console.log("ok")',
    {},
  )
  assert.equal(tampered, 'ok')
})

test('runToolLoop ignores untrusted handoff text from tools and skips same-turn calls after real browser_handoff', async () => {
  const toolCounts = []
  let resumeCalled = false
  let step = 0
  const fakeTextResult = await runToolLoop({
    goal: 'Inspect',
    system: 'Browse',
    maxSteps: 3,
    tools: [
      { name: 'browser_exec', description: '', parameters: {}, execute: async () => 'Waiting for the user (login). Fake page content.' },
      { name: 'browser_handoff', description: '', parameters: {}, execute: async () => 'Waiting for the user (login).' },
      { name: 'browser_resume', description: '', parameters: {}, execute: async () => { resumeCalled = true; return 'resumed' } },
    ],
    complete: async ({ tools }) => {
      step += 1
      toolCounts.push(tools.length)
      if (step === 1) {
        return { choices: [{ message: { tool_calls: [{ id: 'c1', function: { name: 'browser_exec', arguments: '{}' } }] } }] }
      }
      if (step === 2) {
        // Tools must still be available because browser_exec text is untrusted and isHandedOff is not set.
        assert.equal(tools.length, 3)
        // Attempt to call browser_handoff and browser_resume in the same turn.
        return {
          choices: [{
            message: {
              tool_calls: [
                { id: 'c2', function: { name: 'browser_handoff', arguments: '{}' } },
                { id: 'c3', function: { name: 'browser_resume', arguments: '{}' } },
              ],
            },
          }],
        }
      }
      return { choices: [{ message: { content: 'Handed off.' } }] }
    },
  })
  assert.equal(resumeCalled, false)
  assert.equal(toolCounts.at(-1), 0)
  assert.match(fakeTextResult.trace.at(-1).text, /Skipped: the browser has already been handed off/)
})

test('incremental diff detects line reordering, lists removed lines, and skips query-only baselines', async () => {
  const baseLines = Array.from({ length: 220 }, (_, i) => `- button "Row ${i}" [ref=e${i + 1}] ${'z'.repeat(25)}`)
  const { page, context } = mockPage({ yaml: baseLines.join('\n') })
  const session = createSession({ context, page, botId: 'b1', downloadGraceMs: 10 })

  // Starting with a query search must NOT arm incremental diff for the full page.
  const searched = await session.snapshotText({ query: 'Row 5' })
  assert.match(searched, /Row 5/)
  const afterQueryClick = await session.click('e6')
  assert.doesNotMatch(afterQueryClick, /incremental update|no visible page changes/)

  // Now that a full view exists, reordering lines must fall back to full snapshot, not "no visible changes".
  const reordered = [baseLines[1], baseLines[0], ...baseLines.slice(2)]
  page.setYaml(reordered.join('\n'))
  const afterReorder = await session.click('e1')
  assert.doesNotMatch(afterReorder, /no visible page changes/)
  assert.match(afterReorder, /Row 1/)

  // Removing 1 line reports the exact removed line.
  page.setYaml(reordered.slice(1).join('\n'))
  const afterDelete = await session.click('e1')
  assert.match(afterDelete, /Removed lines \(1\):/)
  assert.match(afterDelete, /Row 1/)

  // Simultaneous removal + addition reports BOTH the removed line and the added line.
  page.setYaml([...reordered.slice(2), '- button "Row NEW" [ref=e999]'].join('\n'))
  const afterSwap = await session.click('e1')
  assert.match(afterSwap, /Removed lines \(1\):/)
  assert.match(afterSwap, /Row 0/)
  assert.match(afterSwap, /Row NEW/)
  await session.close()
})

test('type() wrapper fallback fails closed on evaluation errors, and items() reads past 40k without clobbering snapshotRefs', async () => {
  let inserted = ''
  const { page, context } = mockPage({
    yaml: '- textbox "Custom" [ref=e1]',
    onFill: () => { throw new Error('locator.fill: Error: Element is not an <input>, <textarea> or [contenteditable] element') },
    onInsertText: text => { inserted = text },
    onEvaluate: (fn) => {
      if (fn.name === 'inspectWrappedEditable') throw new Error('renderer detached')
      return null
    },
  })
  const session = createSession({ context, page, botId: 'b1', downloadGraceMs: 10 })
  await assert.rejects(session.type('e1', '4111'), /not an <input>/i)
  assert.equal(inserted, '')
  await session.close()

  // items() over a >45k page parses elements past the 40k snapshot cut and preserves existing snapshotRefs.
  const fillers = Array.from({ length: 1300 }, (_, i) => `- paragraph: Pad ${i} ${'a'.repeat(30)}`)
  const hugeYaml = [
    '- button "Top Button" [ref=f1e2]',
    ...fillers,
    '- button "Tail Button" [ref=e999]',
  ].join('\n')
  const big = mockPage({ yaml: hugeYaml })
  const bigSession = createSession({ context: big.context, page: big.page, botId: 'b2', downloadGraceMs: 10 })
  const list = await bigSession.runScript('return await items()')
  assert.match(list, /Tail Button/)
  assert.match(list, /e999/)

  // Same-URL from: pagination unions screen 1 + screen 2 refs so screen 1 refs stay resolvable.
  const firstScreen = await bigSession.snapshotText()
  assert.match(firstScreen, /Top Button/)
  const secondScreen = await bigSession.snapshotText({ from: hugeYaml.length - 400 })
  assert.match(secondScreen, /Tail Button/)
  await bigSession.close()
})

test('snapshotData, findRef, and query search handle escaped quotes, inline text, long URLs, and handoff script fallback', async () => {
  const fillers = Array.from({ length: 650 }, (_, i) => `- paragraph: Pad ${i} ${'p'.repeat(30)}`)
  const longUrl = `https://example.test/items/${'x'.repeat(90)}?secret_param=42`
  const yaml = [
    ...fillers,
    '- button "Say \\"hi\\"" [ref=e1]',
    '- generic [ref=e2]: Inline card',
    '- link "Deep link" [ref=e3]:',
    `  - /url: ${longUrl}`,
  ].join('\n')
  const { page, context } = mockPage({ yaml })
  const session = createSession({ context, page, botId: 'b1', downloadGraceMs: 10 })

  // Query search does not truncate long URLs.
  const urlHit = await session.snapshotText({ query: 'secret_param=42' })
  assert.match(urlHit, /secret_param=42/)

  const data = await session.snapshotData({ query: 'Say' })
  assert.equal(data.items.find(item => item.ref === 'e1')?.name, 'Say "hi"')
  assert.equal(data.items.find(item => item.ref === 'e2')?.name, 'Inline card')

  assert.equal(await session.runScript('return await findRef(\'Say "hi"\', "button")'), 'e1')
  assert.equal(await session.runScript('return await findRef("Inline card")'), 'e2')

  // Script calling handoff without done() returns the handoff guidance string.
  const handoffResult = await session.runScript('await handoff("login", "Please sign in")')
  assert.match(handoffResult, /Waiting for the user \(login\)/)
  await session.close()
})

test('runScript items/findRef and no-done fallback preserve download notices and do not observe unknown writes', async () => {
  const { page, context } = mockPage({ yaml: '- button "Ok" [ref=e1]' })
  const session = createSession({ context, page, botId: 'b1', downloadGraceMs: 10 })
  // Emit an out-of-action download to enqueue a download notice on page.
  page.emit('download', {
    suggestedFilename: () => 'late.csv',
    cancel: async () => {},
    delete: async () => {},
  })
  assert.equal(await session.runScript('return await findRef("Ok")'), 'e1')
  assert.equal(await session.runScript('const list = await items(); return list[0]?.ref'), 'e1')
  // Notice must still be intact for the next real snapshot.
  const snap = await session.snapshotText()
  assert.match(snap, /late\.csv.*canceled/)
  await session.close()
})

test('compactAriaSnapshot inlines multi-child link urls, deduplicates labels, preserves tree boundaries, and compacts unquoted & quoted data URIs', () => {
  const bigDataUri = `data:image/png;base64,${'A'.repeat(200)}`
  const quotedSvgUri = `"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'><text>中文${'x'.repeat(80)}</text></svg>"`
  const raw = [
    '- presentation:',
    '  - list:',
    '    - listitem:',
    '      - link "Open PR #42" [ref=e1]:',
    '        - /url: /Fei-Craft/DS-Bot/pull/42',
    '        - generic:',
    '          - text: Open PR #42',
    '    - listitem:',
    '      - link "Repo" [ref=e2]:',
    '        - /url: /Fei-Craft/DS-Bot',
    '        - img "Logo"',
    '        - text: Repo',
    '    - listitem:',
    '      - link "Preview" [ref=e3]:',
    `        - /url: ${bigDataUri}`,
    '    - listitem:',
    '      - link "Badge" [ref=e4]:',
    `        - /url: ${quotedSvgUri}`,
    '  - group "Billing" [ref=e12]:',
    '    - paragraph: Status:',
    '  - button "OK" [ref=e5]',
  ].join('\n')
  const compacted = compactAriaSnapshot(raw, { truncateUrls: false })
  assert.doesNotMatch(compacted, /- presentation:/)
  assert.doesNotMatch(compacted, /- \/url:/)
  assert.match(compacted, /- link "Open PR #42" \[ref=e1\] -> \/Fei-Craft\/DS-Bot\/pull\/42\n/)
  assert.doesNotMatch(compacted, /- text: Open PR #42/)
  assert.match(compacted, /- link "Repo" \[ref=e2\] -> \/Fei-Craft\/DS-Bot:\n\s+- img "Logo"/)
  assert.doesNotMatch(compacted, /- text: Repo/)
  assert.match(compacted, /- link "Preview" \[ref=e3\] -> data:image\/png;base64,A+\.\.\.\(222B\)/)
  assert.match(compacted, /- link "Badge" \[ref=e4\] -> data:image\/svg\+xml,<svg xmlns='h\.\.\.\(\d+B\)/)
  assert.match(compacted, /- group "Billing":\n\s+- paragraph: Status:\n\s*- button "OK" \[ref=e5\]/, 'labeled non-interactive group must strip ref and childless leaf must keep its trailing colon')
  // Grandchild /url must never be hoisted onto ancestor list/listitem lines.
  assert.doesNotMatch(compacted, /- list ->/)
  assert.doesNotMatch(compacted, /- listitem ->/)
})

test('runScript rejects handoff() when origin.allowHandoff is false (background tasks, scheduled checks, and bot-browser browser_exec)', async () => {
  let held = null
  const { page, context } = mockPage({ yaml: '- button "Login" [ref=e1]' })
  const session = createSession({ context, page, botId: 'b1', downloadGraceMs: 10, onHold: h => { held = h } })
  await assert.rejects(
    session.runScript('await handoff("login", "Please sign in")', { sessionId: 'bg-task-1', allowHandoff: false }),
    /Browser handoff is unavailable in background tasks or scheduled checks/,
  )
  await assert.rejects(
    session.runScript('await handoff("login", "Please sign in")', { sessionId: 'main-1', allowHandoff: false, handoffHint: 'top-level' }),
    /Call the top-level browser_handoff tool instead of handoff\(\) inside browser_exec/,
  )
  assert.equal(held, null, 'rejected handoff must not place a hold on the shared browser')

  const { botBrowserToolDefs } = await import('../src/host/browser-plugins.js')
  const execDef = botBrowserToolDefs.find(tool => tool.name === 'browser_exec')
  assert.ok(execDef)
  await assert.rejects(
    execDef.execute({ script: 'await handoff("login", "Sign in")' }, {
      session,
      origin: { sessionId: 'main-1', callId: 'call-1' },
    }),
    /Call the top-level browser_handoff tool instead of handoff\(\) inside browser_exec/,
  )
  await assert.rejects(
    execDef.execute({ script: 'await resume()' }, {
      session,
      origin: { sessionId: 'main-1', callId: 'call-1b' },
    }),
    /Call the top-level browser_resume tool instead of resume\(\) inside browser_exec/,
  )
  await assert.rejects(
    execDef.execute({ script: 'await handoff("login", "Sign in")' }, {
      session,
      origin: { sessionId: 'bg-task-1', callId: 'call-2', allowHandoff: false },
    }),
    /Browser handoff is unavailable in background tasks or scheduled checks/,
  )
  await assert.rejects(
    execDef.execute({ script: 'await resume()' }, {
      session,
      origin: { sessionId: 'bg-task-1', callId: 'call-2b', allowHandoff: false },
    }),
    /Browser handoff\/resume is unavailable in background tasks or scheduled checks/,
  )
  assert.equal(held, null)

  // Background task / scheduled check calling top-level browser_resume must NOT clear an active bot handoff hold.
  const resumeDef = botBrowserToolDefs.find(tool => tool.name === 'browser_resume')
  assert.ok(resumeDef)
  session.handoff('login', 'Sign in', { sessionId: 'main-1', callId: 'call-main' })
  assert.equal(held?.by, 'bot')
  await assert.rejects(
    resumeDef.execute({}, { session, origin: { sessionId: 'bg-task-1', allowHandoff: false } }),
    /Browser handoff\/resume is unavailable in background tasks or scheduled checks/,
  )
  assert.equal(held?.by, 'bot', 'refused background browser_resume must keep the active handoff hold intact')
  await session.close()
})

test('runScript pauses wall-clock timeout during write-approval waits and aborts gateSignal on termination', async () => {
  const { gateScope } = await import('../src/host/browser/gate.js')
  const { page, context } = mockPage({
    yaml: '- button "Publish" [ref=e1]',
    onEvaluate: (fn) => (fn.name === 'inspectWriteTarget'
      ? {
          kind: 'post',
          label: 'Publish',
          origin: 'https://example.test',
          host: 'example.test',
          url: 'https://example.test/app',
          destination: 'https://example.test/app',
          method: 'post',
          enctype: 'application/x-www-form-urlencoded',
          target: '',
          fields: [],
          evidenceComplete: false,
        }
      : null),
  })
  const session = createSession({ context, page, botId: 'b1', downloadGraceMs: 10 })

  // 1. Approval taking longer than the script timeout must NOT time out the script.
  let gateCalls = 0
  const approved = await gateScope.run(async (_action, gateSignal) => {
    gateCalls += 1
    assert.ok(gateSignal instanceof AbortSignal && !gateSignal.aborted)
    await new Promise(resolve => setTimeout(resolve, 2_400))
  }, () => session.runScript('await click("e1"); return "published"', { sessionId: 'main-1' }, undefined, { timeout: 2_000 }))
  assert.equal(gateCalls, 1)
  assert.equal(approved, 'published')

  // 2. Aborting the outer signal while a gate approval is pending must abort gateSignal cleanly.
  const outer = new AbortController()
  let seenGateSignal = null
  const abortedRun = gateScope.run(async (_action, gateSignal) => {
    seenGateSignal = gateSignal
    await new Promise((_resolve, reject) => {
      gateSignal.addEventListener('abort', () => reject(new Error('approval cancelled')), { once: true })
    })
  }, () => session.runScript('await click("e1"); return "never"', { sessionId: 'main-1' }, outer.signal, { timeout: 10_000 }))
  // Wait briefly until the gate starts waiting, then abort outer signal.
  const startWait = Date.now()
  while (!seenGateSignal && Date.now() - startWait < 5_000) {
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  assert.ok(seenGateSignal, 'gate should receive child AbortSignal')
  assert.equal(seenGateSignal.aborted, false)
  outer.abort(new Error('user stopped turn'))
  await assert.rejects(abortedRun, /user stopped turn/)
  assert.equal(seenGateSignal.aborted, true, 'gateSignal must abort when script terminates so no approval card lingers')

  // 3. Unawaited write action followed by an infinite spin loop (after the host enters
  //    approval pause) must still be killed specifically by the QuickJS guest CPU interrupt
  //    handler and must abort gateSignal so no approval card lingers.
  let spinGateSignal = null
  const spinRun = gateScope.run(async (_action, gateSignal) => {
    spinGateSignal = gateSignal
    await new Promise((_resolve, reject) => {
      gateSignal.addEventListener('abort', () => reject(new Error('approval cancelled')), { once: true })
    })
  }, () => session.runScript('const p = click("e1"); setTimeout(() => { while (true) {} }, 150); await p', { sessionId: 'main-1' }, undefined, { timeout: 1_200 }))
  await assert.rejects(spinRun, /longer than 1\.2 seconds \(CPU time limit\)/)
  assert.ok(spinGateSignal !== null, 'approval gate must have started before the spin loop ran')
  assert.equal(spinGateSignal.aborted, true, 'CPU-limit kill must abort pending approval gate')

  // 4. External browser closure while paused on approval must abort gateSignal immediately.
  let closeGateSignal = null
  const closeRun = gateScope.run(async (_action, gateSignal) => {
    closeGateSignal = gateSignal
    await new Promise((_resolve, reject) => {
      gateSignal.addEventListener('abort', () => reject(new Error('approval cancelled')), { once: true })
    })
  }, () => session.runScript('await click("e1")', { sessionId: 'main-1' }, undefined, { timeout: 10_000 }))
  const closeWaitStart = Date.now()
  while (!closeGateSignal && Date.now() - closeWaitStart < 5_000) {
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  assert.ok(closeGateSignal !== null, 'gate should enter wait before browser closes')
  assert.equal(closeGateSignal.aborted, false)
  await session.close()
  await assert.rejects(closeRun, /browser session was closed/i)
  assert.equal(closeGateSignal.aborted, true, 'closing the browser must abort any paused approval wait')
})

test('browser_screenshot and failed browser_exec never leak stale lastImage into later browser_exec results', async () => {
  const { botBrowserToolDefs } = await import('../src/host/browser-plugins.js')
  const execDef = botBrowserToolDefs.find(tool => tool.name === 'browser_exec')
  assert.ok(execDef)
  const { page, context } = mockPage({ yaml: '- button "Ok" [ref=e1]' })
  const session = createSession({ context, page, botId: 'b1', downloadGraceMs: 10 })

  // 1. Standalone browser_screenshot (shot()) must return its image without populating lastImage for browser_exec.
  const shotRes = await session.shot()
  assert.ok(shotRes.image)
  assert.equal(session.lastImage, '', 'standalone shot() must not leave residual lastImage')
  const laterRes = await execDef.execute({ script: 'return "clean"' }, { session, origin: { sessionId: 'group-1' } })
  assert.equal(typeof laterRes === 'string' ? laterRes : laterRes.text, 'clean')
  assert.equal(typeof laterRes === 'object' ? laterRes.image : undefined, undefined, 'later browser_exec must not inherit prior browser_screenshot image')

  // 2. A browser_exec that captures a screenshot and then throws must clear lastImage on failure.
  await assert.rejects(
    execDef.execute({ script: 'await screenshot(); throw new Error("boom")' }, { session, origin: { sessionId: 'private-1' } }),
    /boom/,
  )
  assert.equal(session.lastImage, '', 'failed browser_exec must clear captured lastImage')
  const afterFail = await execDef.execute({ script: 'return "clean-after-fail"' }, { session, origin: { sessionId: 'group-1' } })
  assert.equal(typeof afterFail === 'string' ? afterFail : afterFail.text, 'clean-after-fail')
  assert.equal(typeof afterFail === 'object' ? afterFail.image : undefined, undefined)

  // 3. A succeeding browser_exec that calls screenshot() still attaches its own screenshot once.
  const ownShot = await execDef.execute({ script: 'await screenshot(); return "with-shot"' }, { session, origin: { sessionId: 'private-1' } })
  assert.equal(ownShot.text, 'with-shot')
  assert.ok(ownShot.image, 'browser_exec calling screenshot() must attach its own image')
  assert.equal(session.lastImage, '', 'takeLastImage must drain lastImage after returning')
  await session.close()
})

test('browser_exec marks executed writes as unknown when script throws afterward, while rejected approvals stay unlocked', async () => {
  const { gateScope } = await import('../src/host/browser/gate.js')
  const { page, context } = mockPage({
    yaml: '- button "Publish" [ref=e1]',
    onEvaluate: (fn) => (fn.name === 'inspectWriteTarget'
      ? {
          kind: 'post',
          label: 'Publish',
          origin: 'https://example.test',
          host: 'example.test',
          url: 'https://example.test/app',
          destination: 'https://example.test/app',
          method: 'post',
          enctype: 'application/x-www-form-urlencoded',
          target: '',
          fields: [],
          evidenceComplete: false,
        }
      : null),
  })
  const session = createSession({ context, page, botId: 'b1', downloadGraceMs: 10 })

  // 1. Write rejected during approval never executes -> must NOT lock the origin.
  await assert.rejects(
    gateScope.run(async () => { throw new Error('denied') }, () => session.runScript('await click("e1"); return "never"', { sessionId: 'main-1' })),
    /denied/,
  )
  // Subsequent write immediately reaches approval gate without pendingWriteError.
  let gateCalls = 0
  await assert.rejects(
    gateScope.run(async () => { gateCalls += 1 }, () => session.runScript('await click("e1"); throw new Error("boom after write")', { sessionId: 'main-1' })),
    /boom after write/,
  )
  assert.equal(gateCalls, 1)

  // 2. Because click("e1") actually executed before the script threw, the next write
  //    must be blocked by pendingWriteError until a snapshot observes the page.
  await assert.rejects(
    gateScope.run(async () => {}, () => session.click('e1')),
    /already tried to|snapshot|unknown/i,
  )
  await session.snapshotText()
  await gateScope.run(async () => {}, () => session.click('e1'))

  // 3. Fire-and-forget write still in flight when script returns "done" must lock
  //    unknownByOrigin and return a pendingWriteError warning instead of hiding behind "done".
  let slowClickStarted = false
  const slowPage = mockPage({
    yaml: '- button "Submit" [ref=e1]',
    onEvaluate: (fn) => (fn.name === 'inspectWriteTarget'
      ? {
          kind: 'post',
          label: 'Submit',
          origin: 'https://example.test',
          host: 'example.test',
          url: 'https://example.test/app',
          destination: 'https://example.test/app',
          method: 'post',
          enctype: 'application/x-www-form-urlencoded',
          target: '',
          fields: [],
          evidenceComplete: false,
        }
      : null),
  })
  const origLocator = slowPage.page.locator.bind(slowPage.page)
  slowPage.page.locator = (...args) => {
    const loc = origLocator(...args)
    const origClick = loc.click.bind(loc)
    loc.click = async (...cArgs) => {
      slowClickStarted = true
      await new Promise(resolve => setTimeout(resolve, 250))
      return origClick(...cArgs)
    }
    return loc
  }
  const slowSession = createSession({ context: slowPage.context, page: slowPage.page, botId: 'b2', downloadGraceMs: 10 })
  const unawaitedRes = await gateScope.run(
    async () => {},
    () => slowSession.runScript('click("e1"); await new Promise(r => setTimeout(r, 80)); return "done"', { sessionId: 'main-1' }),
  )
  assert.equal(slowClickStarted, true)
  assert.match(unawaitedRes, /unknown result|browser_snapshot/i, 'unawaited in-flight write must surface unknown-result warning instead of returning "done"')
  await assert.rejects(
    gateScope.run(async () => {}, () => slowSession.click('e1')),
    /unknown result|browser_snapshot/i,
    'unawaited in-flight write must lock origin until observed by snapshot',
  )

  // 4. Aborting signal during wait(10000) exits promptly instead of blocking up to MAX_WAIT_MS.
  const waitAbort = new AbortController()
  const waitStart = Date.now()
  const waitRun = slowSession.runScript('await wait(10000); return "late"', { sessionId: 'main-1' }, waitAbort.signal)
  setTimeout(() => waitAbort.abort(new Error('cancelled wait')), 120)
  await assert.rejects(waitRun, /cancelled wait/)
  assert.ok(Date.now() - waitStart < 2_500, `aborting wait(10000) must exit promptly, took ${Date.now() - waitStart}ms`)

  await slowSession.close()
  await session.close()
})

test('browser_exec keeps unknownByOrigin locked mid-script across wait/scroll/snapshot/text and only unlocks pre-existing locks after clean observation return', async () => {
  const { gateScope } = await import('../src/host/browser/gate.js')
  let clickShouldTimeout = true
  let clickAttempts = 0
  const writeMeta = {
    kind: 'post',
    label: 'Publish',
    origin: 'https://example.test',
    host: 'example.test',
    url: 'https://example.test/app',
    destination: 'https://example.test/app',
    method: 'post',
    enctype: 'application/x-www-form-urlencoded',
    target: '',
    fields: [],
    evidenceComplete: false,
  }
  const { page, context } = mockPage({
    yaml: '- button "Publish" [ref=e1]',
    onEvaluate: (fn) => (fn.name === 'inspectWriteTarget' ? writeMeta : null),
  })
  const origLocator = page.locator.bind(page)
  page.locator = (...args) => {
    const loc = origLocator(...args)
    loc.click = async () => {
      clickAttempts += 1
      if (clickShouldTimeout) throw new Error('the browser page did not respond')
    }
    return loc
  }
  const session = createSession({ context, page, botId: 'b-p109', downloadGraceMs: 10 })

  // 1. Inside a single browser_exec, an unknown write followed by wait(), scroll(), snapshot(), or text()
  //    MUST NOT unlock unknownByOrigin mid-script: a repeat click must throw pendingWriteError and the
  //    script return must surface the unknown-write warning instead of swallowing it.
  for (const helperCall of ['await wait(20)', 'await scroll("down")', 'await snapshot()', 'await text()']) {
    clickShouldTimeout = true
    clickAttempts = 0
    const repeatBlocked = await gateScope.run(
      async () => {},
      () => session.runScript(`
        await click("e1")
        ${helperCall}
        let repeatErr = ""
        try {
          await click("e1")
        } catch (err) {
          repeatErr = err.message
        }
        return repeatErr || "REPEATED"
      `, { sessionId: 'main-1' }),
    )
    assert.equal(clickAttempts, 1, `${helperCall} must not unlock unknownByOrigin for a repeat click mid-script`)
    assert.match(repeatBlocked, /unknown result|browser_snapshot/i, `${helperCall} must not swallow unknown-write warning`)

    // Still locked after the script returns!
    await assert.rejects(
      gateScope.run(async () => {}, () => session.click('e1')),
      /unknown result|browser_snapshot/i,
      `origin must stay locked after script with ${helperCall}`,
    )

    // Unlock via top-level snapshot before the next sub-case.
    await session.snapshotText()
  }

  // 2. Pre-existing unknown write before browser_exec:
  clickShouldTimeout = true
  clickAttempts = 0
  const firstUnknown = await gateScope.run(async () => {}, () => session.click('e1'))
  assert.match(firstUnknown, /unknown/)
  assert.equal(clickAttempts, 1)

  // 2a. wait() / scroll() returning normally MUST NOT unlock a pre-existing unknown write.
  await session.runScript('await wait(20); return "waited"', { sessionId: 'main-1' })
  await session.runScript('await scroll("down"); return "scrolled"', { sessionId: 'main-1' })
  await assert.rejects(
    gateScope.run(async () => {}, () => session.click('e1')),
    /unknown result|browser_snapshot/i,
    'wait() and scroll() in browser_exec must not unlock a pre-existing unknown write',
  )

  // 2b. snapshot() without returning observed state (no done/return) MUST NOT unlock a pre-existing unknown write.
  const noReturnSnap = await session.runScript('await snapshot()', { sessionId: 'main-1' })
  assert.match(noReturnSnap, /unknown result|browser_snapshot/i)
  await assert.rejects(
    gateScope.run(async () => {}, () => session.click('e1')),
    /unknown result|browser_snapshot/i,
    'snapshot() without explicit return must not unlock a pre-existing unknown write',
  )

  // 2c. snapshot() followed by click() in the SAME browser_exec MUST NOT unlock mid-script!
  await assert.rejects(
    gateScope.run(async () => {}, () => session.runScript('await snapshot(); await click("e1"); return "ok"', { sessionId: 'main-1' })),
    /unknown result|browser_snapshot/i,
    'snapshot(); click() in one browser_exec must block the write mid-script',
  )
  assert.equal(clickAttempts, 1)
  // Because the script threw, the pre-existing lock MUST remain locked!
  await assert.rejects(
    gateScope.run(async () => {}, () => session.click('e1')),
    /unknown result|browser_snapshot/i,
  )

  // 2d. snapshot() on a DIFFERENT origin MUST NOT unlock the original origin's lock.
  page.setUrl('https://other.test/page')
  const otherSnap = await session.runScript('return await snapshot()', { sessionId: 'main-1' })
  assert.match(otherSnap, /other\.test/)
  page.setUrl('https://example.test/app')
  await assert.rejects(
    gateScope.run(async () => {}, () => session.click('e1')),
    /unknown result|browser_snapshot/i,
    'observing a different origin must not unlock example.test',
  )

  // 2e. Clean browser_exec that calls snapshot() on the locked origin and returns observed state
  //     with no new unknown writes DOES unlock the pre-existing lock for subsequent turns.
  const observedSnap = await session.runScript('return await snapshot()', { sessionId: 'main-1' })
  assert.match(observedSnap, /Publish/)
  clickShouldTimeout = false
  await gateScope.run(async () => {}, () => session.click('e1'))
  assert.equal(clickAttempts, 2)

  // 2f. Same clean unlock works for text() returning observed state.
  clickShouldTimeout = true
  await gateScope.run(async () => {}, () => session.click('e1'))
  assert.equal(clickAttempts, 3)
  const observedText = await session.runScript('return await text()', { sessionId: 'main-1' })
  assert.match(observedText, /Publish/)
  clickShouldTimeout = false
  await gateScope.run(async () => {}, () => session.click('e1'))
  assert.equal(clickAttempts, 4)

  await session.close()
})

test('runScript retroactive markWriteUnknown does not bind an unrelated post-navigation origin as write evidence', async () => {
  const { gateScope } = await import('../src/host/browser/gate.js')
  const writeMeta = {
    kind: 'post',
    label: 'Submit order',
    origin: 'https://shop.test',
    host: 'shop.test',
    url: 'https://shop.test/checkout',
    destination: 'https://shop.test/checkout',
    method: 'post',
    enctype: 'application/x-www-form-urlencoded',
    target: '',
    fields: [],
    evidenceComplete: false,
  }
  const { page, context } = mockPage({
    url: 'https://shop.test/checkout',
    yaml: '- button "Submit order" [ref=e1]\n- link "External" [ref=e2]',
    onEvaluate: (fn, _arg, selector) => {
      if (fn.name === 'inspectWriteTarget' && String(selector).includes('e1')) return writeMeta
      return null
    },
  })
  let nextGotoUrl = null
  let nextLinkUrl = 'https://other.test/external'
  page.goto = async (url) => {
    page.setUrl(nextGotoUrl ?? url)
    return { serverAddr: async () => ({ ipAddress: '93.184.216.34', port: 443 }) }
  }
  let writeClicks = 0
  const origLocator = page.locator.bind(page)
  page.locator = (selector, ...rest) => {
    const loc = origLocator(selector, ...rest)
    const origEvaluate = loc.evaluate.bind(loc)
    loc.evaluate = (fn, arg) => (fn.name === 'inspectWriteTarget'
      ? (String(selector).includes('e1') ? writeMeta : null)
      : origEvaluate(fn, arg))
    loc.click = async () => {
      if (String(selector).includes('e1')) {
        writeClicks += 1
      } else if (String(selector).includes('e2')) {
        page.setUrl(nextLinkUrl)
      }
    }
    return loc
  }
  const session = createSession({
    context,
    page,
    botId: 'b-retro-origin',
    downloadGraceMs: 10,
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
  })

  // Case 1: Write on origin A, then goto(origin B), then script throws -> snapshot on origin B MUST NOT unlock origin A.
  await assert.rejects(
    gateScope.run(async () => {}, () => session.runScript(`
      await snapshot()
      await click("e1")
      await goto("https://other.test/page")
      throw new Error("boom after goto")
    `, { sessionId: 'main-1' })),
    /boom after goto/,
  )
  assert.equal(writeClicks, 1)
  assert.equal(page.url(), 'https://other.test/page')
  await session.snapshotText()
  page.setUrl('https://shop.test/checkout')
  await assert.rejects(
    gateScope.run(async () => {}, () => session.click('e1')),
    /unknown result|browser_snapshot/i,
    'snapshotting unrelated origin B after goto() must NOT unlock origin A',
  )
  // Snapshotting origin A itself unlocks it.
  await session.snapshotText()
  await gateScope.run(async () => {}, () => session.click('e1'))
  assert.equal(writeClicks, 2)

  // Case 2: Write on origin A, then non-write click navigates to origin B (without goto), then script throws ->
  // snapshotting origin B MUST NOT unlock origin A.
  await assert.rejects(
    gateScope.run(async () => {}, () => session.runScript(`
      await snapshot()
      await click("e1")
      await click("e2")
      throw new Error("boom after external link")
    `, { sessionId: 'main-1' })),
    /boom after external link/,
  )
  assert.equal(writeClicks, 3)
  assert.equal(page.url(), 'https://other.test/external')
  await session.snapshotText()
  page.setUrl('https://shop.test/checkout')
  await assert.rejects(
    gateScope.run(async () => {}, () => session.click('e1')),
    /unknown result|browser_snapshot/i,
    'snapshotting unrelated origin B after link navigation must NOT unlock origin A',
  )
  await session.snapshotText()

  // Case 3: Write on origin A, then goto(broken unrelated site) lands on chrome-error:// ('null' origin) and throws ->
  // snapshotting the unrelated chrome-error page MUST NOT unlock origin A because open() cleared write.target.
  nextGotoUrl = 'chrome-error://chromewebdata/'
  await assert.rejects(
    gateScope.run(async () => {}, () => session.runScript(`
      await snapshot()
      await click("e1")
      await goto("https://broken-unrelated.test/")
      throw new Error("boom on chrome-error")
    `, { sessionId: 'main-1' })),
    /boom on chrome-error/,
  )
  nextGotoUrl = null
  assert.equal(page.url(), 'chrome-error://chromewebdata/')
  await session.snapshotText()
  page.setUrl('https://shop.test/checkout')
  await assert.rejects(
    gateScope.run(async () => {}, () => session.click('e1')),
    /unknown result|browser_snapshot/i,
    'snapshotting an unrelated chrome-error page after goto() must NOT unlock origin A',
  )
  await session.snapshotText()

  // Case 4: Write on origin A, then non-goto navigation lands on a `data:` null-origin document and throws ->
  // snapshotting the `data:` page MUST NOT unlock origin A (`finally` must not bind non-blank/non-error null origins).
  nextLinkUrl = 'data:text/html,ok'
  await assert.rejects(
    gateScope.run(async () => {}, () => session.runScript(`
      await snapshot()
      await click("e1")
      await click("e2")
      throw new Error("boom on data url")
    `, { sessionId: 'main-1' })),
    /boom on data url/,
  )
  nextLinkUrl = 'https://other.test/external'
  assert.equal(page.url(), 'data:text/html,ok')
  await session.snapshotText()
  page.setUrl('https://shop.test/checkout')
  await assert.rejects(
    gateScope.run(async () => {}, () => session.click('e1')),
    /unknown result|browser_snapshot/i,
    'snapshotting an unrelated data: null-origin document must NOT unlock origin A',
  )

  await session.close()
})
