// Scripted Anthropic-Messages-compatible mock that drives the Bot team flows
// (Main Bot setup, create_bot, message_bot round trips, group chat relay, questions)
// without a real model. Usage: node dev/mock-llm.mjs, then point DEEPSEEK_BASE_URL at it.
//
// Group turns read only the "This round so far" section of the prompt, so counting goes
// wrong if the round and older messages are not kept apart. Usage is estimated from the
// request size (about 3 characters per token, 90% cached), so context tables and the
// switch lines see real growth. The log records hashes of the system prompt and tools, to
// confirm that group Sessions share the private chat's prefix, and the Session each
// request names (`session`, from the adapter's session header), since some routes
// require one.
//
// Environment: MOCK_PORT, MOCK_LOG, MOCK_DELAY_MS, MOCK_JITTER_MS (random extra latency),
// MOCK_LOG_CHARS (prompt length kept per log entry), MOCK_SUMMARY_DELAY_MS (handoff notes
// and backend compaction only), MOCK_NATIVE_SEARCH=off (ignore web_search_* tools and
// answer like an endpoint without search), MOCK_REJECT_IMAGES=1 (reject requests with images),
// MOCK_SAME_IDS=1 (number the calls of every step from call_0 again, as some models do).
//
// Commands to a Bot:
//   建群 名: A, B · 群发[回报] 名: 消息 · 改群 名 公告|管理员|模式|加|踢: 值 · 删群 名
//   看群 名 (read_group_chat) · 转告 名: 消息, also over several lines (message_bot) · 搜索：查询1 | 查询2 (web_search)
//   进目录 路径 (working_directory with cd)
//   代码模式烟测 (run_code prints CODE_MODE_OK through bash, if offered)
//   脚本看图 (run_code shows a small image)
// Tools that Code Mode keeps for scripts are called through run_code in every scenario.
//   插话 名: 消息 (message_bot when "now") · 排队 名: 消息 (message_bot when "queue") · 叫停 名: 原因 (stop_bot)
//   In a message from a Bot: 转告 名: 消息 (hands it on with message_bot) · 慢慢做 N (answers after N seconds)
//   长文 N / long N (N×1000 characters) · 长任务 N [K] (N steps of K×1000, default 4)
//   查记录 词 [词…] · 查锚点 part N #序号 · 查第 N 段 (read_own_chat)
//   上下文里有 词 (searches the context except the last message) · 撑爆 (fake overflow, 400)
//   报错 (fake rejected key, 401; also as the text of 转告, so the receiving Bot fails)
//   卡片 K (K×1000 characters, then a question card) · 笔记模式 截断一次|缺节一次|总截断|总缺节|失败|正常
//   记住[@话题] 事实 · 团队记住 事实 (remember) · 忘掉 事实 (forget) · 回忆 [词] (recall)
//   视图选项 (options card, waits) · 视图表单 (form card, waits) · 视图展示 (display-only
//   stack) · 大视图 (display-only, just under the byte limit)
//   干活 (one shell command, so the turn counts as work) · 约定 N: 事 (come_back in N minutes)
//   负责: 事 (what it takes care of by itself: two results, then nothing left to do)
//   Time of its own: does one shell step and tells; [PASS] when the chat says 没活干. A return: says it is done.
//   查能力 [词] (names the mcp__ tools and catalog skills that contain 词; also in a group)
//   A message with a file (a long Bot message as a file, a file the user sent): the Bot
//   reads the saved path, then says how many lines it read and how the file ends.
// Memory panel: a summary restating the entries; asks 记住|remember X, 团队记住 X,
//   删掉|remove N, 改|edit N: X change entries, anything else gets the entry count.
// Commands in a group:
//   把X拉进群 · 把X踢出群 · 群名改成X · 讨论 (admin @all) · 私聊聊了啥 (repeats the briefing)
//   记住[@话题] 事实 (the admin saves to the group memory) · 自己记住 / 团队记住 事实 (own / team)
//   忘掉 事实 (the admin) · 回忆 [词] (every member)
//   查私聊 关键词 (read_own_chat) · 长文 N · 上下文里有 词 · 撑爆 · 报错 [名] (that member's call, or every member's, fails with 401)
//   提权 (members other than the admin run a shell command that asks for full access)
//   写成文字 (members write their tool call as text instead of making it; also in a Bot's own chat)
//   派活 N (the admin hands the first other member N seconds of work; the admin answers its result)
//   分步 N (like 派活, but the member says a line at each of its three steps, N seconds apart)
// A handoff turn answers "第 N 段接着做完了". Handoff notes and backend compaction each
// return a full eight-section note marked "handoff 提示词" or "backend 提示词" (a Bot's
// Session should only see the former; retries add "重试", merges add "合并了上一份笔记").
// A Bot's checkpoint is a short summary marked "checkpoint 提示词". The context steward
// answers "compact" while the latest user message contains 阶段未完, else "switch"; after
// a long quiet it answers "same" to a message with 接着, "unclear" to 早, else "new".
// Secret cards: 要密钥 [NAME] calls request_secret (default DEMO_TOKEN); once a key is
// saved or allowed the Bot echoes it in its shell and quotes what the output showed it.
// MOCK_WATCH=<value> adds "watchHit" to each log entry: whether that value is anywhere
// in the model input. MOCK_LOG_TOOLS=1 records each request's tool names as toolNames;
// MOCK_LOG_TOOLS=schemas records their whole definitions too, as toolSchemas.
// Non-streaming requests with web_search_* tools are treated as native search, and
// POST /api/web_search is an Ollama-shaped search API for the searchApis config.
import { createServer } from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const PORT = Number(process.env.MOCK_PORT ?? 8765)
const LOG = process.env.MOCK_LOG ?? fileURLToPath(new URL('../../.dsh-test/mock.jsonl', import.meta.url))
mkdirSync(dirname(LOG), { recursive: true })
const DELAY = Number(process.env.MOCK_DELAY_MS ?? 600)
// Random extra latency per call, to shake out ordering assumptions.
const JITTER = Number(process.env.MOCK_JITTER_MS ?? 0)
// Latency of summary (handoff or compaction) calls, to leave time to send input meanwhile.
const SUMMARY_DELAY = Number(process.env.MOCK_SUMMARY_DELAY_MS ?? DELAY)
// How much of each call's last message the log keeps; raise it to read whole prompts.
const LOG_CHARS = Number(process.env.MOCK_LOG_CHARS ?? 160)
const WATCH = process.env.MOCK_WATCH ?? ''
const REJECT_IMAGES = process.env.MOCK_REJECT_IMAGES === '1'
const SAME_IDS = process.env.MOCK_SAME_IDS === '1'
// MOCK_LOG_TOOLS=1 records the request's tool names, to compare two Sessions' tool views.
const LOG_TOOLS = ['1', 'schemas'].includes(process.env.MOCK_LOG_TOOLS)
const LOG_TOOL_SCHEMAS = process.env.MOCK_LOG_TOOLS === 'schemas'
const BOOT_ID = Date.now().toString(36)
let seq = 0

const textOf = content => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(block => (block.type === 'text' ? block.text : '')).join('\n') : ''
function commandText(content) {
  const value = textOf(content).trim()
  // Each non-waking group notice has a header and one body line. It can precede the next command.
  return value.replace(/^(?:\[Group chat "[^\n]*" · body @Name woke nobody · no reply needed\]\r?\n[^\n]*(?:\n\s*|$))+/, '') || value
}
const systemText = system => typeof system === 'string' ? system
  : Array.isArray(system) ? system.map(block => block.text ?? '').join('\n') : ''

// A report after `done` of its steps, for show_view.
const livePage = (state, percent) => ({
  type: 'html', summary: state, height: 96,
  html: `<style>.t{height:8px;border-radius:4px;background:var(--bt-hover)}.t i{display:block;height:8px;border-radius:4px;background:var(--bt-accent)}</style><p style="margin:0 0 8px">${state}</p><div class="t"><i style="width:${percent}%"></i></div>`,
})

const REPORT_STEPS = [['Collect runs', '1,200 runs read'], ['Compute percentiles', 'p50 2s, p90 5s, p99 9s'], ['Draw charts', '3 charts drawn'], ['Write the report', 'Took 2s']]
const reportView = (done) => {
  const finished = done === REPORT_STEPS.length
  return {
    title: 'Weekly test report', await_reply: false,
    view: {
      type: 'stack',
      children: [
        { type: 'text', text: 'Weekly test report' },
        { type: 'progress', label: `Step ${Math.min(done + 1, REPORT_STEPS.length)} of ${REPORT_STEPS.length}`, percent: Math.round((done / REPORT_STEPS.length) * 100), ...(finished ? { tone: 'good' } : {}) },
        { type: 'steps', items: REPORT_STEPS.map(([label, detail], index) => (index < done ? { label, detail, status: 'done' } : { label, status: index === done ? 'active' : 'pending' })) },
        ...(finished
          ? [
              { type: 'row', children: [
                { type: 'metric', label: 'Runs', value: '1,200' },
                { type: 'metric', label: 'Passed', value: '98.5%', tone: 'good' },
                { type: 'metric', label: 'p50', value: '2 s', tone: 'warn' },
                { type: 'metric', label: 'Failed', value: 18 },
              ] },
              { type: 'callout', tone: 'good', text: 'The suite is healthy. Most failures come from two slow tests that hit their time limit; the other tests passed on the first try.' },
            ]
          : []),
      ],
    },
  }
}
const text = value => ({ type: 'text', text: value })
// ask_user takes options as { label } objects; the scenarios below list plain labels.
const tool = (name, input) => ({
  type: 'tool_use',
  name,
  input: name === 'ask_user' && Array.isArray(input.options)
    ? { ...input, options: input.options.map(option => (typeof option === 'string' ? { label: option } : option)) }
    : input,
})
const think = value => ({ type: 'thinking', thinking: value })
const ESCALATION = '提权测试：用户在群里要求'
const HANDED_WORK = '群里派的活'
const STEPPED_WORK = '群里分步的活'
// What a Bot does in its own time, one look after the other. After the last it finds nothing.
const OWN_LOOKS = ['核对发布说明里的链接', '对照合并记录找漏写的改动']
const OWN_WORK = {
  1: '发布说明里有一个链接指向旧域名，点开是 404。已经换成新地址，9 个链接现在都能打开。改动在 `CHANGELOG.md`。',
  2: '昨天合并的 3 个改动有一个没写进发布说明：导出支持 Excel。已经补在“新功能”里，措辞和前几条一致。',
}
const STEP_LINES = ['目录看完了，一共 12 个文件，开始整理。', '整理好一半了，剩下的是索引。']
const WRITTEN_CALL = '我先看一下目录。\n<tool_call>\n<function=pwsh>\n<parameter=command>\nGet-ChildItem\n</parameter>\n</function>\n</tool_call>'
// Deterministic filler that grows a conversation by about `chars` characters.
const filler = (chars, tag) => Array.from({ length: Math.ceil(chars / 20) }, (_, index) => `${tag}第${index + 1}段：这是一段用来撑长上下文的测试文字。`).join('').slice(0, chars)
const isResults = message => Array.isArray(message?.content) && message.content.some(block => block.type === 'tool_result')
// 'handoff' or 'backend' for a summary request, by its final prompt. The adapter merges
// that prompt into the user message before it, so it is the last text block, not the
// whole message.
const SUMMARY_PROMPTS = [['handoff', 'You are now writing a handoff note'], ['checkpoint', 'You are now writing a checkpoint'], ['backend', 'You are now acting as a compaction engine']]
const summaryKind = value => SUMMARY_PROMPTS.find(([, prompt]) => value.trimStart().startsWith(prompt))?.[0]
const textBlocks = content => (typeof content === 'string' ? [content]
  : Array.isArray(content) ? content.filter(block => block.type === 'text').map(block => block.text) : [])
function isSummary(body) {
  const last = textBlocks(body.messages?.at(-1)?.content).at(-1)
  return last === undefined ? undefined : summaryKind(last)
}

// The Settings input (src/host/settings-intent.js): the request is JSON with the settings
// the window can show. A few phrases pick from it the way a model would:
//   深色/浅色 · 字号大/小 or N号字 · 思考过程 · 安静 · 紧凑 · 用电脑 · 微信 · 全员换模型
function planSettings(content) {
  const { settings, models, request } = JSON.parse(content)
  const byId = new Map(settings.map(spec => [spec.id, spec]))
  const items = []
  const add = (id, value) => { if (byId.has(id)) items.push(value === undefined ? { id } : { id, value }) }
  // "Show thinking, but do not let Bots use the computer": each clause says its own no.
  const off = pattern => request.split(/[，,。；;、\n]/).some(part => pattern.test(part) && /关|不要|别|隐藏/.test(part))
  if (/深色|护眼|夜|晚上|dark/i.test(request)) add('color-mode', 'dark')
  if (/浅色|light/i.test(request)) add('color-mode', 'light')
  const size = /(\d+)\s*(?:号|px)/.exec(request)
  if (size) add('font-size', Number(size[1]))
  else if (/字.*大|大.*字|护眼/.test(request)) add('font-size', (byId.get('font-size')?.value ?? 14) + 2)
  else if (/字.*小|小.*字/.test(request)) add('font-size', (byId.get('font-size')?.value ?? 14) - 1)
  if (/行距|护眼|看着累/.test(request)) add('line-height', 1.8)
  if (/思考/.test(request)) add('show-thinking', !off(/思考/))
  if (/安静|别动/.test(request)) { add('bot-animation', 'quiet'); add('interface-motion', 'reduced') }
  if (/紧凑/.test(request)) add('density', 'compact')
  if (/主题/.test(request)) add('theme-picker')
  if (/用电脑|操作电脑/.test(request)) add('computer-enabled', !off(/用电脑|操作电脑/))
  if (/微信|飞书|IM/i.test(request)) add('im')
  if (/(?:全员|所有|全部).*模型/.test(request)) for (const spec of settings) if (/^bot:.+:model$/.test(spec.id)) add(spec.id, models.find(model => model.ref !== spec.value)?.ref)
  return JSON.stringify({ items, note: /天气/.test(request) ? '这里只能改设置，天气可以直接问 Bot。' : '' })
}

const systemOf = body => systemText(body.system) + '\n' + (body.messages ?? []).filter(m => m.role === 'system').map(m => textOf(m.content)).join('\n')

// With Code Mode on, a request offers few tools; the prompt describes the others as functions
// for a `run_code` script. The scenarios below know nothing of that: a call to such a tool
// leaves here as a one-line script, and on the next request reads as the plain call again.
const SCRIPTED_CALL = /^return await tools\.(\w+)\((.*)\)$/s
// Layered mode lists its long-tail tools by name only, grouped per namespace:
// `- team (3 tools): create_group, delete_group, update_group`. Read complete
// built-in rows; MCP rows are leaf names and a `...` row is only a sample.
function compactIndexNames(prompt, offered) {
  const names = new Set()
  for (const section of prompt.matchAll(/^More tools(?:, listed by name only\.| are now available inside `run_code`\.)[^\n]*$/gm)) {
    const lines = prompt.slice(section.index + section[0].length).split('\n').slice(1)
    for (const line of lines) {
      if (!line.startsWith('- ')) break
      const row = /^- ([\w.]+) \((\d+) tools?\): (.+)$/.exec(line)
      if (row === null) break
      const [, ns, count, list] = row
      if (ns === 'mcp' || ns.startsWith('mcp.') || list.endsWith(', ...')) continue
      const entries = list.split(', ')
      if (entries.length !== Number(count)) continue
      for (const name of entries) if (/^\w+$/.test(name) && !offered.has(name)) names.add(name)
    }
  }
  return names
}

function decide(body) {
  const offered = new Set((body.tools ?? []).map(entry => entry.name))
  if (!offered.has('run_code')) return decideCalls(body)
  const prompt = [systemOf(body), ...body.tools.map(entry => entry.description ?? '')].join('\n')
  const scripted = new Set([...prompt.matchAll(/^ {2}(\w+)\(input\??: /gm)].map(match => match[1]).filter(name => !offered.has(name)))
  for (const name of compactIndexNames(prompt, offered)) scripted.add(name)
  // Native DSH PTC lists input shapes by property, not method signatures.
  if (offered.size === 1 && /^  worker_report: \{/m.test(prompt)) {
    for (const match of prompt.matchAll(/^  (worker_\w+|write|bash|pwsh): \{/gm)) scripted.add(match[1])
  }
  const unwrapped = new Set()
  const plain = block => {
    const call = block.type === 'tool_use' && block.name === 'run_code' ? SCRIPTED_CALL.exec(block.input?.code ?? '') : null
    if (call !== null) {
      unwrapped.add(block.id)
      return { ...block, name: call[1], input: JSON.parse(call[2]) }
    }
    if (block.type !== 'tool_result' || !unwrapped.has(block.tool_use_id)) return block
    return { ...block, content: textOf(block.content).replace(/\n*\[Script completed · [^\n]*\]\s*$/, '') }
  }
  const messages = (body.messages ?? []).map(message => (Array.isArray(message.content) ? { ...message, content: message.content.map(plain) } : message))
  const out = decideCalls({ ...body, messages, tools: [...body.tools, ...[...scripted].map(name => ({ name }))] })
  // In place: the list can carry a delay or a stop reason of its own.
  if (Array.isArray(out)) {
    out.forEach((block, index) => {
      if (block.type === 'tool_use' && scripted.has(block.name)) out[index] = tool('run_code', { code: `return await tools.${block.name}(${JSON.stringify(block.input)})`, description: block.name })
    })
  }
  return out
}

function decideCalls(body) {
  const system = systemOf(body)
  if (system.startsWith('You are the Settings page of DS Bot')) return [text(planSettings(textOf(body.messages?.at(-1)?.content)))]
  const tools = new Set((body.tools ?? []).map(entry => entry.name))
  // Code Mode does not list update_bot, but a script can call it.
  const takeCareOf = duty => (tools.has('update_bot') ? tool('update_bot', { duty }) : tool('run_code', { code: `return await tools.update_bot(${JSON.stringify({ duty })})`, description: 'update_bot' }))
  // Clock snapshots and conversation-layer memory snapshots/updates are context, not a new scripted user command.
  const messages = (body.messages ?? []).filter(m => m.role !== 'system').map(message => {
    if (message.role !== 'user') return message
    const isContext = value => value.startsWith('Current time: ')
      || value.startsWith('Time sampled while preparing turn ')
      || value.startsWith('## Group memory, shared by the members of this group chat')
      || value.startsWith('## Your memory (MEMORY.md)')
      || value.startsWith('## Memory update')
      || value.startsWith('## Possibly relevant memory')
    const content = typeof message.content === 'string' ? (isContext(message.content) ? '' : message.content)
      : message.content.filter(block => block.type !== 'text' || !isContext(block.text))
    return { ...message, content }
  }).filter(message => message.role !== 'user' || message.content.length > 0)
  const last = messages.at(-1)
  const blocks = Array.isArray(last?.content) ? last.content : []
  const userText = commandText(last?.content)
  // Exercise the real Router and Worker scopes, including the negative tool boundary.
  if (tools.has('worker_send') && userText.includes('A Worker needs your decision.') && userText.includes('Which quarter should I use?')) {
    const id = userText.match(/"worker_id":"(ws_[\w-]+)"/)?.[1]
    const revision = Number(userText.match(/"revision":(\d+)/)?.[1])
    return [tool('worker_send', { worker_id: id, expected_revision: revision, message: 'worker-fixture approved-quarter Q3' })]
  }
  if (tools.has('worker_batch') && userText.includes('Synthesize one concise answer for the user from these Worker receipts.')) {
    const count = userText.match(/"worker_id":"ws_/g)?.length ?? 0
    return [text(`Combined ${count} Worker receipts.`)]
  }
  if (tools.has('worker_batch') && /^worker-demo batch$/m.test(userText)) {
    return [tool('worker_batch', { tasks: [
      { title: 'Check API', goal: 'worker-fixture fast', answer_only: true, profile: 'research' },
      { title: 'Check CLI', goal: 'show-mode', profile: 'coding' },
    ] })]
  }
  if (tools.has('worker_start') && userText.includes('worker-demo group')) {
    const question = userText.includes('worker-demo group question')
    return [tool('worker_start', { title: 'Group check', goal: question ? 'worker-fixture question' : 'worker-fixture fast', answer_only: true })]
  }
  if (tools.has('worker_start') && /^worker-demo receipts$/m.test(userText)) {
    const transcript = messages.map(m => textOf(m.content)).join('\n')
    const count = transcript.match(/Saved the selected IDs\./g)?.length ?? 0
    return [text(`Worker receipts: ${count}.`)]
  }
  const workerDemo = /^worker-demo (fast|slow|question|decision|error|approve|cli)\s*$/m.exec(userText)
  if (workerDemo && tools.has('worker_start')) {
    if (['worker_report', 'worker_ask_router', 'bash', 'pwsh', 'write', 'run_code'].some(name => tools.has(name))) return [text('Router scope leaked')]
    const kind = workerDemo[1]
    if (kind === 'fast') {
      const file = `ids-${randomUUID().slice(0, 8)}.txt`
      return [tool('worker_start', {
        title: 'Check fast', goal: `worker-fixture write ${file}`,
      })]
    }
    return [tool('worker_start', {
      title: `Check ${kind}`, goal: kind === 'cli' ? 'show-mode' : `worker-fixture ${kind}`,
      answer_only: kind === 'question' || kind === 'slow',
    })]
  }
  const outputFile = /^worker-fixture write (ids-[a-f0-9]{8}\.txt)$/m.exec(userText)?.[1]
  if (outputFile && tools.has('worker_report') && tools.has('write')) {
    return [tool('write', { file_path: outputFile, content: '7\n9\n42\n' })]
  }
  if (tools.has('worker_ask_router') && /^worker-fixture decision$/m.test(userText)) {
    return [tool('worker_ask_router', { question: 'Which quarter should I use?' })]
  }
  if (tools.has('worker_report') && /^worker-fixture approved-quarter Q3$/m.test(userText)) {
    return [tool('write', { file_path: `report-${randomUUID().slice(0, 8)}.md`, content: 'Q3\nRevenue grew 18%.\n' })]
  }
  const workerFixture = /^worker-fixture (fast|slow|question|error|approve)\s*$/m.exec(userText)?.[1]
  if (tools.has('worker_report') && workerFixture) {
    if (tools.has('worker_start')) return [text('Worker scope leaked')]
    if (workerFixture === 'error') return 'auth'
    if (workerFixture === 'approve' && (tools.has('bash') || tools.has('pwsh'))) {
      return [tool(tools.has('bash') ? 'bash' : 'pwsh', { command: 'echo worker', description: 'Worker check', justification: 'Worker check', sandbox_permissions: 'danger-full-access' })]
    }
    const question = workerFixture === 'question'
    return Object.assign([tool('worker_report', {
      status: question ? 'needs_input' : 'completed', summary: question ? 'Which file?' : '3 distinct IDs.',
      ...(question ? {} : { verification: 'Compared the input rows.' }),
    })], { delay: workerFixture === 'slow' ? 15000 : 100 })
  }
  if (last?.role === 'user' && userText === '脚本看图') {
    return [tool('run_code', { code: "image('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=')" })]
  }
  if (last?.role === 'user' && userText === '代码模式烟测') {
    return tools.has('run_code')
      ? [tool('run_code', { code: 'console.log((await tools.bash({command: "printf CODE_MODE_OK", description: "Code-mode smoke"})).stdout.text)', description: 'Code-mode smoke' })]
      : [text('Code-mode is off.')]
  }
  if (last?.role === 'user' && userText === '后台脚本烟测') {
    return tools.has('run_code')
      ? [tool('run_code', {
        code: [
          '// @script: {"startInBackground": true}',
          'await new Promise(r => setTimeout(r, 1200))',
          'const r = await tools.bot_recall({ query: "smoke-bg" })',
          'text("BG_SCRIPT_OK:" + (typeof r === "string" && r.includes("Nothing in your memory") ? "recall" : "bad:" + String(r).slice(0, 40)))',
        ].join('\n'),
        description: 'Background code-mode smoke',
      })]
      : [text('Code-mode is off.')]
  }
  // A side-chat question (side.js). The first line is the marker; the reply is
  // fixed and calls nothing. Its count of earlier answers proves follow-ups
  // carry the chat's finished pairs.
  if (last?.role === 'user' && textBlocks(last.content).some(value => value.startsWith('ds-bot/side\n') || value === 'ds-bot/side')) {
    const pairs = messages.filter(message => message.role === 'assistant'
      && textBlocks(message.content).some(value => value.startsWith('Side note:'))).length
    return [text(`Side note: ${pairs} earlier pair(s) seen.`)]
  }
  const me = /You are (.+?), a Bot on the user's team/.exec(system)?.[1] ?? 'Bot'
  const isMain = system.includes('You are the Main Bot')
  const isRelay = system.includes('# Group chat relay')

  // Summary requests: the Bot's handoff prompt, or the backend's own one when the
  // plugin did not rewrite it. The note names which, and quotes the latest user lines.
  // "笔记模式 <mode>" in the conversation makes later handoff notes misbehave:
  // 截断一次 / 缺节一次 fail the first attempt only, 总截断 / 总缺节 every attempt,
  // 失败 makes the call an error, 正常 goes back to good notes.
  // The context steward: "compact" while the latest user message says 阶段未完,
  // otherwise "switch".
  if (system.includes('You are the context steward')) {
    const latestUser = textOf(last?.content).split('\n').filter(line => line.startsWith('User: ')).at(-1) ?? ''
    const action = latestUser.includes('阶段未完') ? 'compact' : 'switch'
    return [text(JSON.stringify({ action, reason: `mock: ${action}` }))]
  }
  // Back after a long quiet: 接着 goes on with the old work, a bare 早 says nothing yet,
  // anything else is new.
  if (system.includes('It has been quiet for a long while')) {
    const came = textOf(last?.content).split('The message that has just come in:\n').at(-1)
    const action = came.includes('接着') ? 'same' : came.trim() === '早' ? 'unclear' : 'new'
    return [text(JSON.stringify({ action, reason: `mock: ${action}` }))]
  }

  // The memory panel: a prose summary of the entries it lists, and "ask or update".
  if (system.includes('You write the memory summary')) return [text(memorySummary(textOf(last?.content)))]
  if (/You keep the memory of one (Bot|group chat)/.test(system)) return [text(JSON.stringify(memoryAsk(textOf(last?.content))))]
  if (/You keep the long-term memory of one (Bot|group chat)/.test(system)) return [text(JSON.stringify(memoryReview(textOf(last?.content))))]

  const kind = isSummary(body)
  if (kind === 'checkpoint') {
    const said = messages.filter(m => m.role === 'user').flatMap(m => textBlocks(m.content))
      .filter(value => !summaryKind(value)).map(value => value.split('\n')[0].slice(0, 60))
      .filter(line => line && !line.startsWith('<') && !/^(This is an automatically generated checkpoint|Current runtime context|Time sampled)/.test(line))
    const merged = messages.some(m => m.role === 'user' && textBlocks(m.content).some(value => value.includes('[Checkpoint '))) ? '（合并了上一个检查点）' : ''
    return [text([`- ${me}（checkpoint 提示词）${merged}`, ...said.slice(-3).map(line => `- User: ${line}`)].join('\n'))]
  }
  if (kind) {
    const userTexts = messages.filter(m => m.role === 'user').flatMap(m => textBlocks(m.content))
    const said = userTexts
      .filter(value => !summaryKind(value)).map(value => value.split('\n')[0].slice(0, 60))
      .filter(line => line && !line.startsWith('<') && !/^(This is an automatically generated checkpoint|Current runtime context|Time sampled)/.test(line))
    const prompt = textBlocks(last?.content).at(-1) ?? ''
    const mode = kind === 'handoff' ? userTexts.map(value => /^笔记模式\s*(\S+)/.exec(value)?.[1]).filter(Boolean).at(-1) : undefined
    const retried = /was cut off at the output limit|lacked these headings/.test(prompt)
    const carried = userTexts.some(value => value.startsWith('[Handoff · part')) ? '（合并了上一份笔记）' : ''
    const sections = [
      ['Goals', `- ${me}（${kind} 提示词${retried ? '，重试' : ''}）${carried}`],
      ['Constraints and preferences', '- (none)'],
      ['Progress', '- Done: (none)\n- In progress: (none)\n- Blocked: (none)'],
      ['Decisions', '- (none)'],
      ['Facts to keep', said.slice(-3).map(line => `- User: ${line}`).join('\n') || '- (none)'],
      ['Open threads', '- (none)'],
      ['Next step', '- (none)'],
      ['Where to look', '- (none)'],
    ]
    const note = list => list.map(([name, body]) => `## ${name}\n${body}`).join('\n\n')
    if (mode === '失败') return 'fail'
    if (mode === '总截断' || (mode === '截断一次' && !retried)) return Object.assign([text(note(sections.slice(0, 3)))], { stop: 'max_tokens' })
    if (mode === '总缺节' || (mode === '缺节一次' && !retried)) return [text(note(sections.filter(([name]) => name !== 'Next step' && name !== 'Decisions')))]
    return [text(note(sections))]
  }

  // A stopped call's result can share a message with the next group turn, which wins; a card
  // that ended the turn shares it with the next message, so an order there wins too.
  const fresh = textBlocks(last?.content).some(value => /^(?:\[Group chat|调用\s)/.test(value.trimStart()))
  const result = fresh ? undefined : blocks.find(block => block.type === 'tool_result')
  if (result) {
    const resultText = typeof result.content === 'string' ? result.content : textOf(result.content)
    const call = [...messages].reverse().find(m => m.role === 'assistant' && Array.isArray(m.content) && m.content.some(b => b.type === 'tool_use'))
    const used = call?.content.find(b => b.type === 'tool_use' && b.id === result.tool_use_id) ?? call?.content.find(b => b.type === 'tool_use')
    if (used?.name === 'worker_start' || used?.name === 'worker_batch') return [text(result.is_error ? `Dispatch failed: ${resultText}` : 'Worker accepted.')]
    if (used?.name === 'worker_ask_router' || used?.name === 'worker_send') return [text(result.is_error ? `Decision failed: ${resultText}` : 'Decision recorded.')]
    if (used?.name === 'write' && tools.has('worker_report') && /^report-[a-f0-9]{8}\.md$/.test(used.input.file_path)) {
      return [tool('worker_report', { status: 'completed', summary: 'Q3 revenue grew 18%.', artifacts: used.input.file_path, verification: 'Reviewed the Q3 figures.' })]
    }
    if (used?.name === 'write' && tools.has('worker_report') && /^ids-[a-f0-9]{8}\.txt$/.test(used.input.file_path)) {
      return [tool('worker_report', { status: 'completed', summary: 'Saved the selected IDs.', artifacts: used.input.file_path })]
    }
    if (used?.name === 'worker_report') return [text(result.is_error ? `Report failed: ${resultText}` : 'Worker finished.')]
    if (used?.name === 'run_code') return [text(`Code-mode ${result.is_error ? 'failed' : 'ok'}: ${resultText}`)]
    if (['tool_search', 'mcp_search'].includes(used?.name)) return [text(capabilityReport(me, tools, messages, used.input.query, resultText))]
    // "长任务 N [K]": N steps in one turn, each adding about K thousand characters (default 4).
    const openerAt = messages.findLastIndex(m => m.role === 'user' && !isResults(m) && /^长任务\s*\d+/.test(commandText(m.content)))
    if (openerAt !== -1 && used?.name === 'list_bots') {
      const task = /^长任务\s*(\d+)(?:\s+(\d+))?/.exec(commandText(messages[openerAt].content))
      const steps = Number(task[1])
      const size = Number(task[2] ?? 4)
      const done = messages.slice(openerAt + 1).filter(isResults).length
      if (done < steps) return [text(filler(size * 1000, `步骤${done + 1}`)), tool('list_bots', {})]
      return [text(`长任务做完了，一共 ${done} 步。`)]
    }
    // "慢活 N": runs list_bots, then waits N seconds before replying.
    const slowAsked = messages.map(m => (m.role === 'user' ? commandText(m.content) : '')).filter(Boolean).at(-1) ?? ''
    const slowJob = /^慢活\s+(\d+)/.exec(slowAsked)
    if (slowJob && used?.name === 'list_bots') {
      return Object.assign([text(`慢活已完成，耗时 ${slowJob[1]} 秒。`)], { delay: Number(slowJob[1]) * 1000 })
    }
    // "看网页结构 [N]": answer with the first N lines (default 40) of what read_browser
    // returned, fenced so the chat shows the Markdown as text.
    const asked = messages.map(m => (m.role === 'user' ? commandText(m.content) : '')).filter(Boolean).at(-1) ?? ''
    const structure = /^看网页结构(?:\s+(\d+))?/.exec(asked)
    if (structure && used?.name === 'read_browser') {
      return [text(`读到的结果（前 ${Number(structure[1] ?? 40)} 行）：\n\n~~~~text\n${resultText.split('\n').slice(0, Number(structure[1] ?? 40)).join('\n')}\n~~~~`)]
    }
    // Secret cards: a key already there is echoed at once; a card ends the turn.
    // The note after the card can ride in the same message as the card's tool result.
    if (used?.name === 'request_secret') {
      if (/already saved/.test(resultText)) return [echoSecret(used.input.name, tools)]
      const note = textBlocks(last.content).find(value => value.trim().startsWith('[Secret card]'))
      return note ? secretNote(note.trim(), tools) : [text('')]
    }
    if ((used?.name === 'bash' || used?.name === 'pwsh') && /DSH_SECRET_/.test(used.input?.command ?? '')) {
      return [text(`终端输出里我看到的是：${resultText.replace(/\s+/g, ' ').trim().slice(0, 200)}`)]
    }
    if (used?.input?.command === 'echo worked') return [text('这周的发布说明整理好了，一共 12 条，按功能、修复、体验分了三组。')]
    const own = /^echo own-time (\d)$/.exec(used?.input?.command ?? '')
    if (own) return OWN_WORK[own[1]] ? [text(OWN_WORK[own[1]])] : [tool('come_back', { in_minutes: 180, for: '看昨晚的构建有没有带来新的改动' })]
    if (used?.input?.justification === ESCALATION) return [text(result.is_error ? `没跑成：${resultText.slice(0, 80)}` : '命令跑完了，文件已经写好。')]
    const job = new RegExp(`^${HANDED_WORK}-(\\d+)-`).exec(used?.input?.pattern ?? '')
    if (job) return Object.assign([text(`干完了，用了 ${job[1]} 秒。`)], { delay: Number(job[1]) * 1000 })
    const stepped = new RegExp(`^${STEPPED_WORK}-(\\d+)-(\\d+)-`).exec(used?.input?.pattern ?? '')
    if (stepped) {
      const [at, wait] = [Number(stepped[1]), Number(stepped[2]) * 1000]
      if (at > STEP_LINES.length) return Object.assign([text('分步干完了：目录、正文、索引都整理好了。')], { delay: wait })
      return Object.assign([text(STEP_LINES[at - 1]), tool(used.name, { pattern: `${STEPPED_WORK}-${at + 1}-${stepped[2]}-*` })], { delay: wait })
    }
    switch (used?.name) {
      case 'group_relay': return [text('')]
      case 'create_bot': {
        const name = used.input.name
        return [text(`${name} 已就位。`), tool('delegate_work', { to: name, goal: `用户刚让我建了你。请用三条要点回我：你打算先做什么、需要用户提供什么、第一周节奏。没有的写“尚未聊过”。`, deliver_to: 'me' })]
      }
      case 'message_bot':
      case 'delegate_work': return [text((used.input.deliver_to ?? used.input.reply_to) === 'user' ? `去 ${used.input.to} 的对话框看它说吧。` : '我已经把需求转过去了，有结果我马上告诉你。')]
      case 'come_back': {
        const opened = commandText([...messages].reverse().find(m => m.role === 'user' && commandText(m.content) !== '')?.content ?? '')
        return [text(opened.startsWith('[Your own time') ? '[PASS]' : resultText.startsWith('You will be back') ? '好，到点我回来看。' : resultText)]
      }
      case 'update_bot': if (used.input.duty) return [text(/from now on/.test(resultText) ? '好，这件事以后归我管，做完一件我就告诉你一件。' : resultText)]
        break
      case 'note_bot': return [text(`已给 ${used.input.to} 留了静默备注。`)]
      case 'cancel_work': return [text('已静默取消该任务。')]
      case 'ask_back': return [text('已向派活方追问，等它答复。')]
      case 'answer_work': return [text('[PASS]')]
      // The user's answer can ride in the same message as the card's tool result.
      case 'ask_user': if (textOf(last.content).trim() === '') return [text('')]
        break
      case 'show_view': {
        // 视图更新 starts at step 0 on whatever revision the view has by then.
        const revision = used.input.view_id === 'weekly-report' ? Number(/revision: (\d+)\)/.exec(resultText)?.[1]) : NaN
        // 视图同号 goes on with a refused update, then the same one corrected.
        if (used.input.view_id === 'live-page' && used.input.base_revision === undefined) return [{ ...tool('show_view', { view_id: 'live-page', base_revision: Number(/revision: (\d+)\)/.exec(resultText)?.[1]), view: { type: 'unknown' } }), id: 'call_0' }]
        if (used.input.view_id === 'live-page' && used.input.view.type === 'unknown') return [{ ...tool('show_view', { view_id: 'live-page', base_revision: used.input.base_revision, view: livePage('Complete', 100) }), id: 'call_0' }]
        const done = (used.input.view?.children?.[2]?.items ?? []).filter(item => item.status === 'done').length
        if (Number.isInteger(revision) && done < REPORT_STEPS.length) return [tool('show_view', { view_id: 'weekly-report', base_revision: revision, ...reportView(done + 1) })]
        return [text(resultText.startsWith('The view is on screen') ? '这些都是示例数据，换成你的数据我再画一次。' : `没画成：${resultText}`)]
      }
      case 'ask_user_question': {
        let picked = ''
        try { picked = JSON.parse(resultText).answers?.[0]?.selected?.[0] ?? '' } catch {}
        return [text(picked ? `好，就从「${picked}」开始。` : '好的。'), text('我先把要点理一下，稍后给你一个方案。')]
      }
      case 'list_bots': return [text(`现在的班底：\n${resultText}`)]
      case 'cua': return [text(`cua 结果：${resultText.slice(0, 400)}`)]
      case 'create_group':
      case 'update_group':
      case 'delete_group':
      case 'post_to_group':
        return [text(/^(Created|Updated|Deleted|Posted|Nothing changed)/.test(resultText) ? `办好了：${resultText}` : `没办成：${resultText}`)]
      case 'read_own_chat': {
        const parts = /has (\d+) parts/.exec(resultText)?.[1]
        const across = parts ? `（共 ${parts} 段）` : ''
        if (used.input.part !== undefined) return [text(`第 ${used.input.part} 段：${resultText.split('\n').slice(0, 3).join(' / ').slice(0, 160)}${across}`)]
        if (!resultText.includes('(oldest first)')) return [text(`私聊里没有：${resultText.split('\n')[0]}${across}`)]
        const hits = resultText.split('\n').filter(line => line.startsWith('['))
        if (used.input.around !== undefined) return [text(`${resultText.split('\n')[0]} 前后 ${hits.length} 条：${hits.map(line => line.slice(0, 40)).join(' | ')}`)]
        const loose = resultText.includes('no message has all of') ? '（没有全部词都命中的，按命中词数排）' : ''
        return [text(`我私聊里聊过 ${hits.length} 条${loose}：${hits.at(-1)?.slice(0, 120) ?? ''}${across}`)]
      }
      case 'read_group_chat': return [text(`群里最近：\n${resultText}`)]
      case 'read': {
        const content = resultText.replace(/<[^>]+>/g, '').replace(/^\s*\d+[\t→|:]/gm, '').trim()
        return [text(result.is_error ? `附件没读成：${resultText.slice(0, 200)}` : `读了附件（${content.length} 字），结尾是「${content.slice(-24)}」。`)]
      }
      case 'bot_remember':
      case 'bot_forget':
        return [text(/^(Saved to|Updated in|Removed from) /.test(resultText) ? (used.name === 'bot_remember' ? '记下了。' : '已经忘掉了。') : `没记成：${resultText}`)]
      case 'bot_recall': return [text(`记忆里有：\n${resultText}`)]
      case 'web_search': return [text(result.is_error ? `搜索失败：${resultText}` : `搜到了：\n${resultText}`)]
      case 'working_directory': return [text(result.is_error ? `没进去：${resultText}` : `现在在 ${resultText}`)]
      case 'read_browser': {
        const title = /^Title: (.+)$/m.exec(resultText)?.[1]
        const body = (resultText.split(/^Text[^\n]*:\n/m)[1] ?? '').split('\n\nLinks and controls')[0].replace(/\s+/g, ' ').trim()
        return [text(title ? `我看了你开的页面「${title}」。开头写的是：${body.slice(0, 120)}` : `没读到页面：${resultText.slice(0, 160)}`)]
      }
      default: return [text('好了。')]
    }
  }

  // "撑爆": the provider rejects the request as past its window.
  if (userText.startsWith('撑爆')) return 'overflow'
  // A file in the message (a long Bot message, a file the user sent): DSH gives its saved
  // path, and the Bot reads it first.
  const saved = /verbatim read-only copy saved at ("(?:[^"\\]|\\.)*")/.exec(userText)
  if (saved) return [tool('read', { file_path: JSON.parse(saved[1]) })]
  // "长任务" keeps stepping when a Bot message splices into its turn (a relayed
  // note); only a fresh opener or "[Stopped by" ends it. A spliced "[Message
  // from X]" is taken into account there; it is answered in a turn of its own.
  const longOpener = messages.findLastIndex(m => m.role === 'user' && !isResults(m) && /^长任务\s*\d+/.test(commandText(m.content)))
  if (longOpener !== -1 && /^\[(?:Message|Reply|Work(?:\s+#W\d+)?(?:\s+completed\s+by|\s+from)) /.test(userText)) {
    const task = /^长任务\s*(\d+)(?:\s+(\d+))?/.exec(commandText(messages[longOpener].content))
    const steps = Number(task[1])
    const size = Number(task[2] ?? 4)
    const done = messages.slice(longOpener + 1).filter(isResults).length
    if (done < steps) {
      const joined = /^\[(?:Message|Work(?:\s+#W\d+)?) from ([^\]·]+?)(?: · [^\]]*)?\]/.exec(userText)?.[1]
      return [text(`${joined ? `（已按 ${joined} 的话调整）\n` : ''}${filler(size * 1000, `步骤${done}`)}`), tool('list_bots', {})]
    }
  }
  // "报错": the provider rejects the key, in the user's chat or in a message from a Bot.
  if (/^报错$/.test(userText) || /^(?:\[(?:Message|Work(?:\s+#W\d+)?) from [^\]]*\]\n报错\n?)+$/.test(userText)) return 'auth'
  const lastCall = [...messages].reverse().find(m => m.role === 'assistant' && Array.isArray(m.content) && m.content.some(b => b.type === 'tool_use'))
  const lastAsk = lastCall?.content.find(b => b.type === 'tool_use' && b.name === 'ask_user')
  const answeredAsk = lastAsk && (lastAsk.input?.options ?? []).map(option => option?.label ?? option).find(label => userText.includes(label))
  if (isRelay && tools.has('group_relay')) return [tool('group_relay', {})]
  if (answeredAsk && !userText.trim().startsWith('[')) {
    if (answeredAsk === '好，交给你') return [takeCareOf('发布说明：每个合并的改动都写进去，链接都能打开')]
    return [text(`好，就从「${answeredAsk}」开始。`), text('我先把要点理一下，稍后给你一个方案。')]
  }
  // A turn the plugin stopped at a context line goes on in the next part. The package
  // is merged with the workspace instructions, so match it before any free-text rule.
  if (userText.startsWith('[Handoff · part')) {
    const number = /^\[Handoff · part (\d+)\]/.exec(userText)[1]
    return [text(/in the group chat "/.test(userText) ? `${me}：第 ${number} 段接着群里的话说完。` : `第 ${number} 段接着做完了。`)]
  }
  if (userText.startsWith('[Bot team setup]')) {
    if (isMain) {
      return [
        text(`嘿，我是 ${me}。从今天起我来管你的 Bot 团队，需要拍板的事找我就行。`),
        text('现在还只有我一个。我先摸清你每天用的工具，再决定先上谁。先让团队帮你做哪块？'),
      ]
    }
    return [text(`Hi, I'm ${me}. Where should I start?`)]
  }
  if (/^\[Group chat "[^"]*" · replies to your post\]/.test(userText)) {
    const replies = userText.split('\n').filter(line => /^[^:\n]{1,40}: /.test(line)).length
    return [text(`群里回完了，一共 ${replies} 条回复。`)]
  }
  if (userText.startsWith('[Group chat') && userText.includes('The user just created this group')) return [text('群建好了，这个群要一起做点什么？')]
  if (/^\[Group chat "[^"]*" · your tool call did not run\]/.test(userText) || userText.startsWith('[Your last reply wrote a tool call as text')) {
    return [text('这次真的调用了，目录看完了。')]
  }
  if (userText.startsWith('[Group chat')) {
    // Reads only this round's transcript block. The opener is the user's last line, or
    // a Bot's post that started the round. Count-off says the next number after the
    // highest one said so far.
    const block = /(?:^|\n)This round so far[^\n]*:\n([\s\S]*?)(?:\n\n|$)/.exec(userText)?.[1] ?? ''
    const lines = block.split('\n').filter(Boolean)
    const userAt = lines.map(line => line.startsWith('User:')).lastIndexOf(true)
    const openAt = userAt === -1 && /starting with the new message/.test(userText) ? 0 : userAt
    const userLine = openAt === -1 ? '' : lines[openAt]
    const said = lines.slice(openAt + 1)
      .map(line => /^[^:\n]{1,40}: \D*?(\d+)/.exec(line)?.[1])
      .filter(Boolean).map(Number)
    const mentioner = /^\[Group chat [^\]]*· (\S+) (?:mentioned you|delegated a task to you)\]/.exec(userText)?.[1]
    const latestMembersLine = [...messages].reverse()
      .filter(m => m.role === 'user')
      .map(m => /^Members: .*/m.exec(textOf(m.content))?.[0])
      .find(Boolean) ?? ''
    const peersMatch = /^Members: the user, ([^\n]+?) and you/.exec(latestMembersLine)?.[1]
    const peers = peersMatch ? peersMatch.split(/,\s*/).map(name => name.replace(/ \(admin\)$/, '').trim()).filter(Boolean) : []
    const peer = peers[0] ?? /^Members: the user, ([^,\n]+?)(?:,| and you)/.exec(latestMembersLine)?.[1]?.replace(/ \(admin\)$/, '')
    const room = /^\[Group chat "([^"]+)"/.exec(userText)?.[1] ?? ''
    const leads = /^Members: .* and you \(admin\)\./.test(latestMembersLine)
    if (userText.includes('route-contract:')) {
      if (leads && userLine.includes('route-contract: start')) return [tool('delegate_work', { to: 'Writer', goal: 'route-contract: check the note from @Coder' })]
      if (me === 'Writer' && block.includes('route-contract: check')) return [text('@Chief @Coder route-contract: the backup is ready')]
      if (leads && block.includes('route-contract: the backup is ready')) return [text('@Writer route-contract: received, no reply needed')]
    }
    let ask
    if ((ask = /把\s*(\S+?)\s*拉进群/.exec(userLine))) return [tool('update_group', { group: room, add_members: [ask[1]] })]
    if ((ask = /把\s*(\S+?)\s*踢出群/.exec(userLine))) return [tool('update_group', { group: room, remove_members: [ask[1]] })]
    if ((ask = /群名改成\s*(\S+)/.exec(userLine))) return [tool('update_group', { group: room, name: ask[1] })]
    if (/报.{0,3}数|count off/i.test(userLine)) return [text(String((said.length ? Math.max(...said) : 0) + 1))]
    if (/^User: 撑爆/.test(userLine)) return 'overflow'
    if ((ask = /^User: 报错(?:\s+(\S+))?/.exec(userLine)) && (!ask[1] || ask[1] === me)) return 'auth'
    // Context-line tests in a group Session: grow it, or check what is still in it.
    if ((ask = /长文\s*(\d+)/.exec(userLine))) return [text(filler(Number(ask[1]) * 1000, `${me}群长文`))]
    if ((ask = /上下文里有\s*(\S+)/.exec(userLine))) {
      const earlier = messages.slice(0, -1).map(m => textOf(m.content)).join('\n')
      return [text(earlier.includes(ask[1]) ? `上下文里有「${ask[1]}」。` : `上下文里没有「${ask[1]}」。`)]
    }
    // Group memory: the admin saves, so a round of members does not save it twice.
    if ((ask = /^User: (团队|自己)?记住(?:@(\S+))?\s*[:：]?\s*(.+)$/.exec(userLine)) && tools.has('bot_remember')) {
      if (!leads) return [text('[PASS]')]
      return [tool('bot_remember', { text: ask[3].trim(), ...(ask[2] ? { topic: ask[2] } : {}), ...(ask[1] ? { scope: ask[1] === '团队' ? 'team' : 'own' } : {}) })]
    }
    if ((ask = /^User: 忘掉\s*[:：]?\s*(.+)$/.exec(userLine)) && tools.has('bot_forget')) return leads ? [tool('bot_forget', { entry: ask[1].trim() })] : [text('[PASS]')]
    if ((ask = /^User: 回忆(?:\s+(.+))?$/.exec(userLine)) && tools.has('bot_recall')) return [tool('bot_recall', ask[1] ? { query: ask[1].trim() } : {})]
    // Group Sessions: the frozen brief is in the Session's first message, the lookup a tool.
    if ((ask = /查能力\s*(\S*)/.exec(userLine))) return [capabilityLookup(tools, ask[1]) ?? text(capabilityReport(me, tools, messages, ask[1]))]
    if ((ask = /查私聊\s*(\S*)/.exec(userLine))) return [tool('read_own_chat', ask[1] ? { query: ask[1] } : {})]
    if (/私聊聊了啥/.test(userLine)) {
      const all = messages.map(m => textOf(m.content)).join('\n')
      const brief = /Your own chat with the user so far[^\n]*\n([\s\S]*?)\nThis brief does not change/.exec(all)?.[1] ?? ''
      return [text(brief ? `简报最后一句：${brief.split('\n').at(-1)}` : '没有简报。')]
    }
    if (/写成文字/.test(userLine) && !leads) return [text(WRITTEN_CALL)]
    const shell = ['pwsh', 'bash'].find(name => tools.has(name))
    if (/提权/.test(userLine) && !leads && shell) {
      return [text('这一步要写工作区外的文件，我申请一次提权。'), tool(shell, { command: 'echo ok', description: '在工作区外写一个测试文件', justification: ESCALATION, sandbox_permissions: 'danger-full-access' })]
    }
    // "派活 N": the admin hands a member N seconds of work via delegate_work: a file lookup,
    // then a model step that takes N seconds. The member posts the result when done, and
    // the admin answers the result.
    const handed = /(?:^|\n)[^\n]*?(?:@(\S+)\s+)?干活\s+(\d+)/m.exec(block) ?? /干活\s+(\d+)/.exec(userText)
    const handedSeconds = handed ? (handed[2] ?? handed[1]) : undefined
    const lookup = ['glob', 'grep', 'read'].find(name => tools.has(name))
    if ((ask = /派活\s*(\d+)/.exec(userLine)) && leads && peer) {
      return tools.has('delegate_work')
        ? [tool('delegate_work', { to: peer, goal: `干活 ${ask[1]}` })]
        : [text(`@${peer} 干活 ${ask[1]}`)]
    }
    if (handedSeconds && mentioner && lookup && (handed[1] === undefined || handed[1] === me || handed[2] === undefined)) {
      return [tool(lookup, { pattern: `${HANDED_WORK}-${handedSeconds}-*` })]
    }
    const steps = /(?:^|\n)[^\n]*?(?:@(\S+)\s+)?分步干活\s+(\d+)/m.exec(block) ?? /分步干活\s+(\d+)/.exec(userText)
    const stepsSeconds = steps ? (steps[2] ?? steps[1]) : undefined
    if ((ask = /分步\s*(\d+)/.exec(userLine)) && leads && peer) {
      return tools.has('delegate_work')
        ? [tool('delegate_work', { to: peer, goal: `分步干活 ${ask[1]}` })]
        : [text(`@${peer} 分步干活 ${ask[1]}`)]
    }
    if (stepsSeconds && mentioner && lookup && (steps[1] === undefined || steps[1] === me || steps[2] === undefined)) {
      return [text('收到，我先看看目录。'), tool(lookup, { pattern: `${STEPPED_WORK}-1-${stepsSeconds}-*` })]
    }
    if (/分步干完了/.test(block) && leads) return [text('收到，辛苦了。')]
    if ((/^\S+: 干完了/.test(userLine) || /干完了，用了/.test(block)) && leads) return [text('收到，辛苦了。')]
    // Ping-pong: whoever is delegated delegates back, to exercise wait-cycle / stagnation guards.
    if (/来回|回你/.test(block)) {
      if (tools.has('delegate_work')) {
        if (mentioner) return [tool('delegate_work', { to: mentioner, goal: '回你' })]
        if (leads && peer) return [tool('delegate_work', { to: peer, goal: '来回' })]
        return [text('[PASS]')]
      }
      return [text(mentioner ? `@${mentioner} 回你` : leads && peer ? `@${peer} 来回` : '[PASS]')]
    }
    if (/讨论/.test(userLine)) {
      if (leads) {
        return tools.has('delegate_work') && peers.length > 0
          ? [text('大家各说一句。'), ...peers.map(name => tool('delegate_work', { to: name, goal: '大家各说一句。' }))]
          : [text('@all 大家各说一句。')]
      }
      return [text('我觉得可以。')]
    }
    if (mentioner) return [text('进度正常，今天能交。')]
    if (/安排/.test(userLine)) {
      if (!leads || !peer) return [text('[PASS]')]
      return tools.has('delegate_work')
        ? [tool('delegate_work', { to: peer, goal: '你先说说进度。' })]
        : [text(`@${peer} 你先说说进度。`)]
    }
    // 调用 <tool> <json> in a group: the same generic trigger as in a Bot's own chat,
    // so a member's turn can drive a real tool (a write, a shell command) in the group.
    if ((ask = /调用\s*(\S+)(?:\s+([\s\S]+))?/.exec(userLine))) {
      if (!tools.has(ask[1])) return [text(`The tool ${ask[1]} is not in my tool list.`)]
      try { return [tool(ask[1], ask[2] ? JSON.parse(ask[2]) : {})] } catch { return [text(`Bad JSON for ${ask[1]}.`)] }
    }
    return [text(`${me}：${leads ? '我是群管理员，需要拍板时找我。' : '我负责自己那一摊，有需要直接点我。'}`)]
  }
  // Secret cards: ask for a key, and use it once the card says it is saved or allowed.
  if (userText.startsWith('[Secret card]')) return secretNote(userText, tools)
  // Multiline: a runtime-context or policy notice can share the user's message.
  const secretAsk = /^要密钥(?:[ \t]+([A-Za-z][\w]*))?/m.exec(userText)
  if (secretAsk && tools.has('request_secret')) {
    return [text('这件事要用一个密钥，我先看看有没有。'), tool('request_secret', { name: secretAsk[1] ?? 'DEMO_TOKEN', purpose: '测试' })]
  }
  const dmShell = ['pwsh', 'bash'].find(name => tools.has(name))
  if (/^要提权$/.test(userText) && dmShell) {
    return [text('这一步要写工作区外的文件，我申请一次提权。'), tool(dmShell, { command: 'echo ok', description: '在工作区外写一个测试文件', justification: '需要写入工作区外的临时测试文件', sandbox_permissions: 'danger-full-access' })]
  }
  if (/^要改文件提权$/.test(userText) && tools.has('write')) {
    return [text('我需要修改工作区外的配置文件。'), tool('write', { file_path: '/tmp/dsb-approval-preview/config.json', content: '{"ok":true}\n', justification: '更新外部测试配置', sandbox_permissions: 'danger-full-access' })]
  }
  // Group management in a Bot's own chat, in a fixed command form the tests use.
  let order
  if ((order = /^建群\s*(\S+?)\s*[:：]\s*(.+)$/.exec(userText))) {
    return [text('我来建这个群。'), tool('create_group', { name: order[1], members: order[2].split(/[,，、\s]+/).filter(Boolean) })]
  }
  if ((order = /^群发(回报)?\s*(\S+?)\s*[:：]\s*([\s\S]+)$/.exec(userText))) {
    return [tool('post_to_group', { group: order[2], message: order[3], ...(order[1] ? { report_back: true } : {}) })]
  }
  if ((order = /^改群\s*(\S+?)\s*(公告|管理员|模式|加|踢)\s*[:：]\s*(.+)$/.exec(userText))) {
    const field = { 公告: { notice: order[3] }, 管理员: { admin: order[3] }, 模式: { mode: order[3] }, 加: { add_members: [order[3]] }, 踢: { remove_members: [order[3]] } }[order[2]]
    return [tool('update_group', { group: order[1], ...field })]
  }
  if ((order = /^删群\s*(\S+)$/.exec(userText))) return [tool('delete_group', { group: order[1] })]
  if ((order = /^转告\s*(\S+?)\s*[:：]\s*([\s\S]+)$/.exec(userText))) return [tool('delegate_work', { to: order[1], goal: order[2], deliver_to: 'me' })]
  if ((order = /^插话\s*(\S+?)\s*[:：]\s*(.+)$/.exec(userText))) return [tool('delegate_work', { to: order[1], goal: order[2], deliver_to: 'me', when: 'now' })]
  if ((order = /^排队\s*(\S+?)\s*[:：]\s*(.+)$/.exec(userText))) return [tool('delegate_work', { to: order[1], goal: order[2], deliver_to: 'me', when: 'queue' })]
  if ((order = /^约定\s*(\d+)\s*[:：]\s*(.+)$/.exec(userText)) && tools.has('come_back')) return [tool('come_back', { in_minutes: Number(order[1]), for: order[2] })]
  if (/^干活/.test(userText) && dmShell) return [tool(dmShell, { command: 'echo worked', description: '整理这周的发布说明' })]
  if ((order = /^负责\s*[:：]\s*([\s\S]+)$/.exec(userText))) return [takeCareOf(order[1].trim())]
  if (/^\[Your own time/.test(userText) && dmShell) {
    if (/has not said what/.test(userText)) return [tool('ask_user', { question: '以后发布说明由我管？', detail: '每次合并后我更新内容、核对链接，有问题直接改好。', options: ['好，交给你', '先不用'], allowCustom: true })]
    const done = messages.filter(m => Array.isArray(m.content) && m.content.some(b => /^echo own-time/.test(b.input?.command ?? ''))).length
    return [tool(dmShell, { command: `echo own-time ${done + 1}`, description: OWN_LOOKS[done] ?? '看发布说明的现状' })]
  }
  if (/^\[You are back/.test(userText)) return [text('构建通过了，安装包已经放在发布目录里。')]
  if ((order = /^留条\s*(\S+?)\s*[:：]\s*([\s\S]+)$/.exec(userText))) return [tool('note_bot', { to: order[1], note: order[2] })]
  if ((order = /^撤单\s*(\S+?)(?:\s*[:：]\s*(.+))?$/.exec(userText))) return [tool('cancel_work', { target: order[1], ...(order[2] ? { reason: order[2] } : {}) })]
  if ((order = /^叫停\s*(\S+?)\s*[:：]\s*(.+)$/.exec(userText))) return [tool('stop_bot', { bot: order[1], reason: order[2] })]
  // 调用 <tool> <json>: emit the named tool call verbatim — the generic way to
  // drive a tool the mock has no dedicated trigger for (e.g. the cua methods).
  if ((order = /^调用\s*(\S+)(?:\s+([\s\S]+))?$/.exec(userText))) {
    if (!tools.has(order[1])) return [text(`The tool ${order[1]} is not in my tool list.`)]
    try { return [tool(order[1], order[2] ? JSON.parse(order[2]) : {})] }
    catch { return [text(`Bad JSON for ${order[1]}.`)] }
  }
  if ((order = /^看群\s*(.+)$/.exec(userText))) return [tool('read_group_chat', { group: order[1].trim() })]
  // Memory: 记住[@话题] 事实 · 团队记住 事实 · 忘掉 事实 · 回忆 [词]
  if ((order = /^(团队)?记住(?:@(\S+))?\s*[:：]?\s*(.+)$/.exec(userText)) && tools.has('bot_remember')) {
    return [tool('bot_remember', { text: order[3].trim(), ...(order[2] ? { topic: order[2] } : {}), ...(order[1] ? { scope: 'team' } : {}) })]
  }
  if ((order = /^忘掉\s*[:：]?\s*(.+)$/.exec(userText)) && tools.has('bot_forget')) return [tool('bot_forget', { entry: order[1].trim() })]
  if ((order = /^回忆(?:\s+(.+))?$/.exec(userText)) && tools.has('bot_recall')) return [tool('bot_recall', order[1] ? { query: order[1].trim() } : {})]
  if ((order = /^搜索\s*[:：]\s*([^\n]+)/.exec(userText)) && tools.has('web_search')) return [tool('web_search', { queries: order[1].trim().split(/\s*[|｜]\s*/) })]
  if ((order = /^进目录\s+(.+)$/.exec(userText)) && tools.has('working_directory')) return [tool('working_directory', { cd: order[1].trim() })]
  if (/^看(?:网页|页面)/.test(userText) && tools.has('read_browser')) return [tool('read_browser', {})]
  if (userText.startsWith('写成文字')) return [text(WRITTEN_CALL)]
  // Context-line tests: grow the context, run a long multi-step turn, search history.
  if ((order = /^(?:长文|long)\s*(\d+)/.exec(userText))) return [text(filler(Number(order[1]) * 1000, '长文'))]
  if ((order = /^慢活\s+(\d+)/.exec(userText)) && tools.has('list_bots')) return Object.assign([tool('list_bots', {})], { delay: 100 })
  if ((order = /^长任务\s*(\d+)(?:\s+(\d+))?/.exec(userText))) return [text(filler(Number(order[2] ?? 4) * 1000, '步骤0')), tool('list_bots', {})]
  if ((order = /^查记录\s*([^\n]+)/.exec(userText))) return [tool('read_own_chat', { query: order[1].trim() })]
  if ((order = /^查锚点\s*([^\n]+)/.exec(userText))) return [tool('read_own_chat', { around: order[1].trim() })]
  if ((order = /^查第\s*(\d+)\s*段/.exec(userText))) return [tool('read_own_chat', { part: Number(order[1]) })]
  if ((order = /^查能力\s*(\S*)/.exec(userText))) return [capabilityLookup(tools, order[1]) ?? text(capabilityReport(me, tools, messages, order[1]))]
  if ((order = /^上下文里有\s*(\S+)/.exec(userText))) {
    const all = messages.slice(0, -1).map(m => textOf(m.content)).join('\n')
    return [text(all.includes(order[1]) ? `上下文里有「${order[1]}」。` : `上下文里没有「${order[1]}」。`)]
  }
  let match
  if (/^\[Work #W\d+ from [^\n]+\]\nroute-contract: check backup/.test(userText)) return [text('route-contract: backup complete')]
  if ((match = /^\[Work #W\d+ completed by (.+?) · [^\n]+\]\nroute-contract: backup complete/.exec(userText))) {
    return [tool('delegate_work', { to: match[1], goal: 'route-contract: acknowledgement', deliver_to: 'me' })]
  }
  if ((match = /^\[(?:Message|Work) from ([^\]·]+?) · the user sees your reply here\]/.exec(userText))) {
    const asked = userText.split('\n').slice(1).join(' ').trim().replace(/[。.!！?？]+$/u, '')
    return [text(`${match[1]} 转来一句话：「${asked}」。我先说打算：把手头已有的材料理一遍，列出还缺什么，再和你确认先后顺序；你确认之前我不会动手。`)]
  }
  if ((match = /^\[(?:Message|Work(?:\s+#W\d+)?) from ([^\]·]+?)(?: · [^\]]*)?\]\n(?:转告\s*(\S+?)\s*[:：]\s*([\s\S]+)|慢慢做\s*(\d+))/.exec(userText))) {
    if (match[2] && tools.has('delegate_work')) return [tool('delegate_work', { to: match[2], goal: match[3].trim(), deliver_to: 'me' })]
    if (match[4]) return Object.assign([text(`给 ${match[1]} 的回复：做完了，用了 ${match[4]} 秒。`)], { delay: Number(match[4]) * 1000 })
  }
  if ((match = /^\[(?:Message|Work(?:\s+#W\d+)?) from ([^\]·]+?)(?: · [^\]]*)?\]/.exec(userText))) {
    return [text(`给 ${match[1]} 的回复：\n- 先做：把现有材料理一遍\n- 需要用户提供：目标和截止时间（尚未聊过）\n- 节奏：确认后每天同步一次`)]
  }
  if ((match = /^\[(?:Reply from|Work(?:\s+#W\d+)? completed by) ([^\]·]+?)(?: · [^\n]*)?\]\n.* could not answer your message: its model call failed \(([^)]+)\)/.exec(userText))) {
    return [text(`${match[1]} 这次没能回答：它的模型调用出错了（${match[2]}）。可能是 API 密钥失效，请检查它用的模型设置。`)]
  }
  if ((match = /^\[(?:Reply from|Work(?:\s+#W\d+)? completed by) ([^\]·]+?) · [^[\]]*for the work ([^\]]+?) asked you for/.exec(userText))) {
    return [text(`${match[1]} 交回了，我把结果交给 ${match[2]}。`)]
  }
  if ((match = /^\[(?:Reply from|Work(?:\s+#W\d+)? completed by) ([^\]·]+?)(?: · [^\n]*)?\]/.exec(userText))) {
    return [text(`${match[1]} 回话了：目标和截止时间都还没和你聊过，它没法凭空开工。`), tool('ask_user', { question: '下一步怎么走？', detail: '没有目标之前它只能空转。', options: ['现在告诉我目标', '先去跟它聊', '先搁着'] })]
  }
  if ((match = /(?:创建|创|建|新建|create)\s*(?:一个|个)?\s*(?:叫|名为)?\s*[「“"]?([^」”"\s，,。]+?)[」”"]?\s*(?:的)?\s*bot/i.exec(userText)) && isMain && tools.has('create_bot')) {
    const name = match[1].replace(/^(一个|个)/, '')
    return [text(`先建 ${name}，建好再让它报一下打算。`), tool('create_bot', { name, role: name.slice(-2), instructions: `负责${name}相关的一切工作：规划、执行、复盘。`, brief: userText })]
  }
  if ((match = /让\s*([^\s，,。]+?)\s*在(?:它|他|她)?自己的(?:对话框|窗口)/.exec(userText)) && tools.has('delegate_work')) {
    return [text(`好，我让 ${match[1]} 在它自己的对话框里跟你说。`), tool('delegate_work', { to: match[1], goal: '用户想直接听你说说打算。', deliver_to: 'user' })]
  }
  if (/^\s*多选/.test(userText)) {
    return [tool('ask_user', {
      question: '这周先盯哪些？', detail: '可以选几项。', multiSelect: true,
      options: [{ label: '收集资料', description: '先列出已有的' }, { label: '写初稿' }, { label: '每周复盘', description: '每周五出一页' }],
    })]
  }
  if (/^\s*阻塞提问/.test(userText) && tools.has('ask_user_question')) {
    return [tool('ask_user_question', { questions: [{ id: 'start', header: 'Choose', question: '先从哪块开始？', options: [{ label: '先定目标 (Recommended)', description: '先把要做成什么说清楚' }, { label: '整理日常事务' }] }] })]
  }
  // View cards: 视图选项 and 视图表单 wait for an answer; 视图展示 and 大视图 are
  // display-only — the latter sits just under the view byte limit.
  if (/^\s*视图选项/.test(userText) && tools.has('show_view')) {
    return [tool('show_view', { title: 'Pick a lane', view: { type: 'options', id: 'lane', options: [{ label: 'Ship now' }, { label: 'One more pass' }] } })]
  }
  if (/^\s*视图表单/.test(userText) && tools.has('show_view')) {
    return [tool('show_view', { title: 'A few details', view: { type: 'form', id: 'ask', submitLabel: 'Send', fields: [{ id: 'name', label: 'Name', placeholder: 'Ada' }, { id: 'note', label: 'Note' }] } })]
  }
  // 地图路线: a map with two places and a route; needs the network for its basemap.
  if (/^\s*地图路线/.test(userText) && tools.has('show_view')) {
    return [tool('show_view', {
      title: 'Lake walk', await_reply: false,
      view: {
        type: 'map', id: 'walk', center: [120.145, 30.246], zoom: 12,
        locations: [
          { id: 'bridge', label: 'Broken Bridge', detail: 'Start', coordinates: [120.1515, 30.2606] },
          { id: 'pagoda', label: 'Leifeng Pagoda', detail: 'End', coordinates: [120.1487, 30.2317] },
        ],
        routes: [{ label: 'Walk', coordinates: [[120.1515, 30.2606], [120.142, 30.256], [120.137, 30.247], [120.139, 30.236], [120.1487, 30.2317]] }],
      },
    })]
  }
  if (/^\s*视图展示/.test(userText) && tools.has('show_view')) {
    return [tool('show_view', {
      title: 'Status board', await_reply: false,
      view: {
        type: 'stack',
        children: [
          { type: 'text', text: '**Release readiness** — all checks are in.' },
          { type: 'metric', label: 'Open issues', value: 3, tone: 'warn' },
          { type: 'table', columns: [{ key: 'item', label: 'Item' }, { key: 'state', label: 'State' }], rows: [['Tests', 'green'], ['Docs', 'draft'], ['Changelog', 'done']] },
          { type: 'progress', label: 'Reviewed', percent: 72 },
        ],
      },
    })]
  }
  if (/^\s*大视图/.test(userText) && tools.has('show_view')) {
    // Big but valid: every text node stays under the component limit, the whole
    // blueprint just under the byte limit.
    return [tool('show_view', { title: 'A long note', view: { type: 'stack', children: [0, 1, 2, 3].map(() => ({ type: 'text', text: 'x'.repeat(1900) })) }, await_reply: false })]
  }
  // 视图报告: a finished report whose first line repeats the card title. 视图更新: the same
  // report, updated in place step by step (the later calls follow each tool result).
  if (/^\s*视图报告/.test(userText) && tools.has('show_view')) return [tool('show_view', reportView(REPORT_STEPS.length))]
  if (/^\s*视图更新/.test(userText) && tools.has('show_view')) return [text('开始生成报告。'), tool('show_view', { view_id: 'weekly-report', ...reportView(0) })]
  // 视图图表, 视图计算器 and 视图网页 cover the chart kinds, inputs with formulas
  // and a submit, and the sandboxed html frame.
  if (/^\s*视图图表/.test(userText) && tools.has('show_view')) {
    return [text('B 最快，D 最慢。下面是四个模型的首字延迟（示例数据）：'), tool('show_view', {
      view: {
        type: 'stack',
        children: [
          { type: 'chart', kind: 'bar', categories: ['Model A', 'Model B', 'Model C', 'Model D'], series: [{ name: 'p50', values: [420, 310, 520, 680] }, { name: 'p95', values: [690, 540, 810, 1150] }], unit: 'ms', caption: 'Time to first token, sample data' },
          { type: 'row', children: [{ type: 'chart', kind: 'line', categories: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'], series: [{ name: 'Requests', values: [120, 180, 160, 240, 210] }] }, { type: 'chart', kind: 'donut', categories: ['Cached', 'Fresh', 'Failed'], series: [{ values: [62, 33, 5] }], unit: '%' }] },
          { type: 'sources', items: [{ label: 'Bench notes', url: 'https://example.com/bench' }] },
        ],
      },
    })]
  }
  if (/^\s*视图计算器/.test(userText) && tools.has('show_view')) {
    return [text('拖一下滑块看看每月要花多少：'), tool('show_view', {
      title: 'Monthly cost',
      view: {
        type: 'stack',
        let: { tokens: 'req * 30 * 2000 / 1e6', cost: 'tokens * (1 - hit) * 2 + tokens * hit * 0.5' },
        children: [
          { type: 'slider', id: 'req', label: 'Requests a day', min: 100, max: 5000, step: 100, value: 1200 },
          { type: 'choice', id: 'hit', label: 'Cache hits', options: [{ label: 'Low', value: 0.2 }, { label: 'Mid', value: 0.5 }, { label: 'High', value: 0.8 }], value: 0.5 },
          { type: 'row', children: [
            { type: 'metric', label: 'Cost a month', value: { '=': "'¥' + format(cost, 0)" }, tone: { '=': "cost > 100 ? 'bad' : 'good'" } },
            { type: 'metric', label: 'Tokens a month', value: { '=': "format(tokens, 1) + ' M'" } },
          ] },
          { type: 'progress', label: 'Basic plan (¥100)', value: { '=': 'min(cost, 100)' }, max: 100, valueLabel: { '=': "cost > 100 ? '¥' + format(cost - 100, 0) + ' over' : '¥' + format(100 - cost, 0) + ' left'" }, tone: { '=': "cost > 100 ? 'bad' : cost > 80 ? 'warn' : 'good'" } },
          { type: 'callout', text: 'Assumes 2,000 tokens a request and list prices.', tone: 'info' },
          { type: 'submit', id: 'send', label: 'Send to Bot' },
        ],
      },
    })]
  }
  // The calculator without the submit control: local formula recompute only.
  if (/^\s*视图静态计算器/.test(userText) && tools.has('show_view')) {
    return [text('拖一下滑块看看每月要花多少：'), tool('show_view', {
      title: 'Monthly cost',
      await_reply: false,
      view: {
        type: 'stack',
        let: { tokens: 'req * 30 * 2000 / 1e6', cost: 'tokens * (1 - hit) * 2 + tokens * hit * 0.5' },
        children: [
          { type: 'slider', id: 'req', label: 'Requests a day', min: 100, max: 5000, step: 100, value: 1200 },
          { type: 'choice', id: 'hit', label: 'Cache hits', options: [{ label: 'Low', value: 0.2 }, { label: 'Mid', value: 0.5 }, { label: 'High', value: 0.8 }], value: 0.5 },
          { type: 'row', children: [
            { type: 'metric', label: 'Cost a month', value: { '=': "'¥' + format(cost, 0)" }, tone: { '=': "cost > 100 ? 'bad' : 'good'" } },
            { type: 'metric', label: 'Tokens a month', value: { '=': "format(tokens, 1) + ' M'" } },
          ] },
          { type: 'progress', label: 'Basic plan (¥100)', value: { '=': 'min(cost, 100)' }, max: 100, valueLabel: { '=': "cost > 100 ? '¥' + format(cost - 100, 0) + ' over' : '¥' + format(100 - cost, 0) + ' left'" }, tone: { '=': "cost > 100 ? 'bad' : cost > 80 ? 'warn' : 'good'" } },
          { type: 'callout', text: 'Assumes 2,000 tokens a request and list prices.', tone: 'info' },
        ],
      },
    })]
  }
  // 视图组件 shows the components the other scenes leave out; 视图流程 the flow and math
  // canvases; 视图地图 the map; 视图内联 the same engine drawn from a fence inside the reply.
  if (/^\s*视图组件/.test(userText) && tools.has('show_view')) {
    return [tool('show_view', {
      title: 'Release plan',
      view: {
        type: 'stack',
        children: [
          { type: 'row', children: [{ type: 'badge', text: 'Healthy', tone: 'good' }, { type: 'badge', text: 'Watch', tone: 'warn' }, { type: 'badge', text: 'Failed', tone: 'bad' }, { type: 'badge', text: 'New', tone: 'accent' }] },
          { type: 'steps', items: [{ label: 'Collect', status: 'done', detail: 'Three sources' }, { label: 'Verify', status: 'active', time: '10:20' }, { label: 'Publish', status: 'pending' }, { label: 'Notify', status: 'blocked' }] },
          { type: 'row', children: [{ type: 'metric', label: 'Revenue', value: 1200, unit: '$', delta: 12, deltaLabel: 'vs last week', trend: [3, 5, 4, 8, 9], target: 1500 }, { type: 'progress', label: 'Coverage', percent: 64, variant: 'ring', tone: 'good' }] },
          { type: 'progress', label: 'Traffic', segments: [{ label: 'Web', value: 40 }, { label: 'App', value: 35 }, { label: 'API', value: 25 }] },
          { type: 'choice', id: 'targets', label: 'Targets', multi: true, options: ['macOS', 'Windows', 'Linux'], value: ['macOS'] },
          { type: 'toggle', id: 'notes', label: 'Include release notes', value: true },
          { type: 'input', id: 'memo', label: 'Memo', placeholder: 'Anything to add' },
          { type: 'submit', id: 'go' },
        ],
      },
    })]
  }
  if (/^\s*视图流程/.test(userText) && tools.has('show_view')) {
    return [tool('show_view', {
      title: 'Request path', await_reply: false,
      view: {
        type: 'stack',
        children: [
          { type: 'flow', id: 'path', nodes: [{ id: 'a', label: 'Client' }, { id: 'b', label: 'Gateway', tone: 'accent' }, { id: 'c', label: 'Worker', tone: 'success' }, { id: 'd', label: 'Queue', tone: 'warn' }], edges: [{ source: 'a', target: 'b' }, { source: 'b', target: 'c' }, { source: 'b', target: 'd' }] },
          { type: 'math', id: 'plane', mathPoints: [{ id: 'p', label: 'P', x: 1, y: 1 }], curves: [{ expression: 'x ^ 2 / 2', label: 'cost' }] },
        ],
      },
    })]
  }
  if (/^\s*视图地图/.test(userText) && tools.has('show_view')) {
    return [tool('show_view', {
      title: 'Offices', await_reply: false,
      view: { type: 'map', id: 'office', locations: [{ id: 'pvg', label: 'Shanghai', coordinates: [121.47, 31.23] }, { id: 'sin', label: 'Singapore', coordinates: [103.82, 1.35] }] },
    })]
  }
  if (/^\s*视图内联/.test(userText)) {
    return [text('先看结论：\n\n```deepui\ntitle = "Quarterly KPI"\nroot = Stack([kpi, steps])\nkpi = Row([Metric("Revenue", 1200, "$"), Metric("Orders", 86)])\nsteps = Steps([{ label: "Collect", status: "done" }, { label: "Verify", status: "active" }])\n```\n\n下一步继续核对。')]
  }
  if (/^\s*视图网页/.test(userText) && tools.has('show_view')) {
    return [tool('show_view', {
      view: {
        type: 'html', summary: 'Six seats, two taken', height: 96,
        html: '<style>.g{display:grid;grid-template-columns:repeat(6,1fr);gap:8px}.s{height:40px;border-radius:8px;background:var(--bt-hover);border:0;color:var(--bt-ink);font:inherit;cursor:pointer}.s[data-on]{background:var(--bt-accent);color:#fff}.s:disabled{opacity:.4}</style><div class="g"></div><p id="n" style="color:var(--bt-ink-2);margin:8px 0 0">Pick a seat</p><script>const g=document.querySelector(".g");for(let i=1;i<=6;i++){const b=document.createElement("button");b.className="s";b.textContent="A"+i;if(i===2||i===5)b.disabled=true;b.onclick=()=>{b.toggleAttribute("data-on");document.getElementById("n").textContent=[...g.querySelectorAll("[data-on]")].map(x=>x.textContent).join(", ")||"Pick a seat"};g.append(b)}</script>',
      },
    })]
  }
  // 视图同号: an html page updated in place by calls that all share one id, as some models send.
  if (/^\s*视图同号/.test(userText) && tools.has('show_view')) return [{ ...tool('show_view', { view_id: 'live-page', view: livePage('Collecting data', 30) }), id: 'call_0' }]
  // Streams slowly, then checks the team: exercises the activity row stepping aside
  // for a streaming reply and coming back for the tool.
  if (/^\s*慢慢说/.test(userText) && tools.has('list_bots')) {
    return [{ ...text('好，我一点一点说：先看目标，再看约束，然后定下一步，最后去问问团队现在各自在忙什么。'), slow: true }, tool('list_bots', {})]
  }
  // "卡片 K": a reply of about K thousand characters (default 4) that ends with a question card.
  const card = /^卡片(?:\s+(\d+))?/.exec(userText)
  if (card && tools.has('ask_user')) {
    return [text(filler(Number(card[1] ?? 4) * 1000, '卡片前')), tool('ask_user', { question: '接下来先做哪个？', options: ['写正文', '改标题', '先停'] })]
  }
  // A message that starts with 想想 thinks first, whatever the reminders after it say.
  if (/^想想/.test(userText)) return [think('用户想让我认真想一下。先拆成三件事：目标、约束、下一步。'), text('想了一下，建议分三步走：先定目标，再看约束，最后定下一步。')]
  if (/团队|班底|team/i.test(userText) && tools.has('list_bots')) return [tool('list_bots', {})]
  if (/想想|思考|think/i.test(userText)) {
    return [think('用户想让我认真想一下。先拆成三件事：目标、约束、下一步。'), text('想了一下，建议分三步走：先定目标，再看约束，最后定下一步。')]
  }
  return [text(`收到：${userText.slice(0, 60)}`), text('还有别的要我盯的吗？')]
}

// The memory panel's summary: headed paragraphs that restate the listed entries.
function memorySummary(request) {
  const asked = /Here is everything (?:the group chat "(.+?)"|(.+?)) remembers/.exec(request)
  const name = asked?.[1] ?? asked?.[2] ?? 'Bot'
  const zh = /Write the summary in [^,]*Chinese/.test(request)
  const [own = [], team = []] = request.split(/^## .*$/m).slice(1, 3).map(part => part.split('\n')
    .filter(line => line.startsWith('- ')).map(line => line.slice(2).replace(/^\[\[[^\]]+\]\]\s*/, '').replace(/[。.]$/u, '')))
  const prose = list => list.map(entry => `${entry}${zh ? '。' : '.'}`).join(zh ? '' : ' ')
  const sections = zh
    ? [['概览', `${name} 记着 ${own.length + team.length} 件关于你和你工作的事。`], own.length > 0 && [`${name} 知道的`, prose(own)], team.length > 0 && ['整个团队共享', `下面这些每个 Bot 都知道：${prose(team)}`]]
    : [['Overview', `${name} keeps ${own.length + team.length} things about you and your work.`], own.length > 0 && [`What ${name} knows`, prose(own)], team.length > 0 && ['Shared with the whole team', `Every Bot knows these: ${prose(team)}`]]
  return sections.filter(Boolean).map(([head, body]) => `## ${head}\n${body}`).join('\n\n')
}

// "Ask or update": 记住|remember X, 团队记住|team remember X, 删掉|remove N, 改|edit N: X;
// anything else is a question, answered with the entry count.
function memoryAsk(request) {
  const entries = request.split('\n').map(line => /^\[(\d+)\] \([^)]*\) (.+)$/.exec(line)).filter(Boolean)
  const said = request.split(/The user says:\n/).at(-1).trim()
  const zh = /in [^.]*Chinese/.test(request) || /[\u4e00-\u9fff]/.test(said)
  let ask
  if ((ask = /^(团队|team\s+)?(?:记住|remember)\s*[:：]?\s*(.+)$/i.exec(said))) {
    return { reply: zh ? `记下了：${ask[2]}` : `Saved: ${ask[2]}`, changes: [{ op: 'add', text: ask[2], team: Boolean(ask[1]) }] }
  }
  if ((ask = /^(?:删掉|删除|remove|forget)\s*(\d+)$/i.exec(said))) {
    return { reply: zh ? `删掉了第 ${ask[1]} 条。` : `Removed entry ${ask[1]}.`, changes: [{ op: 'remove', entry: Number(ask[1]) }] }
  }
  if ((ask = /^(?:改|edit)\s*(\d+)\s*[:：]\s*(.+)$/i.exec(said))) {
    return { reply: zh ? `第 ${ask[1]} 条改好了。` : `Entry ${ask[1]} is updated.`, changes: [{ op: 'edit', entry: Number(ask[1]), text: ask[2] }] }
  }
  const first = entries[0]?.[2]
  return { reply: zh ? `我记着 ${entries.length} 条${first ? `，第一条是：${first}` : ''}。` : `I keep ${entries.length} entries${first ? `; the first is: ${first}` : ''}.`, changes: [] }
}

// The memory review keeps what a new user line asks for "以后" or "from now on",
// unless an entry already says it.
function memoryReview(request) {
  const entries = request.split('\n').map(line => /^\[\d+\] \([^)]*\) (.+)$/.exec(line)?.[1]).filter(Boolean)
  const fresh = request.split(/^New in .*$/m).at(-1)
  const changes = []
  for (const line of fresh.split('\n')) {
    const asked = /^User: (以后|from now on,?\s*)(.+?)[。.]?$/i.exec(line.trim())
    if (!asked || entries.some(entry => entry.includes(asked[2]))) continue
    changes.push({ op: 'add', text: asked[1] === '以后' ? `用户希望以后${asked[2]}` : `From now on, the user wants: ${asked[2]}` })
  }
  return { changes }
}

// Schemas of MCP tools are not sent with Code Mode on or while they load on demand, so look
// them up first, the way a model would.
function capabilityLookup(tools, filter) {
  const name = ['tool_search', 'mcp_search'].find(entry => tools.has(entry))
  return name && tool(name, { query: filter })
}

// The skills a model would know of: the latest full catalog with the later changes applied
// (src/host/skill-catalog-diff.js writes both).
function visibleSkills(messages) {
  const skills = new Map()
  const add = lines => { for (const [, name, description] of lines.matchAll(/^- `([^`]+)`: (.*)$/gm)) skills.set(name, description) }
  for (const value of messages.flatMap(m => textBlocks(m.content))) {
    for (const [, full, changes] of value.matchAll(/<available_skills>([\s\S]*?)<\/available_skills>|The available skill catalog changed relative to([\s\S]*?)<\/system-reminder>/g)) {
      if (full !== undefined) skills.clear()
      add(full ?? changes)
      const removed = /^Removed skills[^:]*: (.*)$/m.exec(changes ?? '')?.[1] ?? ''
      for (const [, name] of removed.matchAll(/`([^`]+)`/g)) skills.delete(name)
    }
  }
  return skills
}

// The MCP tools in this request or found by the lookup, and the skills, both limited to
// names that contain `filter`.
function capabilityReport(me, tools, messages, filter, found = '') {
  const skills = [...visibleSkills(messages)].filter(([name]) => name.includes(filter)).map(([name, description]) => `${name}（${description}）`)
  const mcp = [...new Set([...tools, ...found.match(/mcp__[\w-]+/g) ?? []])].filter(name => name.startsWith('mcp__') && name.includes(filter)).sort()
  return `${me} 能力：工具 ${mcp.join(', ') || '无'}；技能 ${skills.join(', ') || '无'}`
}

function secretNote(note, tools) {
  const ready = /The user (?:saved|updated|let you use) ([A-Z][A-Z0-9_]*)/.exec(note)
  return ready ? [text(`收到 ${ready[1]}，我来试一下。`), echoSecret(ready[1], tools)] : [text('好，不用这个密钥了。')]
}
// Prints a secret's variable in whichever shell the profile offers.
function echoSecret(name, tools) {
  const key = `DSH_SECRET_${String(name).toUpperCase()}`
  return tools.has('pwsh') && !tools.has('bash')
    ? tool('pwsh', { description: 'Print the secret variable', command: `Write-Output "value=$env:${key}"` })
    : tool('bash', { description: 'Print the secret variable', command: `echo "value=$${key}"` })
}

// Anthropic's server-side `web_search` tool, which a search provider sends without streaming.
// MOCK_NATIVE_SEARCH=off answers like an endpoint that ignores the tool.
const NATIVE_SEARCH = process.env.MOCK_NATIVE_SEARCH !== 'off'
const asksNativeSearch = body => body.stream !== true && (body.tools ?? []).some(entry => /^web_search_\d+$/.test(entry.type ?? ''))
function nativeSearch(body) {
  const query = /query: (.+)$/s.exec(textOf(body.messages?.at(-1)?.content))?.[1]?.trim() ?? ''
  if (!NATIVE_SEARCH) return [text(`凭记忆回答：${query}`)]
  const url = n => `https://example.com/mock-search/${encodeURIComponent(query)}/${n}`
  return [
    { type: 'server_tool_use', id: 'srvtoolu_mock', name: 'web_search', input: { query } },
    { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_mock', content: [1, 2].map(n => ({ type: 'web_search_result', url: url(n), title: `Mock result ${n}: ${query}`, page_age: `${n} days ago` })) },
    { type: 'text', text: 'Found it.', citations: [{ type: 'web_search_result_location', url: url(1), title: `Mock result 1: ${query}`, cited_text: `Mock excerpt about ${query}.` }] },
  ]
}

function sse(res, payload) {
  res.write(`event: ${payload.type}\ndata: ${JSON.stringify(payload)}\n\n`)
}

// An Ollama-shaped search API, for checking a `searchApis` entry declared in config.
function searchApi(req, res) {
  let raw = ''
  req.setEncoding('utf8')
  req.on('data', chunk => { raw += chunk })
  req.on('end', () => {
    const body = JSON.parse(raw || '{}')
    appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), id: ++seq, images: 0, searchApi: { path: req.url, body, auth: req.headers.authorization ? 'bearer' : '' } }) + '\n')
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ results: [{ title: `Search API result: ${body.query}`, url: `https://example.com/search-api/${encodeURIComponent(body.query ?? '')}`, content: `Page text about ${body.query}.` }] }))
  })
}

const server = createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/api/web_search') return searchApi(req, res)
  // Anthropic's own client, which a provider set up by hand uses, adds a query string.
  const path = req.url.split('?')[0]
  if (req.method === 'GET' && path.endsWith('/v1/models')) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ type: 'model', id: 'mock-model', display_name: 'Mock Model' }, { type: 'model', id: 'mock-model-mini', display_name: 'Mock Model Mini' }], has_more: false }))
    return
  }
  if (req.method !== 'POST' || !path.endsWith('/v1/messages')) {
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: `no route ${req.method} ${req.url}` } }))
    return
  }
  let raw = ''
  req.setEncoding('utf8')
  req.on('data', chunk => { raw += chunk })
  req.on('end', () => {
    const body = JSON.parse(raw)
    const images = (body.messages ?? []).reduce((count, message) => count
      + (Array.isArray(message.content) ? message.content.filter(block => block?.type === 'image').length : 0), 0)
    const id = ++seq
    if (REJECT_IMAGES && images > 0) {
      appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), id, images, rejectedImages: true, messages: body.messages?.length ?? 0, last: textOf(body.messages?.at(-1)?.content).slice(0, LOG_CHARS) }) + '\n')
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'mock: request with images rejected' } }))
      return
    }
    const search = asksNativeSearch(body)
    const out = search ? nativeSearch(body) : decide(body)
    if (out === 'overflow') {
      appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), id, images, overflow: true, messages: body.messages?.length ?? 0, last: textOf(body.messages?.at(-1)?.content).slice(0, LOG_CHARS) }) + '\n')
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long: maximum context length exceeded' } }))
      return
    }
    if (out === 'auth') {
      appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), id, images, auth: true, messages: body.messages?.length ?? 0 }) + '\n')
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'mock: invalid x-api-key sk-mock1234567890' } }))
      return
    }
    if (out === 'fail') {
      appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), id, images, fail: true, messages: body.messages?.length ?? 0 }) + '\n')
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'mock: this note request fails on purpose' } }))
      return
    }
    // Usage follows the model input's size (about three characters per token, all but
    // the newest tenth cached), so context meters and lines see real growth. Sibling
    // fields such as dsh_session_log are not model input.
    const tokens = Math.ceil(JSON.stringify([body.system, body.tools, body.messages]).length / 3)
    const cached = Math.floor(tokens * 0.9)
    // Hashes of the system prompt and tools show whether two Sessions share a cacheable prefix.
    const digest = value => createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex').slice(0, 12)
    const watch = WATCH ? { watchHit: JSON.stringify([body.system, body.tools, body.messages]).includes(WATCH) } : {}
    appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), id, tokens, images, session: req.headers['x-deepseek-harness-session-id'] ?? null, ...watch, ...LOG_TOOLS ? { toolNames: (body.tools ?? []).map(entry => entry.name ?? entry.type) } : {}, ...LOG_TOOL_SCHEMAS ? { toolSchemas: body.tools ?? [], systemBytes: Buffer.byteLength(systemText(body.system)) } : {}, ...search ? { nativeSearch: { model: body.model, tools: body.tools, auth: [req.headers['x-api-key'] ? 'x-api-key' : '', req.headers.authorization ? 'bearer' : ''].filter(Boolean) } } : {}, system: digest(body.system), tools: digest(body.tools), messages: body.messages?.length ?? 0, first: textOf(body.messages?.[0]?.content).slice(0, 60), last: textOf(body.messages?.at(-1)?.content).slice(0, LOG_CHARS), out: out.map(block => (block.type === 'text' && block.text.length > 200 ? { ...block, text: `${block.text.slice(0, 200)}…(${block.text.length})` } : block)) }) + '\n')
    if (search) {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: `mock-${id}`, type: 'message', role: 'assistant', model: body.model ?? 'mock', content: out, stop_reason: 'end_turn', usage: { input_tokens: 300, output_tokens: 40 } }))
      }, DELAY)
      return
    }
    setTimeout(async () => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      sse(res, { type: 'message_start', message: { id: `mock-${id}`, type: 'message', role: 'assistant', model: body.model ?? 'mock', content: [], usage: { input_tokens: tokens - cached, output_tokens: 0, cache_read_input_tokens: cached } } })
      let index = 0
      let usedTool = false
      let callCount = 0
      for (const block of out) {
        if (block.type === 'text') {
          if (block.text === '') continue
          sse(res, { type: 'content_block_start', index, content_block: { type: 'text', text: '' } })
          if (block.slow) {
            for (const piece of block.text.match(/.{1,4}/gsu)) {
              sse(res, { type: 'content_block_delta', index, delta: { type: 'text_delta', text: piece } })
              await new Promise(resolve => setTimeout(resolve, 120))
            }
          } else {
            sse(res, { type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } })
          }
        } else if (block.type === 'thinking') {
          sse(res, { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '' } })
          sse(res, { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: block.thinking } })
          sse(res, { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: 'mock' } })
        } else {
          usedTool = true
          sse(res, { type: 'content_block_start', index, content_block: { type: 'tool_use', id: block.id ?? (SAME_IDS ? `call_${callCount++}` : `call-${BOOT_ID}-${id}-${index}`), name: block.name, input: {} } })
          sse(res, { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } })
        }
        sse(res, { type: 'content_block_stop', index })
        index += 1
      }
      if (index === 0) {
        sse(res, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
        sse(res, { type: 'content_block_stop', index: 0 })
      }
      sse(res, { type: 'message_delta', delta: { stop_reason: out.stop ?? (usedTool ? 'tool_use' : 'end_turn'), stop_sequence: null }, usage: { output_tokens: Math.ceil(JSON.stringify(out).length / 3) } })
      sse(res, { type: 'message_stop' })
      res.end()
    }, (out.delay ?? (isSummary(body) ? SUMMARY_DELAY : DELAY)) + Math.random() * JITTER)
  })
})

server.listen(PORT, '127.0.0.1', () => console.log(`ds-bot mock on http://127.0.0.1:${server.address().port}/v1`))
