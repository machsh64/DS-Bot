// Real DSH loop + TokenMeter + BasicCompactionEngine regression tests for Issue #4627:
// Prevent infinite empty-part handoff loops after HANDOFF_ACK when fixed prefix / resident
// memory / reserved output window places a fresh part near or above check/hard lines.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
import { SOURCE_KIND } from '../src/host/constants.js'
import { GROUP_MEMORY_SOURCE, OWN_MEMORY_SOURCE } from '../src/host/memory-copy.js'
import { install as partsInstall } from '../src/host/parts.js'
import { fakeContext } from './fake-ctx.js'

const VALID_NOTE = [
  '## Goals', '- Ship stable context handoff',
  '## Constraints and preferences', '- Never loop empty parts',
  '## Progress', '- Done: finished initial investigation\n- In progress: none\n- Blocked: none',
  '## Decisions', '- Keep resident memory fixed across parts',
  '## Facts to keep', '- Issue #4627',
  '## Open threads', '- (none)',
  '## Next step', '- (none)',
  '## Where to look', '- parts.js',
].join('\n')

const waitFor = async (check, label, ms = 6_000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error(`waitFor timed out: ${label}`)
    await new Promise(resolve => setTimeout(resolve, 15))
  }
}

async function bootRealBot(t, {
  provider = 'mock',
  model = 'm-128k',
  contextWindow = 64_000,
  defaultMaxTokens = 32_000,
  checkRatio = 0.8,
  ownMemoryChars = 0,
  groupMemoryChars = 0,
  group = false,
  onTurn,
  stewardAction = () => 'switch',
}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-4627-'))
  const root = new Context()
  await mountAgentLoopTestDependencies(root)
  await root.plugin(TokenMeter)
  await root.plugin(BasicCompactionEngine)

  const calls = []
  let partCounter = 0
  let rt

  class MockAdapter extends LlmAdapter {
    providerInfo() { return { id: provider, name: provider } }
    async listModels() { return [{ provider, id: model, name: model, inputModalities: ['text'] }] }
    async resolveModel(p, id) {
      return {
        provider: p,
        id,
        name: id,
        inputModalities: ['text'],
        context: { contextWindow },
        defaultMaxTokens,
      }
    }
    async *stream(req) {
      const sys = req.system ?? ''
      const logicalSessionId = String(rt?.originalSessionId?.(req) ?? req.sessionId)
      if (['compaction', 'handoff', 'steward'].includes(req.purpose)) {
        const isSteward = sys.includes('context steward') || req.purpose === 'steward'
        const isNote = !isSteward && (req.messages ?? []).some(m => JSON.stringify(m).includes('## Goals'))
        const kind = isSteward ? 'steward' : isNote ? 'note' : 'checkpoint'
        calls.push({ kind, sessionId: logicalSessionId })
        const text = isSteward
          ? JSON.stringify({ action: stewardAction(calls.filter(c => c.kind === 'steward').length), reason: 'stopping point' })
          : isNote ? VALID_NOTE : '- Done: checkpoint'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const turnCalls = calls.filter(c => c.kind === 'turn').length + 1
      calls.push({ kind: 'turn', step: turnCalls, sessionId: logicalSessionId })
      const plan = onTurn(turnCalls, req)
      const text = plan.text ?? `reply ${turnCalls}`
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      if (plan.usage !== undefined) yield { type: 'usage', usage: plan.usage }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  root.llm.registerAdapter([provider], new MockAdapter())
  await mountAgentLoopTestHarness(root)

  // Inject large resident memory snapshot(s) on every fresh part's first step,
  // reproducing the real memory.js snapshot injection into user/message surface nodes.
  if (ownMemoryChars > 0 || groupMemoryChars > 0) {
    const injectedOwn = new Set()
    const injectedGroup = new Set()
    root.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      if (decision?.kind !== 'enter') return decision
      const extra = []
      if (ownMemoryChars > 0 && !injectedOwn.has(payload.agent.id)) {
        injectedOwn.add(payload.agent.id)
        const text = `OWN_MEMORY_${'M'.repeat(ownMemoryChars)}`
        extra.push(createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: OWN_MEMORY_SOURCE, form: 'snapshot', epoch: 0, sections: [{ name: OWN_MEMORY_SOURCE, text }] },
        }))
      }
      if (groupMemoryChars > 0 && !injectedGroup.has(payload.agent.id)) {
        injectedGroup.add(payload.agent.id)
        const text = `GROUP_MEMORY_${'G'.repeat(groupMemoryChars)}`
        extra.push(createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: GROUP_MEMORY_SOURCE, form: 'snapshot', epoch: 0, sections: [{ name: GROUP_MEMORY_SOURCE, text }] },
        }))
      }
      return extra.length > 0 ? { ...decision, messages: [...decision.messages, ...extra] } : decision
    })
  }

  const { agents, tokenMeter } = await new Promise(resolve => root.inject(['agents', 'tokenMeter'], resolve))

  root.provide('sessionTitle', { setTitle: async () => {}, rename: async () => {} })
  root.provide('workspaceRegistry', {
    archiveSession: async () => {},
    unarchiveSession: async () => {},
    resolveByPath: async () => ({ id: 'ws-1', rootPath: home }),
    create: async () => ({ id: 'ws-1', rootPath: home }),
    get: async () => ({ id: 'ws-1', rootPath: home }),
    listAll: async () => [{ id: 'ws-1', rootPath: home }],
  })
  root.provide('connection', { fetch: { register: () => () => {} } })
  root.provide('sessionController', {
    resolveAgent: async id => ({ agent: agents.get(id) }),
    selectModel: async () => {},
    page: async () => ({ records: [], hasMore: false }),
    create: async ({ cwd }) => {
      const id = `part-${++partCounter}`
      const created = await agents.create({
        sessionId: id,
        agentOptions: { provider, model, maxTokens: defaultMaxTokens },
        meta: { cwd },
      })
      return { sessionId: id, agent: created.agent }
    },
  })
  await new Promise(resolve => root.inject(['sessionTitle', 'workspaceRegistry', 'connection', 'sessionController'], resolve))

  const initialSessionId = group ? 'g1-m1' : 'm1'
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief', instructions: '', createdAt: 1, model: `${provider}/${model}` },
    },
    rooms: group
      ? {
          r1: {
            id: 'r1',
            name: 'Team Room',
            sessionId: 'r1-self',
            members: ['m1'],
            sessions: { m1: 'g1-m1' },
            segments: { m1: [] },
            seen: {},
            seq: 0,
            createdAt: 1,
          },
        }
      : {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const warnings = []
  rt = createRuntime(root, { home, checkRatio })
  rt.warn = (...args) => warnings.push(format(...args))
  await rt.load()
  const { agent } = await agents.create({
    sessionId: initialSessionId,
    agentOptions: { provider, model, maxTokens: defaultMaxTokens },
    meta: { cwd: home },
  })

  t.after(async () => {
    await root.fiber.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  const currentSessionId = () => (group ? rt.roomOf('r1').sessions.m1 : rt.chatOf('m1'))
  const segmentsCount = () => (group ? (rt.roomOf('r1').segments?.m1?.length ?? 0) : (rt.botOf('m1').segments?.length ?? 0))

  const runTurn = async (text, targetAgent = agents.get(currentSessionId())) => {
    const done = new Promise((resolve) => {
      const off = root.on('agent/status', ({ agent: subject, status }) => {
        if (subject === targetAgent && status === 'idle') {
          off()
          resolve()
        }
      })
    })
    targetAgent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    await done
  }

  return { root, rt, agents, tokenMeter, agent, calls, warnings, currentSessionId, segmentsCount, runTurn }
}

test('Issue #4627: idle handoff onto a fresh part with heavy resident memory stops after 1 part and still answers follow-up user messages', async (t) => {
  // 64K window, 32K defaultMaxTokens -> usable = 32K, check = 25.6K, hard = 30.4K.
  // Resident own-memory snapshot (~125K chars ≈ 31.25K tokens) + handoff package lands
  // the fresh part PAST both lines.check (25.6K) and lines.hard (30.4K) on Turn 1 HANDOFF_ACK.
  const { root, rt, agents, tokenMeter, calls, warnings, currentSessionId, segmentsCount, runTurn } = await bootRealBot(t, {
    contextWindow: 64_000,
    defaultMaxTokens: 32_000,
    checkRatio: 0.8,
    ownMemoryChars: 125_000,
    onTurn: (step) => {
      if (step === 1) return { text: 'Initial task done.', usage: { inputTokens: 31_000, outputTokens: 200 } }
      return { text: 'Answered user message cleanly after handoff.', usage: { inputTokens: 31_500, outputTokens: 120 } }
    },
  })

  await runTurn('Complete this standalone request.')
  await waitFor(() => currentSessionId() === 'part-1', 'first handoff creates part-1')
  const part1 = agents.get('part-1')
  await waitFor(
    () => part1.status === 'idle' && part1.session.deriveMessages().some(m => m.source?.handoff === true),
    'part-1 completes HANDOFF_ACK turn',
  )

  // Wait beyond any async checkContext / steward / writeNote cycle: part-1 must NEVER loop to part-2.
  await new Promise(resolve => setTimeout(resolve, 250))
  assert.equal(currentSessionId(), 'part-1', 'fresh empty part must not spawn part-2 in a loop')
  assert.equal(segmentsCount(), 1, 'only 1 archived segment should exist')
  assert.equal(calls.filter(c => c.kind === 'steward').length, 1, 'steward must not be called on the unworked fresh part')
  assert.equal(calls.filter(c => c.kind === 'note').length, 1, 'writeNote must not burn tokens re-summarizing an empty part')

  const part1Tokens = tokenMeter.measure(part1.session).totalTokens
  assert.ok(part1Tokens >= 30_400, `expected fresh part-1 tokens (${part1Tokens}) >= hard line (30,400)`)
  assert.equal(rt.contextRuntime.partBaseOf('part-1'), part1Tokens, 'partBase must be calibrated to committed post-HANDOFF_ACK size')
  assert.ok(
    warnings.some(w => w.includes('fresh handoff part part-1 opened at') && w.includes('skipping automatic handoff')),
    'should log a clear diagnostic warning when a fresh part opens past the check line',
  )

  // Simulate another idle event after restart (freshParts empty): isUnworkedHandoffPart must still guard it.
  root.emit('agent/status', { agent: part1, status: 'idle' })
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(currentSessionId(), 'part-1', 'repeated idle status on unworked handoff part must remain on part-1')
  assert.equal(calls.filter(c => c.kind === 'steward').length, 1)

  // Sending a plain user message to the high-pressure fresh part must NOT be hijacked into another empty switch;
  // the Bot must answer it directly and stay on part-1 after idle context checks settle.
  await runTurn('Can you still hear me?', part1)
  await waitFor(() => calls.filter(c => c.kind === 'turn' && c.sessionId === 'part-1').length === 1, 'user turn runs on part-1')
  await new Promise(resolve => setTimeout(resolve, 250))
  assert.equal(currentSessionId(), 'part-1', 'first user message on high-overhead fresh part must not bounce into empty switches')
  const replies = part1.session.deriveMessages()
    .filter(m => m.role === 'assistant')
    .map(m => m.content.filter(b => b.type === 'text').map(b => b.text).join(''))
  assert.ok(replies.some(text => text.includes('Answered user message cleanly after handoff.')), 'Bot must reply to user message')
})

test('Issue #4627: group chat member with heavy own+group resident memory stops after 1 handoff part (no 3718-part loop)', async (t) => {
  // 64K window, 32K defaultMaxTokens -> usable = 32K, check = 25.6K, hard = 30.4K.
  // Both own memory (~60K chars) and group memory (~60K chars) are re-injected on Part 2 Turn 1.
  const { agents, calls, currentSessionId, segmentsCount, runTurn } = await bootRealBot(t, {
    contextWindow: 64_000,
    defaultMaxTokens: 32_000,
    checkRatio: 0.8,
    ownMemoryChars: 60_000,
    groupMemoryChars: 60_000,
    group: true,
    onTurn: () => ({ text: 'Group work finished.', usage: { inputTokens: 29_000, outputTokens: 150 } }),
  })

  await runTurn('Summarize the group decision.')
  await waitFor(() => currentSessionId() === 'part-1', 'group member switches to part-1')
  const part1 = agents.get('part-1')
  await waitFor(
    () => part1.status === 'idle' && part1.session.deriveMessages().some(m => m.source?.handoff === true),
    'group member part-1 completes HANDOFF_ACK',
  )

  await new Promise(resolve => setTimeout(resolve, 250))
  assert.equal(currentSessionId(), 'part-1', 'group member must not loop empty parts')
  assert.equal(segmentsCount(), 1, 'group member must have exactly 1 archived segment')
  assert.equal(calls.filter(c => c.kind === 'steward').length, 1)
  assert.equal(calls.filter(c => c.kind === 'note').length, 1)
})

test('Issue #4627: canMakeRoom does not count resident memory snapshots as reclaimable history', async () => {
  // Reproduces the illusion bug where resident own+group memory snapshots (26K tokens)
  // made `replacement < history` look true even though the fresh part re-injects those
  // exact snapshots on Turn 1 and only has 1 tiny real user+assistant exchange.
  let switchesStarted = 0
  const ownMemoryMsg = {
    role: 'user',
    content: [{ type: 'text', text: 'M'.repeat(40_000) }],
    source: { kind: OWN_MEMORY_SOURCE, form: 'snapshot' },
  }
  const groupMemoryMsg = {
    role: 'user',
    content: [{ type: 'text', text: 'G'.repeat(32_000) }],
    source: { kind: GROUP_MEMORY_SOURCE, form: 'snapshot' },
  }
  const instructionsMsg = {
    role: 'user',
    content: [{ type: 'text', text: 'I'.repeat(20_000) }],
    source: { kind: 'agent-instructions', form: 'instructions' },
  }
  const skillCatalogMsg = {
    role: 'user',
    content: [{ type: 'text', text: 'K'.repeat(12_000) }],
    source: { kind: 'skill-catalog', form: 'catalog' },
  }
  const handoffMsg = {
    role: 'user',
    content: [{ type: 'text', text: '[Handoff · part 2]\n## Handoff note\n- same note' }],
    source: { kind: SOURCE_KIND, handoff: true },
  }
  const tinyUser = { role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }
  const tinyReply = { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }
  const derived = [
    { role: 'system', content: [{ type: 'text', text: 'S'.repeat(16_000) }] },
    handoffMsg,
    ownMemoryMsg,
    groupMemoryMsg,
    instructionsMsg,
    skillCatalogMsg,
    tinyUser,
    tinyReply,
  ]
  const eventsBySeq = new Map([
    [1, { type: 'system/message' }],
    [2, { type: 'user/message', data: { source: handoffMsg.source } }],
    [3, { type: 'user/message', data: { source: ownMemoryMsg.source } }],
    [4, { type: 'user/message', data: { source: groupMemoryMsg.source } }],
    [5, { type: 'user/message', data: { source: instructionsMsg.source } }],
    [6, { type: 'user/message', data: { source: skillCatalogMsg.source } }],
    [7, { type: 'user/message', data: { source: tinyUser.source } }],
    [8, { type: 'assistant/message' }],
  ])
  const ctx = fakeContext({
    services: {
      tokenMeter: {
        estimateMessage: (msg) => Math.ceil((msg?.content ?? []).map(b => b.text ?? '').join('').length / 4) + 4,
        measure: () => ({
          totalTokens: 4_000 + 20 + 10_000 + 8_000 + 5_000 + 3_000 + 5 + 5, // 30,030 >= check(25.6K)
          nodes: [
            { seq: 1, tokens: 4_000 },
            { seq: 2, tokens: 20 },
            { seq: 3, tokens: 10_000 },
            { seq: 4, tokens: 8_000 },
            { seq: 5, tokens: 5_000 },
            { seq: 6, tokens: 3_000 },
            { seq: 7, tokens: 5 },
            { seq: 8, tokens: 5 },
          ],
        }),
      },
    },
  })
  ctx.logger = { warn: () => {}, info: () => {} }
  ctx.sessions = { flush: async () => {} }
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  ctx.llm = {
    resolveModelInfo: async () => ({ context: { contextWindow: 64_000 }, defaultMaxTokens: 32_000 }),
    stream: () => (async function* () {
      const text = JSON.stringify({ action: 'switch', reason: 'done' })
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })(),
  }

  const bot = { id: 'b1', name: 'Chief', sessionId: 's2', model: 'mock/m', segments: [{ sessionId: 's1', endedAt: 1, note: VALID_NOTE, number: 1 }] }
  const session = {
    id: 's2',
    seq: 7,
    header: { cwd: '/tmp/team' },
    requestHeader: () => ({ config: { provider: 'mock', model: 'm' } }),
    deriveMessages: () => derived,
    eventAt: seq => eventsBySeq.get(seq),
    toolHistory: () => [],
  }
  const agent = {
    id: 's2',
    status: 'idle',
    session,
    whenIdle: async () => {},
    runMaintenance: async fn => fn(AbortSignal.timeout(5_000)),
    inbox: { nextStep: [], nextTurn: [] },
    followup: () => {},
    send: async () => {},
  }
  const rt = {
    ctx,
    home: '/unused',
    config: { checkRatio: 0.8 },
    state: { bots: { b1: bot }, rooms: {}, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
    warn: () => {},
    load: async () => {},
    save: async () => {},
    readOnly: () => undefined,
    tagUsage: messages => messages,
    botOf: id => rt.state.bots[id],
    roomOf: () => undefined,
    selfOf: () => 'b1',
    chatOf: () => bot.sessionId,
    sessionOfRoom: () => undefined,
    isBotSession: id => id === 's2' || id === 's3',
    isLocalAgentRef: () => false,
    isLocalAgentRoute: () => false,
    chatOwners: new Map([['s2', 'b1']]),
    groupOwners: new Map(),
    pastOwners: new Map(),
    roomOwners: new Map(),
    live: new Map(),
    liveOf: () => ({}),
    teamTools: [],
    groupSessionsOf: () => [],
    unreadOf: () => [],
    eventsBackwards: async function* (_sid, _sig, _pages, scan) {
      yield { type: 'assistant/message', seq: 6, time: 2, data: { message: { content: [{ type: 'text', text: 'ok' }] } } }
      yield { type: 'user/message', seq: 5, time: 1, data: { content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } } }
      if (scan) scan.complete = true
    },
    resolveAgent: async () => agent,
    createSession: async () => { switchesStarted += 1; return 's3' },
    desiredModel: async () => 'mock/m',
    desiredEffort: async () => undefined,
    selectSessionModel: async () => {},
    applyPermission: async () => {},
    ensureCapabilities: async () => {},
    renewMemory: () => {},
    moveSchedules: async () => {},
    deliver: async () => {},
    teamFolder: () => '/tmp/team',
    workDirOf: () => '/tmp/team',
    isFolder: async () => true,
    roomProgress: new Map(),
  }
  partsInstall(rt)

  for (const listener of ctx.listeners.get('agent/status') ?? []) listener({ agent, status: 'idle' })
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(switchesStarted, 0, 'canMakeRoom must return false when only resident memory snapshots exceed replacement size')
})

test('Issue #4627: moveOn budgets handoff history against usable window (deducting defaultMaxTokens reserve) instead of raw contextWindow', async () => {
  // With contextWindow = 12,000 and defaultMaxTokens = 6,000 -> usable = 6,000 (check = 4,800).
  // Budgeting against raw 12,000 would keep OLD_TURN_THAT_MUST_TRIM; budgeting against usable 6,000 trims it.
  const runWithReserve = async (defaultMaxTokens) => {
    const followed = []
    const historyEvents = [
      { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: `OLD_TURN_THAT_MUST_TRIM_${'A'.repeat(4_000)}` }], source: { kind: 'user' } } },
      { type: 'assistant/message', seq: 2, time: 2, data: { message: { content: [{ type: 'text', text: `OLD_REPLY_${'B'.repeat(4_000)}` }] } } },
      { type: 'user/message', seq: 3, time: 3, data: { content: [{ type: 'text', text: `MID_TURN_${'C'.repeat(4_000)}` }], source: { kind: 'user' } } },
      { type: 'assistant/message', seq: 4, time: 4, data: { message: { content: [{ type: 'text', text: `MID_REPLY_${'D'.repeat(4_000)}` }] } } },
      { type: 'user/message', seq: 5, time: 5, data: { content: [{ type: 'text', text: 'LATEST_REQUEST_KEPT' }], source: { kind: 'user' } } },
    ]
    const ctx = fakeContext({ services: { tokenMeter: { measure: () => ({ totalTokens: 50_000 }) } } })
    ctx.logger = { warn: () => {}, info: () => {} }
    ctx.sessions = { flush: async () => {} }
    ctx.workspaceRegistry = { archiveSession: async () => {} }
    ctx.llm = {
      resolveModelInfo: async () => ({ context: { contextWindow: 12_000 }, defaultMaxTokens }),
    }
    const bot = { id: 'b1', name: 'Kai', sessionId: 's1', model: 'small-provider/m', appliedModel: 'big-provider/m', segments: [] }
    const session = {
      id: 's1',
      header: { cwd: '/tmp/team' },
      requestHeader: () => ({ config: { provider: 'big-provider', model: 'm' } }),
      deriveMessages: () => [{ role: 'system', content: [{ type: 'text', text: 'S'.repeat(8_000) }] }],
      toolHistory: () => [],
    }
    const agent = {
      id: 's1',
      session,
      status: 'idle',
      whenIdle: async () => {},
      runMaintenance: async job => job(AbortSignal.timeout(5_000)),
      inbox: { nextStep: [], nextTurn: [] },
      followup: message => followed.push(message),
      send: async () => {},
    }
    const fresh = {
      id: 's2',
      session: { id: 's2', header: { cwd: '/tmp/team' }, requestHeader: () => ({ config: {} }), deriveMessages: () => [], toolHistory: () => [] },
      status: 'idle',
      whenIdle: async () => {},
      runMaintenance: async job => job(AbortSignal.timeout(5_000)),
      inbox: { nextStep: [], nextTurn: [] },
      followup: message => followed.push(message),
      send: async () => {},
    }
    const rt = {
      ctx,
      home: '/unused',
      config: {},
      state: { bots: { b1: bot }, rooms: {}, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
      warn: () => {},
      async save() {},
      async load() {},
      readOnly: () => undefined,
      botOf: id => rt.state.bots[id],
      roomOf: () => undefined,
      selfOf: () => 'b1',
      chatOf: () => 's1',
      sessionOfRoom: () => undefined,
      isBotSession: id => ['s1', 's2'].includes(id),
      isLocalAgentRef: () => false,
      isLocalAgentRoute: () => false,
      engineOf: ref => (String(ref).startsWith('small-provider/') ? 'small' : 'big'),
      engineOfBot: subject => (String(subject?.model).startsWith('small-provider/') ? 'small' : 'big'),
      engineNameOf: ref => ref,
      chatOwners: new Map([['s1', 'b1']]),
      groupOwners: new Map(),
      pastOwners: new Map(),
      roomOwners: new Map(),
      teamTools: [],
      live: new Map(),
      groupSessionsOf: () => [],
      unreadOf: () => [],
      eventsBackwards: async function* (_sid, _sig, _pages, scan) {
        for (const event of [...historyEvents].reverse()) yield event
        if (scan) scan.complete = true
      },
      resolveAgent: async id => (id === 's2' ? fresh : agent),
      createSession: async () => 's2',
      desiredModel: async subject => subject.model,
      desiredEffort: async () => undefined,
      selectSessionModel: async () => {},
      applyPermission: async () => {},
      ensureCapabilities: async () => {},
      renewMemory: () => {},
      moveSchedules: async () => {},
      deliver: async () => {},
      teamFolder: () => '/tmp/team',
      workDirOf: () => '/tmp/team',
      isFolder: async () => true,
      roomProgress: new Map(),
    }
    partsInstall(rt)
    await rt.followEngine('b1')
    await waitFor(() => bot.sessionId === 's2', 'engine switch completes')
    return followed.map(m => m.content.map(b => b.text).join('')).join('\n')
  }

  const pkgNoReserve = await runWithReserve(0)
  const pkgHalfReserve = await runWithReserve(6_000)
  assert.ok(pkgNoReserve.includes('OLD_TURN_THAT_MUST_TRIM_'), 'with 0 reserve, full 12K window fits older turns')
  assert.equal(pkgHalfReserve.includes('OLD_TURN_THAT_MUST_TRIM_'), false, 'with 6K reserve (usable=6K), older turns must trim to keep fresh part under check line')
  assert.ok(pkgHalfReserve.includes('LATEST_REQUEST_KEPT'), 'latest request still survives verbatim')
})

test('Issue #4627: empty-part context switch preserves emptyContextSwitches across Turn 1 HANDOFF_ACK and forwarded group prompts', async () => {
  // Drives a non-overflow unworked-part context switch carrying a user-originated group prompt,
  // verifies Turn 1 clearAutoSwitchChain(respectHandoffTurn: true) does NOT erase the counter,
  // and verifies the same forwarded group prompt on step 1 does NOT reset it either.
  const followed = []
  let created = 0
  const ctx = fakeContext({
    services: {
      tokenMeter: {
        estimateMessage: (msg) => Math.ceil((msg?.content ?? []).map(b => b.text ?? '').join('').length / 4) + 4,
        measure: () => ({ totalTokens: 60_000 }),
      },
    },
  })
  ctx.logger = { warn: () => {}, info: () => {} }
  ctx.sessions = { flush: async () => {} }
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  ctx.llm = {
    resolveModelInfo: async () => ({ context: { contextWindow: 64_000 }, defaultMaxTokens: 32_000 }),
    stream: () => (async function* () {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: VALID_NOTE }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: VALID_NOTE } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })(),
  }

  const hugeOldHandoff = {
    role: 'user',
    content: [{ type: 'text', text: `[Handoff · part 2]\n## Handoff note\n- ok\n\n## Latest messages\n${'X'.repeat(60_000)}` }],
    source: { kind: SOURCE_KIND, form: 'relay', role: 'handoff', handoff: true },
  }
  const room = {
    id: 'r1', name: 'Team Room', sessionId: 'r1-self', members: ['b1'],
    sessions: { b1: 's1' }, segments: { b1: [{ sessionId: 's0', endedAt: 1, note: VALID_NOTE, number: 1 }] },
    seen: {}, seq: 1,
  }
  const bot = { id: 'b1', name: 'Kai', sessionId: 'b1-own', model: 'mock/m', segments: [] }
  const makeAgent = (id, deriveMessages) => {
    const inbox = {
      nextStep: [],
      nextTurn: [],
      prepend(target, message) {
        (target === 'next-step' ? inbox.nextStep : inbox.nextTurn).unshift(message)
      },
      remove(message) {
        for (const list of [inbox.nextStep, inbox.nextTurn]) {
          const idx = list.indexOf(message)
          if (idx !== -1) { list.splice(idx, 1); return true }
        }
        return false
      },
    }
    return {
      id,
      status: 'idle',
      session: {
        id,
        header: { cwd: '/tmp/team' },
        requestHeader: () => ({ config: { provider: 'mock', model: 'm', maxTokens: 32_000 } }),
        deriveMessages,
        toolHistory: () => [],
      },
      whenIdle: async () => {},
      runMaintenance: async job => job(AbortSignal.timeout(5_000)),
      inbox,
      followup: message => followed.push([id, message]),
      inject: message => followed.push([id, message]),
      send: async () => {},
    }
  }
  const s1 = makeAgent('s1', () => [hugeOldHandoff])
  const s2 = makeAgent('s2', () => [hugeOldHandoff])
  const s3 = makeAgent('s3', () => [hugeOldHandoff])
  const s4 = makeAgent('s4', () => [hugeOldHandoff])
  const byId = new Map([['s1', s1], ['s2', s2], ['s3', s3], ['s4', s4]])
  const live = new Map()
  const rt = {
    ctx, home: '/unused', config: {},
    state: { bots: { b1: bot }, rooms: { r1: room }, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
    warn: () => {}, load: async () => {}, save: async () => {}, readOnly: () => undefined,
    tagUsage: messages => messages,
    botOf: id => rt.state.bots[id], roomOf: id => rt.state.rooms[id], selfOf: () => 'b1',
    chatOf: () => bot.sessionId, sessionOfRoom: r => r?.sessionId,
    isBotSession: id => byId.has(id), isLocalAgentRef: () => false, isLocalAgentRoute: () => false,
    chatOwners: new Map(),
    groupOwners: new Map([['s1', { botId: 'b1', roomId: 'r1' }], ['s2', { botId: 'b1', roomId: 'r1' }], ['s3', { botId: 'b1', roomId: 'r1' }], ['s4', { botId: 'b1', roomId: 'r1' }]]),
    pastOwners: new Map(), roomOwners: new Map(),
    live, liveOf: id => { if (!live.has(id)) live.set(id, { joined: [] }); return live.get(id) },
    teamTools: [], groupSessionsOf: () => [room.sessions.b1], unreadOf: () => [],
    eventsBackwards: (_sid, _sig, _pages, scan) => {
      if (scan) scan.complete = true
      return { [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }
    },
    resolveAgent: async id => byId.get(id),
    createSession: async () => { created += 1; return `s${created + 1}` },
    desiredModel: async () => 'mock/m', desiredEffort: async () => undefined,
    selectSessionModel: async () => {}, applyPermission: async () => {}, ensureCapabilities: async () => {},
    renewMemory: () => {}, moveSchedules: async () => {}, deliver: async () => {},
    teamFolder: () => '/tmp/team', workDirOf: () => '/tmp/team', isFolder: async () => true,
    roomProgress: new Map(),
  }
  partsInstall(rt)

  // Override measure so each part looks huge enough to hit lines.hard while hugeOldHandoff shrinks below hard on replacement.
  ctx.get('tokenMeter').measure = () => ({
    totalTokens: 31_000,
    nodes: [{ seq: 1, tokens: 16_000 }, { seq: 2, tokens: 15_000 }],
  })
  for (const ag of byId.values()) {
    ag.session.eventAt = seq => ({ type: seq === 1 ? 'system/message' : 'user/message', data: seq === 2 ? { source: hugeOldHandoff.source } : {} })
  }

  const preStep = ctx.listeners.get('agent/pre-step').find(fn => /guardTaskInputPreStep/.test(String(fn)))
  let promptMsg = {
    id: 'grp-msg-1',
    role: 'user',
    content: [{ type: 'text', text: 'hello group' }],
    source: { kind: SOURCE_KIND, role: 'room', userOriginated: true, exchangeId: 'ex-1' },
  }

  // Run 3 consecutive step-1 empty-part switches with the same forwarded prompt, simulating Turn 1 HANDOFF_ACK
  // calling clearAutoSwitchChain(nextId, { turn: 1, respectHandoffTurn: true }) after each switch.
  for (const expectedSid of ['s1', 's2', 's3']) {
    const ag = byId.get(expectedSid)
    await preStep({ agent: ag, step: 1, messages: [promptMsg], modelSelection: { provider: 'mock', model: 'm' }, signal: AbortSignal.timeout(5_000) }, async () => ({ kind: 'enter', messages: [promptMsg] }))
    const nextSid = `s${Number(expectedSid.slice(1)) + 1}`
    await waitFor(() => room.sessions.b1 === nextSid && followed.some(([id, m]) => id === nextSid && m.source?.role === 'room'), `switched to ${nextSid}`)
    // Turn 1 HANDOFF_ACK finishes on nextSid: must NOT clear emptyContextSwitches because minReleaseTurn is 2.
    rt.clearAutoSwitchChain(nextSid, { turn: 1, respectHandoffTurn: true })
    promptMsg = followed.findLast(([id, m]) => id === nextSid && m.source?.role === 'room')[1]
  }

  // On s4 (4th attempt = AUTO_SWITCH_RESUME_LIMIT reached), pre-step must pause with TURN_PAUSED_SWITCH_LIMIT
  // instead of continuing to bounce the forwarded prompt across empty parts.
  await assert.rejects(
    () => preStep({ agent: s4, step: 1, messages: [promptMsg], modelSelection: { provider: 'mock', model: 'm' }, signal: AbortSignal.timeout(5_000) }, async () => ({ kind: 'enter', messages: [promptMsg] })),
    err => err?.code === 'TURN_PAUSED_SWITCH_LIMIT',
    'consecutive empty-part switches carrying the same forwarded group prompt must pause at AUTO_SWITCH_RESUME_LIMIT',
  )
})

test('Issue #4627: loaded skill-invocation (form: instructions) is reclaimable and resume:true Turn-1 overflow refuses to drop embedded request', async () => {
  // 1. A large invoked skill body (`kind: 'skill-invocation', form: 'instructions'`) is NOT
  //    re-injected on Part N+1 Turn 1 and must remain reclaimable so overflow recovery succeeds.
  // 2. A `resume: true` handoff part that overflows on Turn 1 before any assistant reply
  //    (`work.length === 0`, `carry = []`, `held = []`) must refuse a second rollover instead
  //    of silently dropping the unfinished user request embedded inside the handoff body.
  const runOverflow = async ({ derived, eventsBySeq, measure }) => {
    let created = 0
    const ctx = fakeContext({
      services: {
        tokenMeter: {
          estimateMessage: (msg) => Math.ceil((msg?.content ?? []).map(b => b.text ?? '').join('').length / 4) + 4,
          measure,
        },
      },
    })
    ctx.logger = { warn: () => {}, info: () => {} }
    ctx.sessions = { flush: async () => {} }
    ctx.workspaceRegistry = { archiveSession: async () => {} }
    ctx.llm = {
      resolveModelInfo: async () => ({ context: { contextWindow: 32_000 }, defaultMaxTokens: 2_000 }), // usable = 30,000
    }
    const bot = { id: 'b1', name: 'Kai', sessionId: 's1', model: 'mock/m', segments: [{ sessionId: 's0', endedAt: 1, note: VALID_NOTE, number: 1 }] }
    const session = {
      id: 's1',
      seq: eventsBySeq.size + 1,
      header: { cwd: '/tmp/team' },
      requestHeader: () => ({ config: { provider: 'mock', model: 'm' } }),
      deriveMessages: () => derived,
      eventAt: seq => eventsBySeq.get(seq),
      toolHistory: () => [],
    }
    const agent = {
      id: 's1', status: 'idle', session,
      whenIdle: async () => {},
      runMaintenance: async job => job(AbortSignal.timeout(5_000)),
      inbox: { nextStep: [], nextTurn: [] },
      followup: () => {},
      send: async () => {},
    }
    const fresh = {
      id: 's2',
      session: { id: 's2', header: { cwd: '/tmp/team' }, requestHeader: () => ({ config: {} }), deriveMessages: () => [], toolHistory: () => [] },
      status: 'idle',
      whenIdle: async () => {},
      runMaintenance: async job => job(AbortSignal.timeout(5_000)),
      inbox: { nextStep: [], nextTurn: [] },
      followup: () => {},
      send: async () => {},
    }
    const live = new Map()
    const rt = {
      ctx, home: '/unused', config: {},
      state: { bots: { b1: bot }, rooms: {}, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
      warn: () => {}, load: async () => {}, save: async () => {}, readOnly: () => undefined,
      botOf: id => rt.state.bots[id], roomOf: () => undefined, selfOf: () => 'b1',
      chatOf: () => bot.sessionId, sessionOfRoom: () => undefined,
      isBotSession: id => id === 's1' || id === 's2', isLocalAgentRef: () => false, isLocalAgentRoute: () => false,
      chatOwners: new Map([['s1', 'b1']]), groupOwners: new Map(), pastOwners: new Map(), roomOwners: new Map(),
      live, liveOf: id => { if (!live.has(id)) live.set(id, { joined: [] }); return live.get(id) },
      teamTools: [], groupSessionsOf: () => [], unreadOf: () => [],
      eventsBackwards: (_sid, _sig, _pages, scan) => {
        if (scan) scan.complete = true
        return { [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }
      },
      resolveAgent: async id => (id === 's2' ? fresh : agent),
      createSession: async () => { created += 1; return 's2' },
      desiredModel: async () => 'mock/m', desiredEffort: async () => undefined,
      selectSessionModel: async () => {}, applyPermission: async () => {}, ensureCapabilities: async () => {},
      renewMemory: () => {}, moveSchedules: async () => {}, deliver: async () => {},
      teamFolder: () => '/tmp/team', workDirOf: () => '/tmp/team', isFolder: async () => true,
      roomProgress: new Map(),
    }
    partsInstall(rt)
    const errorListener = ctx.listeners.get('agent/request-error').at(-1)
    await errorListener(
      { agent, failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'Prompt is too long' }, signal: AbortSignal.timeout(5_000) },
      async () => 'next-called',
    )
    await waitFor(() => created === 1 || live.get('s1')?.overflowFailure === true, 'overflow decision settled')
    return { created, overflowFailure: live.get('s1')?.overflowFailure === true }
  }

  // Case 1: 6,000-token skill-invocation body (`form: 'instructions'`) after 1,000-token workspace instructions.
  const wsInstr = { role: 'user', content: [{ type: 'text', text: 'W'.repeat(4_000) }], source: { kind: 'agent-instructions', form: 'instructions' } }
  const skillBody = { role: 'user', content: [{ type: 'text', text: 'S'.repeat(24_000) }], source: { kind: 'skill-invocation', form: 'instructions' } }
  const handoff = { role: 'user', content: [{ type: 'text', text: '[Handoff · part 2]\n## Handoff note\n- ok' }], source: { kind: SOURCE_KIND, handoff: true } }
  const userTurn = { role: 'user', content: [{ type: 'text', text: 'do work' }], source: { kind: 'user' } }
  const res1 = await runOverflow({
    derived: [{ role: 'system', content: [{ type: 'text', text: 'sys' }] }, handoff, wsInstr, userTurn, skillBody],
    eventsBySeq: new Map([
      [1, { type: 'system/message' }],
      [2, { type: 'user/message', data: { source: handoff.source } }],
      [3, { type: 'user/message', data: { source: wsInstr.source } }],
      [4, { type: 'user/message', data: { source: userTurn.source } }],
      [5, { type: 'user/message', data: { source: skillBody.source } }],
    ]),
    // Total 32,000 > usable 30,000; reclaimable = 2,000 (handoff+user) + 6,000 (skill) = 8,000 -> projected ~24,500 <= 30,000.
    // If skillBody were misclassified as resident, projected would stay > 30,000 and block recovery.
    measure: () => ({
      totalTokens: 32_000,
      nodes: [
        { seq: 1, tokens: 23_000 },
        { seq: 2, tokens: 1_000 },
        { seq: 3, tokens: 1_000 },
        { seq: 4, tokens: 1_000 },
        { seq: 5, tokens: 6_000 },
      ],
    }),
  })
  assert.equal(res1.created, 1, 'loaded skill-invocation body must be reclaimable so overflow switch succeeds')
  assert.equal(res1.overflowFailure, false)

  // Case 2: `resume: true` handoff part overflowing on Turn 1 (`work.length === 0`, `carry = []`, `held = []`).
  const hugeResumeHandoff = {
    role: 'user',
    content: [{ type: 'text', text: `[Handoff · part 2]\n## Handoff note\n- ok\n\n## Latest messages\n${'R'.repeat(60_000)}` }],
    source: { kind: SOURCE_KIND, handoff: true, resume: true },
  }
  const res2 = await runOverflow({
    derived: [{ role: 'system', content: [{ type: 'text', text: 'sys' }] }, hugeResumeHandoff],
    eventsBySeq: new Map([
      [1, { type: 'system/message' }],
      [2, { type: 'user/message', data: { source: hugeResumeHandoff.source } }],
    ]),
    measure: () => ({
      totalTokens: 35_000,
      nodes: [
        { seq: 1, tokens: 20_000 },
        { seq: 2, tokens: 15_000 },
      ],
    }),
  })
  assert.equal(res2.created, 0, 'resume:true handoff overflowing on Turn 1 must refuse a rollover that would drop its embedded prompt')
  assert.equal(res2.overflowFailure, true)
})

test('Issue #4627: immediate Turn 2 after bare HANDOFF_ACK does not double-count partBase, and overflow chains hold across Turn 1 until healthy idle recovery', async () => {
  // Part A: when a non-resuming handoff commits on Turn 1 (bareHandoffStep) and a queued
  // user message immediately enters Turn 2 agent/pre-step before idle checkContext clears
  // `freshParts`, `partBase` must calibrate to the committed session size without adding
  // `estimateTokens(handoffText)` a second time.
  {
    const followed = []
    let s2Tokens = 10_000
    let s2Derived = []
    const ctx = fakeContext({
      services: {
        tokenMeter: {
          measure: (session) => ({ totalTokens: session.id === 's2' ? s2Tokens : 50_000 }),
        },
      },
    })
    ctx.logger = { warn: () => {}, info: () => {} }
    ctx.sessions = { flush: async () => {} }
    ctx.workspaceRegistry = { archiveSession: async () => {} }
    ctx.llm = {
      resolveModelInfo: async () => ({ context: { contextWindow: 40_000 }, defaultMaxTokens: 10_000 }), // usable=30,000, check=24,000
    }
    const bot = { id: 'b1', name: 'Kai', sessionId: 's1', model: 'small-provider/m', appliedModel: 'big-provider/m', segments: [] }
    const s1 = {
      id: 's1',
      status: 'idle',
      session: {
        id: 's1',
        header: { cwd: '/tmp/team' },
        requestHeader: () => ({ config: { provider: 'big-provider', model: 'm' } }),
        deriveMessages: () => [{ role: 'system', content: [{ type: 'text', text: 'sys' }] }],
        toolHistory: () => [],
      },
      whenIdle: async () => {},
      runMaintenance: async job => job(AbortSignal.timeout(5_000)),
      inbox: { nextStep: [], nextTurn: [] },
      followup: () => {},
      send: async () => {},
    }
    const s2 = {
      id: 's2',
      status: 'idle',
      session: {
        id: 's2',
        header: { cwd: '/tmp/team' },
        requestHeader: () => ({ config: { provider: 'small-provider', model: 'm' } }),
        deriveMessages: () => s2Derived,
        toolHistory: () => [],
      },
      whenIdle: async () => {},
      runMaintenance: async job => job(AbortSignal.timeout(5_000)),
      inbox: { nextStep: [], nextTurn: [] },
      followup: message => followed.push(message),
      send: async () => {},
    }
    const rt = {
      ctx, home: '/unused', config: {},
      state: { bots: { b1: bot }, rooms: {}, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
      warn: () => {}, load: async () => {}, save: async () => {}, readOnly: () => undefined,
      botOf: id => rt.state.bots[id], roomOf: () => undefined, selfOf: () => 'b1',
      chatOf: () => bot.sessionId, sessionOfRoom: () => undefined,
      isBotSession: id => id === 's1' || id === 's2', isLocalAgentRef: () => false, isLocalAgentRoute: () => false,
      engineOf: ref => (String(ref).startsWith('small-provider/') ? 'small' : 'big'),
      engineOfBot: subject => (String(subject?.model).startsWith('small-provider/') ? 'small' : 'big'),
      engineNameOf: ref => ref,
      chatOwners: new Map([['s1', 'b1'], ['s2', 'b1']]), groupOwners: new Map(), pastOwners: new Map(), roomOwners: new Map(),
      live: new Map(), teamTools: [], groupSessionsOf: () => [], unreadOf: () => [],
      eventsBackwards: async function* (_sid, _sig, _pages, scan) {
        yield { type: 'assistant/message', seq: 2, time: 2, data: { message: { content: [{ type: 'text', text: 'R'.repeat(12_000) }] } } }
        yield { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: 'U'.repeat(12_000) }], source: { kind: 'user' } } }
        if (scan) scan.complete = true
      },
      resolveAgent: async id => (id === 's2' ? s2 : s1),
      createSession: async () => 's2',
      desiredModel: async subject => subject.model, desiredEffort: async () => undefined,
      selectSessionModel: async () => {}, applyPermission: async () => {}, ensureCapabilities: async () => {},
      renewMemory: () => {}, moveSchedules: async () => {}, deliver: async () => {},
      teamFolder: () => '/tmp/team', workDirOf: () => '/tmp/team', isFolder: async () => true,
      roomProgress: new Map(),
    }
    partsInstall(rt)

    await rt.followEngine('b1')
    await waitFor(() => bot.sessionId === 's2' && followed.length > 0, 'switched to s2 with handoff')
    const handoffMsg = followed[0]
    const preStep = ctx.listeners.get('agent/pre-step').find(fn => /guardTaskInputPreStep/.test(String(fn)))

    // Turn 1 bare HANDOFF_ACK enters pre-step (freshParts stays populated) then commits handoff + HANDOFF_ACK.
    await preStep({ agent: s2, step: 1, messages: [handoffMsg], modelSelection: { provider: 'small-provider', model: 'm' }, signal: AbortSignal.timeout(5_000) }, async () => ({ kind: 'enter', messages: [handoffMsg] }))
    s2Derived = [
      { role: 'system', content: [{ type: 'text', text: 'sys' }] },
      handoffMsg,
      { role: 'assistant', content: [{ type: 'text', text: 'Got it, continuing from the handoff.' }] },
    ]
    s2Tokens = 10_000

    // Turn 2 starts immediately with a queued user prompt BEFORE idle checkContext runs.
    const followMsg = { role: 'user', content: [{ type: 'text', text: 'next task' }], source: { kind: 'user' } }
    await preStep({ agent: s2, step: 1, messages: [followMsg], modelSelection: { provider: 'small-provider', model: 'm' }, signal: AbortSignal.timeout(5_000) }, async () => ({ kind: 'enter', messages: [followMsg] }))

    assert.equal(
      rt.state.contextParts?.s2?.partBase,
      10_000,
      'Turn 2 pre-step after committed bare HANDOFF_ACK must calibrate partBase to committed size (10,000) without double-counting handoff tokens',
    )
  }

  // Part B: an overflow switch (`resume: true`, `overflow: true`) MUST keep its chain
  // across Turn 1 `turn/end` (`minReleaseTurn: 2`) so a still-pressurized Turn 1 that
  // overflows again cannot reset `resumeSwitches`, while a healthy Turn 1 settling below
  // `lines.check` releases the chain during idle `checkContext`.
  {
    const runOverflowSequence = async ({ healthyIdleAfterTurn1 }) => {
      let created = 0
      let measuredTotal = 32_000
      const ctx = fakeContext({
        services: {
          tokenMeter: {
            estimateMessage: (msg) => Math.ceil((msg?.content ?? []).map(b => b.text ?? '').join('').length / 4) + 4,
            measure: () => ({
              totalTokens: measuredTotal,
              nodes: [
                { seq: 1, tokens: Math.min(20_000, measuredTotal) },
                { seq: 2, tokens: Math.max(0, measuredTotal - 20_000) },
              ],
            }),
          },
        },
      })
      ctx.logger = { warn: () => {}, info: () => {} }
      ctx.sessions = { flush: async () => {} }
      ctx.workspaceRegistry = { archiveSession: async () => {} }
      ctx.llm = {
        resolveModelInfo: async () => ({ context: { contextWindow: 32_000 }, defaultMaxTokens: 2_000 }),
      }
      const bot = { id: 'b1', name: 'Kai', sessionId: 's1', model: 'mock/m', segments: [] }
      const makeOverflowAgent = (id) => ({
        id,
        status: 'running',
        session: {
          id,
          seq: 3,
          header: { cwd: '/tmp/team' },
          requestHeader: () => ({ config: { provider: 'mock', model: 'm' } }),
          deriveMessages: () => [
            { role: 'system', content: [{ type: 'text', text: 'sys' }] },
            { role: 'user', content: [{ type: 'text', text: 'U'.repeat(48_000) }], source: { kind: 'user' } },
          ],
          eventAt: seq => (seq === 1 ? { type: 'system/message' } : { type: 'user/message', data: { source: { kind: 'user' } } }),
          toolHistory: () => [],
        },
        whenIdle: async () => {},
        runMaintenance: async job => job(AbortSignal.timeout(5_000)),
        inbox: { nextStep: [], nextTurn: [] },
        followup: () => {},
        send: async () => {},
      })
      const agents = new Map([
        ['s1', makeOverflowAgent('s1')],
        ['s2', makeOverflowAgent('s2')],
        ['s3', makeOverflowAgent('s3')],
        ['s4', makeOverflowAgent('s4')],
        ['s5', makeOverflowAgent('s5')],
      ])
      const live = new Map()
      const rt = {
        ctx, home: '/unused', config: {},
        state: { bots: { b1: bot }, rooms: {}, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
        warn: () => {}, load: async () => {}, save: async () => {}, readOnly: () => undefined,
        botOf: id => rt.state.bots[id], roomOf: () => undefined, selfOf: () => 'b1',
        chatOf: () => bot.sessionId, sessionOfRoom: () => undefined,
        isBotSession: id => agents.has(id), isLocalAgentRef: () => false, isLocalAgentRoute: () => false,
        chatOwners: new Map([['s1', 'b1'], ['s2', 'b1'], ['s3', 'b1'], ['s4', 'b1'], ['s5', 'b1']]),
        groupOwners: new Map(), pastOwners: new Map(), roomOwners: new Map(),
        live, liveOf: id => { if (!live.has(id)) live.set(id, { joined: [] }); return live.get(id) },
        teamTools: [], groupSessionsOf: () => [], unreadOf: () => [],
        eventsBackwards: (_sid, _sig, _pages, scan) => {
          if (scan) scan.complete = true
          return { [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }
        },
        resolveAgent: async id => agents.get(id),
        createSession: async () => { created += 1; return `s${created + 1}` },
        desiredModel: async () => 'mock/m', desiredEffort: async () => undefined,
        selectSessionModel: async () => {}, applyPermission: async () => {}, ensureCapabilities: async () => {},
        renewMemory: () => {}, moveSchedules: async () => {}, deliver: async () => {},
        teamFolder: () => '/tmp/team', workDirOf: () => '/tmp/team', isFolder: async () => true,
        roomProgress: new Map(),
      }
      partsInstall(rt)
      const errorListener = ctx.listeners.get('agent/request-error').at(-1)
      const preStep = ctx.listeners.get('agent/pre-step').find(fn => /guardTaskInputPreStep/.test(String(fn)))
      const statusListeners = ctx.listeners.get('agent/status') ?? []

      let thrown
      for (let i = 1; i <= 4; i += 1) {
        const sid = `s${i}`
        const nextSid = `s${i + 1}`
        measuredTotal = 32_000
        try {
          await errorListener(
            { agent: agents.get(sid), failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'Prompt is too long' }, signal: AbortSignal.timeout(5_000) },
            async () => 'next-called',
          )
        } catch (error) {
          thrown = error
          break
        }
        await waitFor(() => bot.sessionId === nextSid, `overflow switch #${i} to ${nextSid}`)
        // Turn 1 finishes and invokes clearAutoSwitchChain(respectHandoffTurn: true):
        // minReleaseTurn: 2 keeps the overflow chain alive until idle checkContext verifies headroom.
        rt.clearAutoSwitchChain(nextSid, { turn: 1, respectHandoffTurn: true })
        if (healthyIdleAfterTurn1) {
          const nextAgent = agents.get(nextSid)
          // Turn 1 ran (clearing freshParts) and settled below lines.check -> idle checkContext releases chain.
          measuredTotal = 6_000
          await preStep(
            { agent: nextAgent, step: 1, messages: [{ role: 'user', content: [{ type: 'text', text: '[Handoff]' }], source: { kind: SOURCE_KIND, handoff: true, resume: true } }], modelSelection: { provider: 'mock', model: 'm' }, signal: AbortSignal.timeout(5_000) },
            async () => ({ kind: 'enter', messages: [] }),
          )
          nextAgent.status = 'idle'
          for (const listener of statusListeners) listener({ agent: nextAgent, status: 'idle' })
          await new Promise(resolve => setTimeout(resolve, 40))
        }
      }
      return { created, thrown }
    }

    // Without healthy idle recovery below lines.check, Turn 1 turn/end must NOT drop the overflow chain:
    // the 4th consecutive overflow hits TURN_PAUSED_SWITCH_LIMIT.
    const capped = await runOverflowSequence({ healthyIdleAfterTurn1: false })
    assert.equal(capped.created, 3, 'overflow switches without healthy headroom recovery must cap at AUTO_SWITCH_RESUME_LIMIT')
    assert.equal(capped.thrown?.code, 'TURN_PAUSED_SWITCH_LIMIT')

    // When each Turn 1 genuinely lands below lines.check and runs idle checkContext, the chain resets cleanly.
    const healthy = await runOverflowSequence({ healthyIdleAfterTurn1: true })
    assert.equal(healthy.created, 4, 'healthy Turn 1 below lines.check must release autoSwitchChains during idle checkContext')
    assert.equal(healthy.thrown, undefined)
  }
})
