import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { deliverCodeModeNotice, installBotCodeMode } from '../src/host/bot-code-mode.js'
import {
  hasUndeclaredToolCalls,
  projectDirectToolCallsForCodeMode,
  projectMessagesFromScriptRuns,
  projectScriptRunsAsDirectToolCalls,
} from '../src/host/code-mode/projection.js'

const toolCallIdOf = message => message.toolCallId ?? message.callId ?? message.source?.callId

function assertValidLlmHistory(messages) {
  const seenToolCallIds = new Set()
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (msg.role === 'assistant') {
      assert.ok(Array.isArray(msg.content) && msg.content.length > 0, `assistant message at ${i} must not be empty`)
      const calls = msg.content.filter(block => block?.type === 'tool-call')
      for (const block of calls) {
        assert.notEqual(block.name, 'run_code', 'projected history must not contain run_code')
        assert.notEqual(block.name, 'wait_for_script', 'projected history must not contain wait_for_script')
        assert.ok(typeof block.id === 'string' && block.id.length > 0)
        assert.match(block.id, /^[a-zA-Z0-9_-]{1,64}$/, `projected tool call id must be provider-safe: ${block.id}`)
        seenToolCallIds.add(block.id)
      }
      if (calls.length > 0) {
        const expectedIds = calls.map(c => c.id)
        const actualIds = []
        for (let j = 1; j <= calls.length; j++) {
          const next = messages[i + j]
          assert.equal(next?.role, 'tool', `expected role: 'tool' at index ${i + j} for assistant at ${i}`)
          actualIds.push(toolCallIdOf(next))
        }
        assert.deepEqual(actualIds, expectedIds, `tool results must match tool calls immediately after assistant at ${i}`)
        i += calls.length
      }
    } else if (msg.role === 'tool') {
      assert.fail(`unexpected orphan role: 'tool' message at index ${i} (${toolCallIdOf(msg)})`)
    }
  }
  return seenToolCallIds
}

const makeUser = text => createUserMessage({
  content: [{ type: 'text', text }],
  source: { kind: 'user' },
})

const makeAssistant = content => createAssistantMessage({
  content,
  source: { provider: 'mock', model: 'mock-model' },
})

const makeToolResult = (callId, text, isError = false) => createToolResultMessage({
  callId,
  content: [{ type: 'text', text }],
  isError,
})

test('deliverCodeModeNotice uses followup when idle, inject when running, and handles missing/disposed agents safely', async () => {
  const followups = []
  const injects = []
  const warnings = []

  const idleAgent = {
    status: 'idle',
    followup: msg => { followups.push(msg) },
    inject: msg => { injects.push(msg) },
  }
  assert.equal(deliverCodeModeNotice(idleAgent, 'Script finished'), true)
  assert.equal(followups.length, 1)
  assert.equal(injects.length, 0)
  assert.equal(followups[0].role, 'user')
  assert.equal(typeof followups[0].id, 'string')
  assert.deepEqual(followups[0].content, [{ type: 'text', text: 'Script finished' }])
  assert.deepEqual(followups[0].source, { kind: 'code-mode', internal: true })
  assert.equal(Object.isFrozen(followups[0]), true)

  const runningAgent = {
    status: 'running',
    followup: msg => { followups.push(msg) },
    inject: msg => { injects.push(msg) },
  }
  assert.equal(deliverCodeModeNotice(runningAgent, 'Progress ping'), true)
  assert.equal(injects.length, 1)
  assert.equal(followups.length, 1)
  assert.equal(injects[0].role, 'user')
  assert.deepEqual(injects[0].content, [{ type: 'text', text: 'Progress ping' }])
  assert.deepEqual(injects[0].source, { kind: 'code-mode', internal: true })

  // Fallback to followup when inject is absent on a running agent.
  const followupOnly = { status: 'running', followup: msg => { followups.push(msg) } }
  assert.equal(deliverCodeModeNotice(followupOnly, 'Fallback followup'), true)
  assert.equal(followups.length, 2)

  // Fallback to enqueue for minimal test stubs.
  const enqueued = []
  const stubAgent = { enqueue: msg => { enqueued.push(msg) } }
  assert.equal(deliverCodeModeNotice(stubAgent, 'Stub delivery'), true)
  assert.equal(enqueued.length, 1)
  assert.equal(enqueued[0].role, 'user')

  // Missing, disposed, or empty inputs do not crash.
  assert.equal(deliverCodeModeNotice(undefined, 'hello'), false)
  assert.equal(deliverCodeModeNotice(null, 'hello'), false)
  assert.equal(deliverCodeModeNotice({}, 'hello'), false)
  assert.equal(deliverCodeModeNotice({ status: 'idle', ctx: { fiber: { disposed: true } }, followup: () => assert.fail('must not call') }, 'hello'), false)
  assert.equal(deliverCodeModeNotice(idleAgent, ''), false)

  // Synchronous throw and async rejection are caught and reported via warn.
  const throwingAgent = { status: 'idle', followup: () => { throw new Error('sync boom') } }
  assert.equal(deliverCodeModeNotice(throwingAgent, 'boom', (...args) => warnings.push(args)), false)
  assert.equal(warnings.length, 1)

  const rejectingAgent = { status: 'running', inject: () => Promise.reject(new Error('async boom')) }
  assert.equal(deliverCodeModeNotice(rejectingAgent, 'boom', (...args) => warnings.push(args)), true)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(warnings.length, 2)
})

test('installBotCodeMode delivers background notices via followup/inject, ignores disposed agents, and wires rt.projectCodeModeHistory', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())

  let capturedOptions
  const fakePlugin = {
    apply(_scopeCtx, _config, options) {
      capturedOptions = options
      return { disposeSync() {} }
    },
  }

  const followups = []
  const injects = []
  const agent = {
    status: 'idle',
    session: { id: 'bot-notice-1' },
    followup: msg => followups.push(msg),
    inject: msg => injects.push(msg),
  }
  const agentScope = createScope(ctx, agent)
  agent.ctx = agentScope.ctx
  t.after(() => agentScope.dispose())

  let rt
  const fiber = ctx.plugin({
    name: 'test-code-mode-wakeup',
    apply(child) {
      rt = {
        ctx: child,
        isBotSession: id => id === 'bot-notice-1',
        onSaved: () => () => {},
        warn: () => {},
        redactSecrets: text => text.replaceAll('s3cret-value', '[masked]'),
      }
      installBotCodeMode(rt, { ctx: child, plugin: fakePlugin, config: { mode: 'script' } })
    },
  })
  await fiber

  rt.scopeCodeMode(agent)
  assert.equal(typeof rt.projectCodeModeHistory, 'function')
  assert.ok(capturedOptions, 'plugin.apply must receive callbacks')

  // Idle agent wakes via followup.
  capturedOptions.onBackgroundComplete({
    sessionId: 'bot-notice-1',
    toolCallId: 'rc-bg-1',
    status: 'completed',
    blocks: [{ type: 'text', text: 'all green' }, { type: 'image', attachment: { attachmentId: 'sha256:a' } }],
    closingLine: '[Script completed · 1.0 s · 1 call]',
  })
  assert.equal(followups.length, 1)
  assert.deepEqual(followups[0].content.slice(1), [{ type: 'image', attachment: { attachmentId: 'sha256:a' } }])
  assert.equal(injects.length, 0)
  assert.equal(followups[0].role, 'user')
  assert.deepEqual(followups[0].source, { kind: 'code-mode', internal: true })
  assert.match(followups[0].content[0].text, /\[Background script rc-bg-1 completed\]/)
  assert.match(followups[0].content[0].text, /all green/)

  // Running agent receives mid-turn notify via inject.
  agent.status = 'running'
  capturedOptions.onNotify({
    sessionId: 'bot-notice-1',
    toolCallId: 'rc-bg-1',
    message: '50% done',
  })
  assert.equal(injects.length, 1)
  assert.equal(followups.length, 1)
  assert.deepEqual(injects[0].source, { kind: 'code-mode', internal: true })
  assert.equal(injects[0].content[0].text, '[Script notify (rc-bg-1)]: 50% done')
  capturedOptions.onNotify({ sessionId: 'bot-notice-1', toolCallId: 'rc-bg-1', message: 'token s3cret-value' })
  assert.equal(injects.pop().content[0].text, '[Script notify (rc-bg-1)]: token [masked]')

  // Disposed agent receives no further notices and does not throw.
  ctx.emit('agent/disposed', { agent })
  capturedOptions.onNotify({
    sessionId: 'bot-notice-1',
    toolCallId: 'rc-bg-1',
    message: 'after dispose',
  })
  assert.equal(injects.length, 1)
  assert.equal(followups.length, 1)

  // Missing sessionId does not throw.
  assert.doesNotThrow(() => capturedOptions.onNotify({
    sessionId: 'unknown-session',
    toolCallId: 'rc-bg-2',
    message: 'nobody home',
  }))

  await fiber.dispose()
  assert.equal(rt.projectCodeModeHistory, undefined)
})

test('multi-tool run_code projects cleanly into 3 direct tool-call blocks and 3 matching role:tool results in exact start order', () => {
  const userMsg = makeUser('Inspect and update src/app.js')
  const assistantRun = makeAssistant([
    { type: 'text', text: 'Let me inspect and update the file.' },
    { type: 'tool-call', id: 'rc-1', name: 'run_code', arguments: JSON.stringify({ code: '/* multi-tool */' }) },
  ])
  const runResult = makeToolResult('rc-1', `Updated 1 line\n\n${'row\n'.repeat(400)}last row\n[Script completed · 0.4 s · 3 calls]`)
  const finalAssistant = makeAssistant([{ type: 'text', text: 'Done updating src/app.js.' }])

  // Note: grep completes before read in the event log; projection must keep start order (read, grep, edit).
  const events = [
    { seq: 1, type: 'user/message', data: userMsg },
    { seq: 2, type: 'assistant/message', data: { turn: 1, step: 1, message: assistantRun } },
    { seq: 3, type: 'tool/ptc-dispatch-start', data: { rootCallId: 'rc-1', parentCallId: 'rc-1', subCallId: 'rc-1:ptc:1', name: 'read', arguments: { path: 'src/app.js' } } },
    { seq: 4, type: 'tool/ptc-dispatch-start', data: { rootCallId: 'rc-1', parentCallId: 'rc-1', subCallId: 'rc-1:ptc:2', name: 'grep', arguments: { pattern: 'TODO' } } },
    { seq: 5, type: 'tool/ptc-dispatch', data: { rootCallId: 'rc-1', parentCallId: 'rc-1', subCallId: 'rc-1:ptc:2', name: 'grep', arguments: { pattern: 'TODO' }, isError: false, content: [{ type: 'text', text: 'src/app.js:4: // TODO' }] } },
    { seq: 6, type: 'tool/ptc-dispatch', data: { rootCallId: 'rc-1', parentCallId: 'rc-1', subCallId: 'rc-1:ptc:1', name: 'read', arguments: { path: 'src/app.js' }, isError: false, content: [{ type: 'text', text: 'const ok = false' }] } },
    { seq: 7, type: 'tool/ptc-dispatch-start', data: { rootCallId: 'rc-1', parentCallId: 'rc-1', subCallId: 'rc-1:ptc:3', name: 'edit', arguments: { path: 'src/app.js', old: 'false', next: 'true' } } },
    { seq: 8, type: 'tool/ptc-dispatch', data: { rootCallId: 'rc-1', parentCallId: 'rc-1', subCallId: 'rc-1:ptc:3', name: 'edit', arguments: { path: 'src/app.js', old: 'false', next: 'true' }, isError: true, content: [{ type: 'text', text: 'conflict on line 1' }] } },
    { seq: 9, type: 'tool/result', data: { turn: 1, step: 1, message: runResult } },
    { seq: 10, type: 'assistant/message', data: { turn: 1, step: 2, message: finalAssistant } },
  ]

  const fromMessages = projectMessagesFromScriptRuns([userMsg, assistantRun, runResult, finalAssistant], events)
  const fromEvents = projectScriptRunsAsDirectToolCalls(events)

  for (const projected of [fromMessages, fromEvents]) {
    assertValidLlmHistory(projected)
    assert.equal(projected.length, 6)
    assert.deepEqual(projected[0], userMsg)
    assert.deepEqual(projected[5], finalAssistant)

    const rewrittenAssistant = projected[1]
    assert.equal(rewrittenAssistant.role, 'assistant')
    assert.equal(rewrittenAssistant.content[0].text, 'Let me inspect and update the file.')
    const calls = rewrittenAssistant.content.filter(b => b.type === 'tool-call')
    assert.deepEqual(calls, [
      { type: 'tool-call', id: 'rc-1_ptc_1', name: 'read', arguments: '{"path":"src/app.js"}' },
      { type: 'tool-call', id: 'rc-1_ptc_2', name: 'grep', arguments: '{"pattern":"TODO"}' },
      { type: 'tool-call', id: 'rc-1_ptc_3', name: 'edit', arguments: '{"path":"src/app.js","old":"false","next":"true"}' },
    ])
    // What the script made of the results stays, whole.
    assert.equal(rewrittenAssistant.content.at(-1).text, `[Script output] Updated 1 line\n\n${'row\n'.repeat(400)}last row`)

    assert.equal(projected[2].role, 'tool')
    assert.equal(projected[2].toolCallId, 'rc-1_ptc_1')
    assert.equal(projected[2].isError, false)
    assert.deepEqual(projected[2].content, [{ type: 'text', text: 'const ok = false' }])

    assert.equal(projected[3].role, 'tool')
    assert.equal(projected[3].toolCallId, 'rc-1_ptc_2')
    assert.equal(projected[3].isError, false)
    assert.deepEqual(projected[3].content, [{ type: 'text', text: 'src/app.js:4: // TODO' }])

    assert.equal(projected[4].role, 'tool')
    assert.equal(projected[4].toolCallId, 'rc-1_ptc_3')
    assert.equal(projected[4].isError, true)
    assert.deepEqual(projected[4].content, [{ type: 'text', text: 'conflict on line 1' }])
  }
})

test('mixed batch keeps direct message_bot intact and expands run_code inline with ordered tool results', () => {
  const userMsg = makeUser('Notify Bob and check two files')
  const assistantMixed = makeAssistant([
    { type: 'tool-call', id: 'mb-1', name: 'message_bot', arguments: '{"to":"bob","text":"checking now"}' },
    { type: 'tool-call', id: 'rc-2', name: 'run_code', arguments: '{"code":"/* 2 calls */"}' },
  ])
  // Intentionally put run_code tool result before message_bot tool result to verify reordering.
  const runResult = makeToolResult('rc-2', 'checked\n[Script completed · 0.2 s · 2 calls]')
  const directResult = makeToolResult('mb-1', 'Delivered to Bob')
  const finalAssistant = makeAssistant([{ type: 'text', text: 'Notified Bob and checked both files.' }])

  const events = [
    { seq: 1, type: 'tool/ptc-dispatch', data: { rootCallId: 'rc-2', parentCallId: 'rc-2', subCallId: 'rc-2:ptc:1', name: 'read', arguments: { path: 'a.txt' }, isError: false, content: [{ type: 'text', text: 'alpha' }] } },
    { seq: 2, type: 'tool/ptc-dispatch', data: { rootCallId: 'rc-2', parentCallId: 'rc-2', subCallId: 'rc-2:ptc:2', name: 'read', arguments: { path: 'b.txt' }, isError: false, content: [{ type: 'text', text: 'beta' }] } },
  ]

  const projected = projectMessagesFromScriptRuns([userMsg, assistantMixed, runResult, directResult, finalAssistant], events)
  assertValidLlmHistory(projected)
  assert.equal(projected.length, 6)

  const calls = projected[1].content.filter(b => b.type === 'tool-call')
  assert.deepEqual(calls.map(c => [c.id, c.name]), [
    ['mb-1', 'message_bot'],
    ['rc-2_ptc_1', 'read'],
    ['rc-2_ptc_2', 'read'],
  ])
  // Direct tool result is preserved verbatim as the first tool result.
  assert.equal(projected[2], directResult)
  assert.equal(projected[3].toolCallId, 'rc-2_ptc_1')
  assert.deepEqual(projected[3].content, [{ type: 'text', text: 'alpha' }])
  assert.equal(projected[4].toolCallId, 'rc-2_ptc_2')
  assert.deepEqual(projected[4].content, [{ type: 'text', text: 'beta' }])
  assert.equal(projected[5], finalAssistant)

  // A script that failed after its calls still reads as failed.
  const failed = makeToolResult('rc-2', 'Error: 3 rows\n\n[Script failed · 0.2 s · after call 2 (read beta) · log: /tmp/c1.log]\n\nError: no such row', true)
  const [, rewritten] = projectMessagesFromScriptRuns([userMsg, assistantMixed, failed, directResult, finalAssistant], events)
  assert.equal(rewritten.content.at(-1).text, '[Script error] 3 rows\n\nError: no such row\n[after call 2 (read beta) · log: /tmp/c1.log]')
})

test('images a script showed stay, once, in a message of their own', () => {
  const user = makeUser('Show me the chart')
  const image = id => ({ type: 'image', attachment: { attachmentId: `sha256:${id}`, mediaType: 'image/png', bytes: 1, width: 1, height: 1 } })
  const run = makeAssistant([{ type: 'tool-call', id: 'rc-img', name: 'run_code', arguments: '{"code":"/* */"}' }])
  const result = (content) => createToolResultMessage({ callId: 'rc-img', content: [...content, { type: 'text', text: '[Script completed · 0.1 s · 1 call · no log]' }], isError: false })
  const project = (content, events = []) => projectMessagesFromScriptRuns([user, run, result(content), makeUser('And?')], events)
  const read = [{ seq: 1, type: 'tool/ptc-dispatch', data: { rootCallId: 'rc-img', parentCallId: 'rc-img', subCallId: 'rc-img:ptc:1', name: 'read_image', arguments: { file_path: 'a.png' }, isError: false, content: [image('a')] } }]

  // Only an image and no calls: nothing else is left of the turn.
  const alone = project([image('a')])
  assertValidLlmHistory(alone)
  assert.deepEqual(alone.map(message => message.role), ['user', 'user', 'user'])
  assert.deepEqual(alone[1].content, [{ type: 'text', text: '[Shown by your script]' }, image('a')])
  assert.deepEqual(alone[1].source, { kind: 'code-mode', internal: true })

  // Text and two images, one of which the result of read_image has already.
  const mixed = project([{ type: 'text', text: 'two charts' }, image('a'), image('b')], read)
  assertValidLlmHistory(mixed)
  assert.deepEqual(mixed.map(message => message.role), ['user', 'assistant', 'tool', 'user', 'user'])
  assert.equal(mixed[1].content.at(-1).text, '[Script output] two charts')
  assert.deepEqual(mixed[3].content.slice(1), [image('b')])
  assert.deepEqual(project([image('a')], read).map(message => message.role), ['user', 'assistant', 'tool', 'user'])

  const again = image('b')
  assert.deepEqual(project([again, again, image('b')])[1].content.slice(1), [image('b')])

  // Of two copies, the one that has not been offloaded stays: the other is only text for the model.
  const offloaded = { ...image('a'), offloaded: true }
  assert.deepEqual(project([offloaded, image('a')])[1].content.slice(1), [image('a')])
  assert.deepEqual(project([offloaded], read).map(message => message.role), ['user', 'assistant', 'tool', 'user'])

  // The script went on in the background, and a later turn took over what it showed.
  for (const id of ['rc-img', 'rc-i']) {
    const wait = makeAssistant([{ type: 'tool-call', id: 'w-img', name: 'wait_for_script', arguments: JSON.stringify({ toolCallId: id }) }])
    const waited = createToolResultMessage({ callId: 'w-img', content: [image('a'), image('b')], isError: false })
    const later = projectMessagesFromScriptRuns([user, run, result([]), makeUser('And?'), wait, waited, makeUser('Well?')], read)
    assertValidLlmHistory(later)
    assert.deepEqual(later.at(-2).content.slice(1), [image('b')])
  }

  // One that names no stored image cannot be sent. The Bot is told, also if a tool result has such an image.
  const raw = { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'AAAA' } }
  const note = { type: 'text', text: '[Image not available: it was not saved]' }
  const rawRead = [{ ...read[0], data: { ...read[0].data, content: [raw] } }]
  assert.deepEqual(project([raw, { type: 'image', attachment: null }])[1].content.slice(1), [note, note])
  assert.deepEqual(project([raw, image('b')], rawRead)[3].content.slice(1), [note, image('b')])
})

test('only what Code Mode adds after the output is left out, not lines of the script that look like it', () => {
  const call = (id, name) => makeAssistant([{ type: 'tool-call', id, name, arguments: '{}' }])
  const noteOf = (name, text) => projectMessagesFromScriptRuns([makeUser('go'), call('c1', name), makeToolResult('c1', text)], [])[1]?.content[0].text
  const status = '{"toolCallId":"abc","status":"running"}'
  const steered = `[Script running (c1) · 2.0 s · 0/1 calls]\nYielded foreground wait so you can read the user’s new message right away; the script continues in the background and will notify you when it finishes.\n{"toolCallId":"c1","status":"running","yieldedBy":"user_steer"}`
  for (const name of ['run_code', 'wait_for_script']) {
    const label = name === 'run_code' ? '[Script output]' : '[Script result]'
    assert.equal(noteOf(name, `${status}\n[Script completed · 0.1 s · 0 calls · no log]`), `${label} ${status}`)
    assert.equal(noteOf(name, `[Script completed early]\nrow\n${steered}`), `${label} [Script completed early]\nrow`)
    assert.equal(noteOf(name, steered), undefined)
    // The log has what did not fit.
    assert.equal(noteOf(name, '{"rows":[]}\n[Script completed · 0.1 s · 0 calls · structured output compacted (/rows) · log: /tmp/a [1]/c1.log]'), `${label} {"rows":[]}\n[structured output compacted (/rows) · log: /tmp/a [1]/c1.log]`)
    assert.equal(noteOf(name, 'ok\n[Script completed · 0.1 s · 1 call · failed after the script returned: see · log: x · log: /tmp/c1.log]'), `${label} ok\n[failed after the script returned: see · log: x · log: /tmp/c1.log]`)
    // Also without output, but the place of a log alone says nothing.
    assert.equal(noteOf(name, '(script completed with no output)\n[Script completed · 0.1 s · 1 call · 9.0 KiB passed through unfiltered · store commit failed (rolled back): full · no log]'), `${label}\n[store commit failed (rolled back): full]`)
    assert.equal(noteOf(name, '[Script completed · 0.1 s · 1 call · log: /tmp/c1.log]'), undefined)
    assert.equal(noteOf(name, 'row 1\n[Script cancelled · 2.0 s · after call 1 (read a) · 1 call in flight · no log]'), `${label} row 1\n[Script cancelled · 2.0 s · after call 1 (read a) · 1 call in flight]`)
  }
})

test('wait_for_script calls and results are cleanly elided without empty turns or dangling callIds', () => {
  const userMsg = makeUser('Run long build')
  const bgStartAssistant = makeAssistant([
    { type: 'tool-call', id: 'rc-bg', name: 'run_code', arguments: '{"code":"// @script: {\\"startInBackground\\":true}\\nawait tools.bash({command:\\"npm test\\"})"}' },
  ])
  const bgStartResult = makeToolResult('rc-bg', '[Script running (rc-bg) · 0.1 s · 0/1 calls]\n{"toolCallId":"rc-bg","status":"running"}')

  // First wait: still running, with nothing new (dropped, leaving no empty assistant turn).
  const statusAssistant = makeAssistant([
    { type: 'tool-call', id: 'wait-1', name: 'wait_for_script', arguments: '{"toolCallId":"rc-bg","action":"status"}' },
  ])
  const statusResult = makeToolResult('wait-1', '[Script running (rc-bg) · 2.0 s · 0/1 calls]\n{"toolCallId":"rc-bg","status":"running"}')

  // Second wait: completed with completion text (folded into a short note, no dangling callId).
  const completeAssistant = makeAssistant([
    { type: 'tool-call', id: 'wait-2', name: 'wait_for_script', arguments: '{"toolCallId":"rc-bg","action":"wait"}' },
  ])
  const completeResult = makeToolResult('wait-2', '42 tests passed\n[Script completed · 4.5 s · 1 call]')

  // Third wait: completed with no output and only reasoning block (dropped cleanly).
  const emptyWaitAssistant = makeAssistant([
    { type: 'reasoning', text: 'Checking again' },
    { type: 'tool-call', id: 'wait-3', name: 'wait_for_script', arguments: '{"toolCallId":"rc-bg","action":"status"}' },
  ])
  const emptyWaitResult = makeToolResult('wait-3', '(script completed with no output)\n[Script completed · 4.5 s · 1 call]')

  const finalAssistant = makeAssistant([{ type: 'text', text: 'Build succeeded.' }])

  const events = [
    { seq: 1, type: 'tool/ptc-dispatch-start', data: { rootCallId: 'rc-bg', parentCallId: 'rc-bg', subCallId: 'rc-bg:ptc:1', name: 'bash', arguments: { command: 'npm test' } } },
    { seq: 2, type: 'tool/ptc-dispatch', data: { rootCallId: 'rc-bg', parentCallId: 'rc-bg', subCallId: 'rc-bg:ptc:1', name: 'bash', arguments: { command: 'npm test' }, isError: false, content: [{ type: 'text', text: '42 passed' }] } },
  ]

  const projected = projectMessagesFromScriptRuns([
    userMsg,
    bgStartAssistant,
    bgStartResult,
    statusAssistant,
    statusResult,
    completeAssistant,
    completeResult,
    emptyWaitAssistant,
    emptyWaitResult,
    finalAssistant,
  ], events)

  assertValidLlmHistory(projected)
  // Expect: user, expanded bash assistant, bash tool result, folded wait-2 note assistant, final assistant.
  assert.equal(projected.length, 5)
  assert.equal(projected[0], userMsg)
  assert.deepEqual(projected[1].content, [
    { type: 'tool-call', id: 'rc-bg_ptc_1', name: 'bash', arguments: '{"command":"npm test"}' },
  ])
  assert.equal(projected[2].role, 'tool')
  assert.equal(projected[2].toolCallId, 'rc-bg_ptc_1')
  assert.equal(projected[3].role, 'assistant')
  assert.equal(projected[3].content.length, 1)
  assert.equal(projected[3].content[0].type, 'text')
  assert.match(projected[3].content[0].text, /42 tests passed/)
  assert.equal(projected[4], finalAssistant)

  // Output of a script that is still running is handed over once, so it stays.
  const partial = makeToolResult('wait-1', '12 of 42 passed\n[Script running (rc-bg) · 2.0 s · 0/1 calls]\n{"toolCallId":"rc-bg","status":"running"}')
  const [, note] = projectMessagesFromScriptRuns([userMsg, statusAssistant, partial], events)
  assert.deepEqual(note.content, [{ type: 'text', text: '[Script result] 12 of 42 passed' }])
})

test('pure-JS run_code with 0 nested dispatches (output, preflight error, empty) leaves zero dangling pairs', () => {
  const userMsg = makeUser('Compute 6 * 7')

  // 1. Pure-JS computation with text output.
  const calcAssistant = makeAssistant([
    { type: 'tool-call', id: 'rc-calc', name: 'run_code', arguments: '{"code":"text(6 * 7)"}' },
  ])
  const calcResult = makeToolResult('rc-calc', '42\n[Script completed · 0.0 s · 0 calls]')

  // 2. Preflight failure (0 dispatches, isError: true).
  const preflightAssistant = makeAssistant([
    { type: 'tool-call', id: 'rc-pre', name: 'run_code', arguments: '{"code":"await tools.nope()"}' },
  ])
  const preflightResult = makeToolResult('rc-pre', 'Unknown tool tools.nope.\nThe script did not run; no tool was called.', true)

  // 3. Empty output (0 dispatches, no output -> dropped cleanly).
  const emptyAssistant = makeAssistant([
    { type: 'tool-call', id: 'rc-empty', name: 'run_code', arguments: '{"code":"const x = 1"}' },
  ])
  const emptyResult = makeToolResult('rc-empty', '(script completed with no output)\n[Script completed · 0.0 s · 0 calls]')

  const finalAssistant = makeAssistant([{ type: 'text', text: 'The answer is 42.' }])

  const projected = projectMessagesFromScriptRuns([
    userMsg,
    calcAssistant,
    calcResult,
    preflightAssistant,
    preflightResult,
    emptyAssistant,
    emptyResult,
    finalAssistant,
  ], [])

  assertValidLlmHistory(projected)
  assert.equal(projected.length, 4)
  assert.equal(projected[0], userMsg)
  assert.equal(projected[1].role, 'assistant')
  assert.match(projected[1].content[0].text, /\[Script output\] 42/)
  assert.equal(projected[2].role, 'assistant')
  assert.match(projected[2].content[0].text, /\[Script error\] Unknown tool tools\.nope/)
  assert.equal(projected[3], finalAssistant)
})

test('unsettled ptc-dispatch-start synthesizes an error tool result to preserve strict LLM pairing invariant', () => {
  const userMsg = makeUser('Run read')
  const runAssistant = makeAssistant([
    { type: 'tool-call', id: 'rc-abort', name: 'run_code', arguments: '{"code":"await tools.read({path:\\"a\\"})"}' },
  ])
  const runResult = makeToolResult('rc-abort', 'Cancelled', true)

  const events = [
    { seq: 1, type: 'tool/ptc-dispatch-start', data: { rootCallId: 'rc-abort', parentCallId: 'rc-abort', subCallId: 'rc-abort:ptc:1', name: 'read', arguments: { path: 'a' } } },
  ]

  const projected = projectMessagesFromScriptRuns([userMsg, runAssistant, runResult], events)
  assertValidLlmHistory(projected)
  assert.equal(projected.length, 3)
  assert.equal(projected[2].role, 'tool')
  assert.equal(projected[2].toolCallId, 'rc-abort_ptc_1')
  assert.equal(projected[2].isError, true)
  assert.match(projected[2].content[0].text, /did not complete/)
})

test('session with no run_code or wait_for_script events returns messages unchanged', () => {
  const userMsg = makeUser('Hello')
  const assistantDirect = makeAssistant([
    { type: 'tool-call', id: 'read-1', name: 'read', arguments: '{"path":"README.md"}' },
  ])
  const directResult = makeToolResult('read-1', '# DS Bot')
  const finalAssistant = makeAssistant([{ type: 'text', text: 'Here is the README.' }])
  const messages = [userMsg, assistantDirect, directResult, finalAssistant]

  const projected = projectMessagesFromScriptRuns(messages, [])
  assert.strictEqual(projected, messages)
  assertValidLlmHistory(projected)

  const fromEvents = projectScriptRunsAsDirectToolCalls([
    { seq: 1, type: 'user/message', data: userMsg },
    { seq: 2, type: 'assistant/message', data: { message: assistantDirect } },
    { seq: 3, type: 'tool/result', data: { message: directResult } },
    { seq: 4, type: 'assistant/message', data: { message: finalAssistant } },
  ])
  assert.deepEqual(fromEvents, messages)
  assertValidLlmHistory(fromEvents)
})

test('installBotCodeMode wires rt.projectCodeModeHistory into llm/stream when a Bot switches back to off mode', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())

  const seenRequests = []
  const llmService = {
    stream(options) {
      return ctx.waterfall(llmService, 'llm/stream', options, () => {
        seenRequests.push(options)
        return (async function* () {
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      })
    },
  }
  ctx.provide('llm')
  ctx.set('llm', llmService)

  const userMsg = makeUser('Inspect README.md')
  const scriptAssistant = makeAssistant([
    { type: 'text', text: 'Reading via script.' },
    { type: 'tool-call', id: 'rc-off-1', name: 'run_code', arguments: '{"code":"await tools.read({path:\\"README.md\\"})"}' },
  ])
  const scriptResult = makeToolResult('rc-off-1', '[Script completed · 0.2 s · 1 call]')
  const waitAssistant = makeAssistant([
    { type: 'tool-call', id: 'wait-off-1', name: 'wait_for_script', arguments: '{"toolCallId":"rc-off-1"}' },
  ])
  const waitResult = makeToolResult('wait-off-1', '[Script completed · 0.2 s · 1 call]')
  const followUpUser = makeUser('Now summarize it')
  const history = [userMsg, scriptAssistant, scriptResult, waitAssistant, waitResult, followUpUser]

  const sessionEvents = [
    { seq: 0, type: 'tool/ptc-dispatch-start', data: { rootCallId: 'rc-off-1', parentCallId: 'rc-off-1', subCallId: 'rc-off-1:ptc:1', name: 'read', arguments: { path: 'README.md' } } },
    { seq: 1, type: 'tool/ptc-dispatch', data: { rootCallId: 'rc-off-1', parentCallId: 'rc-off-1', subCallId: 'rc-off-1:ptc:1', name: 'read', arguments: { path: 'README.md' }, isError: false, content: [{ type: 'text', text: '# DS Bot' }] } },
  ]
  const session = {
    id: 'bot-off-proj',
    seq: sessionEvents.length,
    eventAt: seq => sessionEvents[seq],
  }
  ctx.provide('sessions')
  ctx.set('sessions', { get: id => (id === 'bot-off-proj' ? session : undefined) })

  const bot = { id: 'bot-off-proj', codeMode: 'script' }
  const fakePlugin = {
    apply() {
      return { disposeSync() {} }
    },
  }

  let rt
  const fiber = ctx.plugin({
    name: 'test-off-mode-projection',
    apply(child) {
      rt = {
        ctx: child,
        isBotSession: id => id === 'bot-off-proj',
        selfOf: id => id,
        botOf: id => (id === 'bot-off-proj' ? bot : undefined),
        onSaved: () => () => {},
        warn: () => {},
      }
      installBotCodeMode(rt, { ctx: child, plugin: fakePlugin, config: { mode: 'script' }, defaultEnabled: false })
    },
  })
  await fiber

  const drainStream = async options => {
    const chunks = []
    for await (const chunk of llmService.stream(options)) chunks.push(chunk)
    assert.ok(chunks.length > 0)
  }

  // 1. In `script` mode, history with run_code is NOT rewritten.
  await drainStream({ sessionId: 'bot-off-proj', messages: history, tools: [{ name: 'run_code' }] })
  assert.equal(seenRequests.length, 1)
  assert.strictEqual(seenRequests[0].messages, history)

  // 2. After switching to `off` mode, llm/stream projects run_code/wait_for_script via rt.projectCodeModeHistory.
  bot.codeMode = 'off'
  await drainStream({ sessionId: 'bot-off-proj', messages: history, tools: [{ name: 'read' }] })
  assert.equal(seenRequests.length, 2)
  const projected = seenRequests[1].messages
  assert.notStrictEqual(projected, history)
  assertValidLlmHistory(projected)
  const readCall = projected[1].content.find(b => b.type === 'tool-call')
  assert.deepEqual(readCall, { type: 'tool-call', id: 'rc-off-1_ptc_1', name: 'read', arguments: '{"path":"README.md"}' })
  assert.equal(projected[2].role, 'tool')
  assert.equal(projected[2].toolCallId, 'rc-off-1_ptc_1')
  assert.equal(projected[2].content[0].text, '# DS Bot')

  // 3. Plain non-script history in `off` mode passes through untouched with zero copy.
  const plainHistory = [userMsg, makeAssistant([{ type: 'text', text: 'Hi' }])]
  await drainStream({ sessionId: 'bot-off-proj', messages: plainHistory, tools: [{ name: 'read' }] })
  assert.equal(seenRequests.length, 3)
  assert.strictEqual(seenRequests[2].messages, plainHistory)

  await fiber.dispose()
})

test('projection strips stale source.replayState, normalizes Anthropic/OpenAI Responses/Gemini sub-call IDs, and honors surfaceOp.op replace', () => {
  const userMsg = makeUser('Inspect files')

  // 1. Single sub-call with no scriptNote: stale replayState must be stripped so dsh-llm-pi-ai
  //    never replays old Anthropic/Gemini signatures or skips toolCallId normalization.
  const anthropicReplay = {
    response: { kind: 'pi-ai', version: 2, api: 'anthropic-messages', provider: 'anthropic', model: 'claude-sonnet-4-5', stopReason: 'toolUse' },
    blocks: [{ type: 'tool-call', thoughtSignature: 'stale-gemini-sig' }],
  }
  const untouchedReplay = {
    response: { kind: 'pi-ai', version: 2, api: 'anthropic-messages', provider: 'anthropic', model: 'claude-sonnet-4-5', stopReason: 'stop' },
    blocks: [{ type: 'text' }],
  }
  const anthropicCallId = 'toolu_01ABC123DEF456GHI789JKL012'
  const anthropicRun = createAssistantMessage({
    content: [{ type: 'tool-call', id: anthropicCallId, name: 'run_code', arguments: '{"code":"await tools.read({path:\\"a\\"})"}' }],
    source: { provider: 'anthropic', model: 'claude-sonnet-4-5', replayState: anthropicReplay },
  })
  const anthropicResult = makeToolResult(anthropicCallId, '[Script completed · 0.1 s · 1 call · no log]')
  const finalAssistant = createAssistantMessage({
    content: [{ type: 'text', text: 'All done.' }],
    source: { provider: 'anthropic', model: 'claude-sonnet-4-5', replayState: untouchedReplay },
  })

  const anthropicEvents = [
    {
      seq: 1,
      type: 'tool/ptc-dispatch',
      data: {
        rootCallId: anthropicCallId,
        parentCallId: anthropicCallId,
        subCallId: `${anthropicCallId}:ptc:1`,
        name: 'read',
        arguments: { path: 'a' },
        isError: false,
        content: [{ type: 'text', text: 'content-a' }],
      },
    },
  ]

  const projAnthropic = projectMessagesFromScriptRuns([userMsg, anthropicRun, anthropicResult, finalAssistant], anthropicEvents)
  assertValidLlmHistory(projAnthropic)
  assert.equal(projAnthropic[1].source.provider, 'anthropic')
  assert.equal(projAnthropic[1].source.model, 'claude-sonnet-4-5')
  assert.equal(Object.hasOwn(projAnthropic[1].source, 'replayState'), false, 'rewritten assistant must strip stale replayState')
  // Unmodified assistant turns retain their valid replayState untouched.
  assert.strictEqual(projAnthropic[3], finalAssistant)
  assert.deepEqual(projAnthropic[3].source.replayState, untouchedReplay)
  const anthProjectedId = projAnthropic[1].content[0].id
  assert.match(anthProjectedId, /^[a-zA-Z0-9_-]{1,40}$/)
  assert.equal(anthProjectedId.includes(':'), false)
  assert.equal(projAnthropic[2].toolCallId, anthProjectedId)
  // Deterministic across repeated projections (preserves prompt cache prefix).
  const projAnthropicAgain = projectMessagesFromScriptRuns([userMsg, anthropicRun, anthropicResult, finalAssistant], anthropicEvents)
  assert.equal(projAnthropicAgain[1].content[0].id, anthProjectedId)

  // 2. OpenAI Responses pipe-separated IDs (1 sub-call and 2+ sub-calls, both short and >64 chars)
  //    must project to distinct IDs without `|`, `:`, or trailing `_`, and <= 40 chars.
  const shortResponsesId = 'call_abc|fc_xyz'
  const longResponsesId = 'call_0123456789abcdef012345|fc_0123456789abcdef0123456789abcdef012345'
  const responsesRun = createAssistantMessage({
    content: [
      { type: 'tool-call', id: shortResponsesId, name: 'run_code', arguments: '{}' },
      { type: 'tool-call', id: longResponsesId, name: 'run_code', arguments: '{}' },
    ],
    source: { provider: 'openai', model: 'gpt-5', replayState: anthropicReplay },
  })
  const responsesEvents = [
    { seq: 1, type: 'tool/ptc-dispatch', data: { parentCallId: shortResponsesId, subCallId: `${shortResponsesId}:ptc:1`, name: 'read', arguments: { path: '1' }, isError: false, content: [{ type: 'text', text: 'r1' }] } },
    { seq: 2, type: 'tool/ptc-dispatch', data: { parentCallId: shortResponsesId, subCallId: `${shortResponsesId}:ptc:2`, name: 'read', arguments: { path: '2' }, isError: false, content: [{ type: 'text', text: 'r2' }] } },
    { seq: 3, type: 'tool/ptc-dispatch', data: { parentCallId: longResponsesId, subCallId: `${longResponsesId}:ptc:1`, name: 'read', arguments: { path: '3' }, isError: false, content: [{ type: 'text', text: 'r3' }] } },
    { seq: 4, type: 'tool/ptc-dispatch', data: { parentCallId: longResponsesId, subCallId: `${longResponsesId}:ptc:2`, name: 'read', arguments: { path: '4' }, isError: false, content: [{ type: 'text', text: 'r4' }] } },
  ]
  const projResponses = projectMessagesFromScriptRuns([
    userMsg,
    responsesRun,
    makeToolResult(shortResponsesId, '[Script completed · 0.1 s · 2 calls]'),
    makeToolResult(longResponsesId, '[Script completed · 0.1 s · 2 calls]'),
  ], responsesEvents)
  assertValidLlmHistory(projResponses)
  assert.equal(Object.hasOwn(projResponses[1].source, 'replayState'), false)
  const projectedIds = projResponses[1].content.filter(b => b.type === 'tool-call').map(b => b.id)
  assert.equal(projectedIds.length, 4)
  assert.equal(new Set(projectedIds).size, 4, 'all projected OpenAI Responses sub-call IDs must be unique')
  for (const id of projectedIds) {
    assert.match(id, /^[a-zA-Z0-9_-]{1,40}$/)
    assert.equal(id.includes('|'), false)
    assert.equal(id.includes(':'), false)
    assert.equal(id.endsWith('_'), false)
  }
  assert.deepEqual(
    projResponses.slice(2, 6).map(m => m.toolCallId),
    projectedIds,
  )

  // 3. Direct tool-call ID collision avoidance: if a direct call already uses `rc-c_ptc_1`,
  //    projected sub-call `rc-c:ptc:1` must pick a distinct provider-safe ID.
  const collisionAssistant = makeAssistant([
    { type: 'tool-call', id: 'rc-c_ptc_1', name: 'read', arguments: '{"path":"direct"}' },
    { type: 'tool-call', id: 'rc-c', name: 'run_code', arguments: '{}' },
  ])
  const projCollision = projectMessagesFromScriptRuns([
    userMsg,
    collisionAssistant,
    makeToolResult('rc-c_ptc_1', 'direct-ok'),
    makeToolResult('rc-c', '[Script completed · 0.1 s · 1 call]'),
  ], [
    { seq: 1, type: 'tool/ptc-dispatch', data: { parentCallId: 'rc-c', subCallId: 'rc-c:ptc:1', name: 'read', arguments: { path: 'nested' }, isError: false, content: [{ type: 'text', text: 'nested-ok' }] } },
  ])
  assertValidLlmHistory(projCollision)
  const colIds = projCollision[1].content.filter(b => b.type === 'tool-call').map(b => b.id)
  assert.equal(colIds[0], 'rc-c_ptc_1')
  assert.notEqual(colIds[1], 'rc-c_ptc_1')
  assert.match(colIds[1], /^[a-zA-Z0-9_-]{1,40}$/)

  // 4. extractMessagesFromEvents honors real DSH `surfaceOp: { op: 'replace', startSeq, endSeq }`
  //    as well as legacy `surfaceOp: { kind: 'replace', startSeq, endSeq }` without leaving stale messages.
  const oldMsg1 = makeUser('old turn 1')
  const oldMsg2 = makeAssistant([{ type: 'text', text: 'old reply 1' }])
  const compactedSummary = makeUser('[Compacted summary of turn 1]')
  const oldMsg3 = makeUser('old turn 2')
  const legacyReplacement = makeUser('[Legacy replaced turn 2]')
  const liveRun = makeAssistant([{ type: 'tool-call', id: 'rc-live', name: 'run_code', arguments: '{}' }])
  const liveResult = makeToolResult('rc-live', '[Script completed · 0.1 s · 1 call]')

  const replacedEvents = [
    { seq: 1, type: 'user/message', data: oldMsg1 },
    { seq: 2, type: 'assistant/message', data: { message: oldMsg2 } },
    { seq: 3, type: 'user/message', data: compactedSummary, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 } },
    { seq: 4, type: 'user/message', data: oldMsg3 },
    { seq: 5, type: 'user/message', data: legacyReplacement, surfaceOp: { kind: 'replace', startSeq: 4, endSeq: 4 } },
    { seq: 6, type: 'assistant/message', data: { message: liveRun } },
    { seq: 7, type: 'tool/ptc-dispatch', data: { parentCallId: 'rc-live', subCallId: 'rc-live:ptc:1', name: 'read', arguments: { path: 'x' }, isError: false, content: [{ type: 'text', text: 'ok' }] } },
    { seq: 8, type: 'tool/result', data: { message: liveResult } },
  ]
  const fromReplaced = projectScriptRunsAsDirectToolCalls(replacedEvents)
  assertValidLlmHistory(fromReplaced)
  assert.equal(fromReplaced.length, 4)
  assert.deepEqual(fromReplaced[0], compactedSummary)
  assert.deepEqual(fromReplaced[1], legacyReplacement)
  assert.equal(fromReplaced[2].content[0].id, 'rc-live_ptc_1')
  assert.equal(fromReplaced[3].toolCallId, 'rc-live_ptc_1')
})

test('duplicate local subCallId across separate run_code turns projects to globally unique deterministic tool-call IDs', () => {
  const user1 = makeUser('First run')
  const run1 = makeAssistant([{ type: 'tool-call', id: 'rc-turn-1', name: 'run_code', arguments: '{"code":"await tools.read({path:\\"a\\"})"}' }])
  const res1 = makeToolResult('rc-turn-1', '[Script completed · 0.1 s · 1 call · no log]')
  const reply1 = makeAssistant([{ type: 'text', text: 'Read a.' }])

  const user2 = makeUser('Second run')
  const run2 = makeAssistant([{ type: 'tool-call', id: 'rc-turn-2', name: 'run_code', arguments: '{"code":"await tools.read({path:\\"b\\"})"}' }])
  const res2 = makeToolResult('rc-turn-2', '[Script completed · 0.1 s · 1 call · no log]')
  const reply2 = makeAssistant([{ type: 'text', text: 'Read b.' }])

  const user3 = makeUser('Third run')
  const run3 = makeAssistant([{ type: 'tool-call', id: 'rc-turn-3', name: 'run_code', arguments: '{"code":"await tools.read({path:\\"c\\"})"}' }])
  const res3 = makeToolResult('rc-turn-3', '[Script completed · 0.1 s · 1 call · no log]')
  const reply3 = makeAssistant([{ type: 'text', text: 'Read c.' }])

  // All three run_code turns emit the exact same local subCallId ("ptc-1").
  const events = [
    { seq: 1, type: 'tool/ptc-dispatch', data: { rootCallId: 'rc-turn-1', parentCallId: 'rc-turn-1', subCallId: 'ptc-1', name: 'read', arguments: { path: 'a' }, isError: false, content: [{ type: 'text', text: 'alpha' }] } },
    { seq: 2, type: 'tool/ptc-dispatch', data: { rootCallId: 'rc-turn-2', parentCallId: 'rc-turn-2', subCallId: 'ptc-1', name: 'read', arguments: { path: 'b' }, isError: false, content: [{ type: 'text', text: 'beta' }] } },
    { seq: 3, type: 'tool/ptc-dispatch', data: { rootCallId: 'rc-turn-3', parentCallId: 'rc-turn-3', subCallId: 'ptc-1', name: 'read', arguments: { path: 'c' }, isError: false, content: [{ type: 'text', text: 'gamma' }] } },
  ]
  const history = [user1, run1, res1, reply1, user2, run2, res2, reply2, user3, run3, res3, reply3]

  const projected = projectMessagesFromScriptRuns(history, events)
  assertValidLlmHistory(projected)

  const assistantCalls = projected
    .filter(m => m.role === 'assistant')
    .flatMap(m => m.content.filter(b => b.type === 'tool-call'))
  const toolResults = projected.filter(m => m.role === 'tool')
  assert.equal(assistantCalls.length, 3)
  assert.equal(toolResults.length, 3)

  const callIds = assistantCalls.map(c => c.id)
  assert.equal(new Set(callIds).size, 3, 'duplicate subCallId across turns must never emit duplicate tool-call IDs')
  for (const id of callIds) {
    assert.match(id, /^[a-zA-Z0-9_-]{1,40}$/)
    assert.equal(id.endsWith('_'), false)
  }
  assert.deepEqual(toolResults.map(m => m.toolCallId), callIds)
  assert.deepEqual(toolResults.map(m => m.content[0].text), ['alpha', 'beta', 'gamma'])

  // Deterministic across repeated projections (prompt cache stability).
  const projectedAgain = projectMessagesFromScriptRuns(history, events)
  const callIdsAgain = projectedAgain
    .filter(m => m.role === 'assistant')
    .flatMap(m => m.content.filter(b => b.type === 'tool-call'))
    .map(c => c.id)
  assert.deepEqual(callIdsAgain, callIds)
})

test('projectDirectToolCallsForCodeMode rewrites legacy undeclared direct calls into deterministic run_code calls (#4868)', () => {
  const declared = new Set(['run_code', 'wait_for_script', 'tool_search', 'ask_user'])
  const replay = {
    response: { kind: 'pi-ai', version: 2, api: 'anthropic-messages', provider: 'anthropic', model: 'claude-sonnet-4-5', stopReason: 'toolUse' },
    blocks: [{ type: 'tool-call' }],
  }
  const untouchedReplay = {
    response: { kind: 'pi-ai', version: 2, api: 'anthropic-messages', provider: 'anthropic', model: 'claude-sonnet-4-5', stopReason: 'stop' },
    blocks: [{ type: 'text' }],
  }
  const user1 = makeUser('Check git status and read own chat')
  const legacyTurn = createAssistantMessage({
    content: [
      { type: 'text', text: 'Let me inspect both.' },
      { type: 'tool-call', id: 'call_pwsh_1', name: 'pwsh', arguments: '{"command":"git status"}' },
      { type: 'tool-call', id: 'call_ask_1', name: 'ask_user', arguments: '{"question":"Continue?"}' },
      { type: 'tool-call', id: 'call_mcp_1', name: 'mcp__github__list_issues', arguments: '{"state":"open"}' },
    ],
    source: { provider: 'mock', model: 'mock-model', replayState: replay },
  })
  const imgBlock = { type: 'image', source: { kind: 'base64', mediaType: 'image/png', data: 'iVBORw0KGgo=' } }
  const pwshResult = createToolResultMessage({
    callId: 'call_pwsh_1',
    content: [{ type: 'text', text: 'On branch dev' }, imgBlock],
    isError: false,
  })
  const askResult = makeToolResult('call_ask_1', 'Yes')
  const mcpResult = makeToolResult('call_mcp_1', 'Issue #4868')
  const cleanReply = createAssistantMessage({
    content: [{ type: 'text', text: 'All checked.' }],
    source: { provider: 'mock', model: 'mock-model', replayState: untouchedReplay },
  })

  const history = [user1, legacyTurn, pwshResult, askResult, mcpResult, cleanReply]
  assert.equal(hasUndeclaredToolCalls(history, declared), true)

  const projected = projectDirectToolCallsForCodeMode(history, declared)
  assert.notStrictEqual(projected, history)
  // Original messages are never mutated.
  assert.equal(legacyTurn.content.length, 4)
  assert.deepEqual(legacyTurn.source.replayState, replay)

  // Declared ask_user stays direct; hidden pwsh + mcp__github__list_issues fold into one run_code call.
  const assistantCalls = projected[1].content.filter(b => b.type === 'tool-call')
  assert.equal(assistantCalls.length, 2)
  assert.equal(assistantCalls[0].name, 'ask_user')
  assert.equal(assistantCalls[0].id, 'call_ask_1')
  assert.equal(assistantCalls[1].name, 'run_code')
  assert.match(assistantCalls[1].id, /^[a-zA-Z0-9_-]{1,40}$/)
  assert.equal(Object.hasOwn(projected[1].source, 'replayState'), false, 'modified assistant message must strip stale replayState')
  const codeArgs = JSON.parse(assistantCalls[1].arguments)
  assert.match(codeArgs.code, /await tools\.pwsh\(\{"command":"git status"\}\)/)
  assert.match(codeArgs.code, /await tools\.mcp\.github\.list_issues\(\{"state":"open"\}\)/)

  // Tool results match assistant tool calls in exact order and preserve image blocks.
  assert.equal(projected[2].role, 'tool')
  assert.equal(projected[2].toolCallId, 'call_ask_1')
  assert.equal(projected[3].role, 'tool')
  assert.equal(projected[3].toolCallId, assistantCalls[1].id)
  assert.match(projected[3].content[0].text, /On branch dev/)
  assert.match(projected[3].content[0].text, /Issue #4868/)
  assert.deepEqual(projected[3].content[1], imgBlock)
  assert.equal(projected[3].isError, false)

  // Unmodified assistant messages preserve replayState verbatim.
  assert.strictEqual(projected[4], cleanReply)
  assert.deepEqual(projected[4].source.replayState, untouchedReplay)

  // Deterministic across repeated projections (ignoring ephemeral message.id UUIDs) and zero-copy when clean.
  const withoutId = list => list.map(({ id: _ignored, ...rest }) => rest)
  const projectedAgain = projectDirectToolCallsForCodeMode(history, declared)
  assert.deepEqual(withoutId(projectedAgain), withoutId(projected))
  assert.strictEqual(projectDirectToolCallsForCodeMode(projected, declared), projected)

  // Undeclared tool_search projects to searchTools(query, opts) and orphan tool results are preserved.
  const codeOnlyDeclared = new Set(['run_code', 'wait_for_script'])
  const orphanTool = makeToolResult('unrelated_call', 'kept')
  const searchTurn = createAssistantMessage({
    content: [{ type: 'tool-call', id: 'call_search_1', name: 'tool_search', arguments: '{"query":"git","limit":5}' }],
    source: { provider: 'mock', model: 'mock-model' },
  })
  const searchResult = makeToolResult('call_search_1', 'pwsh')
  const searchProjected = projectDirectToolCallsForCodeMode([user1, searchTurn, searchResult, orphanTool], codeOnlyDeclared)
  const searchCode = JSON.parse(searchProjected[1].content[0].arguments).code
  assert.equal(searchCode, 'return searchTools("git", {"limit":5})')
  assert.equal(searchProjected.length, 4)
  assert.strictEqual(searchProjected[3], orphanTool)

  // Sequential per-turn tool-call IDs reused across a rewritten legacy turn and an unmodified
  // declared turn must NEVER drop the unmodified turn's matching tool result (in either order).
  const turnA = createAssistantMessage({
    content: [{ type: 'tool-call', id: 'call_1', name: 'pwsh', arguments: '{"command":"pwd"}' }],
    source: { provider: 'mock', model: 'mock-model' },
  })
  const resA = makeToolResult('call_1', '/tmp')
  const turnB = createAssistantMessage({
    content: [{ type: 'tool-call', id: 'call_1', name: 'run_code', arguments: '{"code":"return 42"}' }],
    source: { provider: 'mock', model: 'mock-model' },
  })
  const resB = makeToolResult('call_1', '42')
  const seqForward = projectDirectToolCallsForCodeMode([user1, turnA, resA, turnB, resB], declared)
  assert.equal(seqForward.length, 5)
  assert.equal(seqForward[3].content[0].id, 'call_1')
  assert.strictEqual(seqForward[4], resB, 'unmodified declared turn tool result must be preserved when call_1 repeats')
  assert.notEqual(seqForward[1].content[0].id, 'call_1')

  const seqReverse = projectDirectToolCallsForCodeMode([user1, turnB, resB, turnA, resA], declared)
  assert.equal(seqReverse.length, 5)
  assert.strictEqual(seqReverse[2], resB, 'earlier unmodified declared turn tool result must be preserved when later legacy turn reuses call_1')
  assert.equal(seqReverse[3].content[0].name, 'run_code')
  assert.equal(seqReverse[4].toolCallId, seqReverse[3].content[0].id)
})

test('installBotCodeMode projects legacy direct tool history in layered mode and retries once on empty stop (#4868)', async t => {
  const { markPrefixReusableCompaction } = await import('../src/host/cache-prefix.js')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())

  const seenRequests = []
  const llmService = {
    stream(options) {
      return ctx.waterfall(llmService, 'llm/stream', options, () => {
        seenRequests.push(options)
        return (async function* () {
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      })
    },
  }
  ctx.provide('llm')
  ctx.set('llm', llmService)

  const bot = { id: 'bot-layered-legacy', codeMode: 'layered' }
  const fakePlugin = { apply: () => ({ disposeSync() {} }) }
  let rt
  const fiber = ctx.plugin({
    name: 'test-layered-legacy-projection',
    apply(child) {
      rt = {
        ctx: child,
        isBotSession: id => id === 'bot-layered-legacy',
        selfOf: id => id,
        botOf: id => (id === 'bot-layered-legacy' ? bot : undefined),
        onSaved: () => () => {},
        warn: () => {},
      }
      installBotCodeMode(rt, { ctx: child, plugin: fakePlugin, config: { mode: 'layered' }, defaultEnabled: true })
    },
  })
  await fiber

  const drainStream = async options => {
    const chunks = []
    for await (const chunk of llmService.stream(options)) chunks.push(chunk)
    return chunks
  }

  const declaredTools = [{ name: 'run_code' }, { name: 'wait_for_script' }, { name: 'tool_search' }, { name: 'ask_user' }]
  const legacyHistory = [
    makeUser('Check status'),
    makeAssistant([{ type: 'tool-call', id: 'old-pwsh', name: 'pwsh', arguments: '{"command":"ls"}' }]),
    makeToolResult('old-pwsh', 'README.md'),
    makeUser('Check again'),
  ]

  // 1. Layered mode projects legacy pwsh direct call into run_code on the fly.
  await drainStream({ sessionId: 'bot-layered-legacy', messages: legacyHistory, tools: declaredTools })
  assert.equal(seenRequests.length, 1)
  assert.notStrictEqual(seenRequests[0].messages, legacyHistory)
  const projectedCall = seenRequests[0].messages[1].content.find(b => b.type === 'tool-call')
  assert.equal(projectedCall.name, 'run_code')
  assert.match(JSON.parse(projectedCall.arguments).code, /await tools\.pwsh\(\{"command":"ls"\}\)/)

  // 2. Empty finish_reason=stop (reasoning-only, 0 visible text, 0 tool calls) triggers exactly one retry with reminder.
  // Real DSH `agent/assistant-stream` `chunk` frames carry `attemptId` and `chunk` without `turn`/`step`.
  const agent = { id: 'bot-layered-legacy' }
  ctx.emit('agent/assistant-stream', { agent, frame: { type: 'start', attemptId: 'att-1', turn: 2, step: 1 } })
  ctx.emit('agent/assistant-stream', {
    agent,
    frame: { type: 'chunk', attemptId: 'att-1', chunk: { type: 'reasoning-delta', text: 'I should call pwsh...' } },
  })
  const retry1 = await ctx.waterfall(null, 'agent/request-finish', {
    agent, attemptId: 'att-1', turn: 2, step: 1, reason: { kind: 'stop' }, signal: new AbortController().signal,
  }, () => Promise.resolve(undefined))
  assert.deepEqual(retry1, { kind: 'retry' })
  // Real DSH settles a retried attempt as `assistant/attempt` (not `assistant/message`);
  // that end frame must NOT clear the pending empty-stop retry reminder.
  ctx.emit('agent/assistant-stream', {
    agent,
    frame: { type: 'end', attemptId: 'att-1', outcome: { kind: 'committed', eventType: 'assistant/attempt', seq: 9 } },
  })

  // A prefix-reusable compaction request with purpose:'compaction' MUST still project legacy
  // direct tool history (preserving prompt-cache prefix reuse) and must NOT steal the pending reminder.
  const cleanHistory = [makeUser('Run ls')]
  await drainStream(markPrefixReusableCompaction({
    sessionId: 'bot-layered-legacy',
    purpose: 'compaction',
    messages: legacyHistory,
    tools: declaredTools,
  }))
  assert.equal(seenRequests.length, 2)
  assert.equal(seenRequests[1].messages.length, legacyHistory.length, 'compaction must not steal the pending empty-stop reminder')
  const compactedCall = seenRequests[1].messages[1].content.find(b => b.type === 'tool-call')
  assert.equal(compactedCall.name, 'run_code', 'prefix-reusable compaction with purpose set must still project legacy direct calls')

  // Simulate a downstream llm/stream rewriter (e.g. tools/secrets/images) cloning options.messages
  // and altering options.tools before re-entering llm.stream: reminder must be attached once (never duplicated).
  let downstreamReentered = false
  const offDownstream = ctx.on('llm/stream', (options, next) => {
    if (!downstreamReentered && options.tools?.some(t => t?.name === 'message_bot')) {
      downstreamReentered = true
      return ctx.llm.stream({
        ...options,
        messages: [...options.messages],
        tools: options.tools.filter(t => t?.name !== 'message_bot'),
      })
    }
    return next()
  })
  // Next real llm/stream call carries the reminder; if that attempt hits a transient error and retries
  // on the same (turn, step), the reminder stays attached until the step completes or advances.
  await drainStream({ sessionId: 'bot-layered-legacy', messages: cleanHistory, tools: [...declaredTools, { name: 'message_bot' }] })
  offDownstream()
  assert.equal(downstreamReentered, true)
  assert.equal(seenRequests.length, 3)
  assert.equal(seenRequests[2].messages.length, 2, 'downstream llm/stream re-entry must NOT duplicate the empty-stop retry reminder')
  assert.match(seenRequests[2].messages[1].content[0].text, /call them inside run_code/i)
  assert.equal(seenRequests[2].messages[1].source?.emptyStopRetry, true)
  await ctx.waterfall(null, 'agent/request-finish', {
    agent, attemptId: 'att-1b', turn: 2, step: 1, reason: { kind: 'error' }, signal: new AbortController().signal,
  }, () => Promise.resolve(undefined))
  await drainStream({ sessionId: 'bot-layered-legacy', messages: cleanHistory, tools: declaredTools })
  assert.equal(seenRequests.length, 4)
  assert.equal(seenRequests[3].messages.length, 2, 'transient transport retry on same (turn, step) must keep reminder attached')

  // A second empty stop on the same (turn, step) does NOT loop and clears the pending reminder.
  ctx.emit('agent/assistant-stream', { agent, frame: { type: 'start', attemptId: 'att-2', turn: 2, step: 1 } })
  const retry2 = await ctx.waterfall(null, 'agent/request-finish', {
    agent, attemptId: 'att-2', turn: 2, step: 1, reason: { kind: 'stop' }, signal: new AbortController().signal,
  }, () => Promise.resolve(undefined))
  assert.equal(retry2, undefined)

  // A normal stop with visible text (emitted via realistic DSH chunk frame omitting turn/step) never retries.
  ctx.emit('agent/assistant-stream', { agent, frame: { type: 'start', attemptId: 'att-3', turn: 3, step: 1 } })
  ctx.emit('agent/assistant-stream', {
    agent,
    frame: { type: 'chunk', attemptId: 'att-3', chunk: { type: 'text-delta', text: 'Done.' } },
  })
  const normalStop = await ctx.waterfall(null, 'agent/request-finish', {
    agent, attemptId: 'att-3', turn: 3, step: 1, reason: { kind: 'stop' }, signal: new AbortController().signal,
  }, () => Promise.resolve(undefined))
  assert.equal(normalStop, undefined, 'normal reply with chunk omitting turn/step must not falsely trigger empty-stop retry')

  // A subsequent zero-tool step clears stepHadRunCode and must NOT trigger an empty-stop retry.
  await drainStream({ sessionId: 'bot-layered-legacy', messages: cleanHistory, tools: [] })
  ctx.emit('agent/assistant-stream', { agent, frame: { type: 'start', attemptId: 'att-4', turn: 4, step: 1 } })
  const toollessStop = await ctx.waterfall(null, 'agent/request-finish', {
    agent, attemptId: 'att-4', turn: 4, step: 1, reason: { kind: 'stop' }, signal: new AbortController().signal,
  }, () => Promise.resolve(undefined))
  assert.equal(toollessStop, undefined)

  // In code-only mode (no top-level tool_search), the empty-stop reminder must suggest searchTools, not tool_search.
  bot.codeMode = 'code-only'
  const codeOnlyTools = [{ name: 'run_code' }, { name: 'wait_for_script' }]
  await drainStream({ sessionId: 'bot-layered-legacy', messages: cleanHistory, tools: codeOnlyTools })
  ctx.emit('agent/assistant-stream', { agent, frame: { type: 'start', attemptId: 'att-5', turn: 5, step: 1 } })
  const retryCodeOnly = await ctx.waterfall(null, 'agent/request-finish', {
    agent, attemptId: 'att-5', turn: 5, step: 1, reason: { kind: 'stop' }, signal: new AbortController().signal,
  }, () => Promise.resolve(undefined))
  assert.deepEqual(retryCodeOnly, { kind: 'retry' })
  await drainStream({ sessionId: 'bot-layered-legacy', messages: cleanHistory, tools: codeOnlyTools })
  const codeOnlyReminder = seenRequests.at(-1).messages.at(-1).content[0].text
  assert.match(codeOnlyReminder, /searchTools/)
  assert.doesNotMatch(codeOnlyReminder, /\btool_search\b/)

  // Malformed tool-call blocks lacking a string name must be preserved untouched rather than emitting tools[""]().
  const malformedTurn = [
    makeUser('mixed'),
    makeAssistant([
      { type: 'tool-call', id: 'bad-1', arguments: '{}' },
      { type: 'tool-call', id: 'good-1', name: 'pwsh', arguments: '{"command":"pwd"}' },
    ]),
    makeToolResult('good-1', '/tmp'),
  ]
  const projectedMalformed = projectDirectToolCallsForCodeMode(malformedTurn, declaredTools)
  const malformedBlocks = projectedMalformed[1].content
  assert.equal(malformedBlocks.some(b => b.id === 'bad-1' && b.name === undefined), true, 'malformed block stays untouched')
  const syntheticBlock = malformedBlocks.find(b => b.name === 'run_code')
  assert.ok(syntheticBlock)
  assert.doesNotMatch(JSON.parse(syntheticBlock.arguments).code, /tools\[""\]/)

  // An empty-string tool-call name alone must NOT trigger projection or strip replayState.
  const emptyNameOnly = [
    makeUser('empty-name'),
    {
      role: 'assistant',
      content: [{ type: 'tool-call', id: 'empty-1', name: '', arguments: '{}' }],
      source: { provider: 'mock', replayState: { sig: 'keep-me' } },
    },
  ]
  assert.equal(hasUndeclaredToolCalls(emptyNameOnly, declaredTools), false)
  assert.strictEqual(projectDirectToolCallsForCodeMode(emptyNameOnly, declaredTools), emptyNameOnly)

  await fiber.dispose()
})

test('only a legacy Code Mode turn whose tool call was lost is retried (#4868)', async () => {
  const ctx = new Context()
  ctx.provide('llm')
  const sent = []
  const llm = {
    stream: options => ctx.waterfall(llm, 'llm/stream', options, () => {
      sent.push(options)
      return (async function* () { yield { type: 'finish', reason: { kind: 'stop' } } })()
    }),
  }
  ctx.set('llm', llm)
  const bot = { id: 'b', codeMode: 'layered' }
  const fiber = ctx.plugin({
    name: 'test-dropped-call-retry',
    apply(child) {
      installBotCodeMode({
        ctx: child, isBotSession: id => id !== undefined, selfOf: id => id, botOf: () => bot, onSaved: () => () => {}, warn: () => {},
      }, { ctx: child, plugin: { apply: () => ({ disposeSync() {} }) }, config: { mode: 'layered' }, defaultEnabled: true })
    },
  })
  await fiber

  const tools = [{ name: 'run_code' }, { name: 'tool_search' }]
  const legacy = [makeUser('go'), makeAssistant([{ type: 'tool-call', id: 'p1', name: 'pwsh', arguments: '{}' }]), makeToolResult('p1', 'ok'), makeUser('again')]
  const native = [makeUser('go'), makeAssistant([{ type: 'tool-call', id: 'n1', name: 'run_code', arguments: '{"code":"return 1"}' }]), makeToolResult('n1', 'ok')]
  const send = async (options) => {
    const chunks = []
    for await (const chunk of llm.stream(options)) chunks.push(chunk)
  }
  let seq = 0
  const finish = async (messages, chunks, usage) => {
    const id = `s${++seq}`
    const agent = { id }
    await send({ sessionId: id, messages, tools })
    ctx.emit('agent/assistant-stream', { agent, frame: { type: 'start', attemptId: 'a', turn: 1, step: 1 } })
    for (const chunk of chunks) ctx.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', attemptId: 'a', chunk } })
    const action = await ctx.waterfall(null, 'agent/request-finish', {
      agent, attemptId: 'a', turn: 1, step: 1, reason: { kind: 'stop' }, usage, signal: new AbortController().signal,
    }, () => Promise.resolve(undefined))
    return { id, retried: action?.kind === 'retry' }
  }
  const text = value => [{ type: 'text-delta', text: value }, { type: 'block-end', block: { type: 'text', text: value } }]
  const usage = (outputTokens, reasoningTokens) => ({ inputTokens: 10, outputTokens, reasoningTokens })
  const opener = '我先看一下当前目录的情况。'
  const longReply = 'The build passed and every check is green. '.repeat(40)

  for (const [name, messages, chunks, count, expected] of [
    ['opener, call dropped', legacy, text(opener), usage(160, 100), true],
    ['empty, call dropped', legacy, [], usage(150, 100), true],
    ['empty, provider reports no reasoning count', legacy, [], usage(150), true],
    ['empty, no usage at all', legacy, [], undefined, true],
    ['short reply, nothing missing', legacy, text(opener), usage(112, 100), false],
    ['long reply, nothing missing', legacy, text(longReply), usage(480, 60), false],
    ['reply, hidden reasoning cannot be told apart', legacy, text('Done.'), usage(500), false],
    ['deliberate silent end', legacy, [], usage(102, 100), false],
    ['tool call arrived', legacy, [...text(opener), { type: 'tool-call-delta', id: 'x' }], usage(160, 100), false],
    ['no legacy history, silent end', native, [], undefined, false],
    ['no legacy history, unexplained tokens', native, text(opener), usage(160, 100), false],
  ]) {
    assert.equal((await finish(messages, chunks, count)).retried, expected, name)
  }

  const { id } = await finish(legacy, text(opener), usage(160, 100))
  await send({ sessionId: id, messages: legacy, tools })
  const reminder = sent.at(-1).messages.at(-1)
  assert.equal(reminder.source?.emptyStopRetry, true)
  assert.match(reminder.content[0].text, /inside run_code/)
  assert.doesNotMatch(reminder.content[0].text, /reply directly to the user/, 'the reminder must not ask for text a silent end left out on purpose')
  await fiber.dispose()
})

test('a hidden call keeps its result when another message separates them (#4868)', () => {
  const direct = (id, args) => makeAssistant([{ type: 'tool-call', id, name: 'pwsh', arguments: args }])
  const history = [
    makeUser('go'),
    direct('p1', '{"command":"first"}'),
    makeUser('steer'),
    makeToolResult('p1', 'late output'),
    direct('p1', '{"command":"second"}'),
    makeToolResult('p1', 'own output'),
    direct('p2', '{"command":"third"}'),
    makeUser('never answered'),
  ]
  const projected = projectDirectToolCallsForCodeMode(history, ['run_code'])
  const callIds = projected.flatMap(m => (m.role === 'assistant' ? m.content : [])).filter(b => b.type === 'tool-call').map(b => b.id)
  const results = projected.filter(m => m.role === 'tool')
  assert.equal(new Set(callIds).size, 3)
  assert.deepEqual(results.map(toolCallIdOf), callIds, 'every call has exactly one result and no result is orphaned')
  assert.match(JSON.stringify(results[0].content), /late output/)
  assert.match(JSON.stringify(results[1].content), /own output/)
  assert.doesNotMatch(JSON.stringify(results[1].content), /late output/)
})
