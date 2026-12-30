import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ensureLocale, installLocale } from '../src/client/i18n.js'
import { workerLive } from '../src/host/worker-live.js'
import { workerHistory, workerReceipt } from '../src/host/worker-receipt.js'
import { FAILURE_SHORT_LABELS } from '../src/shared/failure-reason.js'
import { endedSteps, groupSteps, groupWorkers, reportFiles, workerState, workerSummary } from '../src/client/worker-model.js'

const { outputFiles } = await build({
  stdin: { contents: "export * from './src/client/worker-result.js'; export { WorkerFiles, WorkerPane } from './src/client/worker-view.js'; export { WorkMode } from './src/client/work-mode.js'; export { GoalIsland } from './src/client/goal.js'; export { WorkerRoutingSection } from './src/client/worker-settings.js'", resolveDir: fileURLToPath(new URL('..', import.meta.url)) },
  bundle: true, write: false, format: 'cjs', platform: 'browser', jsx: 'automatic', logLevel: 'silent',
  external: ['react', 'react-dom', 'react/jsx-runtime', '@deepseek-ai/*'],
})
const load = createRequire(import.meta.url)
const host = new Proxy({}, { get: (_, name) => (name === '__esModule' ? true : name === 'MarkdownText' ? ({ text }) => text : () => null) })
const client = { exports: {} }
new Function('require', 'module', 'exports', outputFiles[0].text)(id => (id.startsWith('@deepseek-ai/') ? host : load(id)), client, client.exports)
const { GoalIsland, WorkMode, WorkerDetail, WorkerPane, WorkerFiles, WorkerInspectorView, WorkerIslandPod, WorkerQuestionTail, WorkerRoutingSection, WorkerTurnTail } = client.exports

const render = (type, props) => renderToStaticMarkup(h(type, props))
const row = patch => ({ id: 'w', botId: 'b', title: 'Draft', status: 'running', model: 'p/m', revision: 1, updatedAt: 1, pending: 0, ...patch })
const settled = (id, status, report = {}) => row({ id, title: id, status, finishedAt: 5, report: { summary: `${id} summary`, ...report } })
const owner = { id: 'b', name: 'Ada', sessionId: 'dm', workMode: 'router' }
const actions = { openWorker() {}, stopWorker: async () => {}, sendWorker: async () => {}, inspectWorker: async () => [] }
const rosterOf = bot => ({ byId: { b: bot, dm: bot }, roomsById: {}, models: [], prefs: {} })
const workOf = work => select => select(work)
const island = (workers, work = {}, open = false, inline = false) => {
  const bot = { ...owner, workers }
  return render(WorkerIslandPod, { bot, roster: rosterOf(bot), actions, useWork: workOf(work), open, inline, onToggle() {}, onClose() {} })
}

test('the island shows only work under way and leads with what needs the user', () => {
  assert.equal(island([settled('a', 'completed'), settled('b', 'failed')]), '')
  const one = island([row({})], { workers: { w: { note: 'Reading the brief' } } })
  assert.match(one, /Draft · Reading the brief…/)
  assert.doesNotMatch(one, /aria-expanded/)
  const several = island([row({}), settled('ask', 'needs_input')], {}, true)
  assert.match(several, /ask · Waiting for your answer/)
  assert.match(several, /aria-expanded="true"/)
  assert.ok(several.indexOf('data-worker-id="ask"') < several.indexOf('data-worker-id="w"'))
})

test('beside the pill\'s name one Worker opens directly and several open a list', () => {
  const work = { workers: { w: { note: 'Reading the brief' } } }
  const one = island([row({})], work, false, true)
  assert.match(one, /aria-label="Workers · Draft · Reading the brief…"/)
  assert.doesNotMatch(one, /aria-expanded|bt-mw-go/)
  assert.match(island([row({}), settled('ask', 'needs_input')], work, true, true), /aria-expanded="true".*data-worker-id="w"/)
})

test('only a lone inline status shares the pill\'s row', () => {
  const pod = { id: 'a', inline: true, node: ({ inline }) => (inline ? 'mark' : 'row') }
  const html = pods => render(GoalIsland, { pill: 'Ada', view: null, extraPods: pods, actions })
  assert.match(html([pod]), /data-inline="true".*mark/)
  assert.match(html([pod, { id: 'b', node: 'other' }]), /^<div class="bt-island"[^>]*>.*row.*other/)
  assert.doesNotMatch(html([pod, { id: 'b', node: 'other' }]), /data-inline/)
})

test('a new Worker starts from the model and level its Bot would use', () => {
  const models = [{ ref: 'p/m', name: 'Model M', provider: 'p', reasoning: { efforts: [{ id: 'high', name: 'High' }, { id: 'max', name: 'Max' }], defaultEffort: 'high' } }]
  const form = (bot, workerConfig) => render(WorkerPane, { tab: { id: 'new', title: 'New' }, owner: { ...owner, ...bot }, roster: { ...rosterOf(owner), models, prefs: { workerConfig } }, actions, useWork: workOf({}), visible: true, onRow() {}, onBack() {} })
  assert.match(form({ model: 'p/m' }), /Worker model: Model M · High/)
  assert.match(form({ model: 'p/m', effort: 'max' }), /Worker model: Model M · Max/)
  assert.match(form({ model: 'x/y' }, { defaultModel: 'p/m', defaultEffort: 'max' }), /Worker model: Model M · Max/)
})

test('a line DS Bot itself wrote about a run is translated, what the run wrote is not', async (t) => {
  const text = 'Stopped. Earlier changes were not undone.'
  await ensureLocale('zh')
  const dicts = new Map()
  t.after(installLocale({
    getLocale: () => ({ active: 'zh', locales: [{ id: 'zh', label: '中文' }] }), subscribe: () => () => {}, addLanguage: () => () => {},
    register: (ns, locale, dict) => { for (const [id, words] of dict ? [[locale, dict]] : Object.entries(locale)) dicts.set(`${ns}:${id}`, words); return () => {} },
    bind: ns => key => dicts.get(`${ns}:zh`)?.[key] ?? key,
  }))
  assert.match(workerSummary(settled('w', 'stopped', { summary: text })), /已停止/)
  assert.equal(workerSummary(settled('w', 'completed', { summary: text })), text)
})

test('a Worker that waits for an approval never reads as working', () => {
  const approvals = [{ workerId: 'w' }]
  assert.match(island([row({})], { approvals }), /Draft · Waiting for your approval/)
  assert.deepEqual(groupWorkers([row({})], approvals).map(group => group.label), ['Needs you'])
})

test('a question its own Bot answers is not put to the user', () => {
  const blocked = settled('q', 'blocked', { askRouter: true })
  assert.deepEqual(groupWorkers([blocked]).map(group => group.label), ['In progress'])
  assert.equal(workerState(blocked).label, 'Blocked')
  assert.equal(workerState(settled('q', 'blocked')).tone, 'ask')
})

test('the list groups by need and names only abnormal results', () => {
  const bot = { ...owner, workers: [settled('ok', 'completed'), settled('bad', 'failed'), row({}), settled('ask', 'needs_input')] }
  const html = render(WorkerInspectorView, { bot, roster: rosterOf(bot), actions, useWork: workOf({}), onOpen() {} })
  assert.deepEqual([...html.matchAll(/bt-section-title">([^<]+)/g)].map(match => match[1]), ['Needs you', 'In progress', 'Finished'])
  assert.match(html, />Failed<\/span> · bad summary/)
  assert.doesNotMatch(html, /Completed · /)
})

test('a detail offers a follow-up only while its Bot routes and the window may write', () => {
  const detail = (bot, roster = {}) => render(WorkerDetail, { worker: settled('w', 'completed'), owner: bot, roster: { ...rosterOf(bot), ...roster }, actions, useWork: workOf({}), onBack() {} })
  assert.match(detail(owner), /<textarea/)
  assert.doesNotMatch(detail({ ...owner, workMode: undefined }), /<textarea/)
  assert.doesNotMatch(detail(owner, { readOnly: true }), /<textarea/)
  assert.match(detail(owner), /w summary/)
})

test('cards title a question with the question and mark only abnormal results', () => {
  const bot = { ...owner, workers: [settled('ask', 'needs_input'), { ...settled('done', 'completed'), resultSessionId: 'dm', resultTurn: 2 }, { ...settled('part', 'partial'), resultSessionId: 'dm', resultTurn: 2 }] }
  const ctx = { sessionId: 'dm', botId: 'b', actions, use: { roster: select => select(rosterOf(bot)) } }
  const question = render(WorkerQuestionTail, { ctx })
  assert.match(question, /bt-q-title[^>]*>(?:<[^>]+>)*ask summary/)
  assert.match(question, /<button[^>]*bt-from[^>]*><span[^>]*>From “ask”/)
  const results = render(WorkerTurnTail, { sessionId: 'dm', turn: { turn: 2 }, useRoster: select => select(rosterOf(bot)), actions })
  assert.equal(results.match(/data-worker-result=/g).length, 2)
  assert.equal(results.match(/bt-q-badge/g).length, 1)
  assert.match(results, /Partial result/)
})

test('settings name models, never raw refs or profile ids', () => {
  const roster = { ...rosterOf(owner), models: [{ ref: 'p/m', name: 'Model M', providerName: 'P' }], prefs: { workerConfig: { defaultModel: 'p/m', profiles: [{ id: 'coding', name: 'Code', model: 'p/m' }] } } }
  const page = render(WorkerRoutingSection, { roster, actions, run: value => value })
  assert.match(page, /Code/)
  assert.doesNotMatch(page, /coding|>p\/m</)
  assert.match(render(WorkMode, { mode: 'router', existing: true, roster, actions, change() {} }), /Worker model/)
})

test('files are offered as files only when the report names nothing else', () => {
  assert.deepEqual(reportFiles('docs/a.md, `src/b.js`\n- 报告.pdf'), ['docs/a.md', 'src/b.js', '报告.pdf'])
  assert.deepEqual(reportFiles('See the branch, docs/a.md'), [])
  assert.deepEqual(reportFiles('https://example.com/a.html'), [])
  assert.deepEqual(reportFiles('Wrote output to dist/app.js'), [])
  assert.deepEqual(reportFiles('Created report.pdf'), [])
  assert.deepEqual(reportFiles('/tmp/a b/c.md\nout/Q3 report.md'), ['/tmp/a b/c.md', 'out/Q3 report.md'])
  assert.deepEqual(reportFiles('`summary.md`\n`Q3 report.pdf`'), ['summary.md', 'Q3 report.pdf'])
  assert.deepEqual(reportFiles('`not a file`'), [])
  assert.deepEqual(reportFiles(undefined), [])
})

test('consecutive steps fold into one stretch between messages', () => {
  const tool = { role: 'tool', text: 'bash' }
  assert.deepEqual(groupSteps([{ role: 'request' }, tool, tool, { role: 'answer' }, tool]).map(item => item.steps?.length ?? item.role), ['request', 2, 'answer', 1])
})

test('steps under way together all wait to be listed, a cut-off earlier run keeps its own', () => {
  const step = (text, ok) => ({ role: 'tool', text, ok })
  const lines = [{ role: 'request' }, step('cut off'), { role: 'request' }, step('done', true), step('a'), step('b', false), step('c')]
  assert.deepEqual(endedSteps(lines).filter(line => line.role === 'tool').map(line => line.text), ['cut off', 'done', 'b'])
})

test('history names each step and how it ended, never its arguments or output', () => {
  const call = (id, args) => ({ type: 'tool/call', time: 1, data: { callId: id, name: 'bash', arguments: JSON.stringify(args) } })
  const lines = workerHistory([
    call('1', { command: 'raw-command' }),
    { type: 'tool/result', data: { message: { toolCallId: '1', isError: true, content: [{ type: 'text', text: 'raw-output' }] } } },
    call('2', {}),
  ], text => text, ({ name }) => ({ tool: name, note: 'Run tests' }))
  assert.deepEqual(lines.map(line => line.ok), [false, undefined])
  assert.equal(lines[0].note, 'Run tests')
  assert.doesNotMatch(JSON.stringify(lines), /raw-/)
})

test('history lists what a script called and keeps a script that failed', () => {
  const script = (id, nested, ok) => [
    { type: 'tool/call', data: { callId: id, name: 'run_code' } },
    { type: 'tool/ptc-dispatch-start', data: { subCallId: `${id}.1`, rootCallId: id, name: 'read' } },
    { type: 'tool/ptc-dispatch', data: { subCallId: `${id}.1`, rootCallId: id, isError: !nested } },
    { type: 'tool/result', data: { message: { toolCallId: id, isError: !ok } } },
  ]
  const lines = workerHistory([...script('a', false, true), ...script('b', true, false)], text => text)
  assert.deepEqual(lines.map(line => [line.text, line.ok]), [['read', false], ['run_code', false], ['read', true]])
})

test('a script step keeps its target, whose arguments DSH records as an object', () => {
  const seen = []
  workerHistory([{ type: 'tool/ptc-dispatch-start', data: { subCallId: '1', name: 'read', arguments: { path: 'draft.md' } } }], text => text, call => seen.push(JSON.parse(call.args)) && {})
  assert.deepEqual(seen, [{ path: 'draft.md' }])
})

test('a file opens from the folder its Worker ran in', () => {
  const opened = []
  const open = (workDir, artifacts) => {
    const rows = WorkerFiles({ artifacts, workDir, bot: { id: 'b' }, sessionId: 'dm', actions: { openFile: file => opened.push(file.path) } })
    rows.props.onOpen(rows.props.files[0])
  }
  open('/work/a/', 'out/report.md')
  open('/work/a', '/tmp/report.md')
  open('C:\\work', 'D:\\x\\report.md')
  open('/work/a', '~/report.md')
  open(undefined, 'report.md')
  assert.deepEqual(opened, ['/work/a/out/report.md', '/tmp/report.md', 'D:\\x\\report.md', '~/report.md', 'report.md'])
})

test('live activity follows the current run and ends with its turn', () => {
  let changes = 0
  const live = workerLive({ describe: (_, entry) => ({ tool: [...entry.calls.values()].at(-1)?.name }), changed: () => { changes += 1 } })
  const run = { id: 'w', runId: 'r1' }
  live.event(run, { type: 'tool/call', data: { callId: 'c', name: 'read' } })
  assert.equal(live.of(run).tool, 'read')
  assert.deepEqual(live.of({ ...run, runId: 'r2' }), {})
  live.event(run, { type: 'tool/result', data: { callId: 'c' } })
  assert.equal(live.of(run).tool, undefined)
  live.event(run, { type: 'tool/call', data: { callId: 'r', name: 'worker_report' } })
  assert.equal(changes, 2)
  live.local(run, { tool: 'Bash', waiting: true })
  live.local(run, undefined, true)
  assert.equal(changes, 3)
  live.local(run, { tool: 'Bash' })
  live.local(run, undefined, true)
  live.local(run, undefined)
  assert.equal(changes, 5)
  live.event(run, { type: 'turn/end' })
  assert.deepEqual(live.of(run), {})
  live.event(run, { type: 'user/message', time: 7 })
  assert.equal(live.of(run).asked, 7)
})

test('a failure code reads as words and a report keeps its own text', () => {
  for (const [code, label] of Object.entries(FAILURE_SHORT_LABELS)) assert.equal(workerSummary({ status: 'failed', report: { summary: code } }), label)
  assert.equal(workerSummary({ status: 'failed', report: { summary: 'constructor' } }), 'constructor')
  assert.equal(workerSummary({ status: 'completed', report: { summary: 'Done' } }), 'Done')
  assert.equal(workerSummary({ status: 'running' }), undefined)
})

test('the Bot form names a default model that is gone, and a CLI by its own name', () => {
  const form = defaultModel => render(WorkMode, { mode: 'router', roster: { ...rosterOf(owner), prefs: { workerConfig: { defaultModel } } }, actions, change() {} })
  assert.match(form('gone/old-model'), /old-model/)
  assert.doesNotMatch(form('local-claude-code/default'), />(?:CLI default|default)</)
})

test('a CLI Worker records its steps, live ones included, and marks a failed one once', () => {
  const at = { time: 5 }
  const said = (...content) => ({ type: 'assistant/message', data: { message: { content } }, ...at })
  const lines = workerHistory([said(
    { type: 'text', text: 'Looking.' },
    { type: 'reasoning', text: 'Hmm\n▸ Read `a.js`\n▸ npm test `SE  CRET`\n▸ npm test `SE  CRET` — failed\n' },
    { type: 'text', text: 'Done.' },
  )], text => text.replace('`SE  CRET`', '•••'))
  const end = { type: 'turn/end', data: { reason: { kind: 'completed' } } }
  assert.equal(workerReceipt([said({ type: 'text', text: 'Looking.' }, { type: 'reasoning', text: '▸ npm test\n' }, { type: 'text', text: 'Done.' }), end], undefined, text => text).summary, 'Done.')
  assert.deepEqual(lines.map(line => [line.role, line.text, line.ok]), [
    ['answer', 'Looking.', undefined], ['tool', 'Read a.js', true], ['tool', 'npm test •••', false], ['answer', 'Done.', undefined],
  ])
  const w = { id: 'w', runId: 'r' }
  const live = workerLive({ describe: () => ({}), changed() {} })
  live.local(w, { note: 'Read a.js' }, false, 'Read `a.js`')
  live.local(w, { note: 'npm test' }, false, 'npm test')
  assert.deepEqual(live.steps(w).map(step => step.ok), [true, undefined], 'the step under way is the live line')
  live.local(w, undefined)
  assert.deepEqual(live.steps(w).map(step => step.ok), [true, true])
  live.event(w, said({ type: 'text', text: 'Done.' }))
  assert.deepEqual(live.steps(w), [], 'the record has them now')
})

test('a new Worker tab takes the order and offers the usual model', () => {
  const bot = { ...owner, workerModel: 'p/m' }
  const roster = { ...rosterOf(bot), models: [{ ref: 'p/m', name: 'Usual', provider: 'p' }], prefs: { workerConfig: { profiles: [{ id: 'coding', name: 'Coding', model: 'p/m' }] } } }
  const html = render(WorkerPane, { tab: { id: 'new', title: 'New Worker Session' }, owner: bot, roster, actions, visible: true, onRow() {}, onBack() {} })
  assert.match(html, /New Worker Session/)
  assert.match(html, />Usual</)
  assert.match(html, /placeholder="What should be done\?"/)
})
