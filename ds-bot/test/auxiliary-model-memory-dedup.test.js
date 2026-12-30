import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { format } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { createRuntime } from '../index.js'
import { DICTIONARY, loadAllLocales } from '../src/client/i18n.js'
import { settingControls } from '../src/client/settings-intent-model.js'
import { searchHits } from '../src/client/settings-palette.js'
import { cleanup } from './cleanup.js'
import { fakeContext } from './fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  whaleStored: true,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', model: 'deepseek/v4', instructions: '', createdAt: 1 },
    b2: { id: 'b2', sessionId: 'b2', name: 'Writer', role: '写作', model: 'deepseek/v4', instructions: '', createdAt: 2 },
    p1: { id: 'p1', sessionId: 'p1', name: 'Secret', role: '隐私', model: 'deepseek/v4', private: true, instructions: '', createdAt: 3 },
    p2: { id: 'p2', sessionId: 'p2', name: 'InheritedSecret', role: '默认隐私', private: true, instructions: '', createdAt: 4 },
  },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

const ownChat = [
  { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Please remember this' }] } } },
  { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Saved.' }] } } } },
]

function start({ replies = [], providers = [{ id: 'deepseek', models: ['v4', 'flash', 'review'] }, { id: 'openai', models: ['gpt-mini'] }], config = {}, rooms = {}, privateArchives = [] } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-aux-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({ ...TEAM, rooms, privateArchives }))
  const ctx = fakeContext()
  const warnings = []
  ctx.logger.warn = (...args) => warnings.push(format(...args))
  const requests = []
  const byProvider = new Map(providers.map(p => [p.id, p.models]))
  Object.assign(ctx, {
    llm: {
      listProviders: () => providers.map(p => ({ id: p.id, name: p.id })),
      listModels: async provider => (byProvider.get(provider) ?? []).map(id => ({ id })),
      resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'off' }, { id: 'high' }] } }),
      async* stream(request) {
        requests.push({ provider: request.provider, model: request.model, purpose: request.purpose })
        const reply = await replies.shift()
        if (reply instanceof Error) throw reply
        const out = typeof reply === 'object' && reply !== null ? reply : { text: reply ?? '' }
        yield { type: 'text-delta', index: 0, text: out.text ?? '' }
        yield {
          type: 'finish',
          reason: {
            kind: out.finish ?? 'stop',
            ...(out.failure ? { failure: typeof out.failure === 'string' ? { message: out.failure } : out.failure } : {}),
          },
        }
      },
    },
    sessionController: {
      resolveAgent: async sessionId => ({ agent: { session: { id: sessionId, seq: ownChat.at(-1).event.seq + 1 } } }),
      selectModel: async () => {},
      page: async ({ beforeSeq, maxMessages }) => {
        const all = ownChat.filter(record => beforeSeq === undefined || record.event.seq < beforeSeq)
        const records = maxMessages === undefined ? all : all.slice(-maxMessages)
        return { records, hasMore: records.length < all.length }
      },
    },
    sessions: { messageProjections: [] },
    workspaceRegistry: { archiveSession: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  const rt = createRuntime(ctx, { home, ...config })
  const call = async (endpoint, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    return response.json()
  }
  const tool = (name, args, sessionId) => rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId } })
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { ctx, home, rt, call, tool, requests, warnings, stop }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 20))

async function waitFor(check, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await settle()
  }
  assert.ok(await check(), 'condition did not hold before timeout')
}

test('set-prefs validates, saves, clears auxiliaryModel and rejects local-agent refs', async (t) => {
  const { call, stop } = start()
  t.after(() => stop())

  const saved = await call('set-prefs', { auxiliaryModel: 'deepseek/flash' })
  assert.equal(saved.ok, true)
  assert.equal(saved.value.auxiliaryModel, 'deepseek/flash')

  const bad = await call('set-prefs', { auxiliaryModel: 'local-codex-cli/gpt-5' })
  assert.equal(bad.ok, false)
  assert.match(bad.error?.message ?? String(bad.error), /Choose a model API for auxiliary tasks/)
  assert.equal((await call('state', {})).value.prefs.auxiliaryModel, 'deepseek/flash')

  const cleared = await call('set-prefs', { auxiliaryModel: null })
  assert.equal(cleared.ok, true)
  assert.equal(cleared.value.auxiliaryModel, undefined)
})

test('auxiliaryModel routes summary, memory-ask, and review fallback while respecting memoryReviewModel precedence and Private Bot isolation', async (t) => {
  const replies = [
    // 1. Writer summary -> uses auxiliaryModel (openai/gpt-mini)
    'Writer summary text.',
    // 2. Writer memory-ask -> uses auxiliaryModel (openai/gpt-mini)
    JSON.stringify({ reply: 'You like espresso.', changes: [] }),
    // 3. Writer automatic memory review (no memoryReviewModel set) -> falls back to auxiliaryModel (openai/gpt-mini)
    JSON.stringify({ changes: [] }),
    // 4. Writer automatic memory review after setting explicit memoryReviewModel -> uses deepseek/review
    JSON.stringify({ changes: [] }),
    // 5. Private Bot summary with cross-provider auxiliaryModel (openai/gpt-mini) -> stays on own provider (deepseek/v4)
    'Private summary text.',
    // 6. Private Bot summary with same-provider auxiliaryModel (deepseek/flash) -> allowed!
    'Private flash summary.',
  ]
  const { ctx, call, tool, requests, stop } = start({ replies, config: { memoryReviewDelayMs: 0 } })
  t.after(() => stop())

  await tool('bot_remember', { text: 'Likes espresso' }, 'b2')
  await tool('bot_remember', { text: 'Top secret preference' }, 'p1')
  assert.equal((await call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)

  // 1. Summary on b2
  await call('memory-view', { botId: 'b2', summarize: true })
  await waitFor(async () => (await call('memory-view', { botId: 'b2' })).value.summarizing === false)
  assert.equal((await call('memory-view', { botId: 'b2' })).value.summary?.text, 'Writer summary text.')

  // 2. Ask on b2
  const askRes = await call('memory-ask', { botId: 'b2', text: 'What coffee do I drink?' })
  assert.equal(askRes.ok, true)
  assert.equal(askRes.value.reply, 'You like espresso.')

  // 3. Memory review on b2 falls back to auxiliaryModel when memoryReviewModel is unset
  ctx.emit('agent/status', { agent: { id: 'b2' }, status: 'idle' })
  await waitFor(() => requests.length >= 3)

  // 4. Explicit memoryReviewModel takes precedence over auxiliaryModel (use m1 whose review cursor is fresh)
  assert.equal((await call('set-prefs', { memoryReviewModel: 'deepseek/review' })).ok, true)
  ctx.emit('agent/status', { agent: { id: 'm1' }, status: 'idle' })
  await waitFor(() => requests.length >= 4)

  // 5. Private Bot p1 must NOT send summary to cross-provider openai/gpt-mini
  await call('memory-view', { botId: 'p1', summarize: true })
  await waitFor(async () => (await call('memory-view', { botId: 'p1' })).value.summarizing === false)
  assert.equal((await call('memory-view', { botId: 'p1' })).value.summary?.text, 'Private summary text.')

  // 6. Private Bot p1 CAN use same-provider deepseek/flash auxiliaryModel
  assert.equal((await call('set-prefs', { auxiliaryModel: 'deepseek/flash' })).ok, true)
  await call('memory-view', { botId: 'p1', regenerate: true })
  await waitFor(async () => (await call('memory-view', { botId: 'p1' })).value.summarizing === false)
  assert.equal((await call('memory-view', { botId: 'p1' })).value.summary?.text, 'Private flash summary.')

  assert.deepEqual(
    requests.map(r => `${r.provider}/${r.model}`),
    [
      'openai/gpt-mini',
      'openai/gpt-mini',
      'openai/gpt-mini',
      'deepseek/review',
      'deepseek/v4',
      'deepseek/flash',
    ],
  )
})

test('Private Bot inheriting default model fails closed against cross-provider auxiliaryModel', async (t) => {
  const replies = ['Inherited private summary.']
  const { call, tool, requests, stop } = start({ replies })
  t.after(() => stop())

  await tool('bot_remember', { text: 'Confidential inherited-model preference' }, 'p2')
  assert.equal((await call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)

  await call('memory-view', { botId: 'p2', summarize: true })
  await waitFor(async () => (await call('memory-view', { botId: 'p2' })).value.summarizing === false)
  assert.equal((await call('memory-view', { botId: 'p2' })).value.summary?.text, 'Inherited private summary.')
  // p2 has neither bot.model nor bot.appliedModel, so auxiliaryModelRoute must fail closed and NOT send to openai/gpt-mini!
  assert.deepEqual(requests.map(r => `${r.provider}/${r.model}`), ['deepseek/v4'])
})

test('memory-ask, summary, and memory review fallback transparently fall back on errors or unparseable replies, and skip duplicate call when auxiliaryModel equals Bot own model', async (t) => {
  const replies = [
    // 1. Auxiliary model fails on memory-ask
    { text: '', finish: 'error', failure: '503 Service Unavailable' },
    // 2. Transparent fallback to Bot own model (deepseek/v4) succeeds
    JSON.stringify({ reply: 'Recovered via own model.', changes: [] }),
    // 3. Auxiliary model returns broken truncated JSON on memory-ask -> falls back to Bot own model!
    '{"reply": "truncated json without closing',
    JSON.stringify({ reply: 'Recovered from broken ask JSON.', changes: [] }),
    // 3b. Auxiliary model returns unlabeled fenced broken JSON on memory-ask -> falls back to Bot own model!
    '```\n{"reply": "You use Neovim", "changes": [}\n```',
    JSON.stringify({ reply: 'Recovered from unlabeled fenced JSON.', changes: [] }),
    // 3c. Auxiliary model returns prose preamble + broken ```json fence -> falls back to Bot own model!
    'Here is the answer:\n```json\n{"reply": "broken", "changes": [\n```',
    JSON.stringify({ reply: 'Recovered from preamble fenced JSON.', changes: [] }),
    // 3d. Auxiliary model wraps broken JSON in a ```javascript fence -> falls back to Bot own model!
    '```javascript\n{"reply": "broken js fence", "changes": [}\n```',
    JSON.stringify({ reply: 'Recovered from javascript fenced JSON.', changes: [] }),
    // 4. Auxiliary model returns unparseable non-JSON on automatic memory review -> falls back to Bot own model!
    'Sorry, I cannot format JSON right now.',
    JSON.stringify({ changes: [{ op: 'add', text: 'Prefers concise release checklists' }] }),
    // 5. Same-route guard: auxiliaryModel === Bot own model (deepseek/v4) fails -> called ONCE, NOT twice!
    { text: '', finish: 'error', failure: '503 own model down' },
    // 6. Inherited catalog-default Bot (no bot.model/appliedModel/defaultBotModel) with auxiliaryModel === defaultModel -> called ONCE!
    { text: '', finish: 'error', failure: '503 inherited catalog default down' },
  ]
  const { ctx, call, tool, requests, warnings, stop } = start({ replies, config: { memoryReviewDelayMs: 0 } })
  t.after(() => stop())

  await tool('bot_remember', { text: 'Uses Neovim for editing' }, 'b2')
  assert.equal((await call('set-prefs', { auxiliaryModel: 'deepseek/flash' })).ok, true)

  // Error fallback on memory-ask
  const res = await call('memory-ask', { botId: 'b2', text: 'What editor?' })
  assert.equal(res.ok, true)
  assert.equal(res.value.reply, 'Recovered via own model.')

  // Unparseable JSON fallback on memory-ask (raw, unlabeled fence, preamble + labeled fence, and ```javascript fence)
  const res2 = await call('memory-ask', { botId: 'b2', text: 'What editor again?' })
  assert.equal(res2.ok, true)
  assert.equal(res2.value.reply, 'Recovered from broken ask JSON.')

  const res2b = await call('memory-ask', { botId: 'b2', text: 'What editor unlabeled fence?' })
  assert.equal(res2b.ok, true)
  assert.equal(res2b.value.reply, 'Recovered from unlabeled fenced JSON.')

  const res2c = await call('memory-ask', { botId: 'b2', text: 'What editor preamble fence?' })
  assert.equal(res2c.ok, true)
  assert.equal(res2c.value.reply, 'Recovered from preamble fenced JSON.')

  const res2d = await call('memory-ask', { botId: 'b2', text: 'What editor javascript fence?' })
  assert.equal(res2d.ok, true)
  assert.equal(res2d.value.reply, 'Recovered from javascript fenced JSON.')

  // Unparseable reply fallback on automatic memory review actually persists the fallback review's entry!
  ctx.emit('agent/status', { agent: { id: 'b2' }, status: 'idle' })
  await waitFor(() => requests.length >= 12)
  await waitFor(async () => (await call('memory-view', { botId: 'b2' })).value.entries.some(e => e.text.includes('concise release checklists')))

  // Same-route guard: when auxiliaryModel === Bot own model (deepseek/v4), a failure must NOT call deepseek/v4 twice!
  assert.equal((await call('set-prefs', { auxiliaryModel: 'deepseek/v4' })).ok, true)
  const beforeSameRoute = requests.length
  const failedSame = await call('memory-ask', { botId: 'b2', text: 'Will fail once' })
  assert.equal(failedSame.ok, false)
  assert.equal(requests.length - beforeSameRoute, 1, 'must NOT retry the exact same route twice when auxiliaryModel === bot.model')

  // Inherited catalog-default Bot (p2 has no bot.model / appliedModel / defaultBotModel; catalog default is deepseek/v4)
  // must ALSO skip duplicate retry when auxiliaryModel === deepseek/v4!
  const beforeInherited = requests.length
  const failedInherited = await call('memory-ask', { botId: 'p2', text: 'Will also fail once' })
  assert.equal(failedInherited.ok, false)
  assert.equal(requests.length - beforeInherited, 1, 'inherited catalog-default Bot must NOT retry the exact same route twice')

  assert.deepEqual(
    requests.map(r => `${r.provider}/${r.model}`),
    [
      'deepseek/flash', 'deepseek/v4',
      'deepseek/flash', 'deepseek/v4',
      'deepseek/flash', 'deepseek/v4',
      'deepseek/flash', 'deepseek/v4',
      'deepseek/flash', 'deepseek/v4',
      'deepseek/flash', 'deepseek/v4',
      'deepseek/v4',
      'deepseek/v4',
    ],
  )
  assert.ok(warnings.some(line => /auxiliary model deepseek\/flash failed/.test(line)))
  assert.ok(warnings.some(line => /auxiliary model deepseek\/flash returned unparseable reply/.test(line)))
})

test('autoRecallAsync skips entries already injected by MEMORY_UPDATE_SOURCE in the current epoch', async (t) => {
  const { ctx, home, call, tool, stop } = start()
  t.after(() => stop())

  const preStep = ctx.listeners.get('agent/pre-step').find(listener => /isGroupMemory|memoryUpdate/.test(String(listener)))
  assert.ok(preStep, 'memory pre-step listener should be installed')

  // Warm-up step on b2 so it freezes its own memory snapshot & initial watermark.
  const warmupUser = createUserMessage({
    content: [{ type: 'text', text: 'Hello' }],
    source: { kind: 'user' },
  })
  const warmupDecision = await preStep(
    { agent: { id: 'b2', session: { deriveMessages: () => [warmupUser] } }, messages: [warmupUser], step: 1, signal: AbortSignal.timeout(10_000) },
    async () => ({ kind: 'enter', messages: [] }),
  )
  const rawSnap = warmupDecision.messages.find(m => m.source?.kind === 'ds-bot-own-memory')
  assert.ok(rawSnap, 'warm-up step should emit ds-bot-own-memory snapshot')
  // Simulate a 2%-window-capped snapshot (which includes the omitted-entries marker so
  // autoRecallAsync also scans omitted MEMORY.md entries).
  const ownSnap = createUserMessage({
    content: [{ type: 'text', text: `${rawSnap.content[0].text}\n## Team memory\n(1 more entries are saved here; bot_recall finds them.)` }],
    source: rawSnap.source,
  })
  // Establish b2's update cursor before m1 writes.
  await preStep(
    { agent: { id: 'b2', session: { deriveMessages: () => [ownSnap, warmupUser] } }, messages: [warmupUser], step: 1, signal: AbortSignal.timeout(10_000) },
    async () => ({ kind: 'enter', messages: [] }),
  )
  await settle()

  // Another Bot (m1) saves an always-resident team memory entry; b2 receives it via MEMORY_UPDATE_SOURCE.
  await tool('bot_remember', { text: 'Deploy pipeline uses blue-green canary rollout on Kubernetes clusters', scope: 'team', always: true }, 'm1')

  const userTurn = createUserMessage({
    content: [{ type: 'text', text: 'How does our Kubernetes blue-green canary rollout deploy pipeline work?' }],
    source: { kind: 'user' },
  })

  // Step 2: b2 receives ds-bot-memory-update; same-step autoRecallAsync must NOT duplicate the same entry.
  const decision1 = await preStep(
    { agent: { id: 'b2', session: { deriveMessages: () => [ownSnap, warmupUser, userTurn] } }, messages: [userTurn], step: 2, signal: AbortSignal.timeout(10_000) },
    async () => ({ kind: 'enter', messages: [userTurn] }),
  )
  const updateMsg = decision1.messages.find(m => m.source?.kind === 'ds-bot-memory-update')
  const recallMsg1 = decision1.messages.find(m => m.source?.kind === 'ds-bot-memory-recall')

  assert.ok(updateMsg, 'new always-resident team entry should be delivered via ds-bot-memory-update')
  assert.equal(typeof updateMsg.source.epoch, 'number', 'update message should record current epoch')
  assert.ok(Array.isArray(updateMsg.source.shownKeys) && updateMsg.source.shownKeys.length === 1, 'update message should record scope+content shownKeys')
  assert.ok(updateMsg.source.shownKeys[0].startsWith('team|'), 'shownKey must be scope-namespaced')
  assert.equal(recallMsg1, undefined, 'same-step autoRecallAsync must NOT re-inject an entry already delivered by ds-bot-memory-update')

  // Step 3: updateMsg is in session history (same epoch); asking again must still NOT duplicate it via recall.
  const decision2 = await preStep(
    { agent: { id: 'b2', session: { deriveMessages: () => [ownSnap, warmupUser, userTurn, updateMsg, userTurn] } }, messages: [userTurn], step: 3, signal: AbortSignal.timeout(10_000) },
    async () => ({ kind: 'enter', messages: [userTurn] }),
  )
  const recallMsg2 = decision2.messages.find(m => m.source?.kind === 'ds-bot-memory-recall')
  assert.equal(recallMsg2, undefined, 'historical ds-bot-memory-update in current epoch must deduplicate autoRecallAsync')

  // Step 4 (REAL, non-vacuous): Move that exact resident team entry to a topic (`memory-layer`)
  // and edit its text in place (`memory-edit`), verifying on disk that the EXACT SAME entryId
  // is preserved, then prove autoRecallAsync recalls the edited text because the text fingerprint changed!
  const [origScope, origId] = updateMsg.source.shownKeys[0].split('|')
  assert.equal(origScope, 'team')
  const origText = 'Deploy pipeline uses blue-green canary rollout on Kubernetes clusters'
  const movedRes = await call('memory-layer', { botId: 'm1', text: origText, always: false })
  assert.equal(movedRes.ok, true, `memory-layer failed: ${JSON.stringify(movedRes)}`)
  const sharedTopicPath = join(home, 'memory', 'team', 'shared.md')
  assert.ok(readFileSync(sharedTopicPath, 'utf8').includes(`id: ${origId}`), 'memory-layer must preserve exact entryId on disk')

  const editedText = 'Deploy pipeline uses ArgoCD GitOps rollout on Kubernetes clusters'
  const editedRes = await call('memory-edit', { botId: 'm1', scope: 'team', topic: 'shared', text: origText, next: editedText })
  assert.equal(editedRes.ok, true, `memory-edit failed: ${JSON.stringify(editedRes)}`)
  const editedDisk = readFileSync(sharedTopicPath, 'utf8')
  assert.ok(editedDisk.includes(`id: ${origId}`), 'memory-edit must preserve the EXACT same entryId on disk (non-vacuous proof)')
  assert.ok(editedDisk.includes(editedText))

  const editedTurn = createUserMessage({
    content: [{ type: 'text', text: 'How does our Kubernetes ArgoCD GitOps rollout deploy pipeline work?' }],
    source: { kind: 'user' },
  })
  const decisionEdited = await preStep(
    { agent: { id: 'b2', session: { deriveMessages: () => [ownSnap, warmupUser, userTurn, updateMsg, editedTurn] } }, messages: [editedTurn], step: 4, signal: AbortSignal.timeout(10_000) },
    async () => ({ kind: 'enter', messages: [editedTurn] }),
  )
  const recallEdited = decisionEdited.messages.find(m => m.source?.kind === 'ds-bot-memory-recall')
  assert.ok(recallEdited, 'edited entry with changed text must remain eligible for recall even when entryId is identical')
  assert.match(recallEdited.content[0].text, /ArgoCD GitOps rollout/)

  // Step 5 (REAL, non-vacuous cross-scope collision proof): read the REAL entryId and REAL text hash
  // of b2's personal entry, inject a team-scoped shownKey with the EXACT SAME entryId AND EXACT SAME
  // text hash, and prove: (a) team|<id>|<hash> does NOT suppress bot:b2 recall, while (b) bot:b2|<id>|<hash> DOES!
  const personalText = 'Personal Kubernetes cluster credential rotation notes'
  await tool('bot_remember', { text: personalText, topic: 'personal' }, 'b2')
  const personalDisk = readFileSync(join(home, 'memory', 'bots', 'b2', 'personal.md'), 'utf8')
  const personalIdMatch = /\bid:\s*([a-z0-9]+)/i.exec(personalDisk)
  assert.ok(personalIdMatch, `expected real entryId on disk in personal.md, got: ${personalDisk}`)
  const personalId = personalIdMatch[1]
  const personalHash = createHash('sha256').update(personalText).digest('hex').slice(0, 12)

  const botPersonalTurn = createUserMessage({
    content: [{ type: 'text', text: 'What are my personal Kubernetes cluster credential rotation notes?' }],
    source: { kind: 'user' },
  })
  const collidingTeamUpdate = createUserMessage({
    content: [{ type: 'text', text: 'colliding team update' }],
    source: { kind: 'ds-bot-memory-update', form: 'snapshot', epoch: 0, shownKeys: [`team|${personalId}|${personalHash}`] },
  })
  const decisionCrossScope = await preStep(
    { agent: { id: 'b2', session: { deriveMessages: () => [ownSnap, warmupUser, collidingTeamUpdate, botPersonalTurn] } }, messages: [botPersonalTurn], step: 5, signal: AbortSignal.timeout(10_000) },
    async () => ({ kind: 'enter', messages: [botPersonalTurn] }),
  )
  const recallCrossScope = decisionCrossScope.messages.find(m => m.source?.kind === 'ds-bot-memory-recall')
  assert.ok(recallCrossScope, 'team-scoped shownKey with IDENTICAL id and text hash must NOT suppress bot:b2 recall')
  assert.match(recallCrossScope.content[0].text, /credential rotation notes/)

  // Control: same exact id + hash under matching scope `bot:b2` MUST suppress it!
  const matchingBotUpdate = createUserMessage({
    content: [{ type: 'text', text: 'matching bot update' }],
    source: { kind: 'ds-bot-memory-update', form: 'snapshot', epoch: 0, shownKeys: [`bot:b2|${personalId}|${personalHash}`] },
  })
  const decisionSameScope = await preStep(
    { agent: { id: 'b2', session: { deriveMessages: () => [ownSnap, warmupUser, matchingBotUpdate, botPersonalTurn] } }, messages: [botPersonalTurn], step: 6, signal: AbortSignal.timeout(10_000) },
    async () => ({ kind: 'enter', messages: [botPersonalTurn] }),
  )
  assert.equal(decisionSameScope.messages.find(m => m.source?.kind === 'ds-bot-memory-recall'), undefined, 'control: matching bot:b2 scope with exact id+hash must suppress recall')

  // Control check (non-vacuous): WITHOUT updateMsg in history, autoRecallAsync DOES recall that omitted/topic entry!
  const decisionControl = await preStep(
    { agent: { id: 'b2', session: { deriveMessages: () => [ownSnap, warmupUser, editedTurn] } }, messages: [editedTurn], step: 7, signal: AbortSignal.timeout(10_000) },
    async () => ({ kind: 'enter', messages: [editedTurn] }),
  )
  const recallControl = decisionControl.messages.find(m => m.source?.kind === 'ds-bot-memory-recall')
  assert.ok(recallControl, 'control check: without MEMORY_UPDATE_SOURCE in history, autoRecallAsync must recall the entry')
  assert.match(recallControl.content[0].text, /ArgoCD GitOps rollout/)
})

test('parts.js steward routes to auxiliaryModel with transparent fallback on error', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-steward-aux-'))
  cleanup(t, () => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const root = new Context()
  await mountAgentLoopTestDependencies(root)
  await root.plugin(TokenMeter)
  await root.plugin(BasicCompactionEngine)

  const stewardCalls = []
  let auxMode = 'error'

  class StewardAuxAdapter extends LlmAdapter {
    providerInfo() { return { id: 'mock', name: 'mock' } }
    async listModels() { return [{ id: 'big', name: 'big' }, { id: 'mini', name: 'mini' }] }
    async resolveModel(provider, id) {
      return {
        provider,
        id,
        name: id,
        inputModalities: ['text'],
        context: { contextWindow: 12_000 },
        defaultMaxTokens: 1_000,
        reasoning: { defaultEffort: 'high', efforts: [{ id: 'off', name: 'Off' }, { id: 'high', name: 'High' }] },
      }
    }
    async *stream(req) {
      if (req.purpose === 'steward') {
        stewardCalls.push(`${req.provider}/${req.model}`)
        if (req.model === 'mini' && auxMode === 'error') {
          auxMode = 'unparseable'
          yield { type: 'finish', reason: { kind: 'error', failure: { message: '503 auxiliary overloaded' } } }
          return
        }
        if (req.model === 'mini' && auxMode === 'unparseable') {
          auxMode = 'ok'
          const garbage = 'Sorry, I am not sure what JSON you want.'
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: garbage }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: garbage } }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        const text = JSON.stringify({ action: 'compact', reason: 'task still in progress' })
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const text = 'word '.repeat(6_000)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'usage', usage: { inputTokens: 6_500, outputTokens: 500, totalTokens: 7_000 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  root.llm.registerAdapter(['mock'], new StewardAuxAdapter())
  await mountAgentLoopTestHarness(root)
  const { agents } = await new Promise(resolve => root.inject(['agents'], resolve))
  root.provide('sessionTitle', { setTitle: async () => {}, rename: async () => {} })
  root.provide('workspaceRegistry', {
    archiveSession: async () => {},
    unarchiveSession: async () => {},
    resolveByPath: async () => ({ id: 'ws-1', path: home }),
    create: async () => ({ id: 'ws-1', path: home }),
    get: () => ({ id: 'ws-1', path: home }),
    list: () => [{ id: 'ws-1', path: home }],
    listAll: async () => [{ id: 'ws-1', path: home }],
  })
  root.provide('connection', { fetch: { register: () => () => {} } })
  root.provide('sessionController', {
    resolveAgent: async () => undefined,
    selectModel: async () => {},
    page: async () => ({ records: [], hasMore: false }),
  })
  await new Promise(resolve => root.inject(['sessionTitle', 'workspaceRegistry', 'connection', 'sessionController'], resolve))

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    workspaceId: 'ws-1',
    mainBotIds: ['b1'],
    revision: 1,
    prefs: { auxiliaryModel: 'mock/mini' },
    bots: { b1: { id: 'b1', sessionId: 'b1', name: 'Main', role: 'Main', instructions: '', createdAt: 1, model: 'mock/big' } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const rt = createRuntime(root, { home, checkRatio: 0.5, scheduleAttachWaitMs: 0 })
  await rt.load()
  const { agent } = await agents.create({
    sessionId: 'b1',
    agentOptions: { provider: 'mock', model: 'big', maxTokens: 1_000, reasoningEffort: 'high' },
    meta: { cwd: home },
  })
  cleanup(t, async () => { await root.fiber.dispose() })

  const runTurn = async (text) => {
    const done = new Promise((resolve) => {
      const off = root.on('agent/status', ({ agent: a, status }) => {
        if (a.id === agent.id && status === 'idle') { off(); resolve() }
      })
    })
    agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    await done
  }

  // Turn 1: steward tries mock/mini, fails with 503, transparently falls back to mock/big!
  await runTurn('Trigger context check 1')
  await waitFor(() => stewardCalls.length >= 2)
  assert.deepEqual(stewardCalls, ['mock/mini', 'mock/big'])

  // Turn 2: mock/mini emits unparseable non-JSON reply -> transparently falls back to mock/big!
  await runTurn('Trigger context check 2')
  await waitFor(() => stewardCalls.length >= 4)
  assert.deepEqual(stewardCalls, ['mock/mini', 'mock/big', 'mock/mini', 'mock/big'])

  // Turn 3: mock/mini succeeds directly with schema-valid `compact` decision -> NO fallback to mock/big!
  await runTurn('Trigger context check 3')
  await waitFor(() => stewardCalls.length >= 5)
  assert.deepEqual(stewardCalls, ['mock/mini', 'mock/big', 'mock/mini', 'mock/big', 'mock/mini'])
})

test('askSteward enforces fail-closed Private Bot provider isolation across taskOwners, parentSession chains, and unknown sessions', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-steward-priv-'))
  cleanup(t, () => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const root = new Context()
  await mountAgentLoopTestDependencies(root)
  await root.plugin(TokenMeter)
  await root.plugin(BasicCompactionEngine)
  const stewardCalls = []

  class DualProviderAdapter extends LlmAdapter {
    constructor(pid, models) {
      super()
      this.pid = pid
      this.models = models
    }
    providerInfo() { return { id: this.pid, name: this.pid } }
    async listModels() {
      return this.models.map(id => ({
        provider: this.pid,
        id,
        name: id,
        inputModalities: ['text'],
        context: { contextWindow: 12_000 },
        defaultMaxTokens: 1_000,
      }))
    }
    async resolveModel(provider, id) {
      return {
        provider,
        id,
        name: id,
        inputModalities: ['text'],
        context: { contextWindow: 12_000 },
        defaultMaxTokens: 1_000,
        reasoning: { defaultEffort: 'high', efforts: [{ id: 'off', name: 'Off' }, { id: 'high', name: 'High' }] },
      }
    }
    async *stream(req) {
      if (req.purpose === 'steward') {
        stewardCalls.push(`${req.provider}/${req.model}`)
        const text = JSON.stringify({ action: 'compact', reason: 'task still in progress' })
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const text = 'word '.repeat(6_000)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'usage', usage: { inputTokens: 6_500, outputTokens: 500, totalTokens: 7_000 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  root.llm.registerAdapter(['mock'], new DualProviderAdapter('mock', ['big', 'mini']))
  root.llm.registerAdapter(['auxprov'], new DualProviderAdapter('auxprov', ['mini']))
  await mountAgentLoopTestHarness(root)
  const { agents } = await new Promise(resolve => root.inject(['agents'], resolve))
  root.provide('sessionTitle', { setTitle: async () => {}, rename: async () => {} })
  root.provide('workspaceRegistry', {
    archiveSession: async () => {},
    unarchiveSession: async () => {},
    resolveByPath: async () => ({ id: 'ws-1', path: home }),
    create: async () => ({ id: 'ws-1', path: home }),
    get: () => ({ id: 'ws-1', path: home }),
    list: () => [{ id: 'ws-1', path: home }],
    listAll: async () => [{ id: 'ws-1', path: home }],
  })
  root.provide('connection', { fetch: { register: () => () => {} } })
  root.provide('sessionController', {
    resolveAgent: async () => undefined,
    selectModel: async () => {},
    page: async () => ({ records: [], hasMore: false }),
  })
  await new Promise(resolve => root.inject(['sessionTitle', 'workspaceRegistry', 'connection', 'sessionController'], resolve))

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    workspaceId: 'ws-1',
    mainBotIds: ['b1'],
    revision: 1,
    prefs: { auxiliaryModel: 'auxprov/mini' },
    bots: {
      b1: { id: 'b1', sessionId: 'b1', name: 'Main', role: 'Main', instructions: '', createdAt: 1, model: 'mock/big' },
      p1: {
        id: 'p1',
        sessionId: 'p1',
        name: 'Vault',
        role: 'Vault',
        instructions: '',
        createdAt: 2,
        model: 'mock/big',
        private: true,
      },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const rt = createRuntime(root, { home, checkRatio: 0.5, scheduleAttachWaitMs: 0 })
  await rt.load()
  await rt.save()
  cleanup(t, async () => { await root.fiber.dispose() })

  // Keep synthetic taskOwners-only entries stable even if a background save() runs
  // indexSessions() (which clears and rebuilds taskOwners from persisted state.bots).
  const syntheticTaskOwners = new Map()
  const origTaskOwnersGet = rt.taskOwners.get.bind(rt.taskOwners)
  const origTaskOwnersHas = rt.taskOwners.has.bind(rt.taskOwners)
  rt.taskOwners.get = id => origTaskOwnersGet(id) ?? syntheticTaskOwners.get(id)
  rt.taskOwners.has = id => origTaskOwnersHas(id) || syntheticTaskOwners.has(id)

  // Allow synthetic taskOwners-only / subagent / orphan / archived-private sessions to enter
  // the real agent/status -> checkContext -> decide -> askSteward pipeline while keeping
  // rt.selfOf(id) strictly `undefined` for them.
  const syntheticSessions = new Set(['task-priv-only', 'sub-priv-1', 'orphan-unowned-session', 'task-pub-only', 'archived-priv-session'])
  const origIsBotSession = rt.isBotSession
  rt.isBotSession = id => origIsBotSession(id) || syntheticSessions.has(id)

  const runTurnOn = async (agent, text) => {
    const done = new Promise((resolve) => {
      const off = root.on('agent/status', ({ agent: a, status }) => {
        if (a.id === agent.id && status === 'idle') { off(); resolve() }
      })
    })
    agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    await done
  }

  // 1A) Live Private Bot foreground session (indexed in chatOwners):
  // MUST NOT leak to cross-provider auxprov/mini!
  const { agent: privFgAgent } = await agents.create({
    sessionId: 'p1',
    agentOptions: { provider: 'mock', model: 'big', maxTokens: 1_000, reasoningEffort: 'high' },
    meta: { cwd: home },
  })
  await runTurnOn(privFgAgent, 'Live private foreground work')
  await waitFor(() => stewardCalls.length >= 1)
  assert.deepEqual(stewardCalls, ['mock/big'], 'Live Private Bot session must NOT send steward prompt to cross-provider auxprov/mini')

  // 1B) Private Bot task session registered ONLY in taskOwners (selfOf returns undefined):
  // MUST NOT leak to cross-provider auxprov/mini!
  const privTaskId = 'task-priv-only'
  syntheticTaskOwners.set(privTaskId, { botId: 'p1', taskId: 't-priv' })
  assert.equal(rt.selfOf(privTaskId), undefined, 'precondition: selfOf does not include taskOwners')
  const { agent: privTaskAgent } = await agents.create({
    sessionId: privTaskId,
    agentOptions: { provider: 'mock', model: 'big', maxTokens: 1_000, reasoningEffort: 'high' },
    meta: { cwd: home },
  })
  await runTurnOn(privTaskAgent, 'Private background task work')
  await waitFor(() => stewardCalls.length >= 2)
  assert.deepEqual(stewardCalls, ['mock/big', 'mock/big'], 'Private Bot taskOwners-only session must NOT send steward prompt to cross-provider auxprov/mini')

  // 2) Subagent session whose parentSession is the Private Bot task session:
  // MUST follow parentSession and block cross-provider auxprov/mini!
  const { agent: privSubAgent } = await agents.create({
    sessionId: 'sub-priv-1',
    agentOptions: { provider: 'mock', model: 'big', maxTokens: 1_000, reasoningEffort: 'high' },
    meta: { cwd: home, parentSession: privTaskId },
  })
  await runTurnOn(privSubAgent, 'Private subagent work')
  await waitFor(() => stewardCalls.length >= 3)
  assert.deepEqual(stewardCalls, ['mock/big', 'mock/big', 'mock/big'], 'Private Bot subagent must NOT leak to cross-provider auxprov/mini')

  // 3) Unknown / unowned session: MUST fail closed and stay on own provider!
  const { agent: orphanAgent } = await agents.create({
    sessionId: 'orphan-unowned-session',
    agentOptions: { provider: 'mock', model: 'big', maxTokens: 1_000, reasoningEffort: 'high' },
    meta: { cwd: home },
  })
  await runTurnOn(orphanAgent, 'Unowned session work')
  await waitFor(() => stewardCalls.length >= 4)
  assert.deepEqual(stewardCalls, ['mock/big', 'mock/big', 'mock/big', 'mock/big'], 'Unknown session ownership must fail closed for cross-provider auxiliaryModel')

  // 4) Control: non-private Bot task session registered ONLY in taskOwners CAN use cross-provider auxprov/mini!
  const pubTaskId = 'task-pub-only'
  syntheticTaskOwners.set(pubTaskId, { botId: 'b1', taskId: 't-pub' })
  const { agent: pubTaskAgent } = await agents.create({
    sessionId: pubTaskId,
    agentOptions: { provider: 'mock', model: 'big', maxTokens: 1_000, reasoningEffort: 'high' },
    meta: { cwd: home },
  })
  await runTurnOn(pubTaskAgent, 'Public background task work')
  await waitFor(() => stewardCalls.length >= 5)
  assert.deepEqual(stewardCalls, ['mock/big', 'mock/big', 'mock/big', 'mock/big', 'auxprov/mini'], 'Non-private Bot task session should use cross-provider auxprov/mini')

  // 5) Control: Private Bot task session CAN use a same-provider auxiliary model (mock/mini)!
  rt.state.prefs.auxiliaryModel = 'mock/mini'
  await runTurnOn(privTaskAgent, 'Private background task same-provider follow-up')
  await waitFor(() => stewardCalls.length >= 6)
  assert.deepEqual(stewardCalls, ['mock/big', 'mock/big', 'mock/big', 'mock/big', 'auxprov/mini', 'mock/mini'], 'Private Bot task session may use same-provider mock/mini')

  // 6) Deleted/archived Private Bot stored only in state.privateArchives (rt.botOf === undefined):
  // MUST fail closed and NEVER send steward prompt to cross-provider auxprov/mini!
  rt.state.prefs.auxiliaryModel = 'auxprov/mini'
  rt.state.privateArchives = [{ id: 'p_deleted', name: 'DeletedVault', sessionIds: ['archived-priv-session'] }]
  syntheticTaskOwners.set('archived-priv-session', { botId: 'p_deleted', taskId: 't-del' })
  const { agent: archivedPrivAgent } = await agents.create({
    sessionId: 'archived-priv-session',
    agentOptions: { provider: 'mock', model: 'big', maxTokens: 1_000, reasoningEffort: 'high' },
    meta: { cwd: home },
  })
  await runTurnOn(archivedPrivAgent, 'Archived private bot lingering work')
  await waitFor(() => stewardCalls.length >= 7)
  assert.deepEqual(stewardCalls, ['mock/big', 'mock/big', 'mock/big', 'mock/big', 'auxprov/mini', 'mock/mini', 'mock/big'], 'Deleted/archived Private Bot must fail closed for cross-provider auxiliaryModel')
})

test('legacy recall without shownKeys verifies entry text so 4-hex ID collisions across scopes never suppress unseen facts', async (t) => {
  const { ctx, tool, home, stop } = start()
  t.after(() => stop())

  const preStep = ctx.listeners.get('agent/pre-step').find(listener => /isGroupMemory|memoryUpdate/.test(String(listener)))
  assert.ok(preStep, 'memory pre-step listener should be installed')

  const teamText = 'Deployment freeze begins every Friday at 17:00 UTC for production clusters'
  await tool('bot_remember', { text: teamText, scope: 'team', topic: 'release' }, 'm1')
  const topicPath = join(home, 'memory', 'team', 'release.md')
  const idMatch = /\bid:\s*([a-z0-9]+)/i.exec(readFileSync(topicPath, 'utf8'))
  assert.ok(idMatch, 'expected real 4-hex entry id on disk in release.md')
  const realTeamId = idMatch[1]

  const agent = {
    id: 'b2',
    session: { deriveMessages: () => [] },
  }
  const trigger = createUserMessage({
    content: [{ type: 'text', text: 'When does the deployment freeze begin for production clusters?' }],
    source: { kind: 'user' },
  })

  // 1) Legacy recall message carries the SAME 4-hex ID (`realTeamId`) from another scope
  // with DIFFERENT text: MUST NOT suppress the unseen team memory!
  const collidingLegacy = createUserMessage({
    content: [{ type: 'text', text: 'Memories recalled for this message:\n- (own · notes) Unrelated personal preference with same 4-hex id' }],
    source: { kind: 'ds-bot-memory-recall', form: 'snapshot', epoch: 0, ids: [realTeamId] },
  })
  agent.session.deriveMessages = () => [collidingLegacy]
  const res1 = await preStep(
    { agent, messages: [trigger], step: 1, signal: AbortSignal.timeout(10_000) },
    async () => ({ kind: 'enter', messages: [trigger] }),
  )
  const recalled1 = res1.messages.find(m => m.source?.kind === 'ds-bot-memory-recall')
  assert.ok(recalled1, 'colliding 4-hex legacy id with different text must NOT suppress unseen team memory')
  assert.match(recalled1.content[0].text, /Deployment freeze begins every Friday/)

  // 2) Control: legacy recall message carrying both the SAME ID and the ACTUAL entry text
  // DOES suppress duplicate recall!
  const matchingLegacy = createUserMessage({
    content: [{ type: 'text', text: `Memories recalled for this message:\n- (team · release) ${teamText} [${realTeamId} · 12-20]` }],
    source: { kind: 'ds-bot-memory-recall', form: 'snapshot', epoch: 0, ids: [realTeamId] },
  })
  agent.session.deriveMessages = () => [matchingLegacy]
  const res2 = await preStep(
    { agent, messages: [trigger], step: 1, signal: AbortSignal.timeout(10_000) },
    async () => ({ kind: 'enter', messages: [trigger] }),
  )
  assert.equal(res2.messages.some(m => m.source?.kind === 'ds-bot-memory-recall'), false, 'matching legacy recall with same id and text should suppress duplicate')

  // 3) Substring false-positive guard: a short candidate memory ("Kubernetes") MUST NOT
  // be suppressed merely because an unrelated legacy recall line with the same 4-hex ID
  // contains "Kubernetes" as a substring!
  await tool('bot_remember', { text: 'Kubernetes', scope: 'team', topic: 'infra' }, 'm1')
  const infraPath = join(home, 'memory', 'team', 'infra.md')
  const shortIdMatch = /\bid:\s*([a-z0-9]+)/i.exec(readFileSync(infraPath, 'utf8'))
  assert.ok(shortIdMatch, 'expected real 4-hex entry id on disk in infra.md')
  const realShortId = shortIdMatch[1]

  const infraTrigger = createUserMessage({
    content: [{ type: 'text', text: 'Are we using Kubernetes in our infra stack?' }],
    source: { kind: 'user' },
  })
  const substringLegacy = createUserMessage({
    content: [{ type: 'text', text: `Memories recalled for this message:\n- (team · infra) Migrating legacy staging workloads off Kubernetes cluster [${realShortId} · 12-20]` }],
    source: { kind: 'ds-bot-memory-recall', form: 'snapshot', epoch: 0, ids: [realShortId] },
  })
  agent.session.deriveMessages = () => [substringLegacy]
  const res3 = await preStep(
    { agent, messages: [infraTrigger], step: 1, signal: AbortSignal.timeout(10_000) },
    async () => ({ kind: 'enter', messages: [infraTrigger] }),
  )
  const recalled3 = res3.messages.find(m => m.source?.kind === 'ds-bot-memory-recall')
  assert.ok(recalled3, 'short candidate memory must NOT be suppressed by substring match inside a different legacy recall entry')
  assert.match(recalled3.content[0].text, /\(team · infra\) Kubernetes \[/)

  // Control: exact matching short entry line DOES suppress duplicate recall.
  const exactShortLegacy = createUserMessage({
    content: [{ type: 'text', text: `Memories recalled for this message:\n- (team · infra) Kubernetes [${realShortId} · 12-20]` }],
    source: { kind: 'ds-bot-memory-recall', form: 'snapshot', epoch: 0, ids: [realShortId] },
  })
  agent.session.deriveMessages = () => [exactShortLegacy]
  const res4 = await preStep(
    { agent, messages: [infraTrigger], step: 1, signal: AbortSignal.timeout(10_000) },
    async () => ({ kind: 'enter', messages: [infraTrigger] }),
  )
  assert.equal(res4.messages.some(m => m.source?.kind === 'ds-bot-memory-recall'), false, 'exact matching legacy short entry must suppress duplicate recall')
})

test('settings intent, palette search, and all 7 non-English locales include auxiliary-model', async () => {
  const roster = {
    defaultModel: 'deepseek/v4',
    models: [{ ref: 'deepseek/v4', name: 'DeepSeek V4' }, { ref: 'deepseek/flash', name: 'DeepSeek Flash' }],
    prefs: { auxiliaryModel: 'deepseek/flash' },
    bots: [],
    rooms: [],
  }
  const controls = settingControls({ roster, actions: { setPrefs: () => {} } })
  const ctrl = controls.get('auxiliary-model')
  assert.ok(ctrl, 'auxiliary-model control should be registered in settingControls')
  assert.equal(ctrl.kind, 'model')
  assert.equal(ctrl.nullable, true)
  assert.equal(ctrl.value, 'deepseek/flash')
  assert.deepEqual(ctrl.part('deepseek/v4'), { auxiliaryModel: 'deepseek/v4' })

  assert.ok(searchHits('auxiliary model', { roster }).some(h => h.id === 'auxiliary-model' && h.expandAdvanced))
  assert.ok(searchHits('辅助任务模型', { roster }).some(h => h.id === 'auxiliary-model' && h.expandAdvanced))

  await loadAllLocales()
  const keys = [
    'Auxiliary tasks model',
    'Choose a model API for auxiliary tasks',
  ]
  for (const loc of ['zh', 'zh-TW', 'ja', 'ko', 'es', 'fr', 'de']) {
    for (const key of keys) {
      assert.ok(Object.hasOwn(DICTIONARY[loc] ?? {}, key), `${loc} missing translation for "${key}"`)
    }
  }
})

test('mixed-privacy groups block cross-provider auxiliaryModel across group summary, memory-ask, and automatic memory review', async (t) => {
  const rooms = {
    r_mixed: {
      id: 'r_mixed',
      name: 'MixedVault',
      named: true,
      members: ['b2', 'p1'],
      admin: 'b2',
      mode: 'everyone',
      notice: '',
      sessions: { b2: 'g-mixed-b2', p1: 'g-mixed-p1' },
      seq: 2,
      log: [
        { who: 'User', text: 'Keep the vault rotation window private to this group', seq: 1 },
        { who: 'Secret', botId: 'p1', text: 'Acknowledged, stored under private protocol.', seq: 2 },
      ],
    },
    r_pub: {
      id: 'r_pub',
      name: 'PublicLaunch',
      named: true,
      members: ['m1', 'b2'],
      admin: 'm1',
      mode: 'everyone',
      notice: '',
      sessions: { m1: 'g-pub-m1', b2: 'g-pub-b2' },
      seq: 2,
      log: [
        { who: 'User', text: 'Public launch happens every Tuesday', seq: 1 },
        { who: 'Chief', botId: 'm1', text: 'Got it.', seq: 2 },
      ],
    },
    r_archived_member: {
      id: 'r_archived_member',
      name: 'ArchivedVaultRoom',
      named: true,
      members: ['b2'],
      admin: 'b2',
      mode: 'everyone',
      notice: '',
      sessions: { b2: 'g-arch-b2' },
      seq: 2,
      log: [
        { who: 'User', text: 'Keep archived vault notes strictly on own provider', seq: 1 },
        { who: 'DeletedVault', botId: 'p_deleted', text: 'Archived private reply still present in room log', seq: 2 },
      ],
    },
  }
  const replies = [
    // 1. Mixed-privacy group summary -> blocked from openai/gpt-mini, stays on keeper deepseek/v4
    'Mixed group summary on own provider.',
    // 2. Mixed-privacy group memory-ask -> blocked from openai/gpt-mini, stays on keeper deepseek/v4
    JSON.stringify({ reply: 'Mixed group ask on own provider.', changes: [] }),
    // 3. Mixed-privacy group automatic memory review -> blocked from openai/gpt-mini, stays on keeper deepseek/v4
    JSON.stringify({ changes: [] }),
    // 4. Control: non-private group summary -> uses cross-provider openai/gpt-mini
    'Public group summary on auxiliary.',
    // 5. Control: non-private group memory-ask -> uses cross-provider openai/gpt-mini
    JSON.stringify({ reply: 'Public group ask on auxiliary.', changes: [] }),
    // 6. Control: non-private group automatic memory review -> uses cross-provider openai/gpt-mini
    JSON.stringify({ changes: [] }),
    // 7. Room with a deleted/archived Private Bot member (state.privateArchives) -> blocked from openai/gpt-mini!
    JSON.stringify({ reply: 'Archived-member group ask on own provider.', changes: [] }),
    // 8. Control: mixed-privacy group with same-provider auxiliaryModel (deepseek/flash) -> allowed!
    JSON.stringify({ reply: 'Mixed group ask on same-provider flash.', changes: [] }),
  ]
  const { ctx, call, tool, requests, stop } = start({
    replies,
    rooms,
    privateArchives: [{ id: 'p_deleted', name: 'DeletedVault', sessionIds: ['p_deleted'] }],
    config: { memoryReviewDelayMs: 0 },
  })
  t.after(() => stop())

  await tool('bot_remember', { text: 'Mixed group protocol note', scope: 'group' }, 'g-mixed-b2')
  await tool('bot_remember', { text: 'Public launch note', scope: 'group' }, 'g-pub-m1')
  await tool('bot_remember', { text: 'Archived vault room note', scope: 'group' }, 'g-arch-b2')
  assert.equal((await call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)

  // 1. Mixed-privacy group summary
  await call('memory-view', { roomId: 'r_mixed', summarize: true })
  await waitFor(async () => (await call('memory-view', { roomId: 'r_mixed' })).value.summarizing === false)
  assert.equal((await call('memory-view', { roomId: 'r_mixed' })).value.summary?.text, 'Mixed group summary on own provider.')

  // 2. Mixed-privacy group memory-ask
  const mixedAsk = await call('memory-ask', { roomId: 'r_mixed', text: 'What is our protocol?' })
  assert.equal(mixedAsk.ok, true)
  assert.equal(mixedAsk.value.reply, 'Mixed group ask on own provider.')

  // 3. Mixed-privacy group automatic memory review
  ctx.emit('agent/status', { agent: { id: 'g-mixed-b2' }, status: 'idle' })
  await waitFor(() => requests.length >= 3)

  // 4. Control: public group summary uses cross-provider openai/gpt-mini
  await call('memory-view', { roomId: 'r_pub', summarize: true })
  await waitFor(async () => (await call('memory-view', { roomId: 'r_pub' })).value.summarizing === false)
  assert.equal((await call('memory-view', { roomId: 'r_pub' })).value.summary?.text, 'Public group summary on auxiliary.')

  // 5. Control: public group memory-ask uses cross-provider openai/gpt-mini
  const pubAsk = await call('memory-ask', { roomId: 'r_pub', text: 'When is launch?' })
  assert.equal(pubAsk.ok, true)
  assert.equal(pubAsk.value.reply, 'Public group ask on auxiliary.')

  // 6. Control: public group automatic memory review uses cross-provider openai/gpt-mini
  ctx.emit('agent/status', { agent: { id: 'g-pub-m1' }, status: 'idle' })
  await waitFor(() => requests.length >= 6)

  // 7. Group with deleted/archived Private Bot member must fail closed and stay on keeper deepseek/v4
  const archAsk = await call('memory-ask', { roomId: 'r_archived_member', text: 'Any vault notes?' })
  assert.equal(archAsk.ok, true)
  assert.equal(archAsk.value.reply, 'Archived-member group ask on own provider.')

  // 8. Control: same-provider auxiliaryModel (deepseek/flash) IS allowed for mixed-privacy group
  assert.equal((await call('set-prefs', { auxiliaryModel: 'deepseek/flash' })).ok, true)
  const mixedSameProv = await call('memory-ask', { roomId: 'r_mixed', text: 'Same provider check?' })
  assert.equal(mixedSameProv.ok, true)
  assert.equal(mixedSameProv.value.reply, 'Mixed group ask on same-provider flash.')

  assert.deepEqual(
    requests.map(r => `${r.provider}/${r.model}`),
    [
      'deepseek/v4',
      'deepseek/v4',
      'deepseek/v4',
      'openai/gpt-mini',
      'openai/gpt-mini',
      'openai/gpt-mini',
      'deepseek/v4',
      'deepseek/flash',
    ],
  )
})
