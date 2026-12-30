import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cleanPreview, handoffTitleOf, relayReplyText, roundEventText, settledAnswerText, settledFormFieldValue, settledQuestionPicks, settledViewReplies, settledViewValues, stripLongNote } from '../screens/chat/settled.ts'
import { setLang, weekdayShort } from '../ui/i18n.ts'
import { roomTitle, workPhrase } from '../ui/phrases.ts'

test('settledQuestionPicks preserves option letters and custom slot from host answer item', () => {
  // Exact shape emitted by ds-bot/src/host/parts.js displayItems for kind: 'answer' (ask_user)
  const answerItem = {
    kind: 'answer' as const,
    at: 1794466440000,
    questions: [{
      id: 'q1',
      question: '从哪里开始?',
      options: [
        { label: '读 AGENTS.md, 公开仓 AGENTS.md, CONTRIBUTING.md' },
        { label: '先看线上 CI 状态' },
        { label: '直接检查发版脚本' },
      ],
      multiSelect: false,
    }],
    answers: [{ id: 'q1', selected: ['先看线上 CI 状态'], custom: '顺便看 release.yml' }],
  }
  const picks = settledQuestionPicks(answerItem.questions[0], answerItem.answers[0])
  assert.deepEqual(picks, [
    { label: '先看线上 CI 状态', letter: 'B' },
    { label: '顺便看 release.yml', letter: 'D' },
  ])
})

test('handoffTitleOf decodes host browser_handoff answer reasons in both languages', () => {
  // Exact shape emitted by ds-bot/src/host/parts.js readReply for answer_to_pending_handoff
  const handoff = { callId: 'call_1', reason: 'verification', note: '', outcome: 'done' as const }
  setLang('zh')
  assert.equal(handoffTitleOf(handoff.reason), '需要验证')
  assert.equal(handoffTitleOf('confirmation'), '需要确认')
  assert.equal(handoffTitleOf('other'), '请接手浏览器')
  setLang('en')
  assert.equal(handoffTitleOf(handoff.reason), 'Verification needed')
  assert.equal(handoffTitleOf('confirmation'), 'Confirmation needed')
  assert.equal(handoffTitleOf('other'), 'Your turn in the browser')
  setLang('system')
})

test('a settled confirmation keeps its recorded body and answer inputs', () => {
  const view = { type: 'stack', children: [
    { type: 'text', text: 'Review the release before publishing.' },
    { type: 'confirm', id: 'publish', confirmLabel: 'Publish' },
  ] }
  const inputs = { rollout: 50 }
  const answer = { id: 'approval', action: 'publish', values: { confirmed: true, inputs } }
  assert.deepEqual(settledViewReplies({
    views: [{ id: 'approval', title: 'Release approval', view }],
    answers: [answer],
  }), [{ id: 'approval', title: 'Release approval', view, detail: 'Publish', answer }])
})

test('settled forms and options replay complete values only on the answered node', () => {
  const note = 'Please confirm the release notes. '.repeat(10).trim()
  const form = { type: 'form', id: 'release', fields: [{ id: 'note', label: 'Note', multiline: true }] }
  const options = { type: 'options', id: 'lanes', options: [{ label: 'Ship now' }], multi: true, allowCustom: true }
  const selected = ['Ship now', 'After approval']
  const [formReply, optionsReply] = settledViewReplies({
    views: [{ id: 'form', title: 'Release', view: form }, { id: 'pick', title: 'Pick a lane', view: options }],
    answers: [{ id: 'pick', action: options.id, values: { selected } }, { id: 'form', action: form.id, values: { fields: { note } } }],
  })
  assert.equal(settledViewValues(formReply.answer, form.id)?.fields?.note, note)
  assert.deepEqual(settledViewValues(optionsReply.answer, options.id)?.selected, selected)
  assert.equal(settledViewValues(optionsReply.answer, form.id), undefined)
})

test('the message menu copies a submitted answer whole', () => {
  const note = 'Please confirm the release notes. '.repeat(10).trim()
  const view = { type: 'stack', children: [{ type: 'form', id: 'release', fields: [{ id: 'note', label: 'Note' }, { id: 'owner' }] }] }
  assert.equal(settledAnswerText({
    views: [{ id: 'form', title: 'Release', view }],
    answers: [{ id: 'form', action: 'release', values: { fields: { note, owner: 'Release manager' } } }],
  }), `Note: ${note}\nowner: Release manager`)
  const options = { type: 'stack', children: [
    { type: 'options', id: 'lanes', options: [{ label: 'Approve' }], multi: true, allowCustom: true },
    { type: 'choice', id: 'other', options: [{ label: 'Other', value: 'Approve' }] },
  ] }
  assert.equal(settledAnswerText({
    views: [{ id: 'pick', title: 'Pick a lane', view: options }],
    answers: [{ id: 'pick', action: 'lanes', values: { selected: ['Approve', note] } }],
  }), `Approve\n${note}`)
  assert.equal(settledAnswerText({
    views: [{ id: 'pick', title: 'Pick a lane', view: options }],
    answers: [{ id: 'pick', action: 'lanes', custom: 'Neither', values: { selected: [] } }],
  }), 'Neither')
  assert.equal(settledAnswerText({ answers: [{ id: 'q', selected: ['A', 'B'], custom: 'C' }, { id: 'r', selected: ['D'] }] }), 'A, B, C\nD')
})

test('a malformed view still leaves an answer to copy', () => {
  for (const view of [null, { type: 'stack', children: 'text' }, { type: 'stack', children: [null, 'text', { type: 'form', id: 'f', fields: 'none' }] }]) {
    assert.equal(settledAnswerText({
      views: [{ id: 'v', title: 'Release', view: view as never }],
      answers: [{ id: 'v', action: 'f', values: { fields: { note: 'Ship it' } } }],
    }), 'note: Ship it', JSON.stringify(view))
  }
})

test('a settled form leaves an unsubmitted field blank even when the blueprint has a default', () => {
  const view = { type: 'form', id: 'release', fields: [{ id: 'note', value: 'Draft release' }, { id: 'owner', value: 'Team' }] }
  const [reply] = settledViewReplies({
    views: [{ id: 'form', title: 'Release', view }],
    answers: [{ id: 'form', action: view.id, values: { fields: { owner: 'Release manager' } } }],
  })
  const fields = settledViewValues(reply.answer, view.id)?.fields
  assert.ok(fields)
  assert.deepEqual(view.fields.map(field => settledFormFieldValue(fields, field.id)), ['', 'Release manager'])
})

test('roomTitle localizes only the host-generated You prefix', () => {
  const room = { name: 'You, Coder, You, Writer' }
  setLang('zh')
  assert.equal(roomTitle(room), '你, Coder, You, Writer')
  assert.equal(roomTitle({ name: 'You', named: false }), '你')
  assert.equal(roomTitle({ ...room, named: true }), room.name)
  assert.equal(roomTitle({ name: 'You and Coder' }), 'You and Coder')

  setLang('en')
  assert.equal(roomTitle(room), room.name)
  setLang('system')
})

test('workPhrase and weekdayShort localize tool activity and schedule weekdays', () => {
  setLang('zh')
  assert.equal(workPhrase({ tool: 'capabilities' }), '正在准备工具')
  assert.equal(workPhrase({ tool: 'run_shell_command', target: 'npm test' }), '运行命令 · npm test')
  assert.equal(weekdayShort(1), '一')
  assert.equal(weekdayShort(7), '日')

  setLang('en')
  assert.equal(workPhrase({ tool: 'capabilities' }), 'Preparing tools')
  assert.equal(workPhrase({ tool: 'run_shell_command', target: 'npm test' }), 'Running shell commands · npm test')
  assert.equal(weekdayShort(1), 'Mon')
  assert.equal(weekdayShort(7), 'Sun')
  setLang('system')
})

test('stripLongNote preserves leading indentation and relayReplyText decodes archived host relay items', () => {
  const raw = '[A long message: 24810 characters. The full text is attached in message.txt.]\n第一段正文'
  assert.equal(stripLongNote(raw), '第一段正文')
  const indented = '[A long message: 24810 characters. The full text is attached in message.txt.]\n    const x = 1'
  assert.equal(stripLongNote(indented), '    const x = 1')

  setLang('zh')
  assert.equal(roundEventText('Beacon', 'done'), 'Beacon 已完成')
  assert.equal(roundEventText('Beacon', 'stopped'), '已停止 Beacon 的任务')
  // Archived group-chat parts in ds-bot/src/host/parts.js emit { kind: 'relay', reply: { kind, ... } }
  assert.equal(relayReplyText({ kind: 'failed', name: 'Beacon', text: '额度用尽' }), 'Beacon 无法回答：额度用尽')
  // Local-agent host failure reasons reuse desktop Chinese localization rules, and the
  // host's trailing guidance translates too instead of dropping off the caption.
  assert.equal(
    roundEventText(
      'Beacon',
      'failed',
      "Antigravity did not switch to the model gemini-4-neon: Unknown model ID: gemini-4-neon. Pick another model in the Bot's settings.",
      'LOCAL_AGENT_MODEL',
    ),
    'Beacon 无法回答：Antigravity 无法切换模型 gemini-4-neon：Unknown model ID: gemini-4-neon。请在 Bot 设置中更换模型',
  )
  assert.equal(
    roundEventText('Beacon', 'failed', 'Antigravity exited (1): configuration is required', 'LOCAL_AGENT_EXIT'),
    'Beacon 无法回答：Antigravity 意外退出（1）：configuration is required',
  )
  // P2-2: an ACP JSON-RPC error payload inside the host wrapper unwraps to its inner
  // reason — the raw JSON body never reaches the caption — and the extracted detail
  // localizes with the same wrapper templates as the plain-text form.
  assert.equal(
    roundEventText(
      'Beacon',
      'failed',
      'Antigravity did not switch to the model gemini-4-neon: {"error":{"message":"Unknown model ID: gemini-4-neon"}}. Pick another model in the Bot\'s settings.',
      'LOCAL_AGENT_MODEL',
    ),
    'Beacon 无法回答：Antigravity 无法切换模型 gemini-4-neon：Unknown model ID: gemini-4-neon。请在 Bot 设置中更换模型',
  )
  assert.equal(
    roundEventText('Beacon', 'failed', 'Antigravity exited (1): {"error":{"message":"configuration is required"}}', 'LOCAL_AGENT_EXIT'),
    'Beacon 无法回答：Antigravity 意外退出（1）：configuration is required',
  )
  // P2-1: external service errors are not local-agent deaths. "Upstream worker is
  // closed" under SERVER must stay verbatim instead of translating through the
  // local-agent "worker is closed" template; no extraction runs either.
  assert.equal(
    roundEventText('Beacon', 'failed', 'Upstream worker is closed.', 'SERVER'),
    'Beacon 无法回答：Upstream worker is closed.',
  )
  assert.equal(
    relayReplyText({ kind: 'failed', name: 'Beacon', code: 'SERVER', text: 'Upstream worker is closed.' }),
    'Beacon 无法回答：Upstream worker is closed.',
  )
  assert.equal(
    roundEventText('Beacon', 'failed', 'Claude Code stopped reading input: write EPIPE', 'LOCAL_AGENT_EXIT'),
    'Beacon 无法回答：Claude Code 停止读取输入：write EPIPE',
  )
  assert.equal(
    roundEventText('Beacon', 'failed', 'Antigravity stopped: the local agent configuration changed.', 'LOCAL_AGENT_EXIT'),
    'Beacon 无法回答：Antigravity 已停止：运行中修改了本地 Agent 配置',
  )
  assert.equal(
    relayReplyText({ kind: 'failed', name: 'Beacon', code: 'LOCAL_AGENT_SESSION_LOST', text: 'Antigravity no longer has this conversation' }),
    'Beacon 无法回答：Antigravity 中已找不到这段对话',
  )
  assert.equal(
    roundEventText('Beacon', 'failed', 'the saved local agent session could not be resumed', 'LOCAL_AGENT_SESSION_LOST'),
    'Beacon 无法回答：无法恢复已保存的本地 Agent 会话',
  )
  assert.equal(
    roundEventText('Beacon', 'failed', 'configuration is required', 'LOCAL_AGENT_EXIT'),
    'Beacon 无法回答：configuration is required',
  )
  assert.equal(
    roundEventText('Beacon', 'failed', 'messages is required', 'INVALID_REQUEST'),
    'Beacon 无法回答：messages is required',
  )
  assert.equal(relayReplyText({ kind: 'admin-passed', name: 'Beacon' }), 'Beacon 未回复，也未分配给其他成员。你可以 @名字 指定成员回复。')
  assert.equal(relayReplyText({ kind: 'paused', idle: true, name: 'Beacon', names: ['Coder'], count: 6 }), 'Beacon、Coder 往返 6 次无进展，已自动暂停。发消息即可继续')
  assert.equal(cleanPreview('[Browser handoff] verification — 完成 GitHub 两步验证\nAnswer: done'), '需要验证 · 完成 GitHub 两步验证')
  assert.equal(cleanPreview('[Answer to question card] 从哪里开始?\nAnswer: 读 AGENTS.md'), '读 AGENTS.md')

  setLang('en')
  assert.equal(roundEventText('Beacon', 'admin-passed'), 'Beacon did not answer or delegate to anyone. The user can address a member with @Name.')
  assert.equal(
    roundEventText('Beacon', 'failed', 'Antigravity exited (1): configuration is required', 'LOCAL_AGENT_EXIT'),
    'Beacon could not answer: Antigravity exited (1): configuration is required',
  )
  setLang('system')
})

test('the web build hides what the endpoints refuse: computer-stop, secret answers, mail-send, learning-answer', async () => {
  const { canCallEndpoint } = await import('../../../ds-bot/src/shared/browser-endpoints.js')
  // Native answers everything; the browser only what the allowlist carries.
  assert.equal(canCallEndpoint('computer-stop', 'ios'), true)
  assert.equal(canCallEndpoint('computer-stop', 'web'), false)
  assert.equal(canCallEndpoint('secret-allow', 'web'), false)
  assert.equal(canCallEndpoint('secret-set', 'web'), false)
  assert.equal(canCallEndpoint('secret-cancel', 'web'), true)
  assert.equal(canCallEndpoint('mail-send-answer', 'web'), false)
  assert.equal(canCallEndpoint('learning-answer', 'web'), false)
  assert.equal(canCallEndpoint('computer-app-answer', 'web'), false)
  assert.equal(canCallEndpoint('computer-hold-answer', 'web'), false)
})

test('ComputerControl in the header clears stale errors, never double-fires, and hides Stop on the web', async () => {
  const fs = await import('node:fs')
  const shell = fs.readFileSync(new URL('../nav/ShellB.tsx', import.meta.url), 'utf8')
  // Mounted per host and bot: switching computers rebuilds the control instead of
  // dragging the old machine's error along.
  assert.match(shell, /<ComputerControl key=\{`\$\{computer\?\.hostDeviceId \?\? ''\}:\$\{bot\.id\}`\}/)
  // A state that goes idle clears busy, while app switches clear error without unlocking an in-flight stop.
  assert.match(shell, /setError\(''\)\s*\n\s*if \(!active\) \{\s*\n\s*busyRef\.current = false\s*\n\s*setBusy\(false\)/)
  // No double-fire and no write after unmount.
  assert.match(shell, /if \(busyRef\.current\) return/)
  assert.match(shell, /aliveRef\.current = false/)
  // The web build hides Stop where computer-stop cannot be called.
  assert.match(shell, /canCallEndpoint\('computer-stop', Platform\.OS\)/)
})

test('every secret card shows the name chip and fail-closed allow, in English and Chinese', async () => {
  const fs = await import('node:fs')
  const cards = fs.readFileSync(new URL('../screens/chat/pending-cards.tsx', import.meta.url), 'utf8')
  assert.match(cards, /trimmedName !== '' \? <DeepViewMetaChip label=\{trimmedName\}/)
  assert.match(cards, /disabled=\{busy \|\| trimmedName === ''\}/)
  assert.match(cards, /t\('Let \{bot\} use \{name\}\?'/)
  const i18n = fs.readFileSync(new URL('../ui/i18n.ts', import.meta.url), 'utf8')
  assert.match(i18n, /'Allow a secret': '允许使用密钥'/)
})
