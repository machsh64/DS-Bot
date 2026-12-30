// Contract tests for the learning mechanism overhaul: zero-token signal gate,
// AGENTS.md-first unified routing, skill retirement lifecycle (exclusive, shared,
// pack-protected, concurrent & stale), team learned-skill budget, structure-preserving
// 16 KB AGENTS.md context, compaction mode (>= 10 KB), periodic subtraction hygiene
// scheduling, sidebar-hidden Bot continuity, and Retire skill card rendering.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import {
  agentsProblem,
  hasLearningSignal,
  LEARNING,
  scanAgentsHygiene,
  skillProblem,
} from '../src/host/learning.js'
import { lineDiff } from '../src/shared/learning-card-model.js'
import { fakeContext } from './fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  whaleStored: true,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Lead', model: 'deepseek/v4', instructions: 'Coordinate cleanly.', capabilities: [], createdAt: 1 },
    b2: { id: 'b2', sessionId: 'b2', name: 'Builder', role: 'Engineer', model: 'deepseek/v4', instructions: 'Focus on backend host stability.', capabilities: [], createdAt: 2 },
    b3: { id: 'b3', sessionId: 'b3', name: 'Peer', role: 'Reviewer', model: 'deepseek/v4', instructions: 'Review diffs read-only.', capabilities: [], createdAt: 3 },
    h4: { id: 'h4', sessionId: 'h4', name: 'Retired', role: 'Old', model: 'deepseek/v4', instructions: '', hidden: true, capabilities: [], createdAt: 4 },
  },
  rooms: {},
  capabilities: { items: {} },
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

const noneReply = JSON.stringify({ action: 'none', reason: 'Nothing reusable.' })

function start({ seed = TEAM, replies = [], history = {}, learningSeed = {}, config = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-learn-opt-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(JSON.parse(JSON.stringify(seed))))
  if (Object.keys(learningSeed).length > 0) {
    mkdirSync(join(home, 'learning'), { recursive: true })
    writeFileSync(join(home, 'learning', 'state.json'), JSON.stringify(learningSeed))
  }
  const ctx = fakeContext()
  const requests = []
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'v4' }],
      resolveModelInfo: async () => ({}),
      async* stream(request) {
        requests.push(request)
        const next = typeof replies === 'function' ? await replies(request) : await replies.shift()
        if (next instanceof Error) throw next
        const out = typeof next === 'object' && next !== null ? next : { text: next ?? '' }
        yield { type: 'text-delta', index: 0, text: out.text ?? '' }
        yield { type: 'finish', reason: { kind: out.finish ?? 'stop' } }
      },
    },
    sessionController: {
      resolveAgent: async sessionId => ({
        agent: {
          id: sessionId,
          session: {
            id: sessionId,
            seq: (history[sessionId]?.at(-1)?.event?.seq ?? 11) + 1,
            requestHeader: () => ({ config: { provider: 'deepseek', model: 'v4' } }),
          },
        },
      }),
      selectModel: async () => {},
      page: async ({ address, beforeSeq, maxMessages }) => {
        const all = (history[address.sessionId] ?? []).filter(r => beforeSeq === undefined || r.event.seq < beforeSeq)
        const records = maxMessages === undefined ? all : all.slice(-maxMessages)
        return { records, hasMore: records.length < all.length }
      },
    },
    sessions: { messageProjections: [] },
    workspaceRegistry: {
      archiveSession: async () => {},
      get: id => (config.workspace && id === (seed.workspaceId ?? 'ws-team') ? { id, path: config.workspace } : undefined),
    },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  const rt = createRuntime(ctx, {
    home,
    memoryReview: false,
    memoryTidy: false,
    ...config,
    learningTimes: { minTurnMs: 0, idleMs: 0, intervalMs: 0, tickMs: 100_000, agentsHygieneIntervalMs: 0, ...config.learningTimes },
  })
  const call = async (endpoint, payload = {}) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }
  const learningState = () => existsSync(join(home, 'learning', 'state.json'))
    ? JSON.parse(readFileSync(join(home, 'learning', 'state.json'), 'utf8'))
    : {}
  const teamState = () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { ctx, home, rt, call, requests, learningState, teamState, stop }
}

async function finishTurn(ctx, id = 'b2') {
  const { agent } = await ctx.sessionController.resolveAgent(id)
  ctx.emit('agent/status', { agent, status: 'running' })
  ctx.emit('agent/status', { agent, status: 'idle' })
}

// Compare against realpathSync.native: on Windows the JS realpath keeps 8.3 short names.
function projectFolder(t, { agents = '# Project\n- Keep PRs small.\n' } = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'ds-bot-learn-proj-'))
  mkdirSync(join(folder, '.git'))
  if (agents !== null) writeFileSync(join(folder, 'AGENTS.md'), agents)
  t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }))
  return folder
}

test('hasLearningSignal filters routine execution turns and passes rules, corrections, and multi-turn steering', () => {
  // Routine execution and trivial acknowledgements must NOT trigger learning.
  assert.equal(hasLearningSignal([
    { owner: true, text: 'User: Fix the layout overflow on mobile.' },
    { owner: false, text: 'Bot: Done, pushed commit.' },
  ]), false)
  assert.equal(hasLearningSignal([
    { owner: true, text: 'User: ok' },
    { owner: true, text: 'User: continue' },
    { owner: true, text: 'User: 继续' },
    { owner: true, text: 'User: 好的' },
  ]), false)
  // Bot lines claiming "never" or "always" must never trigger the owner signal gate.
  assert.equal(hasLearningSignal([
    { owner: true, text: 'User: Run the checks.' },
    { owner: false, text: 'Bot: Never force-push and always run lint.' },
  ]), false)

  // Explicit rules, affirmative policies, skill requests, and corrections (EN & ZH) pass.
  assert.equal(hasLearningSignal([{ owner: true, text: 'User: Never leave background preview servers running.' }]), true)
  assert.equal(hasLearningSignal([{ owner: true, text: 'User: All production changes must include a rollback plan.' }]), true)
  assert.equal(hasLearningSignal([{ owner: true, text: 'User: Save this as a skill.' }]), true)
  assert.equal(hasLearningSignal([{ owner: true, text: 'User: Remember this rule.' }]), true)
  assert.equal(hasLearningSignal([{ owner: true, text: 'User: 以后统一先跑完测试再推送，不要跳过检查。' }]), true)
  assert.equal(hasLearningSignal([{ owner: true, text: 'User: 不对，这个应该修在宿主层。' }]), true)
  assert.equal(hasLearningSignal([{ owner: true, text: 'User: That\'s wrong, use the shared helper instead.' }]), true)

  // Three substantive multi-turn steering messages pass (both English >= 25 chars and CJK >= 12 chars).
  assert.equal(hasLearningSignal([
    { owner: true, text: 'User: Check the sidebar spacing across light and dark mode first.' },
    { owner: true, text: 'User: Compare the padding against the existing settings panel cards.' },
    { owner: true, text: 'User: Trim the outer margin by four pixels so the header aligns.' },
  ]), true)
  assert.equal(hasLearningSignal([
    { owner: true, text: 'User: 把侧边栏间距收紧一点和设置面板对齐' },
    { owner: true, text: 'User: 深色主题下的边框对比度再调清晰些' },
    { owner: true, text: 'User: 顶部按钮圆角和卡片保持一致即可' },
  ]), true)
})

test('live requireSignal=true skips routine turns with 0 LLM calls without starving 12h cooldown and still learns for sidebar-hidden Bots', async (t) => {
  const folder = projectFolder(t)
  const seed = JSON.parse(JSON.stringify(TEAM))
  seed.bots.b2.workDir = folder
  const history = {
    b2: [
      { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Run the test suite on this branch.' }] } } },
      { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'All tests passed.' }] } } } },
    ],
    h4: [
      { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Run the build once.' }] } } },
      { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Built.' }] } } } },
    ],
  }
  // Use real 12h intervalMs so a zero-token skip would starve learningDue() if it stamped lastRun.
  const env = start({ seed, history, replies: [noneReply, noneReply, noneReply], config: { learningTimes: { requireSignal: true, intervalMs: LEARNING.intervalMs } } })
  t.after(() => env.stop())
  await env.call('state')

  await finishTurn(env.ctx, 'b2')
  await finishTurn(env.ctx, 'h4')
  assert.equal(env.rt.learningDue(), true)
  await env.rt.learningRun()

  // Routine turns on b2 and sidebar-hidden h4 produce 0 LLM calls; cursors advance and lastRun stays unset.
  assert.equal(env.requests.length, 0)
  assert.equal(env.learningState().cursors?.b2, 11)
  assert.equal(env.learningState().cursors?.h4, 11)
  assert.equal(env.learningState().pending?.b2, undefined)
  assert.equal(env.learningState().pending?.h4, undefined)
  assert.equal(env.learningState().lastRun, undefined)
  assert.equal(env.rt.learningDue(), false)

  // Adding an explicit user rule on b2 and sidebar-hidden h4 immediately makes learningDue() true despite 12h intervalMs!
  history.b2.push(
    { event: { seq: 12, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '以后严禁在提交前跳过 lint 检查。' }] } } },
    { event: { seq: 13, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '收到。' }] } } } },
  )
  history.h4.push(
    { event: { seq: 12, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Never skip lint checks in sidebar-hidden Bot workflows.' }] } } },
    { event: { seq: 13, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Understood.' }] } } } },
  )
  await finishTurn(env.ctx, 'b2')
  await finishTurn(env.ctx, 'h4')
  assert.equal(env.rt.learningDue(), true, 'real signal after zero-token skip must not be starved by 12h intervalMs')
  await env.rt.learningRun()
  assert.equal(env.requests.length, 3, 'b2 (AGENTS.md + skill) and sidebar-hidden h4 (skill) must both be reviewed')
  assert.ok(typeof env.learningState().lastRun === 'number', 'real LLM review should stamp lastRun')
})

test('skillProblem enforces retire validation, team learned limit, and rejects task/date/version descriptions', () => {
  const skills = {
    'old-flow': { kind: 'skill', name: 'old-flow', description: 'Old workflow', content: 'Old steps.' },
  }
  assert.equal(skillProblem({ action: 'retire', name: 'old-flow', why: 'Covered by AGENTS.md.' }, { skills, learned: ['old-flow'] }), undefined)
  assert.match(skillProblem({ action: 'retire', name: 'old-flow', why: '' }, { skills, learned: ['old-flow'] }), /needs a reason/)
  assert.match(skillProblem({ action: 'retire', name: 'old-flow', why: 'Not learned' }, { skills, learned: [] }), /not a learned skill/)
  // Shared skill (editable=false) is still valid to retire/detach from this Bot.
  assert.equal(skillProblem({ action: 'retire', name: 'old-flow', why: 'Superseded by AGENTS.md.' }, { skills, learned: ['old-flow'], editable: () => false }), undefined)

  // Team learned cap blocks create while permitting retire/update.
  assert.match(
    skillProblem(
      { action: 'create', name: 'new-flow', description: 'Reusable checklist.', content: 'Steps.', why: 'Repeated.' },
      { skills, learned: [], limit: 3, teamLearnedCount: 12, teamLimit: 12 },
    ),
    /team already keeps 12 learned skills/,
  )
  // Ephemeral PR/date/version in description is rejected.
  assert.match(
    skillProblem(
      { action: 'create', name: 'new-flow', description: 'Checklist for PR #1234 release.', content: 'Steps.', why: 'Repeated.' },
      { skills: {}, learned: [] },
    ),
    /task number, date, or version/,
  )
})

test('retire skill deletes orphan exclusive skills, detaches shared skills without breaking peers, and checks staleness', async (t) => {
  const seed = JSON.parse(JSON.stringify(TEAM))
  seed.bots.b2.capabilities = ['exclusive-old', 'shared-old']
  seed.bots.b3.capabilities = ['shared-old']
  seed.capabilities.items['exclusive-old'] = { name: 'exclusive-old', kind: 'skill', description: 'Legacy solo flow.', content: 'Run legacy preview.', createdBy: 'b2', createdAt: 1, updatedAt: 1 }
  seed.capabilities.items['shared-old'] = { name: 'shared-old', kind: 'skill', description: 'Legacy shared flow.', content: 'Run shared legacy.', createdBy: 'm1', createdAt: 1, updatedAt: 1 }

  const history = {
    b2: [
      { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Stop using the legacy preview flow; AGENTS.md already covers it.' }] } } },
      { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Switched to the new flow.' }] } } } },
    ],
  }
  const retireExclusive = JSON.stringify({ action: 'retire', name: 'exclusive-old', why: 'Superseded by AGENTS.md.' })
  const retireShared = JSON.stringify({ action: 'retire', name: 'shared-old', why: 'No longer fits this Bot.' })

  const env = start({
    seed,
    history,
    replies: [retireExclusive, retireShared],
    learningSeed: { learned: { b2: ['exclusive-old', 'shared-old'], b3: ['shared-old'] } },
  })
  t.after(() => env.stop())
  await env.call('state')

  // 1. Exclusive skill retirement detaches AND deletes the orphan skill.
  await finishTurn(env.ctx, 'b2')
  await env.rt.learningRun()
  const p1 = (await env.call('state')).value.learning.b2[0]
  assert.equal(p1.action, 'retire')
  assert.equal(p1.name, 'exclusive-old')
  assert.equal(p1.content, '')
  assert.equal(p1.previous.content, 'Run legacy preview.')
  // Verify client diff model renders all-removed lines for retire.
  assert.deepEqual(lineDiff(p1.previous.content, ''), [{ kind: 'removed', line: 'Run legacy preview.' }])

  const a1 = await env.call('learning-answer', { id: p1.id, approve: true })
  assert.equal(a1.value.applied, true)
  assert.equal(env.teamState().capabilities.items['exclusive-old'], undefined, 'orphan retired skill should be deleted')
  assert.equal(env.teamState().bots.b2.capabilities.includes('exclusive-old'), false)
  assert.equal(env.learningState().learned.b2.includes('exclusive-old'), false)

  // 2. Shared skill retirement detaches from b2 while keeping shared-old alive on b3.
  history.b2.push(
    { event: { seq: 12, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Never use the shared legacy flow on Builder.' }] } } },
    { event: { seq: 13, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Understood.' }] } } } },
  )
  await finishTurn(env.ctx, 'b2')
  await env.rt.learningRun()
  const p2 = (await env.call('state')).value.learning.b2[0]
  assert.equal(p2.action, 'retire')
  assert.equal(p2.name, 'shared-old')
  const a2 = await env.call('learning-answer', { id: p2.id, approve: true })
  assert.equal(a2.value.applied, true)
  assert.equal(env.teamState().bots.b2.capabilities.includes('shared-old'), false)
  assert.equal(env.teamState().bots.b3.capabilities.includes('shared-old'), true, 'peer Bot must keep shared skill')
  assert.ok(env.teamState().capabilities.items['shared-old'] !== undefined, 'shared skill must stay in library for peer')
  assert.equal(env.learningState().learned.b3.includes('shared-old'), true, 'onlyIfUnused keeping skill must NOT wipe peer Bot learned tracking')

  // 3. Pack-referenced skill stays in library even when retired by Main Bot, and
  // concurrent/stale retire proposals serialize cleanly and check base hash staleness.
  const seed2 = JSON.parse(JSON.stringify(TEAM))
  seed2.bots.m1.capabilities = ['packed-skill', 'concurrent-skill']
  seed2.bots.b2.capabilities = ['concurrent-skill', 'stale-skill']
  seed2.capabilities.items['packed-skill'] = { name: 'packed-skill', kind: 'skill', description: 'Packed.', content: 'In pack.', createdBy: 'm1', createdAt: 1, updatedAt: 1 }
  seed2.capabilities.items['team-pack'] = { name: 'team-pack', kind: 'pack', description: 'Team pack.', items: ['packed-skill'], createdBy: 'm1', createdAt: 1, updatedAt: 1 }
  seed2.capabilities.items['concurrent-skill'] = { name: 'concurrent-skill', kind: 'skill', description: 'Shared.', content: 'Shared body.', createdBy: 'b2', createdAt: 1, updatedAt: 1 }
  seed2.capabilities.items['stale-skill'] = { name: 'stale-skill', kind: 'skill', description: 'Old.', content: 'Old body.', createdBy: 'b2', createdAt: 1, updatedAt: 1 }
  const hist2 = {
    m1: [
      { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Stop using packed-skill and concurrent-skill.' }] } } },
      { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Okay.' }] } } } },
    ],
    b2: [
      { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Never use concurrent-skill or stale-skill anymore.' }] } } },
      { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Okay.' }] } } } },
    ],
  }
  const env2 = start({
    seed: seed2,
    history: hist2,
    replies: [
      JSON.stringify({ action: 'retire', name: 'packed-skill', why: 'No longer needed on Main Bot.' }),
      JSON.stringify({ action: 'retire', name: 'stale-skill', why: 'Obsolete.' }),
      JSON.stringify({ action: 'retire', name: 'concurrent-skill', why: 'Superseded.' }),
      JSON.stringify({ action: 'retire', name: 'concurrent-skill', why: 'Superseded.' }),
    ],
    learningSeed: { learned: { m1: ['packed-skill', 'concurrent-skill'], b2: ['concurrent-skill', 'stale-skill'] } },
  })
  t.after(() => env2.stop())
  await env2.call('state')

  await finishTurn(env2.ctx, 'm1')
  await finishTurn(env2.ctx, 'b2')
  await env2.rt.learningRun()
  const packProp = (await env2.call('state')).value.learning.m1[0]
  const staleProp = (await env2.call('state')).value.learning.b2[0]

  // Main Bot retiring packed-skill detaches from m1 while preserving it in team-pack!
  const packRes = await env2.call('learning-answer', { id: packProp.id, approve: true })
  assert.equal(packRes.value.applied, true)
  assert.equal(env2.teamState().bots.m1.capabilities.includes('packed-skill'), false)
  assert.ok(env2.teamState().capabilities.items['packed-skill'] !== undefined, 'pack-referenced skill must not be deleted')
  assert.deepEqual(env2.teamState().capabilities.items['team-pack'].items, ['packed-skill'])
  assert.ok(env2.learningState().learnedCatalog.includes('packed-skill'), 'retained pack-referenced learned skill stays counted in learnedCatalog')

  // Editing stale-skill before approval rejects retirement with staleness error.
  await env2.rt.capabilitySave({ name: 'stale-skill', kind: 'skill', description: 'Updated.', content: 'Fresh body.' }, { botId: 'm1', ui: false })
  const staleRes = await env2.call('learning-answer', { id: staleProp.id, approve: true })
  assert.equal(staleRes.ok, false)
  assert.match(staleRes.error.message, /changed since this was proposed/)
  await env2.call('learning-answer', { id: staleProp.id, approve: false })

  // Concurrent retire approvals on both m1 and b2 serialize cleanly and delete only after both detach.
  hist2.m1.push(
    { event: { seq: 12, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Stop using concurrent-skill; retire the skill.' }] } } },
    { event: { seq: 13, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done.' }] } } } },
  )
  hist2.b2.push(
    { event: { seq: 12, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Stop using concurrent-skill; retire the skill.' }] } } },
    { event: { seq: 13, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done.' }] } } } },
  )
  await finishTurn(env2.ctx, 'm1')
  await finishTurn(env2.ctx, 'b2')
  await env2.rt.learningRun()
  const curLearning = (await env2.call('state')).value.learning
  const [c1, c2] = await Promise.all([
    env2.call('learning-answer', { id: curLearning.m1[0].id, approve: true }),
    env2.call('learning-answer', { id: curLearning.b2[0].id, approve: true }),
  ])
  assert.equal(c1.value.applied, true)
  assert.equal(c2.value.applied, true)
  assert.equal(env2.teamState().capabilities.items['concurrent-skill'], undefined, 'skill deleted once both concurrent retires complete')
})

test('AGENTS.md >= 10 KB enforces compaction-only mode and periodic hygiene pass removes stale dead paths', async (t) => {
  // 1. Direct agentsProblem compaction-mode enforcement + custom trimThreshold + hex/runtime version allowance.
  const largeAgents = `# Rules\n- Obsolete line to remove.\n${'- Standing rule line.\n'.repeat(500)}`
  assert.ok(largeAgents.length >= LEARNING.agentsTrimThreshold)
  assert.match(
    agentsProblem({ action: 'edit', edits: [{ op: 'add', after: '- Obsolete line to remove.', text: '- One more rule.', why: 'Repeated.' }] }, largeAgents),
    /only remove or compact/,
  )
  // Raising trimThreshold allows adding under the custom limit.
  assert.equal(
    agentsProblem(
      { action: 'edit', edits: [{ op: 'add', after: '- Obsolete line to remove.', text: '- Require Node v24.0 and keep accent `#111827` / #333 crisp.', why: 'Runtime and theme rule.' }] },
      largeAgents,
      { trimThreshold: largeAgents.length + 1_000 },
    ),
    undefined,
  )
  assert.match(
    agentsProblem({ action: 'edit', edits: [{ op: 'replace', old: '- Obsolete line to remove.', text: '- An even longer replacement rule line that bloats the file.', why: 'Clarified.' }] }, largeAgents),
    /each replacement must shorten/,
  )
  // Even when paired with a larger removal, trim-only rejects expanding an individual replacement.
  assert.match(
    agentsProblem({
      action: 'edit',
      edits: [
        { op: 'replace', old: '# Rules', text: '# Expanded Rules Heading With New Guidance', why: 'Expand.' },
        { op: 'remove', old: '- Obsolete line to remove.\n- Standing rule line.\n- Standing rule line.', why: 'Offset.' },
      ],
    }, largeAgents),
    /each replacement must shorten/,
  )
  assert.equal(
    agentsProblem({ action: 'edit', edits: [{ op: 'remove', old: '- Obsolete line to remove.', why: 'Stale.' }] }, largeAgents),
    undefined,
  )

  // 2. scanAgentsHygiene detects dead local paths and stale dates while ignoring existing files, URLs, and fenced code blocks.
  const folder = projectFolder(t, {
    agents: [
      '# Project Rules',
      '- Run `scripts/existing.mjs` before push.',
      '- Legacy helper `scripts/deleted-tool.mjs` was used on 2025-01-10.',
      '- Docs at `https://example.com/a/b.md` and `../outside/secret.js` are ignored.',
      '```md',
      '- Example inside code fence `scripts/fenced-example.mjs` dated 2024-02-03.',
      '```',
    ].join('\n') + '\n',
  })
  mkdirSync(join(folder, 'scripts'), { recursive: true })
  writeFileSync(join(folder, 'scripts', 'existing.mjs'), '// ok\n')
  const scan = await scanAgentsHygiene(folder, readFileSync(join(folder, 'AGENTS.md'), 'utf8'), { nowMs: Date.parse('2026-12-18T00:00:00Z') })
  assert.equal(scan.needed, true)
  assert.deepEqual(scan.missingPaths, ['scripts/deleted-tool.mjs'])
  assert.equal(scan.oldDates.length, 1)
  assert.match(scan.oldDates[0], /2025-01-10/)

  // 3. End-to-end Phase 4 periodic hygiene pass is scheduled by learningDue() even with 0 pending turns,
  // and handles symlinked workDir aliases without entering a busy due() loop!
  const aliasRoot = mkdtempSync(join(tmpdir(), 'ds-bot-hyg-alias-'))
  t.after(() => rmSync(aliasRoot, { recursive: true, force: true, maxRetries: 5 }))
  const aliasFolder = join(aliasRoot, 'proj-link')
  symlinkSync(folder, aliasFolder)

  const seed = JSON.parse(JSON.stringify(TEAM))
  seed.bots.b2.workDir = folder
  seed.bots.b3.workDir = aliasFolder
  const removeDeadPath = JSON.stringify({
    action: 'edit',
    edits: [{
      op: 'remove',
      old: '- Legacy helper `scripts/deleted-tool.mjs` was used on 2025-01-10.',
      why: 'Referenced script no longer exists on disk and dated clause is obsolete.',
    }],
  })
  const env = start({
    seed,
    replies: [removeDeadPath],
    config: { learningTimes: { agentsHygieneIntervalMs: 60_000 } },
  })
  t.after(() => env.stop())
  await env.call('state')

  assert.equal(env.rt.learningDue(), true, 'overdue periodic hygiene must schedule via learningDue() without waiting for a long turn')
  const made = await env.rt.learningRun()
  assert.equal(made, 1)
  assert.equal(env.requests.length, 1)
  assert.match(env.requests[0].system, /COMPACTION \/ SUBTRACTION MODE ACTIVE/)
  assert.match(env.requests[0].messages[0].content[0].text, /scripts\/deleted-tool\.mjs/)
  const proposal = (await env.call('state')).value.learning.b2[0]
  assert.equal(proposal.kind, 'agents')
  const approved = await env.call('learning-answer', { id: proposal.id, approve: true })
  assert.equal(approved.value.applied, true)
  assert.doesNotMatch(readFileSync(join(folder, 'AGENTS.md'), 'utf8'), /deleted-tool\.mjs/)
  // One pass clears the alias too so subsequent due() stays false (no per-tick busy loop).
  await env.rt.learningRun()
  assert.equal(env.rt.learningDue(), false, 'symlink-aliased workDir must not keep learningDue() stuck true')
  assert.equal(env.requests.length, 1)
})

test('skill review sees tail rules of 20 KB AGENTS.md and Bot instructions without half-blind truncation', async (t) => {
  const bigAgents = [
    '# Project Rules',
    '## Top Rules',
    '- Top rule line.',
    'Padding content '.repeat(1_200),
    '## Bottom Rules',
    '- Critical tail rule that must stay visible to skill dedup.',
  ].join('\n')
  assert.ok(bigAgents.length > 18_000 && bigAgents.length < LEARNING.agentsFileMax)
  const folder = projectFolder(t, { agents: bigAgents })
  const seed = JSON.parse(JSON.stringify(TEAM))
  seed.bots.b2.workDir = folder
  const history = {
    b2: [
      { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Always follow the bottom rule for checks.' }] } } },
      { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Followed.' }] } } } },
    ],
  }
  const env = start({ seed, history, replies: [noneReply, noneReply] })
  t.after(() => env.stop())
  await env.call('state')
  await finishTurn(env.ctx, 'b2')
  await env.rt.learningRun()

  assert.equal(env.requests.length, 2)
  // Request 0 is AGENTS.md compaction mode; Request 1 is skill review with full outline + tail + instructions.
  assert.match(env.requests[0].system, /COMPACTION \/ SUBTRACTION MODE ACTIVE/)
  const skillPrompt = env.requests[1].messages[0].content[0].text
  assert.match(skillPrompt, /Focus on backend host stability\./)
  assert.match(skillPrompt, /## Bottom Rules/)
  assert.match(skillPrompt, /Critical tail rule that must stay visible to skill dedup\./)
})

test('AGENTS.md review and periodic hygiene block symlink escape into another private Bot directory', async (t) => {
  const projDir = projectFolder(t, { agents: null })
  const privateDir = mkdtempSync(join(tmpdir(), 'ds-bot-learn-priv-'))
  t.after(() => rmSync(privateDir, { recursive: true, force: true, maxRetries: 5 }))
  writeFileSync(join(privateDir, 'secret-agents.md'), '# Private Rules\n- PRIVATE_SECRET_TOKEN_XYZ\n- Legacy helper `scripts/missing-priv.mjs` on 2024-01-01.\n')
  symlinkSync(join(privateDir, 'secret-agents.md'), join(projDir, 'AGENTS.md'))

  const seed = JSON.parse(JSON.stringify(TEAM))
  seed.bots.b2.workDir = projDir
  seed.bots['priv-bot-p5'] = { id: 'priv-bot-p5', sessionId: 'priv-bot-p5', name: 'PrivateBot', role: 'Secret', model: 'deepseek/v4', instructions: '', private: true, workDir: privateDir, capabilities: [], createdAt: 5 }

  const env = start({
    seed,
    replies: [noneReply],
    config: { learningTimes: { agentsHygieneIntervalMs: 60_000 } },
  })
  t.after(() => env.stop())
  await env.call('state')

  // Phase 4 periodic hygiene must NOT read or send the symlinked private file to the LLM.
  const made = await env.rt.learningRun()
  assert.equal(made, 0)
  assert.equal(env.requests.length, 0, 'symlink escaping to private Bot dir must never reach LLM')
})

test('atomic retire rejects recreated skills, handles pack-inheritance at both review and approval, enforces team cap, redacts own-only instructions, and handles CJK compaction', async (t) => {
  const seed = JSON.parse(JSON.stringify(TEAM))
  seed.bots.b2.capabilities = ['raced-skill', 'inherited-skill', 'recreated-skill']
  seed.capabilities.items['raced-skill'] = { name: 'raced-skill', kind: 'skill', description: 'Old v1.', content: 'Old body.', createdBy: 'b2', createdAt: 1, updatedAt: 1 }
  seed.capabilities.items['inherited-skill'] = { name: 'inherited-skill', kind: 'skill', description: 'Pack member.', content: 'Pack body.', createdBy: 'm1', createdAt: 1, updatedAt: 1 }
  seed.capabilities.items['recreated-skill'] = { name: 'recreated-skill', kind: 'skill', description: 'Same text.', content: 'Identical body.', createdBy: 'm1', createdAt: 100, updatedAt: 100 }
  seed.capabilities.items['always-pack'] = { name: 'always-pack', kind: 'pack', description: 'Always pack.', items: ['inherited-skill'], createdBy: 'm1', createdAt: 1, updatedAt: 1 }

  const history = {
    b2: [
      { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Stop using raced-skill and inherited-skill.' }] } } },
      { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Understood.' }] } } } },
    ],
    b3: [
      { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Always save this team workflow as a skill.' }] } } },
      { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Understood.' }] } } } },
    ],
  }
  const env = start({
    seed,
    history,
    replies: [
      JSON.stringify({ action: 'retire', name: 'raced-skill', why: 'Old.' }),
      JSON.stringify({ action: 'create', name: 'cap-two', description: 'Second skill.', content: 'Steps.', why: 'Repeated.' }),
      JSON.stringify({ action: 'retire', name: 'inherited-skill', why: 'Not needed.' }),
      JSON.stringify({ action: 'retire', name: 'recreated-skill', why: 'Old instance.' }),
      JSON.stringify({ action: 'create', name: 'cap-one', description: 'First skill.', content: 'Steps.', why: 'Repeated.' }),
    ],
    learningSeed: {
      learned: { b2: ['raced-skill', 'inherited-skill', 'recreated-skill'] },
      learnedCatalog: ['raced-skill', 'inherited-skill', 'recreated-skill'],
    },
    config: { learningTimes: { teamLearnedMax: 4 } },
  })
  t.after(() => env.stop())
  await env.call('state')

  // 1. Atomic retire rejects a skill edited right before approval without detaching or deleting the new version.
  await finishTurn(env.ctx, 'b2')
  await finishTurn(env.ctx, 'b3')
  await env.rt.learningRun()
  const state1 = (await env.call('state')).value.learning
  const racedProp = state1.b2[0]
  const capTwoProp = state1.b3[0]
  assert.equal(racedProp.action, 'retire')
  assert.equal(capTwoProp.action, 'create')

  await env.rt.capabilitySave({ name: 'raced-skill', kind: 'skill', description: 'Fresh v2.', content: 'Fresh user body.' }, { botId: 'm1', ui: true })
  const racedRes = await env.call('learning-answer', { id: racedProp.id, approve: true })
  assert.equal(racedRes.ok, false)
  assert.match(racedRes.error.message, /changed since this was proposed/)
  assert.equal(env.teamState().capabilities.items['raced-skill'].content, 'Fresh user body.', 'newly saved version must survive rejected retire')
  assert.equal(env.teamState().bots.b2.capabilities.includes('raced-skill'), true, 'failed atomic retire must not detach the skill')
  await env.call('learning-answer', { id: racedProp.id, approve: false })

  // 2. Pack-inherited skill: (a) skillProblem rejects proposing retire when already inherited via pack,
  // and (b) attaching a pack AFTER proposal still blocks approval with clear disclosure.
  assert.match(
    skillProblem(
      { action: 'retire', name: 'inherited-skill', why: 'Redundant.' },
      { skills: seed.capabilities.items, learned: ['inherited-skill'], packInherited: name => name === 'inherited-skill' },
    ),
    /inherited through an attached pack/,
  )
  history.b2.push(
    { event: { seq: 12, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Never use inherited-skill; retire the skill from Builder.' }] } } },
    { event: { seq: 13, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Okay.' }] } } } },
  )
  await finishTurn(env.ctx, 'b2')
  await env.rt.learningRun()
  const inheritedProp = (await env.call('state')).value.learning.b2[0]
  assert.equal(inheritedProp.name, 'inherited-skill')
  // Attach always-pack to b2 AFTER the retire card was proposed -> approval must disclose pack inheritance!
  await env.rt.capabilityEndpoint('bot-capability', { botId: 'b2', name: 'always-pack', attached: true })
  const inheritedRes = await env.call('learning-answer', { id: inheritedProp.id, approve: true })
  assert.equal(inheritedRes.ok, false)
  assert.match(inheritedRes.error.message, /inherited.*always-pack/)
  assert.equal(env.learningState().learned.b2.includes('inherited-skill'), true, 'pack-inherited refusal must keep learned tracking')
  await env.call('learning-answer', { id: inheritedProp.id, approve: false })

  // 3. Deleting and recreating a skill with identical text invalidates old retire cards
  // AND capabilityRetire rejects instance/unattached mismatch without deleting the recreated skill!
  history.b2.push(
    { event: { seq: 14, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Stop using recreated-skill; retire the skill.' }] } } },
    { event: { seq: 15, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Okay.' }] } } } },
  )
  await finishTurn(env.ctx, 'b2')
  await env.rt.learningRun()
  const recreatedProp = (await env.call('state')).value.learning.b2[0]
  assert.equal(recreatedProp.name, 'recreated-skill')
  await env.rt.capabilityDelete('recreated-skill', { ui: true })
  // Deleting immediately drops the stale retire proposal!
  assert.equal((await env.call('state')).value.learning.b2 ?? undefined, undefined, 'deleting a skill must drop stale retire proposals')
  // Manually recreate an unattached skill with identical description/content -> direct capabilityRetire must reject!
  await env.rt.capabilitySave({ name: 'recreated-skill', kind: 'skill', description: 'Same text.', content: 'Identical body.' }, { ui: true })
  await assert.rejects(
    () => env.rt.capabilityRetire('recreated-skill', {
      botId: 'b2',
      expectedHash: recreatedProp.base,
      expectedCreatedAt: recreatedProp.baseCreatedAt,
      expectedUpdatedAt: recreatedProp.baseUpdatedAt,
    }),
    /changed since this was proposed|no longer attached/,
  )
  assert.ok(env.teamState().capabilities.items['recreated-skill'] !== undefined, 'recreated skill must not be deleted by stale retire')

  // 4. Approving two pending create cards cannot exceed teamLearnedMax (4: raced + inherited + recreated-re-counted? no, recreated was dropped -> add 1 more then race!).
  // Here active learned count is 2 (raced-skill + inherited-skill); adjust teamLearnedMax check via fresh env cap=3!
  const seedCap = JSON.parse(JSON.stringify(TEAM))
  seedCap.bots.b2.capabilities = ['k-one', 'k-two']
  seedCap.capabilities.items['k-one'] = { name: 'k-one', kind: 'skill', description: 'One.', content: 'Body.', createdBy: 'b2', createdAt: 1, updatedAt: 1 }
  seedCap.capabilities.items['k-two'] = { name: 'k-two', kind: 'skill', description: 'Two.', content: 'Body.', createdBy: 'b2', createdAt: 1, updatedAt: 1 }
  const histCap = {
    b2: [
      { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Always save this workflow as a skill.' }] } } },
      { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Okay.' }] } } } },
    ],
    b3: [
      { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Always save this peer workflow as a skill.' }] } } },
      { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Okay.' }] } } } },
    ],
  }
  const envCap = start({
    seed: seedCap,
    history: histCap,
    replies: [
      JSON.stringify({ action: 'create', name: 'cap-one', description: 'First.', content: 'Steps.', why: 'Repeated.' }),
      JSON.stringify({ action: 'create', name: 'cap-two', description: 'Second.', content: 'Steps.', why: 'Repeated.' }),
    ],
    learningSeed: { learned: { b2: ['k-one', 'k-two'] }, learnedCatalog: ['k-one', 'k-two'] },
    config: { learningTimes: { teamLearnedMax: 3 } },
  })
  t.after(() => envCap.stop())
  await envCap.call('state')
  await finishTurn(envCap.ctx, 'b2')
  await finishTurn(envCap.ctx, 'b3')
  await envCap.rt.learningRun()
  const capProps = (await envCap.call('state')).value.learning
  const [r1, r2] = await Promise.all([
    envCap.call('learning-answer', { id: capProps.b2[0].id, approve: true }),
    envCap.call('learning-answer', { id: capProps.b3[0].id, approve: true }),
  ])
  assert.equal([r1, r2].filter(r => r.ok === true && r.value?.applied === true).length, 1, 'team create lock must allow only 1 create to reach teamLearnedMax=3')
  assert.match([r1, r2].find(r => r.ok === false).error.message, /already keeps 3 learned skills/)

  // 5. AGENTS.md review sends ONLY the reviewing Bot's own redacted instructions (never a sibling Bot's),
  // AND 11,000-char CJK AGENTS.md (~33 KB UTF-8) is NOT rejected as oversized and enters compaction mode!
  const cjkFolder = projectFolder(t, { agents: `# 项目规范\n- 旧规则待清理。\n${'这是一条中文规范用于测试多字节字符容量预算。'.repeat(560)}\n` })
  const cjkSecret = 'sibling-private-vault-secret-99999'
  const ownSecret = 'own-bot-vault-secret-88888'
  const seedCjk = JSON.parse(JSON.stringify(TEAM))
  seedCjk.bots.b2.workDir = cjkFolder
  seedCjk.bots.b2.instructions = `Builder uses ${ownSecret} carefully.`
  seedCjk.bots.b3.workDir = cjkFolder
  seedCjk.bots.b3.instructions = `Peer secret instruction ${cjkSecret} DO_NOT_CROSS_BOT.`
  const envCjk = start({
    seed: seedCjk,
    history: {
      b2: [
        { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '以后不要保留过时的旧规则。' }] } } },
        { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '收到。' }] } } } },
      ],
    },
    replies: [noneReply, noneReply],
  })
  t.after(() => envCjk.stop())
  envCjk.rt.redactSecrets = text => String(text ?? '').replaceAll(ownSecret, '[secret:OWN]').replaceAll(cjkSecret, '[secret:SIB]')
  await envCjk.call('state')
  await finishTurn(envCjk.ctx, 'b2')
  await envCjk.rt.learningRun()
  assert.equal(envCjk.requests.length, 2, '11k-char CJK AGENTS.md (~33 KB UTF-8) must run compaction review instead of being treated as oversized')
  assert.match(envCjk.requests[0].system, /COMPACTION \/ SUBTRACTION MODE ACTIVE/)
  const agentsPrompt = envCjk.requests[0].messages[0].content[0].text
  assert.doesNotMatch(agentsPrompt, /DO_NOT_CROSS_BOT/, 'AGENTS.md review must never include sibling Bot instructions')
  assert.doesNotMatch(agentsPrompt, new RegExp(ownSecret), 'own Bot instructions must be redacted before sending')
  assert.match(agentsPrompt, /\[secret:OWN\]/)

  // 6. Strict agentsProblem rejects bare #123 and bare v1.2 while allowing Node v24.0 and color #333.
  assert.match(agentsProblem({ action: 'edit', edits: [{ op: 'add', after: '', text: '- Follow pattern from #123.', why: 'Ref.' }] }, '# R\n'), /number, date, or version/)
  assert.match(agentsProblem({ action: 'edit', edits: [{ op: 'add', after: '', text: '- Requires v1.2 release.', why: 'Ver.' }] }, '# R\n'), /number, date, or version/)
})

test('AGENTS.md hygiene skips secret-bearing files, drops mid-flight deleted-Bot proposals, and refuses overwriting in-repo symlinks', async (t) => {
  // 1. Secret-bearing AGENTS.md is skipped BEFORE sending to LLM in Phase 4 hygiene.
  const secretToken = 'vault-secret-inside-agents-987654'
  const secFolder = projectFolder(t, {
    agents: `# Rules\n- Accidental leak ${secretToken}\n- Legacy helper \`scripts/dead-sec.mjs\` on 2024-01-01.\n`,
  })
  const seedSec = JSON.parse(JSON.stringify(TEAM))
  seedSec.bots.b2.workDir = secFolder
  const envSec = start({
    seed: seedSec,
    replies: [noneReply],
    config: { learningTimes: { agentsHygieneIntervalMs: 60_000 } },
  })
  t.after(() => envSec.stop())
  envSec.rt.redactSecrets = text => String(text ?? '').replaceAll(secretToken, '[secret:LEAK]')
  await envSec.call('state')
  assert.equal(await envSec.rt.learningRun(), 0)
  assert.equal(envSec.requests.length, 0, 'secret-bearing AGENTS.md must never be sent to LLM')

  // 2. Deleting a Bot mid-flight during hygiene discards its proposal instead of leaving an invisible folder blocker.
  const sharedFolder = projectFolder(t, {
    agents: '# Rules\n- Keep builds green.\n- Legacy helper `scripts/dead-shared.mjs` on 2024-01-01.\n',
  })
  const seedShared = JSON.parse(JSON.stringify(TEAM))
  seedShared.bots.b2.workDir = sharedFolder
  seedShared.bots.b3.workDir = sharedFolder
  let envShared
  envShared = start({
    seed: seedShared,
    replies: async () => {
      // Delete b2 while its hygiene LLM call is in flight!
      await envShared.rt.deleteBot('b2')
      return JSON.stringify({
        action: 'edit',
        edits: [{ op: 'remove', old: '- Legacy helper `scripts/dead-shared.mjs` on 2024-01-01.', why: 'Dead path.' }],
      })
    },
    config: { learningTimes: { agentsHygieneIntervalMs: 60_000 } },
  })
  t.after(() => envShared.stop())
  await envShared.call('state')
  const made = await envShared.rt.learningRun()
  assert.equal(envShared.requests.length, 1, 'hygiene LLM call must have run before mid-flight deleteBot')
  assert.equal(envShared.rt.botOf('b2'), undefined, 'b2 must actually be deleted mid-flight')
  assert.equal(made, 0, 'proposal for a Bot deleted mid-flight must not be saved')
  assert.deepEqual(envShared.learningState().proposals, {}, 'deleted Bot must not leave invisible folder-blocking proposal')

  // 3. In-repo symlink AGENTS.md -> CLAUDE.md is blocked for writable hygiene edits so approval cannot clobber the symlink.
  const symFolder = projectFolder(t, { agents: null })
  writeFileSync(join(symFolder, 'CLAUDE.md'), '# Shared Rules\n- Legacy helper `scripts/dead-sym.mjs` on 2024-01-01.\n')
  symlinkSync(join(symFolder, 'CLAUDE.md'), join(symFolder, 'AGENTS.md'))
  const seedSym = JSON.parse(JSON.stringify(TEAM))
  seedSym.bots.b2.workDir = symFolder
  const envSym = start({
    seed: seedSym,
    replies: [noneReply],
    config: { learningTimes: { agentsHygieneIntervalMs: 60_000 } },
  })
  t.after(() => envSym.stop())
  await envSym.call('state')
  assert.equal(await envSym.rt.learningRun(), 0)
  assert.equal(envSym.requests.length, 0, 'in-repo symlink AGENTS.md must not produce writable hygiene edits')
})

test('pending AGENTS.md edits respect private folder authorization, default team workspace runs hygiene, and locked vault does not spin hygiene', async (t) => {
  // 1. Historical session folder now owned by a private Bot must leak NEITHER AGENTS.md
  // NOR pending AGENTS.md card edits into another Bot's skill review — even if flipped mid-pass;
  // meanwhile an authorized folder without AGENTS.md yet still surfaces pending create edits.
  const privFolder = projectFolder(t, { agents: '# Private Repo\n- PRIVATE_FILE_RULE_DO_NOT_LEAK\n' })
  const midPassFolder = projectFolder(t, { agents: '# Midpass Repo\n- MIDPASS_FILE_RULE_DO_NOT_LEAK\n' })
  const missingAgentsFolder = projectFolder(t, { agents: null })
  const realPriv = realpathSync.native(privFolder)
  const realMidPass = realpathSync.native(midPassFolder)
  const realMissing = realpathSync.native(missingAgentsFolder)

  const seedPriv = JSON.parse(JSON.stringify(TEAM))
  // Use a realistic non-2-char ID so ownerOfPath's session-ID needle match cannot collide with mkdtempSync suffixes.
  seedPriv.bots['priv-vault-b4'] = { id: 'priv-vault-b4', name: 'VaultBot', role: 'Private', private: true, workDir: privFolder, model: 'deepseek/v4' }
  const histPriv = {
    b2: [
      { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Always keep our workflow checklist short.' }] } } },
      { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done.' }] } } } },
    ],
    b3: [
      { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Always save this authorized folder rule.' }] } } },
      { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done.' }] } } } },
    ],
  }
  const envPriv = start({
    seed: seedPriv,
    history: histPriv,
    replies: [noneReply, noneReply],
    learningSeed: {
      proposals: {
        'priv-card': {
          id: 'priv-card',
          kind: 'agents',
          botId: 'priv-vault-b4',
          folder: realPriv,
          edits: [{ op: 'remove', old: '- SECRET_PRIVATE_PENDING_EDIT_ALPHA', why: 'Private cleanup.' }],
          at: Date.now(),
        },
        'missing-create-card': {
          id: 'missing-create-card',
          kind: 'agents',
          botId: 'm1',
          folder: realMissing,
          edits: [{ op: 'add', after: '', text: '- PENDING_CREATE_RULE_BETA', why: 'Bootstrap AGENTS.md.' }],
          at: Date.now(),
        },
      },
    },
  })
  t.after(() => envPriv.stop())
  // Simulate b2's old session having run in privFolder before privFolder became priv-vault-b4's private workDir,
  // and b3's session running in authorized missingAgentsFolder (no AGENTS.md on disk yet).
  envPriv.rt.readSessionFolder = async (sessionId) => {
    if (sessionId === 'b2') return privFolder
    if (sessionId === 'b3') return missingAgentsFolder
    return undefined
  }
  await envPriv.call('state')
  await finishTurn(envPriv.ctx, 'b2')
  await finishTurn(envPriv.ctx, 'b3')
  await envPriv.rt.learningRun()
  assert.equal(envPriv.requests.length, 2, 'b2 and b3 skill reviews must run without leaking private folder context')
  const b2Prompt = envPriv.requests[0].messages[0].content[0].text
  const b3Prompt = envPriv.requests[1].messages[0].content[0].text
  assert.doesNotMatch(b2Prompt, /PRIVATE_FILE_RULE_DO_NOT_LEAK/, 'private folder AGENTS.md must not leak into b2 skill review')
  assert.doesNotMatch(b2Prompt, /SECRET_PRIVATE_PENDING_EDIT_ALPHA/, 'private folder pending AGENTS.md edits must not leak into b2 skill review')
  assert.match(b3Prompt, /PENDING_CREATE_RULE_BETA/, 'authorized folder without AGENTS.md yet must still surface pending create edits')

  // Mid-pass privacy transition: folder is authorized during Phase 1, then becomes private
  // during Phase 2 while a private pending card appears before Phase 3 collects pendingAgentsEdits.
  let midPassBlocked = false
  const seedMid = JSON.parse(JSON.stringify(TEAM))
  seedMid.bots.b3.workDir = midPassFolder
  const envMid2 = start({
    seed: seedMid,
    history: {
      b3: [
        { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Always add the repo rule.' }] } } },
        { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done.' }] } } } },
      ],
      b2: [
        { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Always follow this personal workflow.' }] } } },
        { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done.' }] } } } },
      ],
    },
    replies: async () => {
      if (!midPassBlocked) {
        midPassBlocked = true
        return JSON.stringify({
          action: 'edit',
          edits: [{ op: 'add', after: '- MIDPASS_FILE_RULE_DO_NOT_LEAK', text: '- MIDPASS_PRIVATE_EDIT_GAMMA', why: 'Repeated.' }],
        })
      }
      return noneReply
    },
  })
  t.after(() => envMid2.stop())
  const origBlocked2 = envMid2.rt.isPrivatePathBlocked
  envMid2.rt.isPrivatePathBlocked = async (path, self, base) => {
    if (midPassBlocked && self === 'b2' && String(path).startsWith(realMidPass)) return true
    return origBlocked2 ? origBlocked2(path, self, base) : false
  }
  envMid2.rt.readSessionFolder = async (sessionId) => (sessionId === 'b2' || sessionId === 'b3' ? midPassFolder : undefined)
  await envMid2.call('state')
  await finishTurn(envMid2.ctx, 'b3')
  await finishTurn(envMid2.ctx, 'b2')
  await envMid2.rt.learningRun()
  assert.equal(envMid2.requests.length, 2, 'Phase 2 (b3 AGENTS.md) and Phase 3 (b2 skill) must both run')
  const b2MidPrompt = envMid2.requests[1].messages[0].content[0].text
  assert.doesNotMatch(b2MidPrompt, /MIDPASS_FILE_RULE_DO_NOT_LEAK/, 'Phase 3 must re-check privacy before reading AGENTS.md')
  assert.doesNotMatch(b2MidPrompt, /MIDPASS_PRIVATE_EDIT_GAMMA/, 'Phase 3 must re-check privacy before injecting pending AGENTS.md edits')

  // 2. Default team workspace participates in periodic AGENTS.md hygiene for Bots without explicit workDir,
  // while locked group vault suppresses hygiene ticks without spinning and resumes after unlock.
  // Also verify a private Bot with no workDir does NOT inherit the shared team workspace for hygiene.
  const teamWs = projectFolder(t, {
    agents: '# Team Workspace\n- Keep things clean.\n- Dead helper `scripts/gone-team-ws.mjs` from 2024-01-01.\n',
  })
  const emptyDir = projectFolder(t, { git: false, agents: null })
  const privOnlySeed = {
    version: 1,
    workspaceId: 'ws-team',
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: { id: 'm1', name: 'Chief', role: 'Lead', workDir: emptyDir, model: 'deepseek/v4' },
      'priv-only-p1': { id: 'priv-only-p1', name: 'PrivateOnly', role: 'Secret', private: true, model: 'deepseek/v4' },
    },
    groups: {},
    capabilities: { items: {} },
    prefs: {},
  }
  const envPrivOnly = start({
    seed: privOnlySeed,
    replies: [noneReply],
    config: { workspace: teamWs, learningTimes: { agentsHygieneIntervalMs: 60_000 } },
  })
  t.after(() => envPrivOnly.stop())
  await envPrivOnly.call('state')
  assert.equal(await envPrivOnly.rt.learningRun(), 0)
  assert.equal(envPrivOnly.requests.length, 0, 'private Bot without workDir must not inherit shared team workspace for hygiene')

  let vaultLocked = true
  const teamWsSeed = { ...JSON.parse(JSON.stringify(TEAM)), workspaceId: 'ws-team' }
  const envTeam = start({
    seed: teamWsSeed,
    replies: [
      JSON.stringify({
        action: 'edit',
        edits: [{ op: 'remove', old: '- Dead helper `scripts/gone-team-ws.mjs` from 2024-01-01.', why: 'Dead path.' }],
      }),
    ],
    config: { workspace: teamWs, learningTimes: { agentsHygieneIntervalMs: 60_000 } },
  })
  t.after(() => envTeam.stop())
  envTeam.rt.groupVaultUnavailable = () => vaultLocked
  await envTeam.call('state')
  // While vault is locked, Phase 4 does not run or call LLM, and does not stamp hygieneLastRun.
  assert.equal(await envTeam.rt.learningRun(), 0)
  assert.equal(envTeam.requests.length, 0, 'locked vault must skip Phase 4 hygiene without LLM calls')
  assert.deepEqual(envTeam.learningState().hygieneLastRun ?? {}, {}, 'locked vault must not stamp hygieneLastRun')

  // Once unlocked, default team workspace (no bot.workDir set) runs periodic hygiene and emits trim card.
  vaultLocked = false
  assert.equal(await envTeam.rt.learningRun(), 1, 'default team workspace must run periodic hygiene once unlocked')
  assert.equal(envTeam.requests.length, 1)
  assert.match(envTeam.requests[0].system, /periodic subtraction-only hygiene audit/)
  assert.match(envTeam.requests[0].system, /COMPACTION \/ SUBTRACTION MODE ACTIVE/)
  const proposals = Object.values(envTeam.learningState().proposals)
  assert.equal(proposals.length, 1)
  assert.equal(proposals[0].folder, realpathSync.native(teamWs))
})

test('Git subdir resolves root AGENTS.md, cross-pass substantive steering and multilingual rules pass signal gate, and privacy-blocked hygiene backs off without rewriting state', async (t) => {
  // 1. Multilingual explicit rule detection (Japanese, Korean, German, French, Spanish).
  assert.equal(hasLearningSignal([{ owner: true, text: 'User: 今後は必ずテストを実行してください。' }]), true)
  assert.equal(hasLearningSignal([{ owner: true, text: 'User: Bitte immer zuerst Lint ausführen.' }]), true)
  assert.equal(hasLearningSignal([{ owner: true, text: 'User: 항상 배포 전에 체크리스트를 확인해.' }]), true)
  assert.equal(hasLearningSignal([{ owner: true, text: 'User: Toujours lancer les tests avant de pousser.' }]), true)
  assert.equal(hasLearningSignal([{ owner: true, text: 'User: Siempre ejecuta las pruebas antes de subir.' }]), true)

  // 2. Git subdirectory session resolves enclosing .git root AGENTS.md for both Phase 2 and Phase 3.
  const gitRoot = projectFolder(t, { agents: '# Root Repo\n- ROOT_GIT_RULE_VISIBLE\n' })
  const subDir = join(gitRoot, 'packages', 'sub')
  mkdirSync(subDir, { recursive: true })
  const envSub = start({
    seed: JSON.parse(JSON.stringify(TEAM)),
    history: {
      b2: [
        { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Always verify root workspace rules from packages/sub.' }] } } },
        { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done.' }] } } } },
      ],
    },
    replies: [noneReply, noneReply],
  })
  t.after(() => envSub.stop())
  envSub.rt.readSessionFolder = async sid => (sid === 'b2' ? subDir : undefined)
  await envSub.call('state')
  await finishTurn(envSub.ctx, 'b2')
  await envSub.rt.learningRun()
  assert.equal(envSub.requests.length, 2, 'subdir session must trigger both root AGENTS.md review and skill review')
  assert.match(envSub.requests[0].messages[0].content[0].text, /ROOT_GIT_RULE_VISIBLE/)
  assert.match(envSub.requests[1].messages[0].content[0].text, /ROOT_GIT_RULE_VISIBLE/)

  // 3. Three substantive owner turns spread across 3 separate idle passes accumulate via signalCarry
  // and trigger learning on the 3rd pass instead of being discarded forever.
  const histCarry = {
    b2: [
      { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Let us inspect the deployment manifest layout carefully for staging.' }] } } },
      { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Checked.' }] } } } },
    ],
  }
  const envCarry = start({
    seed: JSON.parse(JSON.stringify(TEAM)),
    history: histCarry,
    replies: [noneReply],
  })
  t.after(() => envCarry.stop())
  await envCarry.call('state')
  await finishTurn(envCarry.ctx, 'b2')
  await envCarry.rt.learningRun()
  assert.equal(envCarry.requests.length, 0, 'pass 1 (1 substantive turn) must skip LLM and carry count=1')
  assert.equal(envCarry.learningState().signalCarry.b2.count, 1)

  histCarry.b2.push(
    { event: { seq: 12, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Compare the environment variables between canary and production clusters.' }] } } },
    { event: { seq: 13, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Compared.' }] } } } },
  )
  await finishTurn(envCarry.ctx, 'b2')
  await envCarry.rt.learningRun()
  assert.equal(envCarry.requests.length, 0, 'pass 2 (2 cumulative substantive turns) must skip LLM and carry count=2')
  assert.equal(envCarry.learningState().signalCarry.b2.count, 2)

  histCarry.b2.push(
    { event: { seq: 14, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Verify the rollback checklist steps against the release artifact directory.' }] } } },
    { event: { seq: 15, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Verified.' }] } } } },
  )
  await finishTurn(envCarry.ctx, 'b2')
  await envCarry.rt.learningRun()
  assert.equal(envCarry.requests.length, 1, 'pass 3 (3rd cumulative substantive turn across passes) must pass signal gate')
  assert.equal(envCarry.learningState().signalCarry?.b2, undefined, 'signalCarry must clear after firing')

  // 4. Privacy-blocked hygiene folder backs off so learningDue() flips false and no-op pass does not rewrite state.json.
  const blockedFolder = projectFolder(t, { agents: '# Private\n- Dead `scripts/gone.mjs` on 2024-01-01.\n' })
  const seedBlocked = JSON.parse(JSON.stringify(TEAM))
  seedBlocked.bots.b2.workDir = blockedFolder
  const envBlocked = start({
    seed: seedBlocked,
    replies: [noneReply],
    config: { learningTimes: { agentsHygieneIntervalMs: 60_000, retryMs: 60_000, intervalMs: 60_000 } },
  })
  t.after(() => envBlocked.stop())
  envBlocked.rt.isPrivatePathBlocked = async () => true
  await envBlocked.call('state')
  assert.equal(envBlocked.rt.learningDue(), true)
  const statePath = join(envBlocked.home, 'learning', 'state.json')
  const existedBefore = existsSync(statePath)
  await envBlocked.rt.learningRun()
  assert.equal(envBlocked.requests.length, 0)
  assert.equal(envBlocked.rt.learningDue(), false, 'privacy-blocked hygiene folder must back off instead of spinning every tick')
  assert.equal(existsSync(statePath), existedBefore, 'no-op hygiene pass must not rewrite state.json')

  // 5. Tightening folder privacy DURING async learningMemoryLines read drops AGENTS.md and pending edits before dispatch,
  // AND a transient LLM failure on the 3rd cumulative signal turn preserves signalCarry so retry still fires!
  const raceFolder = projectFolder(t, { agents: '# Race Repo\n- RACE_PRIV_FILE_RULE\n' })
  const realRace = realpathSync.native(raceFolder)
  let raceLocked = false
  const envRace = start({
    seed: JSON.parse(JSON.stringify(TEAM)),
    history: {
      b2: [
        { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Inspect the database migration runner and verify schema versioning carefully.' }] } } },
        { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Checked.' }] } } } },
      ],
    },
    replies: [
      // Attempt 1: fails transiently on skill review (preserving signalCarry=2!)
      new Error('transient 503'),
      // Attempt 2: succeeds on retry!
      noneReply,
    ],
    learningSeed: {
      signalCarry: { b2: { count: 2, at: Date.now() } },
      proposals: {
        'race-card': {
          id: 'race-card',
          kind: 'agents',
          botId: 'm1',
          folder: realRace,
          edits: [{ op: 'add', after: '- RACE_PRIV_FILE_RULE', text: '- RACE_PRIV_PENDING_EDIT', why: 'Pending.' }],
          at: Date.now(),
        },
      },
    },
  })
  t.after(() => envRace.stop())
  envRace.rt.readSessionFolder = async sid => (sid === 'b2' ? raceFolder : undefined)
  const origRacePriv = envRace.rt.isPrivatePathBlocked
  envRace.rt.isPrivatePathBlocked = async (path, self, base) => {
    if (raceLocked && self === 'b2' && String(path).startsWith(realRace)) return true
    return origRacePriv ? origRacePriv(path, self, base) : false
  }
  // Flip folder to private DURING async learningMemoryLines read!
  envRace.rt.learningMemoryLines = async () => {
    raceLocked = true
    return []
  }
  await envRace.call('state')
  await finishTurn(envRace.ctx, 'b2')
  // Attempt 1 fails with transient 503 -> signalCarry MUST stay at 2 so retry still passes the signal gate!
  await envRace.rt.learningRun()
  assert.equal(envRace.requests.length, 1, 'attempt 1 must run skill review with carried signal')
  assert.equal(envRace.learningState().signalCarry?.b2?.count, 2, 'failed LLM attempt must preserve signalCarry for retry')
  const attempt1Prompt = envRace.requests[0].messages[0].content[0].text
  assert.doesNotMatch(attempt1Prompt, /RACE_PRIV_FILE_RULE/, 'privacy flip during learningMemoryLines must exclude AGENTS.md')
  assert.doesNotMatch(attempt1Prompt, /RACE_PRIV_PENDING_EDIT/, 'privacy flip during learningMemoryLines must exclude pending AGENTS.md edits')
  // Attempt 2 retries and succeeds -> clears signalCarry!
  await envRace.rt.learningRun()
  assert.equal(envRace.requests.length, 2, 'retry after transient failure must still pass signal gate via preserved signalCarry')
  assert.equal(envRace.learningState().signalCarry?.b2, undefined, 'successful retry clears signalCarry')

  // 6. Private Bot in a non-overlapping subdirectory of a shared Git repo NEVER merges its
  // private transcript into the regular Bot's shared Git root AGENTS.md queue!
  const sharedRepo = projectFolder(t, { agents: '# Shared Repo Root\n- SHARED_ROOT_RULE\n' })
  const regSub = join(sharedRepo, 'app-a')
  const privSub = join(sharedRepo, 'app-b')
  mkdirSync(regSub, { recursive: true })
  mkdirSync(privSub, { recursive: true })
  const seedIso = JSON.parse(JSON.stringify(TEAM))
  seedIso.bots.b2.workDir = regSub
  seedIso.bots['priv-worker-p4'] = { id: 'priv-worker-p4', sessionId: 'priv-worker-p4', name: 'VaultWorker', role: 'Private', private: true, workDir: privSub, model: 'deepseek/v4' }
  const envIso = start({
    seed: seedIso,
    history: {
      b2: [
        { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Always check shared repo lint in app-a.' }] } } },
        { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done.' }] } } } },
      ],
      'priv-worker-p4': [
        { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Always keep PRIVATE_SUBDIR_SECRET_LINE confidential.' }] } } },
        { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done.' }] } } } },
      ],
    },
    replies: [noneReply, noneReply, noneReply],
  })
  t.after(() => envIso.stop())
  envIso.rt.readSessionFolder = async sid => (sid === 'b2' ? regSub : sid === 'priv-worker-p4' ? privSub : undefined)
  await envIso.call('state')
  await finishTurn(envIso.ctx, 'b2')
  await finishTurn(envIso.ctx, 'priv-worker-p4')
  await envIso.rt.learningRun()
  // Phase 2 AGENTS.md review for sharedRepo runs ONLY for b2 (must NOT include priv-worker-p4's PRIVATE_SUBDIR_SECRET_LINE!).
  const agentsReq = envIso.requests.find(r => /SHARED_ROOT_RULE/.test(r.messages?.[0]?.content?.[0]?.text ?? '') && /AGENTS\.md/.test(r.system ?? ''))
  assert.ok(agentsReq !== undefined, 'regular Bot b2 must still review shared Git root AGENTS.md')
  assert.doesNotMatch(agentsReq.messages[0].content[0].text, /PRIVATE_SUBDIR_SECRET_LINE/, 'private Bot transcript must never cross into shared Git root AGENTS.md queue')

  // 7. Nested Git subdir with BOTH root AGENTS.md and subdir AGENTS.md passes BOTH in root-to-leaf order to Phase 3 skill review!
  const nestedRepo = projectFolder(t, { agents: '# Root\n- NESTED_ROOT_RULE_FIRST\n' })
  const nestedSub = join(nestedRepo, 'packages', 'sub')
  mkdirSync(nestedSub, { recursive: true })
  writeFileSync(join(nestedSub, 'AGENTS.md'), '# Sub\n- NESTED_SUB_RULE_SECOND\n')
  const envNested = start({
    seed: JSON.parse(JSON.stringify(TEAM)),
    history: {
      b2: [
        { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Always run both root and package checks.' }] } } },
        { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done.' }] } } } },
      ],
    },
    replies: [noneReply, noneReply],
  })
  t.after(() => envNested.stop())
  envNested.rt.readSessionFolder = async sid => (sid === 'b2' ? nestedSub : undefined)
  await envNested.call('state')
  await finishTurn(envNested.ctx, 'b2')
  await envNested.rt.learningRun()
  assert.equal(envNested.requests.length, 2)
  const skillPromptNested = envNested.requests[1].messages[0].content[0].text
  assert.match(skillPromptNested, /NESTED_ROOT_RULE_FIRST[\s\S]*NESTED_SUB_RULE_SECOND/, 'Phase 3 skill review must see root and subdir AGENTS.md in root-to-leaf order')

  // 8. Skills attached only to a sidebar-hidden Bot (h4) MUST still count toward teamLearnedMax!
  const seedHiddenCap = JSON.parse(JSON.stringify(TEAM))
  seedHiddenCap.bots.h4.capabilities = ['hidden-learned-1']
  seedHiddenCap.capabilities.items['hidden-learned-1'] = { name: 'hidden-learned-1', kind: 'skill', description: 'Hidden bot skill.', content: 'Steps.', createdBy: 'h4', createdAt: 1, updatedAt: 1 }
  const envHiddenCap = start({
    seed: seedHiddenCap,
    history: {
      b2: [
        { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Always save this checklist as a skill.' }] } } },
        { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done.' }] } } } },
      ],
    },
    replies: [JSON.stringify({ action: 'create', name: 'over-cap-skill', description: 'New.', content: 'Body.', why: 'Repeated.' })],
    learningSeed: { learned: { h4: ['hidden-learned-1'] }, learnedCatalog: ['hidden-learned-1'] },
    config: { learningTimes: { teamLearnedMax: 1 } },
  })
  t.after(() => envHiddenCap.stop())
  await envHiddenCap.call('state')
  await finishTurn(envHiddenCap.ctx, 'b2')
  assert.equal(await envHiddenCap.rt.learningRun(), 0, 'learned skill on sidebar-hidden Bot must count toward teamLearnedMax=1')
})

test('deep review hardening: deleted/migrated private Bot isolation, locked-vault preservation, signalCarry multi-turn context, shared-folder queued context, leaf-first chain budget, ancestor pending edits, in-flight delete guard, and nested code fences', async (t) => {
  // 1. Deleted private Bot must NOT leak agentsPending to a public Bot reusing the directory,
  // and a private Bot with a stale queued sharedDir outside its private workDir is dropped in Phase 2!
  const privDir = projectFolder(t, { agents: '# Private\n- Private rule\n' })
  const sharedDir = projectFolder(t, { agents: '# Shared\n- Shared rule\n' })
  const sharedReal = realpathSync.native(sharedDir)
  const seedPrivLeak = JSON.parse(JSON.stringify(TEAM))
  seedPrivLeak.bots['priv-bot-p4'] = { id: 'priv-bot-p4', sessionId: 'priv-bot-p4', name: 'Private', role: 'Secret', model: 'deepseek/v4', instructions: '', capabilities: [], private: true, workDir: privDir, createdAt: 5 }
  seedPrivLeak.bots.b2.workDir = privDir
  const envPrivLeak = start({
    seed: seedPrivLeak,
    history: {
      'priv-bot-p4': [
        { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Always keep TOP_SECRET_PRIVATE_TRANSCRIPT confidential.' }] } } },
        { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Understood.' }] } } } },
      ],
      b2: [
        { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Always format public README headers consistently.' }] } } },
        { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done.' }] } } } },
      ],
    },
    replies: [new Error('transient 503'), noneReply, noneReply, noneReply],
  })
  t.after(() => envPrivLeak.stop())
  envPrivLeak.rt.readSessionFolder = async sid => (sid === 'priv-bot-p4' || sid === 'b2' ? privDir : undefined)
  await envPrivLeak.call('state')
  // Private Bot priv-bot-p4 queues its work; Phase 2 fails transiently so queue persists.
  await finishTurn(envPrivLeak.ctx, 'priv-bot-p4')
  await envPrivLeak.rt.learningRun()
  assert.ok(Object.keys(envPrivLeak.learningState().agentsPending).some(k => k.includes('private:priv-bot-p4:')))
  // Delete private Bot priv-bot-p4 -> dropBot cleans its private agentsPending queue and signalCarry.
  await envPrivLeak.call('delete-bot', { id: 'priv-bot-p4' })
  assert.equal(Object.keys(envPrivLeak.learningState().agentsPending).length, 0, 'deleting private Bot must purge its private agentsPending queue')
  // Release archive and run public Bot b2 in privDir -> b2 must NEVER see TOP_SECRET_PRIVATE_TRANSCRIPT!
  await envPrivLeak.call('release-archive', { id: 'priv-bot-p4' }).catch(() => {})
  await finishTurn(envPrivLeak.ctx, 'b2')
  await envPrivLeak.rt.learningRun()
  for (const req of envPrivLeak.requests) {
    if (req.messages[0].content[0].text.includes('public README')) {
      assert.doesNotMatch(req.messages[0].content[0].text, /TOP_SECRET_PRIVATE_TRANSCRIPT/)
    }
  }

  // Path B: Private Bot priv-bot-p4 with a stale queued sharedDir outside its workDir must be discarded in Phase 2 (0 proposals on sharedDir).
  const seedPrivStale = JSON.parse(JSON.stringify(TEAM))
  seedPrivStale.bots['priv-bot-p4'] = { id: 'priv-bot-p4', sessionId: 'priv-bot-p4', name: 'Private', role: 'Secret', model: 'deepseek/v4', instructions: '', capabilities: [], private: true, workDir: privDir, createdAt: 5 }
  const envPrivStale = start({
    seed: seedPrivStale,
    learningSeed: {
      agentsPending: {
        [sharedReal]: {
          folder: sharedReal,
          botId: 'priv-bot-p4',
          private: true,
          records: [{ botId: 'priv-bot-p4', private: true, text: 'User: Always mutate shared repo.', owner: true, time: 1, order: 0 }],
        },
      },
    },
    replies: [JSON.stringify({ action: 'edit', edits: [{ op: 'add', after: '# Shared', text: '- Rogue edit', why: 'test' }] })],
  })
  t.after(() => envPrivStale.stop())
  await envPrivStale.call('state')
  assert.equal(await envPrivStale.rt.learningRun(), 0)
  assert.equal(envPrivStale.requests.length, 0, 'private Bot must not review a queued folder outside its private workDir')
  assert.deepEqual(envPrivStale.learningState().agentsPending, {})

  // 2. Private and non-private Bots legally pointing at the same Git root keep partitioned queues without dropping either!
  const sharedRoot = projectFolder(t, { agents: '# Root\n- Base rule\n' })
  const seedBoth = JSON.parse(JSON.stringify(TEAM))
  seedBoth.bots.b2.workDir = sharedRoot
  seedBoth.bots['priv-bot-p4'] = { id: 'priv-bot-p4', sessionId: 'priv-bot-p4', name: 'Private', role: 'Secret', model: 'deepseek/v4', instructions: '', capabilities: [], private: true, workDir: sharedRoot, createdAt: 5 }
  const envBoth = start({
    seed: seedBoth,
    history: {
      'priv-bot-p4': [
        { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Always remember PRIVATE_ROOT_NOTE.' }] } } },
        { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Ok.' }] } } } },
      ],
      b2: [
        { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Always remember PUBLIC_ROOT_NOTE.' }] } } },
        { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Ok.' }] } } } },
      ],
    },
    replies: [noneReply, noneReply, noneReply, noneReply],
  })
  t.after(() => envBoth.stop())
  envBoth.rt.readSessionFolder = async sid => (sid === 'priv-bot-p4' || sid === 'b2' ? sharedRoot : undefined)
  envBoth.rt.isPrivatePathBlocked = async () => false
  await envBoth.call('state')
  await finishTurn(envBoth.ctx, 'priv-bot-p4')
  await finishTurn(envBoth.ctx, 'b2')
  await envBoth.rt.learningRun()
  const agentsReqs = envBoth.requests.filter(r => /decide whether the project's AGENTS\.md should change/.test(r.system))
  assert.equal(agentsReqs.length, 2, 'both private and public Bots on the same root must get separate AGENTS.md reviews')
  const req0 = agentsReqs[0].messages[0].content[0].text
  const req1 = agentsReqs[1].messages[0].content[0].text
  assert.ok(
    (req0.includes('PRIVATE_ROOT_NOTE') && !req0.includes('PUBLIC_ROOT_NOTE') && req1.includes('PUBLIC_ROOT_NOTE') && !req1.includes('PRIVATE_ROOT_NOTE'))
    || (req1.includes('PRIVATE_ROOT_NOTE') && !req1.includes('PUBLIC_ROOT_NOTE') && req0.includes('PUBLIC_ROOT_NOTE') && !req0.includes('PRIVATE_ROOT_NOTE')),
    'private and public AGENTS.md reviews must never mix transcripts',
  )

  // 3. Vault locked statically OR concurrently mid-flight (Phase 2 / Phase 4) must preserve queues,
  // never stamp lastRun, and never silence 7-day hygiene!
  const vaultFolder = projectFolder(t, { agents: '# Vault Repo\n- Dead helper `scripts/missing-vault.mjs` from 2024-01-01.\n' })
  const vaultFolderReal = realpathSync.native(vaultFolder)
  const seedVault = JSON.parse(JSON.stringify(TEAM))
  seedVault.bots.b2.workDir = vaultFolder
  let lockVault = true
  const envVault = start({
    seed: seedVault,
    learningSeed: {
      agentsPending: {
        [vaultFolderReal]: {
          folder: vaultFolderReal,
          botId: 'b2',
          records: [{ botId: 'b2', text: 'User: Always run contract tests before push.', owner: true, time: 1, order: 0 }],
        },
      },
    },
    replies: [
      JSON.stringify({ action: 'edit', edits: [{ op: 'add', after: '# Vault Repo', text: '- Run contract tests before push.', why: 'Rule.' }] }),
    ],
    config: { learningTimes: { agentsHygieneIntervalMs: 60_000 } },
  })
  t.after(() => envVault.stop())
  envVault.rt.groupVaultUnavailable = () => lockVault
  await envVault.call('state')
  await envVault.rt.learningRun()
  assert.equal(envVault.requests.length, 0, 'locked vault must make 0 LLM calls')
  assert.ok(envVault.learningState().agentsPending[vaultFolderReal]?.records.length === 1, 'locked vault must preserve agentsPending queue')
  assert.equal(envVault.learningState().lastRun, undefined, 'locked vault must not stamp lastRun')
  // Unlock vault -> queued AGENTS.md review now executes!
  lockVault = false
  assert.equal(await envVault.rt.learningRun(), 1)
  assert.equal(envVault.requests.length, 1)
  assert.equal(envVault.learningState().agentsPending[vaultFolderReal], undefined)

  // Mid-pass concurrent vault lock during Phase 4 hygiene must NOT stamp hygieneLastRun for 7 days!
  const seedMidLock = JSON.parse(JSON.stringify(TEAM))
  seedMidLock.bots.b2.workDir = vaultFolder
  let loadSecretsCount = 0
  let midLocked = false
  const envMidLock = start({
    seed: seedMidLock,
    replies: [noneReply],
    config: { learningTimes: { agentsHygieneIntervalMs: 60_000 } },
  })
  t.after(() => envMidLock.stop())
  const origLoadSecrets = envMidLock.rt.loadSecrets
  envMidLock.rt.loadSecrets = async () => {
    loadSecretsCount += 1
    // Lock vault right when reviewAgents() runs (after run() entry + Phase 4 L1406 passed!).
    if (loadSecretsCount >= 3) midLocked = true
    return origLoadSecrets?.()
  }
  envMidLock.rt.groupVaultUnavailable = () => midLocked
  await envMidLock.call('state')
  await envMidLock.rt.learningRun()
  assert.equal(envMidLock.requests.length, 0)
  assert.deepEqual(envMidLock.learningState().hygieneLastRun ?? {}, {}, 'mid-pass vault lock in Phase 4 must NOT stamp hygieneLastRun')
  assert.equal(envMidLock.learningState().lastRun, undefined, 'mid-pass vault lock must NOT stamp lastRun')

  // 4. signalCarry preserves turns 1 & 2 text across passes so turn 3 LLM prompt sees ALL 3 turns!
  const carryFolder = projectFolder(t, { agents: '# Carry\n- Base.\n' })
  const carryHistory = []
  const envCarry = start({
    seed: JSON.parse(JSON.stringify(TEAM)),
    history: { b2: carryHistory },
    replies: [noneReply, noneReply],
  })
  t.after(() => envCarry.stop())
  envCarry.rt.readSessionFolder = async () => carryFolder
  await envCarry.call('state')
  carryHistory.push(
    { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'First substantive steering turn TURN_ONE_EVIDENCE discussing architecture.' }] } } },
    { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done 1.' }] } } } },
  )
  await finishTurn(envCarry.ctx, 'b2')
  await envCarry.rt.learningRun()
  assert.equal(envCarry.requests.length, 0)
  carryHistory.push(
    { event: { seq: 12, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Second substantive steering turn TURN_TWO_EVIDENCE refining deployment steps.' }] } } },
    { event: { seq: 13, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done 2.' }] } } } },
  )
  await finishTurn(envCarry.ctx, 'b2')
  await envCarry.rt.learningRun()
  assert.equal(envCarry.requests.length, 0)
  carryHistory.push(
    { event: { seq: 14, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Third substantive steering turn TURN_THREE_EVIDENCE confirming validation.' }] } } },
    { event: { seq: 15, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done 3.' }] } } } },
  )
  await finishTurn(envCarry.ctx, 'b2')
  await envCarry.rt.learningRun()
  assert.equal(envCarry.requests.length, 2, 'turn 3 must run AGENTS.md review + skill review')
  for (const req of envCarry.requests) {
    const body = req.messages[0].content[0].text
    assert.match(body, /TURN_ONE_EVIDENCE/, 'turn 3 prompt must include carried turn 1 evidence')
    assert.match(body, /TURN_TWO_EVIDENCE/, 'turn 3 prompt must include carried turn 2 evidence')
    assert.match(body, /TURN_THREE_EVIDENCE/, 'turn 3 prompt must include turn 3 evidence')
  }

  // 5. Shared folder with open AGENTS.md card: another Bot's Phase 3 skill review sees queued AGENTS.md work!
  const sharedCardDir = projectFolder(t, { agents: '# Shared\n- Old.\n' })
  const seedSharedCard = JSON.parse(JSON.stringify(TEAM))
  seedSharedCard.bots.b2.workDir = sharedCardDir
  seedSharedCard.bots.b3 = { id: 'b3', sessionId: 'b3', name: 'Helper', role: 'Dev', model: 'deepseek/v4', instructions: '', capabilities: [], workDir: sharedCardDir, createdAt: 6 }
  const envSharedCard = start({
    seed: seedSharedCard,
    history: {
      b2: [
        { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Always pin node version in CI.' }] } } },
        { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Ok.' }] } } } },
      ],
      b3: [
        { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Always validate QUEUED_BUNDLE_CHECK before publishing.' }] } } },
        { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Ok.' }] } } } },
      ],
    },
    replies: [
      JSON.stringify({ action: 'edit', edits: [{ op: 'add', after: '# Shared', text: '- Pin Node 24 in CI.', why: 'Rule.' }] }),
      noneReply,
    ],
  })
  t.after(() => envSharedCard.stop())
  envSharedCard.rt.readSessionFolder = async () => sharedCardDir
  await envSharedCard.call('state')
  await finishTurn(envSharedCard.ctx, 'b2')
  await envSharedCard.rt.learningRun()
  await finishTurn(envSharedCard.ctx, 'b3')
  await envSharedCard.rt.learningRun()
  assert.equal(envSharedCard.requests.length, 2)
  const b3SkillPrompt = envSharedCard.requests[1].messages[0].content[0].text
  assert.match(b3SkillPrompt, /Pending AGENTS\.md edits/)
  assert.match(b3SkillPrompt, /Project work already queued for AGENTS\.md review/)
  assert.match(b3SkillPrompt, /QUEUED_BUNDLE_CHECK/)

  // 6. Nested root+leaf AGENTS.md: (a) leaf-first budget preserves specific leaf rules even when root > 16 KB,
  // and (b) root open AGENTS.md pending edit is passed (and secret-scrubbed) to leaf Phase 3 skill review!
  const hugeRoot = projectFolder(t, { agents: `# Huge Root\n${Array.from({ length: 400 }, (_, i) => `- Root boilerplate rule ${i} ${'r'.repeat(45)}`).join('\n')}\n` })
  const hugeRootReal = realpathSync.native(hugeRoot)
  const leafDir = join(hugeRoot, 'packages', 'leaf')
  mkdirSync(leafDir, { recursive: true })
  writeFileSync(join(leafDir, 'AGENTS.md'), '# Leaf Package\n- CRITICAL_LEAF_RULE_MUST_SURVIVE_BUDGET\n')
  const fakeSecretToken = ['sk', 'testfake', '12345678901234567890'].join('-')
  const envLeaf = start({
    seed: JSON.parse(JSON.stringify(TEAM)),
    history: {
      b2: [
        { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Always check leaf package rules first.' }] } } },
        { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done.' }] } } } },
      ],
    },
    learningSeed: {
      proposals: {
        'root-prop-1': {
          id: 'root-prop-1',
          kind: 'agents',
          botId: 'm1',
          folder: hugeRootReal,
          path: join(hugeRootReal, 'AGENTS.md'),
          edits: [{ op: 'add', text: `- ROOT_PENDING_EDIT_VISIBLE_IN_LEAF token=${fakeSecretToken}`, why: 'Root rule.' }],
        },
      },
    },
    replies: [noneReply, noneReply],
  })
  t.after(() => envLeaf.stop())
  envLeaf.rt.readSessionFolder = async () => leafDir
  await envLeaf.call('state')
  await finishTurn(envLeaf.ctx, 'b2')
  await envLeaf.rt.learningRun()
  const leafSkillPrompt = envLeaf.requests.at(-1).messages[0].content[0].text
  assert.match(leafSkillPrompt, /CRITICAL_LEAF_RULE_MUST_SURVIVE_BUDGET/, 'leaf-first budget must keep specific leaf rules intact even when root exceeds 16 KB')
  assert.match(leafSkillPrompt, /ROOT_PENDING_EDIT_VISIBLE_IN_LEAF/, 'leaf skill review must see root ancestor pending AGENTS.md edits')
  assert.equal(leafSkillPrompt.includes(fakeSecretToken), false, 'pending AGENTS.md edits must be secret-scrubbed before Phase 3 prompt')

  // 7. Phase 3 in-flight Bot deletion must NOT write orphan proposal or resurrect deleted session cursors!
  const envDel = start({
    seed: JSON.parse(JSON.stringify(TEAM)),
    history: {
      b2: [
        { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Always save this repeatable workflow as a skill.' }] } } },
        { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done.' }] } } } },
      ],
    },
    replies: async () => {
      await envDel.call('delete-bot', { id: 'b2' })
      return JSON.stringify({ action: 'create', name: 'orphan-flow', description: 'Orphan.', content: 'Steps.', why: 'Repeated.' })
    },
  })
  t.after(() => envDel.stop())
  await envDel.call('state')
  await finishTurn(envDel.ctx, 'b2')
  assert.equal(await envDel.rt.learningRun(), 0, 'in-flight deleted Bot must not create an orphan skill proposal')
  assert.equal(envDel.rt.botOf('b2'), undefined, 'delete-bot must have actually executed in flight')
  assert.deepEqual(envDel.learningState().proposals, {}, 'orphan proposal must not persist')
  assert.equal(envDel.learningState().cursors?.b2, undefined, 'deleted Bot cursor must not be resurrected')

  // 8. scanAgentsHygiene nested 4-backtick fence wrapping 3-backtick block must NOT false-flag inner paths/dates!
  const fenceDir = projectFolder(t)
  const nestedDoc = [
    '# Project',
    '````markdown',
    '```bash',
    '# Example from 2020-01-01 referencing `scripts/fake-inside-nested-fence.mjs`',
    '```',
    '````',
    '- Real valid rule with no dead paths.',
    '',
  ].join('\n')
  const fenceScan = await scanAgentsHygiene(fenceDir, nestedDoc, { nowMs: Date.parse('2026-12-18T00:00:00Z') })
  assert.equal(fenceScan.needed, false, 'nested 4-backtick code fence must not trigger false hygiene alerts')
  assert.deepEqual(fenceScan.missingPaths, [])
  assert.deepEqual(fenceScan.oldDates, [])
})

test('cross-part signalCarry in the same folder advances prior part agentsCursors before Phase 3 retry', async t => {
  const folder = projectFolder(t, { agents: '# Same Folder\n- Base rule.\n' })
  const seed = JSON.parse(JSON.stringify(TEAM))
  const history = {
    b2: [
      { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'First substantive steering turn PART1_CARRY_CONTEXT discussing release pipeline.' }] } } },
      { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Understood part 1.' }] } } } },
    ],
    'b2-part2': [
      { event: { seq: 20, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Always verify PART2_SIGNAL_RULE before tagging.' }] } } },
      { event: { seq: 21, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Verified part 2.' }] } } } },
    ],
  }
  const env = start({
    seed,
    history,
    replies: [
      noneReply, // Pass 2 Phase 2: AGENTS.md review (receives part1 carry + part2 fresh)
      new Error('transient 503 during skill review'), // Pass 2 Phase 3 fails -> preserves signalCarry
      noneReply, // Pass 3 retry: ONLY Phase 3 skill review should run (no duplicate AGENTS.md review)
    ],
  })
  t.after(() => env.stop())
  env.rt.readSessionFolder = async () => folder
  await env.call('state')

  // Pass 1: Bot finishes a substantive non-signal turn in part 1 (`b2`) -> stored in signalCarry, agentsCursors.b2 unset.
  await finishTurn(env.ctx, 'b2')
  await env.rt.learningRun()
  assert.equal(env.requests.length, 0)
  assert.equal(env.learningState().agentsCursors?.b2, undefined)
  assert.equal(env.learningState().signalCarry?.b2?.records?.some(r => r.sessionId === 'b2'), true)

  // Switch Bot to part 2 (`b2-part2`) in the same folder and complete a signal turn.
  const b2 = env.rt.botOf('b2')
  b2.segments = [{ sessionId: 'b2', startedAt: 1, endedAt: 2 }]
  b2.sessionId = 'b2-part2'
  await env.rt.save()
  assert.equal(env.rt.chatOwners.get('b2-part2'), 'b2', 'part 2 session must belong to b2')
  await finishTurn(env.ctx, 'b2-part2')

  // Pass 2: AGENTS.md review runs with both parts; Phase 3 throws transiently so signalCarry stays for retry.
  await env.rt.learningRun()
  assert.equal(env.requests.length, 2, 'pass 2 runs AGENTS.md review + failing Phase 3 skill review')
  assert.match(env.requests[0].messages[0].content[0].text, /PART1_CARRY_CONTEXT/)
  assert.match(env.requests[0].messages[0].content[0].text, /PART2_SIGNAL_RULE/)
  const afterPass2 = env.learningState()
  assert.equal(afterPass2.agentsCursors?.b2, 11, 'prior part agentsCursors must advance when carryPrefix is merged into same folder')
  assert.equal(afterPass2.agentsCursors?.['b2-part2'], 21)
  assert.ok(afterPass2.signalCarry?.b2, 'signalCarry remains until Phase 3 succeeds')

  // Pass 3 (retry): must NOT re-queue part 1 into agentsPending or run a second AGENTS.md review.
  await env.rt.learningRun()
  assert.equal(env.requests.length, 3, 'retry must invoke only Phase 3 skill review, not a duplicate AGENTS.md review')
  assert.equal(env.learningState().signalCarry?.b2, undefined)
})

test('approving an orphan skill retire transitions atomically to settled with a single inbox notification', async t => {
  const seed = JSON.parse(JSON.stringify(TEAM))
  seed.bots.b2.capabilities = ['obsolete-flow']
  seed.capabilities.items['obsolete-flow'] = {
    name: 'obsolete-flow',
    kind: 'skill',
    description: 'Superseded flow.',
    content: 'Old manual steps.',
    createdBy: 'b2',
    createdAt: 100,
    updatedAt: 200,
  }
  const env = start({
    seed,
    history: {
      b2: [
        { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Stop using obsolete-flow, we replaced it with AGENTS.md.' }] } } },
        { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Noted.' }] } } } },
      ],
    },
    learningSeed: {
      learned: { b2: ['obsolete-flow'] },
      learnedCatalog: ['obsolete-flow'],
      proposals: {
        'stale-other-update': {
          id: 'stale-other-update',
          kind: 'skill',
          action: 'update',
          botId: 'b3',
          name: 'obsolete-flow',
          description: 'Old update.',
          content: 'Old update.',
          why: 'Stale.',
          at: 50,
        },
      },
    },
    replies: [
      JSON.stringify({ action: 'retire', name: 'obsolete-flow', why: 'Replaced by AGENTS.md.' }),
    ],
  })
  t.after(() => env.stop())
  await env.call('state')
  await finishTurn(env.ctx, 'b2')
  assert.equal(await env.rt.learningRun(), 1)

  const retireProposal = Object.values(env.learningState().proposals).find(p => p.action === 'retire')
  assert.ok(retireProposal)

  const notifications = []
  const origInboxChanged = env.rt.inboxChanged
  env.rt.inboxChanged = () => {
    const disk = env.learningState()
    notifications.push({
      hasPending: Object.hasOwn(disk.proposals ?? {}, retireProposal.id),
      settledOutcome: disk.settled?.[retireProposal.id]?.outcome,
      staleUpdateGone: !Object.hasOwn(disk.proposals ?? {}, 'stale-other-update'),
      viewPending: (env.rt.learningView().b2 ?? []).some(p => p.id === retireProposal.id),
      viewSettled: (env.rt.learningSettledView().b2 ?? []).find(p => p.id === retireProposal.id)?.outcome,
    })
    origInboxChanged?.()
  }

  const res = await env.call('learning-answer', { id: retireProposal.id, approve: true })
  assert.equal(res.ok, true)
  assert.equal(res.value.applied, true)
  assert.equal(notifications.length, 1, 'orphan skill retire approval must emit exactly one inboxChanged notification')
  assert.deepEqual(notifications[0], {
    hasPending: false,
    settledOutcome: 'approved',
    staleUpdateGone: true,
    viewPending: false,
    viewSettled: 'approved',
  })
  assert.equal(env.teamState().capabilities.items['obsolete-flow'], undefined, 'orphan skill must be deleted from library')
  assert.deepEqual(env.learningState().learned.b2 ?? [], [])
  assert.deepEqual(env.learningState().learnedCatalog ?? [], [])
  assert.equal(env.learningState().settled['stale-other-update'], undefined, 'dropped sibling stale proposal must not enter settled')
})
