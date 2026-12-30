import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as approvalReview from '../src/host/approval-review.js'
import { reviewApproval } from '../src/host/approval-review.js'
import { ClaudeEngine } from '../src/host/local-agents/claude.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'
import { payloadOf, review, setupV2, user } from './approval-v2-helpers.js'

const fixture = name => fileURLToPath(new URL('./fixtures/' + name, import.meta.url))
const workspaceDir = resolve(fileURLToPath(new URL('.', import.meta.url)))
const outsideAbsolutePath = process.platform === 'win32'
  ? 'C:\\external-outside\\note.txt'
  : '/tmp/dsbot-4402-outside/note.txt'
const outsideNotebookPath = process.platform === 'win32'
  ? 'C:\\external-outside\\analysis.ipynb'
  : '/tmp/dsbot-4402-outside/analysis.ipynb'

function claudePermissionEvidence(toolName, input, cwd) {
  const req = { subtype: 'can_use_tool', tool_name: toolName, input }
  return {
    kind: 'external-agent',
    cwd,
    action: {
      action: `Run ${toolName}`,
      detail: JSON.stringify(req),
    },
  }
}

function directReviewer() {
  const inputs = []
  const agent = { session: { id: 's', header: {} } }
  return {
    inputs,
    state: { prefs: { approvalModel: 'mock/reviewer' } },
    resolveAgent: async () => agent,
    defaultBotModel: async () => 'mock/default',
    async *eventsBackwards() {},
    ctx: {
      llm: {
        resolveModelInfo: async () => ({}),
        listConfigurableProviders: () => [{ provider: 'mock', declared: true, defaultBaseURL: 'http://127.0.0.1:8899/v1' }],
        async *stream(args) {
          inputs.push(JSON.parse(args.messages[0].content[0].text))
          yield { type: 'text-delta', index: 0, text: review({ risk: 'low', auth: 'unknown', outcome: 'allow', rationale: 'Safe write.' }) }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
    },
  }
}

// ---------------------------------------------------------------------------
// 1. Claude Code target-unknown preflight & cwd preservation (#4402)

test('#4402 F1: Claude Write/Edit/MultiEdit/NotebookEdit with explicit absolute path pass reviewApproval without cwd and never fake cwd', async () => {
  const cases = [
    ['Write', { file_path: outsideAbsolutePath, content: 'hello' }],
    ['Edit', { file_path: outsideAbsolutePath, old_string: 'a', new_string: 'b' }],
    ['MultiEdit', { file_path: outsideAbsolutePath, edits: [{ old_string: 'a', new_string: 'b' }] }],
    ['NotebookEdit', { notebook_path: outsideNotebookPath, new_source: 'print(1)' }],
  ]
  for (const [toolName, input] of cases) {
    for (const cwdValue of [undefined, '']) {
      const rt = directReviewer()
      const decision = await reviewApproval(rt, {
        request: { toolName: 'approve_agent_action' },
        owner: { sessionId: 's', ownerSessionId: 's' },
        evidence: claudePermissionEvidence(toolName, input, cwdValue),
        signal: new AbortController().signal,
        onModel() {},
      })
      assert.equal(decision.decision, 'allow', `${toolName} (cwd=${JSON.stringify(cwdValue)}) must reach review model`)
      assert.equal(rt.inputs.length, 1, `${toolName} must invoke review model once`)
      assert.equal(rt.inputs[0].action.kind, 'external-agent')
      assert.equal('cwd' in rt.inputs[0].action, false, `${toolName} must not fake cwd in review payload`)
    }
  }
})

test('#4402 F1: fail-closed target-unknown stays intact for Bash, unknown tools, relative paths, traversal, and mismatched fields', async () => {
  const traversalPath = process.platform === 'win32'
    ? 'C:\\external-outside\\..\\Windows\\win.ini'
    : '/tmp/dsbot-4402-outside/../etc/passwd'
  const cases = [
    ['Bash', { command: `cat ${outsideAbsolutePath}` }],
    ['CustomWrite', { file_path: outsideAbsolutePath, content: 'x' }],
    ['Write', { file_path: 'relative/note.txt', content: 'x' }],
    ['Write', { file_path: './note.txt', content: 'x' }],
    ['Write', { file_path: '~/note.txt', content: 'x' }],
    ['Write', { file_path: traversalPath, content: 'x' }],
    ['Write', { file_path: '', content: 'x' }],
    ['Write', { content: 'missing path' }],
    ['Edit', { file_path: `${outsideAbsolutePath}\0evil`, old_string: 'a', new_string: 'b' }],
    ['NotebookEdit', { file_path: outsideNotebookPath, new_source: 'wrong field name' }],
    ['MultiEdit', { file_path: outsideAbsolutePath, edits: [{ file_path: 'relative.txt', old_string: 'a', new_string: 'b' }] }],
  ]
  for (const [toolName, input] of cases) {
    const rt = directReviewer()
    await assert.rejects(
      reviewApproval(rt, {
        request: { toolName: 'approve_agent_action' },
        owner: { sessionId: 's', ownerSessionId: 's' },
        evidence: claudePermissionEvidence(toolName, input, undefined),
        signal: new AbortController().signal,
        onModel() {},
      }),
      err => err?.code === 'target-unknown',
      `${toolName} with ${JSON.stringify(input)} must fail closed with target-unknown`,
    )
    assert.equal(rt.inputs.length, 0)
  }

  // Non-can_use_tool external payload (e.g. Codex request without cwd) also stays target-unknown.
  const rt = directReviewer()
  await assert.rejects(
    reviewApproval(rt, {
      request: { toolName: 'approve_agent_action' },
      owner: { sessionId: 's', ownerSessionId: 's' },
      evidence: {
        kind: 'external-agent',
        cwd: undefined,
        action: { action: 'Run Write', detail: JSON.stringify({ tool_name: 'Write', input: { file_path: outsideAbsolutePath } }) },
      },
      signal: new AbortController().signal,
      onModel() {},
    }),
    err => err?.code === 'target-unknown',
  )
  assert.equal(rt.inputs.length, 0)
})

test('#4402 F1: cross-platform POSIX and Windows explicit absolute path validation rejects drive-relative and traversal paths', () => {
  assert.equal(typeof approvalReview.isExplicitAbsolutePath, 'function', 'isExplicitAbsolutePath helper must be exported')
  const check = approvalReview.isExplicitAbsolutePath
  // POSIX
  assert.equal(check('/tmp/out.txt', 'linux'), true)
  assert.equal(check('/var/work/project/file..v2.txt', 'darwin'), true)
  assert.equal(check('C:\\work\\project\\out.txt', 'linux'), false)
  assert.equal(check('/tmp/../etc/passwd', 'linux'), false)
  assert.equal(check('relative/file.txt', 'darwin'), false)
  assert.equal(check('~/file.txt', 'darwin'), false)
  // Windows
  assert.equal(check('C:\\work\\project\\out.txt', 'win32'), true)
  assert.equal(check('C:/work/project/out.txt', 'win32'), true)
  assert.equal(check('\\\\server\\share\\file.txt', 'win32'), true)
  assert.equal(check('/tmp/out.txt', 'win32'), false)
  assert.equal(check('\\Windows\\win.ini', 'win32'), false)
  assert.equal(check('C:relative.txt', 'win32'), false)
  assert.equal(check('C:\\temp\\..\\Windows\\win.ini', 'win32'), false)
  assert.equal(check('\\\\.\\PhysicalDrive0', 'win32'), false)
  assert.equal(check('\\\\?\\C:\\file.txt', 'win32'), false)
})

test('#4402 F1: ClaudeEngine preserves known cwd across file-edit tools while still clearing cwd on Bash', async t => {
  const engine = new ClaudeEngine('local-claude-code', { name: 'Fake Claude', command: process.execPath, args: [fixture('fake-claude.mjs')] }, { findExecutable: value => value })
  t.after(() => engine.close())
  const session = await engine.open('s', { cwd: workspaceDir })

  // A Write inside the workspace must not wipe the known cwd.
  session.onLine(JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: join(workspaceDir, 'in-workspace.txt'), content: 'ok' } }] },
  }))
  assert.equal((await session.next()).type, 'activity')

  session.onLine(JSON.stringify({
    type: 'control_request',
    request_id: 'p-write',
    request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: outsideAbsolutePath, content: 'outside' } },
  }))
  const writePerm = await session.next()
  assert.equal(writePerm.type, 'permission')
  assert.equal(writePerm.cwd, workspaceDir)
  assert.equal(writePerm.changes, true, 'Write still counts as a mutating tool')
  writePerm.reply('allow')

  // Allowing Write still preserves cwd, whereas Bash clears cwd.
  session.onLine(JSON.stringify({
    type: 'control_request',
    request_id: 'p-after-write',
    request: { subtype: 'can_use_tool', tool_name: 'Edit', input: { file_path: outsideAbsolutePath, old_string: 'a', new_string: 'b' } },
  }))
  const afterWritePerm = await session.next()
  assert.equal(afterWritePerm.cwd, workspaceDir)
  afterWritePerm.reply('deny')

  session.onLine(JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'cd /tmp' } }] },
  }))
  assert.equal((await session.next()).type, 'activity')

  session.onLine(JSON.stringify({
    type: 'control_request',
    request_id: 'p-after-bash',
    request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: outsideAbsolutePath, content: 'after bash' } },
  }))
  const afterBashPerm = await session.next()
  assert.equal(afterBashPerm.cwd, undefined, 'Bash must still clear cwd')
  afterBashPerm.reply('deny')
})

// ---------------------------------------------------------------------------
// 2. Long-context input-limit deterministic budgeting & security (#4402)

const assistantEvent = text => ({
  type: 'assistant/message',
  data: { message: { content: [{ type: 'text', text }] } },
})

test('#4402 F2: long assistant context over INPUT_MAX is budgeted deterministically while preserving action and all user lines', async t => {
  const events = [
    user('Please write the build summary outside the workspace.', 1),
    ...Array.from({ length: 12 }, (_, i) => assistantEvent(`Assistant turn ${i}: ` + 'A'.repeat(10_500))),
    user('Do not touch production credentials.', 14),
  ]
  const { ask, calls, outcome, project } = setupV2(t, {
    events,
    reply: review({ risk: 'medium', auth: 'medium', evidence: ['u1'], outcome: 'allow', rationale: 'Authorized write.' }),
  })
  const codexEvidence = {
    kind: 'external-agent',
    cwd: project,
    action: {
      action: 'Run command',
      detail: JSON.stringify({
        command: ['bash', '-lc', 'echo ok > /tmp/out.txt'],
        sandbox_permissions: 'require_escalated',
        cwd: project,
      }),
    },
  }
  const result = ask({ toolName: 'approve_agent_action', capture: false, evidence: codexEvidence })
  assert.equal(await outcome(result), 'allowed-once')
  assert.equal(calls.length, 1, 'review model must be called instead of failing with input-limit')
  const rawSent = calls[0].messages[0].content[0].text
  assert.ok(rawSent.length <= 96_000, `budgeted input must fit within INPUT_MAX (got ${rawSent.length})`)
  const sent = payloadOf(calls[0])
  assert.deepEqual(sent.action.action.request.command, ['bash', '-lc', 'echo ok > /tmp/out.txt'], 'action payload must remain verbatim')
  const userLines = sent.context.filter(line => line.source === 'user')
  assert.deepEqual(userLines.map(line => line.id), ['u1', 'u14'], 'all verified user lines must be preserved')
  assert.equal(userLines[0].text, 'Please write the build summary outside the workspace.')
  assert.equal(userLines[1].text, 'Do not touch production credentials.')
})

test('#4402 F2: group context budgeting drops oldest trimmable lines when needed while preserving user lines and snapshot', async t => {
  const groupEvents = new Map([
    ['relay-current', [
      { type: 'user/message', seq: 1, data: { id: 'm1', source: { kind: 'user' }, content: [{ type: 'text', text: 'First user grant' }] } },
      { type: 'user/message', seq: 5, data: { id: 'm5', source: { kind: 'user' }, content: [{ type: 'text', text: 'Latest user restriction' }] } },
    ]],
  ])
  const groupRecords = [
    { eventSession: 'relay-current', messageId: 'm1', eventSeq: 1, kind: 'user', text: 'First user grant' },
    ...Array.from({ length: 16 }, (_, i) => ({ botId: 'other-bot', text: `Old bot narration #${i}: ` + 'B'.repeat(4_000) })),
    { eventSession: 'relay-current', messageId: 'm5', eventSeq: 5, kind: 'user', text: 'Latest user restriction' },
    { botId: 'other-bot', text: 'Newest bot summary right before action.' },
  ]
  const { ask, calls, outcome, project } = setupV2(t, {
    groupEvents,
    groupLines: async () => groupRecords,
    reply: review({ risk: 'low', auth: 'unknown', outcome: 'allow', rationale: 'Benign action.' }),
  })
  // Large action (~82 KB) leaves room for user + snapshot + newest trimmable lines, forcing oldest bot lines to drop.
  const largeActionBody = 'Z'.repeat(82_000)
  const evidence = {
    kind: 'external-agent',
    cwd: project,
    action: {
      action: 'Run Write',
      detail: JSON.stringify({ subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: outsideAbsolutePath, content: largeActionBody } }),
    },
  }
  const result = ask({ sessionId: 'g', toolName: 'approve_agent_action', capture: false, evidence })
  assert.equal(await outcome(result), 'allowed-once')
  assert.equal(calls.length, 1)
  const rawSent = calls[0].messages[0].content[0].text
  assert.ok(rawSent.length <= 96_000, `group budgeted input must fit within INPUT_MAX (got ${rawSent.length})`)
  const sent = payloadOf(calls[0])
  assert.equal(sent.action.action.request.input.content, largeActionBody, 'full action payload must stay verbatim')
  assert.deepEqual(sent.context.filter(line => line.source === 'user').map(line => line.id), ['u1', 'u5'])
  assert.equal(sent.context.some(line => line.source === 'snapshot'), true, 'snapshot line must be preserved')
  assert.equal(sent.context.some(line => line.text === 'Newest bot summary right before action.'), true, 'newest trimmable line kept when oldest dropped')
  assert.equal(sent.context.some(line => line.text.startsWith('Old bot narration #0:')), false, 'oldest trimmable line dropped first')
})

test('#4402 F2 security: vault secret inside trimmed/dropped assistant context still triggers protected-evidence before model', async t => {
  const vaultSecret = 'VAULT_SUPER_SECRET_TOKEN_4402_XYZ'
  const events = [
    user('Run the check.', 1),
    // Put the secret at the very tail of the oldest huge assistant message so trimming/dropping would remove it.
    assistantEvent('X'.repeat(60_000) + vaultSecret),
    assistantEvent('Y'.repeat(60_000)),
  ]
  const { rt, ask, calls, waitManual } = setupV2(t, {
    events,
    redactSecrets: text => text.replaceAll(vaultSecret, '[SECRET]'),
  })
  const result = ask({ command: 'npm test' })
  const entry = await waitManual()
  assert.equal(calls.length, 0, 'model must never be called when raw context contains a vault secret')
  assert.equal(entry.review.reasonCode, 'protected-evidence')
  rt.answerApproval(entry.id, 'reject')
  assert.equal(await result, 'rejected')
})

test('#4402 F2 security: structural redaction runs before trimming so a private key crossing the trim boundary is never leaked', async t => {
  const keyBody = 'TESTKEYBODY' + 'K'.repeat(2_000)
  const pemBegin = '-----BEGIN ' + 'RSA PRIVATE KEY-----'
  const pemEnd = '-----END ' + 'RSA PRIVATE KEY-----'
  const pem = `${pemBegin}\n${keyBody}\n${pemEnd}`
  const events = [
    user('Run npm test.', 1),
    assistantEvent('P'.repeat(1_800) + '\n' + pem + '\n' + 'Q'.repeat(60_000)),
    assistantEvent('R'.repeat(60_000)),
  ]
  const { ask, calls, outcome } = setupV2(t, { events })
  const result = ask({ command: 'npm test' })
  assert.equal(await outcome(result), 'allowed-once')
  assert.equal(calls.length, 1)
  const sentText = calls[0].messages[0].content[0].text
  assert.equal(sentText.includes('TESTKEYBODY'), false, 'PEM key body must never leak across truncation boundary')
  assert.equal(sentText.includes('[redacted-private-key]'), true, 'PEM block must already be structurally redacted before trimming')
})

test('#4402 F2: oversized required user context still fails closed with input-limit', async t => {
  const events = [
    user('U'.repeat(98_000), 1),
  ]
  const { rt, ask, calls, waitManual } = setupV2(t, { events })
  const result = ask({ command: 'npm test' })
  const entry = await waitManual()
  assert.equal(calls.length, 0)
  assert.equal(entry.review.reasonCode, 'input-limit')
  rt.answerApproval(entry.id, 'reject')
  assert.equal(await result, 'rejected')
})

// ---------------------------------------------------------------------------
// 3. Codex approvalsReviewer: "user" on thread/start, thread/resume, thread/fork (#4402)

test('#4402 F3: CodexEngine open() passes approvalsReviewer: "user" on thread/start and thread/resume', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-4402-codex-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const recordPath = join(dir, 'rpc.jsonl')
  const engine = new CodexEngine(
    'local-codex-cli',
    { name: 'Fake Codex', command: process.execPath, args: [fixture('fake-codex.mjs'), '--record', recordPath] },
    { findExecutable: value => value },
  )
  t.after(() => engine.close())

  // thread/start with explicit mode and without mode
  const t1 = await engine.open('s1', { cwd: dir, mode: 'workspace-write' })
  assert.ok(t1.threadId)
  // thread/resume on the same thread
  await engine.open('s1', { cwd: dir, mode: 'workspace-write', resumeId: t1.threadId })
  // thread/start with default (no mode)
  const t2 = await engine.open('s2', { cwd: dir })
  assert.ok(t2.threadId)
  await engine.open('s2', { cwd: dir, resumeId: t2.threadId })

  const calls = readFileSync(recordPath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const starts = calls.filter(c => c.method === 'thread/start')
  const resumes = calls.filter(c => c.method === 'thread/resume')
  assert.equal(starts.length, 2)
  assert.equal(resumes.length, 2)
  for (const call of [...starts, ...resumes]) {
    assert.equal(call.params.approvalsReviewer, 'user', `${call.method} must pin approvalsReviewer to "user"`)
  }
})

test('#4402 F3: CodexEngine fork() passes approvalsReviewer: "user" on thread/fork', async () => {
  const calls = []
  const codex = new CodexEngine('local-codex-cli', { name: 'Codex', kind: 'codex' }, { findExecutable: () => '/bin/codex' })
  codex.peer = {
    async request(method, params) {
      calls.push({ method, params })
      if (method === 'thread/fork') return { thread: { id: `thr-forked-${calls.length}` } }
      throw new Error(`unexpected ${method}`)
    },
  }
  await codex.fork('thr-parent-1', 'task-1', { cwd: '/tmp', mode: 'workspace-write' })
  await codex.fork('thr-parent-2', 'task-2', { cwd: '/tmp' })
  assert.equal(calls.length, 2)
  for (const call of calls) {
    assert.equal(call.method, 'thread/fork')
    assert.equal(call.params.approvalsReviewer, 'user', 'thread/fork must pin approvalsReviewer to "user"')
  }
})
