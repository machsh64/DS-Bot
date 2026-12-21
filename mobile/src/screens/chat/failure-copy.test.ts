import assert from 'node:assert/strict'
import { test } from 'node:test'
import { blockedActions, blockedFailureMessage, currentChatFailure, failureCardActions, failureText, offersModelFix } from './failure-copy.ts'
import { roundEventText } from './settled.ts'
import { cardFailureReasonText, failureReasonText, setLang } from '../../ui/i18n.ts'

// P1: the phone's direct-chat failure card reads the host's `bot.failures` entry of the
// current part and says what went wrong — never the generic "本轮执行失败" — while the
// credential/balance block card keeps its own logic on `bot.blocked`.

test('failureText names the local-agent failure in Chinese instead of the generic turn failure', () => {
  setLang('zh')
  assert.equal(failureText('LOCAL_AGENT_EXIT', 'Beacon', ''), '本地 Agent 意外退出，请重试。')
  assert.equal(failureText('LOCAL_AGENT_MODEL', 'Beacon', ''), '本地 Agent 无法切换该模型，请换个模型试试。')
  assert.equal(failureText('LOCAL_AGENT_MODE', 'Beacon', ''), '本地 Agent 无法切换到所选权限模式。')
  assert.equal(failureText('LOCAL_AGENT_MISSING', 'Beacon', ''), '本地 Agent 不可用，请检查安装状态或换个模型。')
  assert.equal(failureText('LOCAL_AGENT_SESSION_LOST', 'Beacon', ''), '本地 Agent 会话无法恢复')
  assert.equal(failureText('NO_ADAPTER', 'Beacon', ''), '这个 Bot 使用的模型服务已不存在')
  assert.equal(failureText('SOMETHING_UNKNOWN', 'Beacon', ''), '本轮执行失败。')
  setLang('en')
  assert.equal(failureText('LOCAL_AGENT_EXIT', 'Beacon', ''), 'The local agent closed unexpectedly. Try again.')
  setLang('system')
})

test('the failure card reason unwraps host JSON payloads and localizes in Chinese, keeping external errors verbatim', () => {
  setLang('zh')
  assert.equal(
    failureReasonText(
      'Antigravity did not switch to the model gemini-4-neon: {"error":{"message":"Unknown model ID: gemini-4-neon"}}. Pick another model in the Bot\'s settings.',
      'LOCAL_AGENT_MODEL',
    ),
    'Antigravity 无法切换模型 gemini-4-neon：Unknown model ID: gemini-4-neon。请在 Bot 设置中更换模型',
  )
  assert.equal(
    failureReasonText('Claude Code exited with code 1: CUDA: out of memory', 'LOCAL_AGENT_EXIT'),
    'Claude Code 意外退出（退出码 1）：CUDA: out of memory',
  )
  assert.equal(failureReasonText('Upstream worker is closed.', 'SERVER'), 'Upstream worker is closed.')
  assert.equal(
    failureReasonText('502 {"error":{"message":"Upstream gateway overloaded","detail":"trunc', 'SERVER'),
    'Upstream gateway overloaded',
  )
  assert.equal(
    failureReasonText('502 {"error":{"message":"Upstream gateway timed ou', 'SERVER'),
    'Upstream gateway timed ou…',
  )
  // Generic noise or truncated message-less JSON drops cleanly on cards (P1-b + P2)
  // and external upstream text under LOCAL_AGENT_ERROR is never mis-localized as a host wrapper.
  assert.equal(
    cardFailureReasonText(`400 {"error":{"message":"Bad request","extra":"${'x'.repeat(450)}`, 'INVALID_REQUEST'),
    '',
  )
  assert.equal(
    cardFailureReasonText(`400 {"error":{"code":"bad_thing","extra":"${'x'.repeat(450)}`, 'INVALID_REQUEST'),
    '',
  )
  assert.equal(
    cardFailureReasonText(`400 {"error":{"message":"Bad request","extra":"${'x'.repeat(450)}`, 'LOCAL_AGENT_EXIT'),
    '',
  )
  assert.equal(
    cardFailureReasonText('Upstream worker is closed.', 'LOCAL_AGENT_ERROR'),
    'Upstream worker is closed.',
  )
  // P1-b: shouldShowProviderReason parity with desktop diagnostics.js — cards hide
  // redundant English text on QUOTA, RATE_LIMIT, LOCAL_AGENT_SIGNIN, and plain MISSING,
  // while keeping the mid-run removed-profile reason.
  assert.equal(cardFailureReasonText('Insufficient Balance', 'QUOTA'), '')
  assert.equal(cardFailureReasonText('429 Too Many Requests', 'RATE_LIMIT'), '')
  assert.equal(cardFailureReasonText('Claude Code needs a sign-in. Run claude login.', 'LOCAL_AGENT_SIGNIN'), '')
  assert.equal(cardFailureReasonText('Codex is not installed', 'LOCAL_AGENT_MISSING'), '')
  assert.equal(
    cardFailureReasonText('Antigravity stopped: the local agent profile was removed.', 'LOCAL_AGENT_MISSING'),
    'Antigravity 已停止：运行中移除了本地 Agent 配置',
  )
  // P1-a: Group round failure line keeps the short localized label when noise/auth/empty
  // hides the raw detail (never dropping the cause or printing raw code like NO_ADAPTER),
  // and only omits the colon when neither detail nor code exists.
  assert.equal(
    roundEventText('Beacon', 'failed', `400 {"error":{"message":"Bad request","extra":"${'x'.repeat(450)}`, 'LOCAL_AGENT_EXIT'),
    'Beacon 无法回答：本地 Agent 意外退出',
  )
  assert.equal(roundEventText('Beacon', 'failed', '429 Too Many Requests', 'RATE_LIMIT'), 'Beacon 无法回答：模型请求太频繁')
  assert.equal(roundEventText('Beacon', 'failed', undefined, 'NO_ADAPTER'), 'Beacon 无法回答：这个 Bot 使用的模型服务已不存在')
  assert.equal(roundEventText('Beacon', 'failed', '400 Bad Request', 'INVALID_REQUEST'), 'Beacon 无法回答：模型服务拒绝了请求')
  assert.equal(roundEventText('Beacon', 'failed', 'Invalid api_key sk-secret', 'AUTH'), 'Beacon 无法回答：API 密钥无效')
  assert.equal(roundEventText('Beacon', 'failed', 'Invalid api_key sk-secret', 'SERVER', 401), 'Beacon 无法回答：API 密钥无效')
  assert.equal(roundEventText('Beacon', 'failed', undefined, undefined), 'Beacon 无法回答')
  setLang('en')
  assert.equal(roundEventText('Beacon', 'failed', '400 Bad Request', 'INVALID_REQUEST'), 'Beacon could not answer: The model service refused the request')
  assert.equal(roundEventText('Beacon', 'failed', 'Invalid api_key sk-secret', 'AUTH'), 'Beacon could not answer: The API key was rejected')
  assert.equal(roundEventText('Beacon', 'failed', undefined, undefined), 'Beacon could not answer')
  setLang('zh')
  assert.equal(failureReasonText(undefined, 'LOCAL_AGENT_EXIT'), '本地 Agent 意外退出')
  assert.equal(failureReasonText(undefined, 'SERVER'), '模型服务出错')
  assert.equal(failureReasonText(undefined, 'NO_ADAPTER'), '这个 Bot 使用的模型服务已不存在')
  setLang('en')
  assert.equal(
    failureReasonText('Claude Code exited with code 1: CUDA: out of memory', 'LOCAL_AGENT_EXIT'),
    'Claude Code exited with code 1: CUDA: out of memory',
  )
  setLang('system')
})

test('currentChatFailure reads only the failure of the chat part a later turn has not superseded', () => {
  const failures = {
    'part-1': { turn: 3, code: 'LOCAL_AGENT_MODEL', message: 'x did not switch', provider: 'local-x', at: 10 },
    'part-0': { turn: 2, code: 'SERVER', message: 'older part', at: 20 },
  }
  // The current part's failure surfaces.
  assert.deepEqual(currentChatFailure(failures, 'part-1', 3, undefined), {
    code: 'LOCAL_AGENT_MODEL', message: 'x did not switch', provider: 'local-x', status: undefined,
  })
  // Another part's failure still surfaces while no later turn superseded it —
  // the counter is per Bot, so a newer turn anywhere means the Bot recovered.
  assert.deepEqual(currentChatFailure(failures, 'part-0', 2, undefined), {
    code: 'SERVER', message: 'older part', provider: undefined, status: undefined,
  })
  assert.equal(currentChatFailure(failures, 'part-0', 3, undefined), undefined)
  assert.equal(currentChatFailure(failures, 'part-2', 3, undefined), undefined)
  // A later turn superseded it.
  assert.equal(currentChatFailure(failures, 'part-1', 4, undefined), undefined)
  // `bot.blocked` already reports this very failure (same part, code and time): no second card.
  assert.equal(currentChatFailure(failures, 'part-1', 3, { code: 'LOCAL_AGENT_MODEL', sessionId: 'part-1', at: 10 }), undefined)
  assert.deepEqual(currentChatFailure(undefined, 'part-1', 3, undefined), undefined)
})

test('offersModelFix covers the model-recoverable failures the phone can act on', () => {
  assert.equal(offersModelFix('LOCAL_AGENT_MODEL'), true)
  assert.equal(offersModelFix('LOCAL_AGENT_MISSING'), true)
  assert.equal(offersModelFix('UNKNOWN_MODEL'), true)
  assert.equal(offersModelFix('LOCAL_AGENT_EXIT'), false)
  assert.equal(offersModelFix('SERVER'), false)
  assert.equal(offersModelFix(undefined), false)
})

// turns.js records one failure twice, back to back: rememberFailure (bot.failures) then
// blockBot (bot.blocked). A later failure of the same part rewrites only bot.failures
// when its code does not block, so the two must not be read as one.
test('a later non-blocking failure of the same part gets its own card, never the blocked card\'s title', () => {
  const blocked = { code: 'LOCAL_AGENT_EXIT', sessionId: 'part-1', at: 1_000 }
  const later = { 'part-1': { turn: 4, code: 'LOCAL_AGENT_MODEL', message: 'Antigravity did not switch to the model x: nope', at: 9_000 } }
  assert.deepEqual(currentChatFailure(later, 'part-1', 4, blocked, 'part-1'), {
    code: 'LOCAL_AGENT_MODEL', message: 'Antigravity did not switch to the model x: nope', provider: undefined, status: undefined,
  })
  // The blocked card shows no detail that belongs to another turn.
  assert.equal(blockedFailureMessage(blocked, later), undefined)
  // The same code again, long after the block, is still another failure.
  const again = { 'part-1': { turn: 5, code: 'LOCAL_AGENT_EXIT', message: 'Claude Code exited with code 2', at: 60_000 } }
  assert.equal(blockedFailureMessage(blocked, again), undefined)
  assert.equal(currentChatFailure(again, 'part-1', 5, blocked, 'part-1')?.code, 'LOCAL_AGENT_EXIT')
  // The very failure the block reports: one card, carrying its own detail.
  const same = { 'part-1': { turn: 3, code: 'LOCAL_AGENT_EXIT', message: 'Claude Code exited with code 1', at: 999 } }
  assert.equal(currentChatFailure(same, 'part-1', 3, blocked, 'part-1'), undefined)
  assert.equal(blockedFailureMessage(blocked, same), 'Claude Code exited with code 1')
  // Older hosts without timestamps: the matching code is the only evidence.
  assert.equal(blockedFailureMessage({ code: 'LOCAL_AGENT_EXIT', sessionId: 'part-1' }, { 'part-1': { turn: 3, code: 'LOCAL_AGENT_EXIT', message: 'gone' } }), 'gone')
  assert.equal(blockedFailureMessage(blocked, undefined), undefined)
  // Another part's block never claims this part's failure.
  assert.equal(currentChatFailure(same, 'part-1', 3, { ...blocked, sessionId: 'part-0' }, 'part-1')?.code, 'LOCAL_AGENT_EXIT')
})

test('a chat page left on an older part hides the failure card: turns count per part', () => {
  // The host counts turns from 1 in each part, so the new part's turn 2 says
  // nothing about the old part's turn-2 failure.
  const failures = { 'part-old': { turn: 2, code: 'SERVER', message: 'old', at: 5 } }
  assert.equal(currentChatFailure(failures, 'part-old', 2, undefined, 'part-new'), undefined)
  assert.equal(currentChatFailure(failures, 'part-old', 2, undefined, 'part-old')?.code, 'SERVER')
})

test('a paused-turn card offers Continue where the phone can resume, and never promises it elsewhere', () => {
  assert.deepEqual(failureCardActions('TURN_PAUSED_LOOP', 'ios'), { modelFix: false, resume: true })
  assert.deepEqual(failureCardActions('TURN_PAUSED_SWITCH_LIMIT', 'android'), { modelFix: false, resume: true })
  // A browser cannot call `resume`: no button, and the title asks for guidance only.
  assert.deepEqual(failureCardActions('TURN_PAUSED_LOOP', 'web'), { modelFix: false, resume: false })
  assert.deepEqual(failureCardActions('LOCAL_AGENT_MODEL', 'ios'), { modelFix: true, resume: false })
  assert.deepEqual(failureCardActions('SERVER', 'ios'), { modelFix: false, resume: false })
  setLang('en')
  assert.equal(failureText('TURN_PAUSED_LOOP', 'Beacon', '', undefined, { canContinue: false }), 'Beacon paused because tool calls kept failing or repeating. Reply with guidance.')
  assert.equal(failureText('TURN_PAUSED_SWITCH_LIMIT', 'Beacon', '', undefined, { canContinue: false }), 'Beacon paused after switching conversation parts several times without stopping. Reply with guidance.')
  assert.match(failureText('TURN_PAUSED_LOOP', 'Beacon', ''), /click Continue/)
  setLang('zh')
  const guidanceOnly = failureText('TURN_PAUSED_LOOP', 'Beacon', '', undefined, { canContinue: false })
  assert.doesNotMatch(guidanceOnly, /继续」|Continue/)
  assert.match(guidanceOnly, /^Beacon 的工具调用连续失败或重复循环，已自动暂停。/)
  assert.doesNotMatch(failureText('TURN_PAUSED_SWITCH_LIMIT', 'Beacon', '', undefined, { canContinue: false }), /继续」|Continue/)
  setLang('system')
})

test('the phone card reads a cut JSON message and a removed profile like the desktop', () => {
  setLang('zh')
  const raw = ('Antigravity did not switch to the model gemini-4-neon: {"error":{"code":-32603,"message":"Internal error: ' + 'model unavailable here '.repeat(30)).slice(0, 500)
  const text = failureReasonText(raw, 'LOCAL_AGENT_MODEL')
  assert.ok(text.startsWith('Antigravity 无法切换模型 gemini-4-neon：Internal error: model unavailable'), text)
  assert.doesNotMatch(text, /[{}"]/)
  assert.equal(failureReasonText('Antigravity stopped: the local agent profile was removed.', 'LOCAL_AGENT_MISSING'), 'Antigravity 已停止：运行中移除了本地 Agent 配置')
  assert.equal(
    failureReasonText('Claude Code stopped reading input: write EPIPE: {"type":"error","error":{"message":"Overloaded"}}', 'LOCAL_AGENT_EXIT'),
    'Claude Code 停止读取输入：Overloaded',
  )
  setLang('system')
})

test('blockedActions enables key, topUp, and newPart appropriately', () => {
  setLang('en')
  assert.deepEqual(blockedActions({ code: 'LOCAL_AGENT_QUOTA', provider: 'local-antigravity' }, 'local-antigravity'), {
    key: false,
    topUp: false,
    newPart: false,
    keyLabel: 'Enter the key again',
  })
  assert.deepEqual(blockedActions({ code: 'MISSING_CREDENTIAL', provider: 'openai' }, 'openai'), {
    key: true,
    topUp: false,
    newPart: false,
    keyLabel: 'Enter API key',
  })
  assert.deepEqual(blockedActions({ code: 'QUOTA', provider: 'deepseek-official' }, 'deepseek-official'), {
    key: false,
    topUp: true,
    newPart: false,
    keyLabel: 'Enter the key again',
  })
  assert.deepEqual(blockedActions({ code: 'CONTEXT_WINDOW_EXCEEDED', provider: 'deepseek-official' }, 'deepseek-official'), {
    key: false,
    topUp: false,
    newPart: true,
    keyLabel: 'Enter the key again',
  })
  assert.equal(failureText('LOCAL_AGENT_QUOTA', '总助理', 'Antigravity'), 'The local agent is out of quota.')
  assert.equal(failureText('LOCAL_AGENT_SIGNIN', '总助理', 'Antigravity'), 'The local agent needs a sign-in before it can run.')
  assert.equal(failureText('CONTEXT_WINDOW_EXCEEDED', '总助理', 'DeepSeek'), 'This conversation no longer fits in the context window. Start a new part to continue.')
  assert.equal(failureText('RATE_LIMIT', '总助理', 'OpenAI', 429), 'Too many requests (429). Wait a moment, then try again.')
  setLang('system')
})
