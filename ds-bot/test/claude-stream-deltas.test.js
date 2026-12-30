import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { ClaudeEngine } from '../src/host/local-agents/claude.js'

const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })

const trackedDirs = new Set()
const rmTempDir = (dir) => {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    trackedDirs.delete(dir)
  } catch {}
}
after(() => {
  for (const dir of trackedDirs) rmTempDir(dir)
})

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  trackedDirs.add(dir)
  return dir
}

function makeClaudeEngine(fixture, opts = {}) {
  return new ClaudeEngine(
    'local-claude-code',
    { name: 'Claude Code', kind: 'claude', command: process.execPath, args: [fixture] },
    { findExecutable: path => path, ...opts },
  )
}

function makeClaudeAdapter({ claude, claudeOpts = {} }) {
  const ownedCwds = []
  const records = {}
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => [],
    findExecutable: path => path,
    spawnEngine: (_kind, route, spec) => new ClaudeEngine(
      route,
      { ...spec, command: process.execPath, args: [claude] },
      { findExecutable: path => path, ...claudeOpts },
    ),
    record: sessionId => records[sessionId],
    saveRecord: (sessionId, record) => { records[sessionId] = record },
    presetFor: () => 'workspace-write',
    reviewFor: () => false,
    cwdFor: async () => {
      const dir = makeTempDir('dsb-cwd-')
      ownedCwds.push(dir)
      return dir
    },
    probeCwd: () => {
      const dir = makeTempDir('dsb-probe-')
      ownedCwds.push(dir)
      return dir
    },
    toolsFor: () => [],
  })
  const origDispose = adapter.dispose.bind(adapter)
  adapter.dispose = async (...args) => {
    try {
      return await origDispose(...args)
    } finally {
      for (const dir of ownedCwds.splice(0)) rmTempDir(dir)
    }
  }
  return adapter
}

async function nextEvent(session, timeoutMs = 5_000) {
  let timer
  try {
    return await Promise.race([
      session.next(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out waiting for session event after ${timeoutMs}ms`)), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function drainUntilDone(session) {
  const events = []
  for (;;) {
    const event = await nextEvent(session)
    events.push(event)
    if (event.type === 'done' || event.type === 'error') return events
  }
}

test('claude: streams thinking_delta and text_delta incrementally before assistant arrives with zero duplication', async (t) => {
  const dir = makeTempDir('dsb-claude-stream-inc-')
  t.after(() => rmTempDir(dir))
  const fixture = join(dir, 'fake-claude-stream.mjs')
  writeFileSync(fixture, `
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let buf = ''
let mode = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let nl
  while ((nl = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1)
    if (!line) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    if (msg.type !== 'user') continue
    const text = (msg.message?.content ?? []).map(b => b.text ?? '').join('\\n')
    if (text === 'release') {
      if (mode === 'full-assistant') {
        send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index: 1 } })
        send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 9 } } })
        send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } })
        send({
          type: 'assistant',
          parent_tool_use_id: null,
          message: {
            id: 'msg_full_1',
            content: [
              { type: 'thinking', thinking: 'First thought. Second thought.' },
              { type: 'text', text: 'Hello, streaming world!' },
            ],
            stop_reason: 'end_turn',
            usage: { input_tokens: 10, output_tokens: 9 },
          },
        })
        send({ type: 'result', subtype: 'success', session_id: 's-inc', result: 'Hello, streaming world!', usage: { input_tokens: 10, output_tokens: 9 } })
      }
      continue
    }
    send({ type: 'system', subtype: 'init', session_id: 's-inc', model: 'claude-sonnet' })
    if (text.includes('gated-full')) {
      mode = 'full-assistant'
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'msg_full_1', usage: { input_tokens: 10, output_tokens: 1 } } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'First thought. ' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Second thought.' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_ignored' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index: 0 } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hello, ' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'streaming ' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'world!' } } })
      // Pause here until test sends 'release' so the test proves deltas arrive before assistant/result.
    } else if (text.includes('adapter-stream')) {
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'msg_adp_1', usage: { input_tokens: 8, output_tokens: 1 } } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Plan ' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'ready.' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index: 0 } })
      send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_adp_1', content: [{ type: 'thinking', thinking: 'Plan ready.' }], stop_reason: null } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Answer ' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '42.' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index: 1 } })
      send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_adp_1', content: [{ type: 'text', text: 'Answer 42.' }], stop_reason: null, usage: { input_tokens: 8, output_tokens: 4 } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } })
      send({ type: 'result', subtype: 'success', session_id: 's-inc', result: 'Answer 42.', usage: { input_tokens: 8, output_tokens: 4 } })
    }
  }
})
`)

  // 1. Direct ClaudeEngine check: deltas must arrive BEFORE the finalized assistant frame is even sent.
  const engine = makeClaudeEngine(fixture)
  t.after(() => engine.close())
  const session = await engine.open('inc-1', { cwd: dir, mode: 'default', model: 'claude-sonnet' })
  await engine.prompt(session, [{ type: 'text', text: 'gated-full' }])

  const preAssistant = []
  for (let i = 0; i < 5; i += 1) preAssistant.push(await nextEvent(session))
  assert.deepEqual(preAssistant, [
    { type: 'thought', text: 'First thought. ' },
    { type: 'thought', text: 'Second thought.' },
    { type: 'text', text: 'Hello, ' },
    { type: 'text', text: 'streaming ' },
    { type: 'text', text: 'world!' },
  ])

  // Release the finalized assistant frame + result; neither thought nor text may be re-emitted.
  session.write({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'release' }] } })
  const tail = await drainUntilDone(session)
  assert.deepEqual(tail.filter(e => e.type === 'text' || e.type === 'thought'), [])
  assert.equal(tail.some(e => e.type === 'context' && e.used === 19), true)
  assert.equal(tail.at(-1)?.type, 'done')

  // 2. End-to-end through LocalAgentAdapter: incremental reasoning-delta + text-delta, zero duplication.
  const adapter = makeClaudeAdapter({ claude: fixture })
  t.after(() => adapter.dispose())
  const reasoningDeltas = []
  const textDeltas = []
  let finish
  for await (const chunk of adapter.stream({
    provider: 'local-claude-code',
    model: 'claude-sonnet',
    sessionId: 'adp-1',
    messages: [user('m1', 'adapter-stream')],
    signal: AbortSignal.timeout(5_000),
  })) {
    if (chunk.type === 'reasoning-delta') reasoningDeltas.push(chunk.text)
    else if (chunk.type === 'text-delta') textDeltas.push(chunk.text)
    else if (chunk.type === 'finish') finish = chunk.reason
  }
  assert.equal(finish?.kind, 'stop')
  assert.deepEqual(reasoningDeltas, ['Plan ', 'ready.'])
  assert.deepEqual(textDeltas, ['Answer ', '42.'])
})

test('claude: handles initial block content, unstreamed suffixes, trimmed finals, empty starts, and unstreamed sibling blocks', async (t) => {
  const dir = makeTempDir('dsb-claude-stream-edge-')
  t.after(() => rmTempDir(dir))
  const fixture = join(dir, 'fake-claude-edge.mjs')
  writeFileSync(fixture, `
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let nl
  while ((nl = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1)
    if (!line) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    if (msg.type !== 'user') continue
    send({ type: 'system', subtype: 'init', session_id: 's-edge', model: 'claude-sonnet' })
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'msg_edge', usage: { input_tokens: 5, output_tokens: 1 } } } })
    // Block 0: thinking with non-empty initial text + delta + unstreamed suffix on assistant.
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: 'Init ' } } })
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'mid' } } })
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index: 0 } })
    // Block 1: text with non-empty initial text + delta + unstreamed suffix.
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: 'Alpha' } } })
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '-beta' } } })
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index: 1 } })
    // Block 2: text started empty with no deltas; full text only arrives on assistant.
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } } })
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index: 2 } })
    // Block 3: text whose finalized version is a shorter prefix (trimmed trailing space).
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 3, content_block: { type: 'text', text: '' } } })
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 3, delta: { type: 'text_delta', text: 'Trimmed ' } } })
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index: 3 } })
    // Finalized assistant carries suffixes, empty-started block, trimmed block, and an extra unstreamed block.
    send({
      type: 'assistant',
      parent_tool_use_id: null,
      message: {
        id: 'msg_edge',
        content: [
          { type: 'thinking', thinking: 'Init mid tail' },
          { type: 'text', text: 'Alpha-beta-gamma' },
          { type: 'text', text: 'From-assistant-only' },
          { type: 'text', text: 'Trimmed' },
          { type: 'text', text: 'Extra-unstreamed' },
        ],
        stop_reason: 'end_turn',
        usage: { input_tokens: 5, output_tokens: 12 },
      },
    })
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 12 } } })
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } })
    send({ type: 'result', subtype: 'success', session_id: 's-edge', result: 'ok', usage: { input_tokens: 5, output_tokens: 12 } })
  }
})
`)

  const engine = makeClaudeEngine(fixture)
  t.after(() => engine.close())
  const session = await engine.open('edge-1', { cwd: dir, mode: 'default', model: 'claude-sonnet' })
  await engine.prompt(session, [{ type: 'text', text: 'go' }])
  const events = await drainUntilDone(session)

  const thoughts = events.filter(e => e.type === 'thought').map(e => e.text)
  const texts = events.filter(e => e.type === 'text').map(e => e.text)
  assert.deepEqual(thoughts, ['Init ', 'mid', ' tail'])
  assert.equal(thoughts.join(''), 'Init mid tail')
  // In a single multi-block finalized frame, block 3's deltas stream before
  // block 1's unstreamed suffix arrives on the assistant frame; verify exact
  // incremental chunks without re-emitting any already-streamed text.
  assert.deepEqual(texts, ['Alpha', '-beta', 'Trimmed ', '-gamma', 'From-assistant-only', 'Extra-unstreamed'])
})

test('claude: mixed thinking + text + tool_use and multi-step turns with multiple message ids', async (t) => {
  const dir = makeTempDir('dsb-claude-stream-multi-')
  t.after(() => rmTempDir(dir))
  const fixture = join(dir, 'fake-claude-multi.mjs')
  writeFileSync(fixture, `
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let nl
  while ((nl = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1)
    if (!line) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    if (msg.type !== 'user') continue
    send({ type: 'system', subtype: 'init', session_id: 's-multi', model: 'claude-sonnet' })
    // Step 1 (msg_1): thinking + text + tool_use with per-block assistant frames.
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'msg_1', usage: { input_tokens: 10, output_tokens: 1 } } } })
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } })
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Need to ' } } })
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'read a.js' } } })
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index: 0 } })
    send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_1', content: [{ type: 'thinking', thinking: 'Need to read a.js' }], stop_reason: null } })

    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } } })
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Checking ' } } })
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'a.js.' } } })
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index: 1 } })
    send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_1', content: [{ type: 'text', text: 'Checking a.js.' }], stop_reason: null } })

    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} } } })
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"file_path":"src/a.js"}' } } })
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index: 2 } })
    send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_1', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'src/a.js' } }], stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 5 } } })
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } } })
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } })

    send({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'export const x = 1' }] } })

    // Step 2 (msg_2): streamed deltas + finalized assistant.
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'msg_2', usage: { input_tokens: 20, output_tokens: 1 } } } })
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Found ' } } })
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x = 1.' } } })
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index: 0 } })
    send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_2', content: [{ type: 'text', text: 'Found x = 1.' }], stop_reason: 'end_turn', usage: { input_tokens: 20, output_tokens: 6 } } })
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 6 } } })
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } })

    // Step 3 (msg_3): non-streamed assistant message reusing text from msg_2 must still emit.
    send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_3', content: [{ type: 'text', text: 'Found x = 1.' }], stop_reason: 'end_turn', usage: { input_tokens: 25, output_tokens: 4 } } })

    send({ type: 'result', subtype: 'success', session_id: 's-multi', result: 'Found x = 1.', usage: { input_tokens: 25, output_tokens: 15 } })
  }
})
`)

  const engine = makeClaudeEngine(fixture)
  t.after(() => engine.close())
  const session = await engine.open('multi-1', { cwd: dir, mode: 'default', model: 'claude-sonnet' })
  await engine.prompt(session, [{ type: 'text', text: 'inspect a.js' }])
  const events = await drainUntilDone(session)

  assert.deepEqual(
    events.filter(e => e.type !== 'context' && e.type !== 'done'),
    [
      { type: 'thought', text: 'Need to ' },
      { type: 'thought', text: 'read a.js' },
      { type: 'text', text: 'Checking ' },
      { type: 'text', text: 'a.js.' },
      { type: 'activity', text: '▸ Read src/a.js' },
      { type: 'idle' },
      { type: 'text', text: 'Found ' },
      { type: 'text', text: 'x = 1.' },
      { type: 'text', text: 'Found x = 1.' },
    ],
  )
  const done = events.at(-1)
  assert.equal(done?.type, 'done')
  assert.equal(done.usage?.calls, 3)
  assert.equal(engine.toolRunning(session), false)
})

test('claude: mid-stream cancel suppresses trailing deltas and resets stream tracking for the next prompt', async (t) => {
  const dir = makeTempDir('dsb-claude-stream-cancel-')
  t.after(() => rmTempDir(dir))
  const fixture = join(dir, 'fake-claude-cancel.mjs')
  writeFileSync(fixture, `
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let buf = ''
let turn = 0
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let nl
  while ((nl = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1)
    if (!line) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    if (msg.type === 'control_request' && msg.request?.subtype === 'interrupt') {
      // Simulate trailing deltas and finalized assistant arriving before the cancelled result.
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'SHOULD_NOT_EMIT' } } })
      send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_same', content: [{ type: 'text', text: 'Partial SHOULD_NOT_EMIT' }] } })
      send({ type: 'result', subtype: 'success', session_id: 's-cancel', result: 'interrupted', usage: { input_tokens: 1, output_tokens: 1 } })
      continue
    }
    if (msg.type !== 'user') continue
    turn += 1
    if (turn === 1) {
      send({ type: 'system', subtype: 'init', session_id: 's-cancel', model: 'claude-sonnet' })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'msg_same', usage: { input_tokens: 5, output_tokens: 1 } } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Partial ' } } })
    } else {
      // Reuse the same message id and text without stream_event to prove cancelled stream state was wiped.
      send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_same', content: [{ type: 'text', text: 'Partial ' }], stop_reason: 'end_turn', usage: { input_tokens: 6, output_tokens: 2 } } })
      send({ type: 'result', subtype: 'success', session_id: 's-cancel', result: 'Partial ', usage: { input_tokens: 6, output_tokens: 2 } })
    }
  }
})
`)

  const engine = makeClaudeEngine(fixture)
  t.after(() => engine.close())
  const session = await engine.open('cancel-1', { cwd: dir, mode: 'default', model: 'claude-sonnet' })
  await engine.prompt(session, [{ type: 'text', text: 'first' }])

  const firstChunk = await nextEvent(session)
  assert.deepEqual(firstChunk, { type: 'text', text: 'Partial ' })

  engine.cancel(session)
  // Turn 2 waits for cancel acknowledgement, then runs cleanly on the same process.
  await engine.prompt(session, [{ type: 'text', text: 'second' }])
  const events = await drainUntilDone(session)

  assert.deepEqual(
    events.filter(e => e.type === 'text' || e.type === 'thought'),
    [{ type: 'text', text: 'Partial ' }],
  )
  assert.equal(events.at(-1)?.type, 'done')
})

test('claude: subagent parent_tool_use_id stream_events are ignored while subagent assistant frames emit intact without affecting top-level dedup', async (t) => {
  const dir = makeTempDir('dsb-claude-stream-sub-')
  t.after(() => rmTempDir(dir))
  const fixture = join(dir, 'fake-claude-sub.mjs')
  writeFileSync(fixture, `
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let nl
  while ((nl = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1)
    if (!line) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    if (msg.type !== 'user') continue
    send({ type: 'system', subtype: 'init', session_id: 's-sub', model: 'claude-sonnet' })
    // Top-level streams text before delegating; subagent events arrive before top-level assistant frame.
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'msg_top', usage: { input_tokens: 10, output_tokens: 1 } } } })
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Shared phrase' } } })
    // Subagent stream_events must be ignored (not emitted and must not reset top-level stream state).
    send({ type: 'stream_event', parent_tool_use_id: 'toolu_agent_1', event: { type: 'message_start', message: { id: 'msg_sub' } } })
    send({ type: 'stream_event', parent_tool_use_id: 'toolu_agent_1', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
    send({ type: 'stream_event', parent_tool_use_id: 'toolu_agent_1', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Subagent delta' } } })
    // Subagent assistant frame with identical text must emit verbatim AND must not consume top-level's block.
    send({ type: 'assistant', parent_tool_use_id: 'toolu_agent_1', message: { id: 'msg_sub', content: [{ type: 'thinking', thinking: 'Sub thinking' }, { type: 'text', text: 'Shared phrase' }] } })
    // Top-level finalized assistant frame must still deduplicate its own streamed text.
    send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_top', content: [{ type: 'text', text: 'Shared phrase' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 3 } } })
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index: 0 } })
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } } })
    send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } })
    send({ type: 'result', subtype: 'success', session_id: 's-sub', result: 'Shared phrase', usage: { input_tokens: 10, output_tokens: 3 } })
  }
})
`)

  const engine = makeClaudeEngine(fixture)
  t.after(() => engine.close())
  const session = await engine.open('sub-1', { cwd: dir, mode: 'default', model: 'claude-sonnet' })
  await engine.prompt(session, [{ type: 'text', text: 'delegate' }])
  const events = await drainUntilDone(session)

  assert.deepEqual(
    events.filter(e => e.type === 'text' || e.type === 'thought'),
    [
      { type: 'text', text: 'Shared phrase' },
      { type: 'thought', text: 'Sub thinking' },
      { type: 'text', text: 'Shared phrase' },
    ],
  )
})

test('claude: falls back cleanly when --include-partial-messages is unsupported (noPartialMessages)', async (t) => {
  const dir = makeTempDir('dsb-claude-stream-nopartial-')
  t.after(() => rmTempDir(dir))
  const fixture = join(dir, 'fake-claude-nopartial.mjs')
  writeFileSync(fixture, `
if (process.argv.includes('--include-partial-messages')) {
  process.stderr.write("error: unknown option '--include-partial-messages'\\n")
  process.exit(1)
}
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let nl
  while ((nl = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1)
    if (!line) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    if (msg.type !== 'user') continue
    send({ type: 'system', subtype: 'init', session_id: 's-nopartial', model: 'claude-sonnet' })
    send({
      type: 'assistant',
      parent_tool_use_id: null,
      message: {
        id: 'msg_np_1',
        content: [
          { type: 'thinking', thinking: 'Legacy thought' },
          { type: 'text', text: 'Legacy reply' },
        ],
        stop_reason: 'end_turn',
        usage: { input_tokens: 4, output_tokens: 3 },
      },
    })
    send({ type: 'result', subtype: 'success', session_id: 's-nopartial', result: 'Legacy reply', usage: { input_tokens: 4, output_tokens: 3 } })
  }
})
`)

  const adapter = makeClaudeAdapter({ claude: fixture })
  t.after(() => adapter.dispose())
  let reasoning = ''
  let text = ''
  let finish
  for await (const chunk of adapter.stream({
    provider: 'local-claude-code',
    model: 'claude-sonnet',
    sessionId: 'np-1',
    messages: [user('m1', 'hello')],
    signal: AbortSignal.timeout(5_000),
  })) {
    if (chunk.type === 'reasoning-delta') reasoning += chunk.text
    else if (chunk.type === 'text-delta') text += chunk.text
    else if (chunk.type === 'finish') finish = chunk.reason
  }
  assert.equal(finish?.kind, 'stop')
  assert.equal(adapter.engines.get('local-claude-code').noPartialMessages, true)
  assert.equal(reasoning, 'Legacy thought')
  assert.equal(text, 'Legacy reply')
})

test('claude: steered prompt mid-stream keeps in-flight dedup intact and result-omitted fallback works for delta-only streams', async (t) => {
  const dir = makeTempDir('dsb-claude-stream-steer-')
  t.after(() => rmTempDir(dir))
  const fixture = join(dir, 'fake-claude-steer-stream.mjs')
  writeFileSync(fixture, `
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let buf = ''
let turn = 0
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let nl
  while ((nl = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1)
    if (!line) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    if (msg.type !== 'user') continue
    const text = (msg.message?.content ?? []).map(b => b.text ?? '').join('\\n')
    turn += 1
    if (text === 'delta-only-no-result') {
      send({ type: 'system', subtype: 'init', session_id: 's-delta-only', model: 'claude-sonnet' })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'msg_do', usage: { input_tokens: 7, output_tokens: 1 } } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Only ' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'deltas.' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index: 0 } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } })
      continue
    }
    if (turn === 1) {
      send({ type: 'system', subtype: 'init', session_id: 's-steer-stream', model: 'claude-sonnet' })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'msg_s1', usage: { input_tokens: 5, output_tokens: 1 } } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'First reply' } } })
    } else if (turn === 2) {
      // Turn 1 finishes AFTER steer arrived; its assistant frame must still deduplicate.
      send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_s1', content: [{ type: 'text', text: 'First reply' }], stop_reason: 'end_turn' } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } })
      send({ type: 'result', subtype: 'success', session_id: 's-steer-stream', result: 'First reply', usage: { input_tokens: 5, output_tokens: 2 } })
      // Turn 2 then streams and finishes.
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'msg_s2', usage: { input_tokens: 8, output_tokens: 1 } } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Second reply' } } })
      send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_s2', content: [{ type: 'text', text: 'Second reply' }], stop_reason: 'end_turn' } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } })
      send({ type: 'result', subtype: 'success', session_id: 's-steer-stream', result: 'Second reply', usage: { input_tokens: 8, output_tokens: 3 } })
    }
  }
})
`)

  // 1. Steer while Turn 1 is mid-stream (use default resultGraceMs so slow CI
  // stdout chunking never races turn-1 completion against a tiny fallback timer).
  const steerEngine = makeClaudeEngine(fixture)
  t.after(() => steerEngine.close())
  const s1 = await steerEngine.open('steer-s1', { cwd: dir, mode: 'default', model: 'claude-sonnet' })
  await steerEngine.prompt(s1, [{ type: 'text', text: 'turn-1' }])
  assert.deepEqual(await nextEvent(s1), { type: 'text', text: 'First reply' })
  await steerEngine.steer(s1, [{ type: 'text', text: 'turn-2' }])
  const t1Tail = await drainUntilDone(s1)
  assert.deepEqual(t1Tail.filter(e => e.type === 'text'), [])
  assert.equal(t1Tail.at(-1)?.type, 'done')
  const t2Events = await drainUntilDone(s1)
  assert.deepEqual(t2Events.filter(e => e.type === 'text'), [{ type: 'text', text: 'Second reply' }])
  assert.equal(t2Events.at(-1)?.type, 'done')

  // 2. Delta-only stream without assistant or result completes via resultGraceMs fallback.
  const fallbackEngine = makeClaudeEngine(fixture, { resultGraceMs: 60, resultFallbackMs: 120 })
  t.after(() => fallbackEngine.close())
  const s2 = await fallbackEngine.open('delta-only', { cwd: dir, mode: 'default', model: 'claude-sonnet' })
  await fallbackEngine.prompt(s2, [{ type: 'text', text: 'delta-only-no-result' }])
  const deltaOnlyEvents = await drainUntilDone(s2)
  assert.deepEqual(deltaOnlyEvents.filter(e => e.type === 'text'), [
    { type: 'text', text: 'Only ' },
    { type: 'text', text: 'deltas.' },
  ])
  assert.equal(deltaOnlyEvents.at(-1)?.type, 'done')
  assert.equal(deltaOnlyEvents.at(-1)?.usage?.inputTokens, 7)
  assert.equal(deltaOnlyEvents.at(-1)?.usage?.outputTokens, 3)
  assert.equal(s2.dead, true)
})

test('claude: closed block index reuse, leading-whitespace trim, and steered tool_result keep dedup intact', async (t) => {
  const dir = makeTempDir('dsb-claude-stream-p2-')
  t.after(() => rmTempDir(dir))
  const fixture = join(dir, 'fake-claude-p2.mjs')
  writeFileSync(fixture, `
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let buf = ''
let turn = 0
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let nl
  while ((nl = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1)
    if (!line) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    if (msg.type !== 'user') continue
    const text = (msg.message?.content ?? []).map(b => b.text ?? '').join('\\n')
    turn += 1
    if (text === 'index-reuse-and-lead-trim') {
      send({ type: 'system', subtype: 'init', session_id: 's-p2-1', model: 'claude-sonnet' })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'msg_p2', usage: { input_tokens: 4, output_tokens: 1 } } } })
      // Block at index 0 closes, then non-standard proxy reuses index 0 without a new message_start.
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'First block.' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index: 0 } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '\\n\\nSecond block ' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index: 0 } })
      // Assistant carries both blocks separately and trims both leading newlines and trailing space on block 2 (plus an unstreamed suffix).
      send({
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          id: 'msg_p2',
          content: [
            { type: 'text', text: 'First block.' },
            { type: 'text', text: 'Second block!' },
          ],
          stop_reason: 'end_turn',
          usage: { input_tokens: 4, output_tokens: 5 },
        },
      })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } })
      send({ type: 'result', subtype: 'success', session_id: 's-p2-1', result: 'ok', usage: { input_tokens: 4, output_tokens: 5 } })
      continue
    }
    if (text === 'prefix-overlap-by-index') {
      send({ type: 'system', subtype: 'init', session_id: 's-p2-idx', model: 'claude-sonnet' })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'msg_idx', usage: { input_tokens: 4, output_tokens: 1 } } } })
      // Block 0 only receives an empty start; block 1 streams 'Hello world'.
      // Finalized block 0 ('Hello') is a prefix of block 1 ('Hello world'), so
      // index alignment must keep block 0 paired with index 0 and block 1 with index 1.
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index: 0 } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hello world' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index: 1 } })
      send({
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          id: 'msg_idx',
          content: [
            { type: 'text', text: 'Hello' },
            { type: 'text', text: 'Hello world!' },
          ],
          stop_reason: 'end_turn',
          usage: { input_tokens: 4, output_tokens: 6 },
        },
      })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } })
      send({ type: 'result', subtype: 'success', session_id: 's-p2-idx', result: 'ok', usage: { input_tokens: 4, output_tokens: 6 } })
      continue
    }
    if (turn === 1) {
      send({ type: 'system', subtype: 'init', session_id: 's-p2-2', model: 'claude-sonnet' })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'msg_st1', usage: { input_tokens: 5, output_tokens: 1 } } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Working on it' } } })
    } else if (turn === 2) {
      // After steer cleared inMessage, tool_result arrives BEFORE delayed assistant text frame of Turn 1.
      send({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_delayed', content: 'ok' }] } })
      send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_st1', content: [{ type: 'text', text: 'Working on it' }], stop_reason: 'end_turn' } })
      send({ type: 'result', subtype: 'success', session_id: 's-p2-2', result: 'Working on it', usage: { input_tokens: 5, output_tokens: 2 } })
      send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_st2', content: [{ type: 'text', text: 'Steer done' }], stop_reason: 'end_turn' } })
      send({ type: 'result', subtype: 'success', session_id: 's-p2-2', result: 'Steer done', usage: { input_tokens: 6, output_tokens: 2 } })
    }
  }
})
`)

  const engine = makeClaudeEngine(fixture)
  t.after(() => engine.close())

  // 1. Reused closed block index + leading/trailing whitespace trim with unstreamed suffix.
  const s1 = await engine.open('p2-1', { cwd: dir, mode: 'default', model: 'claude-sonnet' })
  await engine.prompt(s1, [{ type: 'text', text: 'index-reuse-and-lead-trim' }])
  const e1 = await drainUntilDone(s1)
  assert.deepEqual(
    e1.filter(e => e.type === 'text'),
    [
      { type: 'text', text: 'First block.' },
      { type: 'text', text: '\n\nSecond block ' },
      { type: 'text', text: '!' },
    ],
  )

  // 2. Multi-block prefix overlap aligns by index so block 0 does not steal block 1.
  const sIdx = await engine.open('p2-idx', { cwd: dir, mode: 'default', model: 'claude-sonnet' })
  await engine.prompt(sIdx, [{ type: 'text', text: 'prefix-overlap-by-index' }])
  const eIdx = await drainUntilDone(sIdx)
  assert.deepEqual(
    eIdx.filter(e => e.type === 'text'),
    [
      { type: 'text', text: 'Hello world' },
      { type: 'text', text: 'Hello' },
      { type: 'text', text: '!' },
    ],
  )

  // 3. Steer clears inMessage, then tool_result arrives before delayed assistant frame: still deduplicated.
  const s2 = await engine.open('p2-2', { cwd: dir, mode: 'default', model: 'claude-sonnet' })
  await engine.prompt(s2, [{ type: 'text', text: 'turn-1' }])
  assert.deepEqual(await nextEvent(s2), { type: 'text', text: 'Working on it' })
  await engine.steer(s2, [{ type: 'text', text: 'turn-2' }])
  const t1Tail = await drainUntilDone(s2)
  assert.deepEqual(t1Tail.filter(e => e.type === 'text'), [])
  assert.equal(t1Tail.at(-1)?.type, 'done')
  const t2Events = await drainUntilDone(s2)
  assert.deepEqual(t2Events.filter(e => e.type === 'text'), [{ type: 'text', text: 'Steer done' }])
  assert.equal(t2Events.at(-1)?.type, 'done')
})

test('claude: intermediate assistant snapshots before trailing deltas, closest-length prefix match, and strict message.id dedup', async (t) => {
  const dir = makeTempDir('dsb-claude-stream-p2b-')
  t.after(() => rmTempDir(dir))
  const fixture = join(dir, 'fake-claude-p2b.mjs')
  writeFileSync(fixture, `
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let nl
  while ((nl = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1)
    if (!line) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    if (msg.type !== 'user') continue
    const text = (msg.message?.content ?? []).map(b => b.text ?? '').join('\\n')
    send({ type: 'system', subtype: 'init', session_id: 's-p2b', model: 'claude-sonnet' })
    if (text === 'intermediate-snapshot') {
      // Progressive intermediate assistant snapshot before content_block_stop followed by trailing delta + finalized assistant.
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'msg_snap_1', usage: { input_tokens: 4, output_tokens: 1 } } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello' } } })
      send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_snap_1', content: [{ type: 'text', text: 'Hello' }], stop_reason: null } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ' world' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index: 0 } })
      send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_snap_1', content: [{ type: 'text', text: 'Hello world' }], stop_reason: 'end_turn', usage: { input_tokens: 4, output_tokens: 3 } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } })
      send({ type: 'result', subtype: 'success', session_id: 's-p2b', result: 'Hello world', usage: { input_tokens: 4, output_tokens: 3 } })
      continue
    }
    if (text === 'intermediate-snapshot-no-trailing') {
      // Intermediate snapshot before content_block_stop with NO further deltas, followed by finalized assistant with identical text.
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'msg_snap_2', usage: { input_tokens: 4, output_tokens: 1 } } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Complete' } } })
      send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_snap_2', content: [{ type: 'text', text: 'Complete' }], stop_reason: null } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index: 0 } })
      send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_snap_2', content: [{ type: 'text', text: 'Complete' }], stop_reason: 'end_turn', usage: { input_tokens: 4, output_tokens: 2 } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } })
      send({ type: 'result', subtype: 'success', session_id: 's-p2b', result: 'Complete', usage: { input_tokens: 4, output_tokens: 2 } })
      continue
    }
    if (text === 'closest-length-unaligned') {
      // Non-index-aligned (omitted index) multi-block stream with overlapping prefix where block 0 was trimmed in final assistant.
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'msg_close', usage: { input_tokens: 4, output_tokens: 1 } } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', content_block: { type: 'text', text: '' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Summary ' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop' } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', content_block: { type: 'text', text: '' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Summary of all changes made today' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop' } })
      send({
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          id: 'msg_close',
          content: [
            { type: 'text', text: 'Summary' },
            { type: 'text', text: 'Summary of all changes made today' },
          ],
          stop_reason: 'end_turn',
          usage: { input_tokens: 4, output_tokens: 8 },
        },
      })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } })
      send({ type: 'result', subtype: 'success', session_id: 's-p2b', result: 'ok', usage: { input_tokens: 4, output_tokens: 8 } })
      continue
    }
    if (text === 'strict-message-id') {
      // 1. Streamed message has id='msg_a' (unconsumed), then synthetic assistant without message.id must NOT dedup against msg_a.
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'msg_a', usage: { input_tokens: 4, output_tokens: 1 } } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index: 0 } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } })
      send({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn' } })
      // 2. Symmetric: streamed message has NO id, then assistant with id='msg_b' must NOT dedup against id-less stream.
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { usage: { input_tokens: 4, output_tokens: 1 } } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index: 0 } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } })
      send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_b', content: [{ type: 'text', text: 'Done' }], stop_reason: 'end_turn' } })
      send({ type: 'result', subtype: 'success', session_id: 's-p2b', result: 'ok', usage: { input_tokens: 4, output_tokens: 4 } })
      continue
    }
    if (text === 'per-block-finalized') {
      // Standard per-block finalized stream (thinking block finalized before text block starts): clean ordered output.
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'msg_std', usage: { input_tokens: 4, output_tokens: 1 } } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Step 1. ' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index: 0 } })
      send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_std', content: [{ type: 'thinking', thinking: 'Step 1. Done.' }], stop_reason: null } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Final ' } } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index: 1 } })
      send({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_std', content: [{ type: 'text', text: 'Final answer.' }], stop_reason: 'end_turn' } })
      send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } })
      send({ type: 'result', subtype: 'success', session_id: 's-p2b', result: 'Final answer.', usage: { input_tokens: 4, output_tokens: 5 } })
    }
  }
})
`)

  const engine = makeClaudeEngine(fixture)
  t.after(() => engine.close())

  // 1. Intermediate snapshot before trailing deltas must never duplicate the block on finalization.
  const s1 = await engine.open('snap-1', { cwd: dir, mode: 'default', model: 'claude-sonnet' })
  await engine.prompt(s1, [{ type: 'text', text: 'intermediate-snapshot' }])
  const e1 = await drainUntilDone(s1)
  assert.deepEqual(
    e1.filter(e => e.type === 'text'),
    [{ type: 'text', text: 'Hello' }, { type: 'text', text: ' world' }],
  )

  // 2. Intermediate snapshot before content_block_stop with no trailing deltas also deduplicates finalized assistant.
  const s2 = await engine.open('snap-2', { cwd: dir, mode: 'default', model: 'claude-sonnet' })
  await engine.prompt(s2, [{ type: 'text', text: 'intermediate-snapshot-no-trailing' }])
  const e2 = await drainUntilDone(s2)
  assert.deepEqual(e2.filter(e => e.type === 'text'), [{ type: 'text', text: 'Complete' }])

  // 3. Closest-length candidate matching consumes 'Summary ' for 'Summary', preserving 'Summary of all changes made today' without duplicating trailing text.
  const s3 = await engine.open('close-1', { cwd: dir, mode: 'default', model: 'claude-sonnet' })
  await engine.prompt(s3, [{ type: 'text', text: 'closest-length-unaligned' }])
  const e3 = await drainUntilDone(s3)
  assert.deepEqual(
    e3.filter(e => e.type === 'text'),
    [{ type: 'text', text: 'Summary ' }, { type: 'text', text: 'Summary of all changes made today' }],
  )

  // 4. Null vs non-null message.id never cross-deduplicates.
  const s4 = await engine.open('id-1', { cwd: dir, mode: 'default', model: 'claude-sonnet' })
  await engine.prompt(s4, [{ type: 'text', text: 'strict-message-id' }])
  const e4 = await drainUntilDone(s4)
  assert.deepEqual(
    e4.filter(e => e.type === 'text'),
    [
      { type: 'text', text: 'OK' },
      { type: 'text', text: 'OK' },
      { type: 'text', text: 'Done' },
      { type: 'text', text: 'Done' },
    ],
  )

  // 5. Standard per-block finalized stream delivers ordered thought then ordered text.
  const s5 = await engine.open('std-1', { cwd: dir, mode: 'default', model: 'claude-sonnet' })
  await engine.prompt(s5, [{ type: 'text', text: 'per-block-finalized' }])
  const e5 = await drainUntilDone(s5)
  assert.deepEqual(
    e5.filter(e => e.type === 'thought' || e.type === 'text'),
    [
      { type: 'thought', text: 'Step 1. ' },
      { type: 'thought', text: 'Done.' },
      { type: 'text', text: 'Final ' },
      { type: 'text', text: 'answer.' },
    ],
  )
})
