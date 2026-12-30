// Regression tests for routing periodic background `memory-tidy` and `learning`
// LLM calls through privacy-fenced `state.prefs.auxiliaryModel` (`auxiliaryShot`).
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { format } from 'node:util'
import { createRuntime } from '../index.js'
import { isValidTidyReply } from '../src/host/memory-tidy.js'
import { estimateTokens } from '../src/host/text.js'
import { fakeContext } from './fake-ctx.js'

// Use long unique IDs for Private Bots so temp directory paths never collide with them (#4448).
const PRIV_EXPLICIT_ID = 'private-vault-aux-explicit'
const PRIV_INHERITED_ID = 'private-vault-aux-inherited'
const PRIV_ARCHIVED_ID = 'private-vault-aux-archived'

function makeTeam({ rooms = {}, privateArchives = [], extraBots = {} } = {}) {
  return {
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    whaleStored: true,
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', model: 'deepseek/v4', instructions: '', capabilities: [], createdAt: 1 },
      b2: { id: 'b2', sessionId: 'b2', name: 'Writer', role: 'Writer', model: 'deepseek/v4', instructions: 'Write crisp memos.', capabilities: [], createdAt: 2 },
      b3: { id: 'b3', sessionId: 'b3', name: 'InheritedPub', role: 'Helper', instructions: '', capabilities: [], createdAt: 3 },
      [PRIV_EXPLICIT_ID]: { id: PRIV_EXPLICIT_ID, sessionId: PRIV_EXPLICIT_ID, name: 'SecretVault', role: 'Private', model: 'deepseek/v4', private: true, instructions: 'Keep private.', capabilities: [], createdAt: 4 },
      [PRIV_INHERITED_ID]: { id: PRIV_INHERITED_ID, sessionId: PRIV_INHERITED_ID, name: 'InheritedVault', role: 'Private', private: true, instructions: '', capabilities: [], createdAt: 5 },
      ...extraBots,
    },
    rooms,
    privateArchives,
    capabilities: { items: {} },
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }
}

const DEFAULT_CHAT = [
  { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Always run release checks before shipping.' }] } } },
  { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Understood, I ran the release checks.' }] } } } },
]

function start({
  home = mkdtempSync(join(tmpdir(), 'ds-bot-aux-tl-')),
  seed = makeTeam(),
  replies = [],
  providers = [
    { id: 'deepseek', models: ['v4', 'flash'] },
    { id: 'openai', models: ['gpt-mini'] },
  ],
  history = {},
  config = {},
  modelInfo = () => ({ reasoning: { efforts: [{ id: 'off' }, { id: 'high' }] } }),
  learningSeed = {},
} = {}) {
  writeFileSync(join(home, 'state.json'), JSON.stringify(JSON.parse(JSON.stringify(seed))))
  if (Object.keys(learningSeed).length > 0) {
    mkdirSync(join(home, 'learning'), { recursive: true })
    writeFileSync(join(home, 'learning', 'state.json'), JSON.stringify(learningSeed))
  }
  const ctx = fakeContext()
  const warnings = []
  ctx.logger.warn = (...args) => warnings.push(format(...args))
  const requests = []
  const byProvider = new Map(providers.map(p => [p.id, p.models]))
  Object.assign(ctx, {
    llm: {
      listProviders: () => providers.map(p => ({ id: p.id, name: p.id })),
      listModels: async provider => (byProvider.get(provider) ?? []).map(id => ({ id })),
      resolveModelInfo: async (provider, model) => modelInfo(provider, model),
      async* stream(request) {
        requests.push(request)
        const next = typeof replies === 'function' ? await replies(request) : await replies.shift()
        if (next instanceof Error) throw next
        const out = typeof next === 'object' && next !== null ? next : { text: next ?? '' }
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
      resolveAgent: async sessionId => ({
        agent: {
          id: sessionId,
          session: {
            id: sessionId,
            seq: ((history[sessionId] ?? DEFAULT_CHAT).at(-1)?.event?.seq ?? 11) + 1,
            requestHeader: () => ({ config: { provider: 'deepseek', model: 'v4' } }),
          },
        },
      }),
      selectModel: async () => {},
      page: async ({ address, beforeSeq, maxMessages }) => {
        const all = (history[address.sessionId] ?? DEFAULT_CHAT).filter(record => beforeSeq === undefined || record.event.seq < beforeSeq)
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
  const rt = createRuntime(ctx, {
    home,
    memoryReview: false,
    memoryTidy: false,
    ...config,
    learningTimes: { minTurnMs: 0, idleMs: 0, intervalMs: 0, tickMs: 100_000, requireSignal: false, agentsHygieneIntervalMs: 0, ...config.learningTimes },
  })
  const call = async (endpoint, payload = {}) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }
  const readMem = (...parts) => readFileSync(join(home, 'memory', ...parts), 'utf8')
  const learningPath = join(home, 'learning', 'state.json')
  const learningState = () => (existsSync(learningPath) ? JSON.parse(readFileSync(learningPath, 'utf8')) : {})
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { ctx, home, rt, call, readMem, learningState, requests, warnings, stop }
}

function seedMemoryFile(dir, file, lines) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, file), `${lines.join('\n')}\n`)
}

function makeMemoryLines(prefix, count, padLen = 0) {
  const pad = padLen > 0 ? ` ${'x'.repeat(padLen)}` : ''
  return [
    '# Memory',
    '',
    ...Array.from({ length: count }, (_, idx) => `- ${prefix} fact ${idx + 1}${pad} [id: ${prefix.slice(0, 2).toLowerCase()}${String(idx).padStart(2, '0')}; added: 2026-10-01]`),
    '',
    '## Index',
  ]
}

async function finishTurn(ctx, sessionId) {
  const { agent } = await ctx.sessionController.resolveAgent(sessionId)
  ctx.emit('agent/status', { agent, status: 'running' })
  ctx.emit('agent/status', { agent, status: 'idle' })
}

function makeProjectDir(t, agentsContent = '# Project\n- Existing rule\n') {
  const folder = (realpathSync.native ?? realpathSync)(mkdtempSync(join(tmpdir(), 'ds-bot-aux-proj-')))
  mkdirSync(join(folder, '.git'))
  if (agentsContent !== null) writeFileSync(join(folder, 'AGENTS.md'), agentsContent)
  t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }))
  return folder
}

const promptOf = req => req.messages[0].content[0].text
const routeOf = req => `${req.provider}/${req.model}`

const SKILL_CREATE = JSON.stringify({
  action: 'create',
  name: 'release-checks',
  description: 'Use before shipping any release.',
  content: '1. Run lint.\n2. Run tests.',
  why: 'The user repeatedly required release checks.',
})

const AGENTS_EDIT = JSON.stringify({
  action: 'edit',
  edits: [{ op: 'add', after: '- Existing rule', text: '- Always run release checks before shipping.', why: 'Explicit standing rule from the user.' }],
})

// ---------------------------------------------------------------------------
// memory-tidy tests

test('memory-tidy routes non-private bot/team/public-group through auxiliaryModel, strips profile fields cross-provider, enforces forbidCrossProvider on profile audits, and uses safeShot fallback', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-aux-tidy-pub-'))
  seedMemoryFile(join(home, 'memory', 'bots', 'b2'), 'MEMORY.md', makeMemoryLines('b2', 5))
  seedMemoryFile(join(home, 'memory', 'team'), 'MEMORY.md', ['# Team Memory', '', '## Index', '- [[ops]] — Operations'])
  seedMemoryFile(join(home, 'memory', 'team'), 'ops.md', makeMemoryLines('tm', 5))
  seedMemoryFile(join(home, 'memory', 'groups', 'r_pub'), 'MEMORY.md', makeMemoryLines('gp', 5))

  const rooms = {
    r_pub: {
      id: 'r_pub',
      name: 'PublicRoom',
      named: true,
      members: ['m1', 'b2'],
      admin: 'm1',
      mode: 'everyone',
      notice: '',
      sessions: { m1: 'g-pub-m1', b2: 'g-pub-b2' },
      seq: 1,
      log: [{ who: 'User', text: 'Keep launch notes concise.', seq: 1 }],
    },
  }
  const replies = [
    // 1. Regular b2 tidy -> cross-provider openai/gpt-mini (without role/instructions!)
    JSON.stringify({ changes: [{ op: 'retire', entry: 1, why: 'stale note' }] }),
    // 2. Team tidy -> cross-provider openai/gpt-mini
    JSON.stringify({ changes: [] }),
    // 3. Public group tidy -> cross-provider openai/gpt-mini
    JSON.stringify({ changes: [] }),
    // 4. Profile-change audit on b2 with cross-provider openai/gpt-mini -> forbidCrossProvider keeps it on deepseek/v4 WITH profile!
    JSON.stringify({ changes: [] }),
    // 5. Profile-change audit on b2 with same-provider deepseek/flash -> allowed on deepseek/flash WITH profile!
    JSON.stringify({ changes: [] }),
  ]
  const env = start({ home, seed: makeTeam({ rooms }), replies })
  t.after(() => env.stop())
  await env.call('state')
  assert.equal((await env.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)

  // 1. Regular Bot tidy -> openai/gpt-mini, omitting role/instructions and NOT stamping profileHash.
  await env.rt.tidyMemoryNow('bot:b2')
  assert.equal(routeOf(env.requests[0]), 'openai/gpt-mini')
  assert.doesNotMatch(promptOf(env.requests[0]), /Write crisp memos\./, 'cross-provider regular tidy must omit Bot instructions')
  assert.doesNotMatch(env.readMem('bots', 'b2', 'MEMORY.md'), /b2 fact 1 /, 'retired entry must be removed on disk')
  const tidiedAfterCross = JSON.parse(env.readMem('bots', 'b2', 'tidied.json'))
  assert.equal(tidiedAfterCross.profileHash, undefined, 'cross-provider regular tidy must not stamp profileHash')

  // 2. Team tidy -> openai/gpt-mini
  await env.rt.tidyMemoryNow('team')
  assert.equal(routeOf(env.requests[1]), 'openai/gpt-mini')

  // 3. Public group tidy -> openai/gpt-mini
  await env.rt.tidyMemoryNow('group:r_pub')
  assert.equal(routeOf(env.requests[2]), 'openai/gpt-mini')

  // 4. Profile change on b2 -> forbidCrossProvider refuses openai/gpt-mini, runs on b2 own deepseek/v4 WITH instructions!
  assert.equal((await env.call('update-bot', { id: 'b2', instructions: 'Write ultra-crisp memos v2.' })).ok, true)
  await env.rt.tidyMemoryNow('bot:b2')
  assert.equal(routeOf(env.requests[3]), 'deepseek/v4')
  assert.match(promptOf(env.requests[3]), /Write ultra-crisp memos v2\./)
  const tidiedAfterOwn = JSON.parse(env.readMem('bots', 'b2', 'tidied.json'))
  assert.equal(typeof tidiedAfterOwn.profileHash, 'string')
  assert.equal(tidiedAfterOwn.profileAuditPending, undefined)

  // 5. Same-provider auxiliaryModel (deepseek/flash) IS allowed for profile-change audits!
  assert.equal((await env.call('set-prefs', { auxiliaryModel: 'deepseek/flash' })).ok, true)
  assert.equal((await env.call('update-bot', { id: 'b2', instructions: 'Write ultra-crisp memos v3.' })).ok, true)
  await env.rt.tidyMemoryNow('bot:b2')
  assert.equal(routeOf(env.requests[4]), 'deepseek/flash')
  assert.match(promptOf(env.requests[4]), /Write ultra-crisp memos v3\./)
  const tidiedAfterSameAux = JSON.parse(env.readMem('bots', 'b2', 'tidied.json'))
  assert.equal(typeof tidiedAfterSameAux.profileHash, 'string')
  assert.notEqual(tidiedAfterSameAux.profileHash, tidiedAfterOwn.profileHash)
  assert.equal(tidiedAfterSameAux.profileAuditPending, undefined)
})

test('memory-tidy profile-change MEMORY_CROSS_PROVIDER_SKIPPED fallback (safeShot) routes profile-free regular tidy through auxiliaryModel and shrinks to auxiliary window', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-aux-tidy-safe-'))
  // Seed enough large entries so a small auxiliary window triggers re-selection in safeShot.
  seedMemoryFile(join(home, 'memory', 'bots', 'b2'), 'MEMORY.md', makeMemoryLines('sf', 18, 450))
  // Seed a stale tidied.json from 30 days ago with profileAuditPending so both profile audit AND regular drift are due.
  writeFileSync(join(home, 'memory', 'bots', 'b2', 'tidied.json'), JSON.stringify({
    day: '2026-09-01',
    time: '2026-09-01T00:00:00.000Z',
    profileAuditPending: true,
  }))

  // b2 is configured for unavailable provider `anthropic/claude`, so desiredModel falls back to `deepseek/v4`
  // (different from authorizedProvider `anthropic`), triggering MEMORY_CROSS_PROVIDER_SKIPPED on the profile pass!
  const seed = makeTeam()
  seed.bots.b2.model = 'anthropic/claude'
  const replies = [JSON.stringify({ changes: [] })]
  const env = start({
    home,
    seed,
    replies,
    modelInfo: (provider, model) => (
      provider === 'openai' && model === 'gpt-mini'
        ? { context: { contextWindow: 8_000 }, defaultMaxTokens: 1_000 }
        : { context: { contextWindow: 128_000 }, defaultMaxTokens: 4_000 }
    ),
  })
  t.after(() => env.stop())
  await env.call('state')
  assert.equal((await env.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)

  await env.rt.tidyMemoryNow('bot:b2')

  // Profile pass threw MEMORY_CROSS_PROVIDER_SKIPPED without hitting the network;
  // regular drift fallback (`safeShot`) routed the profile-free pass to openai/gpt-mini with a shrunk prompt!
  assert.equal(env.requests.length, 1)
  assert.equal(routeOf(env.requests[0]), 'openai/gpt-mini')
  const prompt = promptOf(env.requests[0])
  assert.doesNotMatch(prompt, /Write crisp memos\./, 'profile-free safeShot must omit Bot instructions')
  assert.match(prompt, /other entries are not included in this pass/, 'safeShot must re-select entries to fit the smaller auxiliary model window')
  const tidied = JSON.parse(env.readMem('bots', 'b2', 'tidied.json'))
  assert.equal(tidied.profileAuditPending, true, 'profile audit must remain pending for future same-provider retry')
  assert.equal(tidied.profileHash, undefined, 'profileHash must not be stamped after cross-provider skip')
})

test('memory-tidy enforces fail-closed isolation for Private Bots, inherited Private Bots, mixed-privacy groups, archived-private groups, and left-private groups while allowing same-provider auxiliary', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-aux-tidy-priv-'))
  seedMemoryFile(join(home, 'memory', 'bots', PRIV_EXPLICIT_ID), 'MEMORY.md', makeMemoryLines('p1', 5))
  seedMemoryFile(join(home, 'memory', 'bots', PRIV_INHERITED_ID), 'MEMORY.md', makeMemoryLines('p2', 5))
  seedMemoryFile(join(home, 'memory', 'groups', 'r_mixed'), 'MEMORY.md', makeMemoryLines('mx', 5))
  seedMemoryFile(join(home, 'memory', 'groups', 'r_archived'), 'MEMORY.md', makeMemoryLines('ar', 5))
  seedMemoryFile(join(home, 'memory', 'groups', 'r_left_priv'), 'MEMORY.md', makeMemoryLines('lp', 5))

  const rooms = {
    r_mixed: {
      id: 'r_mixed',
      name: 'MixedVault',
      named: true,
      members: ['b2', PRIV_EXPLICIT_ID],
      admin: 'b2',
      mode: 'everyone',
      notice: '',
      sessions: { b2: 'g-mx-b2', [PRIV_EXPLICIT_ID]: 'g-mx-p1' },
      seq: 1,
      log: [{ who: 'SecretVault', botId: PRIV_EXPLICIT_ID, text: 'Private note', seq: 1 }],
    },
    r_archived: {
      id: 'r_archived',
      name: 'ArchivedVault',
      named: true,
      members: ['b2'],
      admin: 'b2',
      mode: 'everyone',
      notice: '',
      sessions: { b2: 'g-ar-b2' },
      seq: 1,
      log: [{ who: 'OldVault', botId: PRIV_ARCHIVED_ID, text: 'Archived private note', seq: 1 }],
    },
    r_left_priv: {
      id: 'r_left_priv',
      name: 'LeftPrivRoom',
      named: true,
      members: ['b2'],
      admin: 'b2',
      mode: 'everyone',
      notice: '',
      sessions: { b2: 'g-lp-b2' },
      seq: 1,
      log: [{ who: 'SecretVault', botId: PRIV_EXPLICIT_ID, text: 'Private bot left room but log remains', seq: 1 }],
    },
  }

  const replies = Array.from({ length: 7 }, () => JSON.stringify({ changes: [] }))
  const env = start({
    home,
    seed: makeTeam({ rooms, privateArchives: [{ id: PRIV_ARCHIVED_ID, name: 'OldVault', sessionIds: [PRIV_ARCHIVED_ID] }] }),
    replies,
  })
  t.after(() => env.stop())
  await env.call('state')
  assert.equal((await env.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)

  // All 5 private / mixed-privacy / archived-private / left-private scopes must REFUSE cross-provider openai/gpt-mini!
  await env.rt.tidyMemoryNow(`bot:${PRIV_EXPLICIT_ID}`)
  await env.rt.tidyMemoryNow(`bot:${PRIV_INHERITED_ID}`)
  await env.rt.tidyMemoryNow('group:r_mixed')
  await env.rt.tidyMemoryNow('group:r_archived')
  await env.rt.tidyMemoryNow('group:r_left_priv')

  // Same-provider auxiliary (deepseek/flash) IS allowed for Private Bot and mixed-privacy group!
  assert.equal((await env.call('set-prefs', { auxiliaryModel: 'deepseek/flash' })).ok, true)
  // Clear today's tidied.json stamp so tidyMemoryNow runs a second pass.
  rmSync(join(home, 'memory', 'bots', PRIV_EXPLICIT_ID, 'tidied.json'))
  rmSync(join(home, 'memory', 'groups', 'r_mixed', 'tidied.json'))
  await env.rt.tidyMemoryNow(`bot:${PRIV_EXPLICIT_ID}`)
  await env.rt.tidyMemoryNow('group:r_mixed')

  assert.deepEqual(env.requests.map(routeOf), [
    'deepseek/v4',
    'deepseek/v4',
    'deepseek/v4',
    'deepseek/v4',
    'deepseek/v4',
    'deepseek/flash',
    'deepseek/flash',
  ])
})

test('memory-tidy excludes local-agent Bots, budgets min(keeper, auxiliary) window, transparently falls back on error/unparseable reply, and avoids double-call when unset or same-model', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-aux-tidy-guard-'))
  seedMemoryFile(join(home, 'memory', 'bots', 'b_local'), 'MEMORY.md', makeMemoryLines('lc', 5))
  seedMemoryFile(join(home, 'memory', 'bots', 'b2'), 'MEMORY.md', makeMemoryLines('wb', 18, 450))
  seedMemoryFile(join(home, 'memory', 'bots', PRIV_EXPLICIT_ID), 'MEMORY.md', makeMemoryLines('pv', 18, 450))
  seedMemoryFile(join(home, 'memory', 'bots', 'b3'), 'MEMORY.md', makeMemoryLines('in', 5))

  const seed = makeTeam({
    extraBots: {
      b_local: { id: 'b_local', sessionId: 'b_local', name: 'LocalCLI', role: 'CLI', model: 'local-codex-cli/gpt-5', instructions: '', capabilities: [], createdAt: 6 },
    },
  })
  const replies = [
    // 1. b2 window-budgeted tidy on openai/gpt-mini (small window)
    JSON.stringify({ changes: [] }),
    // 2. Private bot p1 (refused openai/gpt-mini) uses keeper's large window!
    JSON.stringify({ changes: [] }),
    // 3. Error fallback: auxiliary openai/gpt-mini errors -> falls back to deepseek/v4 and retires entry 1
    { text: '', finish: 'error', failure: '503 upstream overloaded' },
    JSON.stringify({ changes: [{ op: 'retire', entry: 1, why: 'recovered from aux error' }] }),
    // 4. Unparseable reply fallback: auxiliary openai/gpt-mini outputs junk -> falls back to deepseek/v4 and retires entry 1
    'Sorry, I cannot output JSON right now.',
    JSON.stringify({ changes: [{ op: 'retire', entry: 1, why: 'recovered from unparseable reply' }] }),
    // 5. Same-model no-double-call: auxiliaryModel === deepseek/v4 fails -> called ONCE!
    { text: '', finish: 'error', failure: '503 own model down' },
    // 6. Inherited catalog-default Bot b3 with auxiliaryModel === deepseek/v4 fails -> called ONCE!
    { text: '', finish: 'error', failure: '503 inherited default down' },
    // 7. Unset auxiliaryModel fails -> called ONCE!
    { text: '', finish: 'error', failure: '503 unset aux failure' },
  ]
  const env = start({
    home,
    seed,
    replies,
    modelInfo: (provider, model) => (
      provider === 'openai' && model === 'gpt-mini'
        ? { context: { contextWindow: 8_000 }, defaultMaxTokens: 1_000 }
        : { context: { contextWindow: 128_000 }, defaultMaxTokens: 4_000 }
    ),
  })
  t.after(() => env.stop())
  const localAsks = []
  env.rt.localAgentAsk = async (sessionId, opts) => {
    localAsks.push({ sessionId, ...opts })
    return JSON.stringify({ changes: [] })
  }
  await env.call('state')
  assert.equal((await env.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)

  // Local-agent Bot must stay on localAgentAsk, NEVER routed to openai/gpt-mini.
  await env.rt.tidyMemoryNow('bot:b_local')
  assert.equal(localAsks.length, 1)
  assert.equal(env.requests.length, 0)

  // Window budgeting: b2 uses min(keeper=128k, aux=8k) -> smaller prompt with omitted entries;
  // Private Bot p1 refuses cross-provider openai/gpt-mini so it keeps keeper's 128k window -> NO omitted entries!
  await env.rt.tidyMemoryNow('bot:b2')
  await env.rt.tidyMemoryNow(`bot:${PRIV_EXPLICIT_ID}`)
  assert.equal(routeOf(env.requests[0]), 'openai/gpt-mini')
  assert.match(promptOf(env.requests[0]), /other entries are not included in this pass/, 'b2 tidy prompt must shrink to auxiliary model window')
  assert.equal(routeOf(env.requests[1]), 'deepseek/v4')
  assert.doesNotMatch(promptOf(env.requests[1]), /other entries are not included in this pass/, 'private bot refusing cross-provider auxiliary must keep its own full window')
  assert.ok(promptOf(env.requests[1]).length > promptOf(env.requests[0]).length)

  // Error fallback on b2
  rmSync(join(home, 'memory', 'bots', 'b2', 'tidied.json'))
  await env.rt.tidyMemoryNow('bot:b2')
  assert.doesNotMatch(env.readMem('bots', 'b2', 'MEMORY.md'), /wb fact 1 /)
  assert.ok(env.warnings.some(line => /auxiliary model openai\/gpt-mini failed for memory tidy/.test(line)))

  // Unparseable reply fallback on b2
  rmSync(join(home, 'memory', 'bots', 'b2', 'tidied.json'))
  await env.rt.tidyMemoryNow('bot:b2')
  assert.doesNotMatch(env.readMem('bots', 'b2', 'MEMORY.md'), /wb fact 2 /)
  assert.ok(env.warnings.some(line => /auxiliary model openai\/gpt-mini returned unparseable reply for memory tidy/.test(line)))

  // Same-model no-double-call on b2 (explicit deepseek/v4)
  assert.equal((await env.call('set-prefs', { auxiliaryModel: 'deepseek/v4' })).ok, true)
  rmSync(join(home, 'memory', 'bots', 'b2', 'tidied.json'))
  const beforeSame = env.requests.length
  await assert.rejects(() => env.rt.tidyMemoryNow('bot:b2'), /503 own model down/)
  assert.equal(env.requests.length - beforeSame, 1, 'same-model auxiliary must not double-call deepseek/v4')

  // Inherited catalog-default Bot b3 with auxiliaryModel === deepseek/v4 -> called ONCE!
  const beforeInherited = env.requests.length
  await assert.rejects(() => env.rt.tidyMemoryNow('bot:b3'), /503 inherited default down/)
  assert.equal(env.requests.length - beforeInherited, 1, 'inherited catalog-default Bot must not double-call deepseek/v4')

  // Unset auxiliaryModel -> called ONCE!
  assert.equal((await env.call('set-prefs', { auxiliaryModel: null })).ok, true)
  const beforeUnset = env.requests.length
  await assert.rejects(() => env.rt.tidyMemoryNow('bot:b3'), /503 unset aux failure/)
  assert.equal(env.requests.length - beforeUnset, 1, 'unset auxiliaryModel must call own model once')

  assert.deepEqual(env.requests.map(routeOf), [
    'openai/gpt-mini',
    'deepseek/v4',
    'openai/gpt-mini', 'deepseek/v4',
    'openai/gpt-mini', 'deepseek/v4',
    'deepseek/v4',
    'deepseek/v4',
    'deepseek/v4',
  ])
})

// ---------------------------------------------------------------------------
// learning tests

test('learning routes non-private reviewSkill, reviewAgents (queue), and reviewAgents (hygiene) through auxiliaryModel', async (t) => {
  const folder = makeProjectDir(t)
  const hygieneFolder = makeProjectDir(t, '# Project\n- Keep rule\n- Obsolete rule from 2020-01-01 referencing `src/does-not-exist.js`.\n')
  const seed = makeTeam()
  seed.bots.b2.workDir = folder
  seed.bots.m1.workDir = hygieneFolder

  const hygieneRemove = JSON.stringify({
    action: 'edit',
    edits: [{ op: 'remove', old: '- Obsolete rule from 2020-01-01 referencing `src/does-not-exist.js`.', why: 'File no longer exists and date is stale.' }],
  })
  const replies = [
    // 1. Phase 2 reviewAgents on b2 -> openai/gpt-mini
    AGENTS_EDIT,
    // 2. Phase 3 reviewSkill on b3 (no project folder) -> openai/gpt-mini
    SKILL_CREATE,
    // 3. Phase 4 hygiene reviewAgents on m1 -> openai/gpt-mini
    hygieneRemove,
  ]
  const env = start({
    seed,
    replies,
    config: { learningTimes: { agentsHygieneIntervalMs: 60_000, agentsHygieneStaleDays: 30 } },
  })
  t.after(() => env.stop())
  await env.call('state')
  assert.equal((await env.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)

  await finishTurn(env.ctx, 'b2')
  await finishTurn(env.ctx, 'b3')
  const made = await env.rt.learningRun()
  assert.equal(made, 3)

  assert.deepEqual(env.requests.map(routeOf), [
    'openai/gpt-mini',
    'openai/gpt-mini',
    'openai/gpt-mini',
  ])
  const proposals = Object.values(env.learningState().proposals ?? {})
  assert.equal(proposals.filter(p => p.kind === 'agents' && p.botId === 'b2').length, 1)
  assert.equal(proposals.filter(p => p.kind === 'skill' && p.botId === 'b3').length, 1)
  assert.equal(proposals.filter(p => p.kind === 'agents' && p.botId === 'm1').length, 1)
})

test('learning enforces Private Bot, carried-private, archived-private, and local-agent isolation while allowing same-provider auxiliary', async (t) => {
  const privDir = makeProjectDir(t)
  const localDir = makeProjectDir(t)
  const pubDir = makeProjectDir(t)

  const seed = makeTeam({
    privateArchives: [{ id: PRIV_ARCHIVED_ID, name: 'ArchivedVault', sessionIds: [PRIV_ARCHIVED_ID] }],
    extraBots: {
      b_local: { id: 'b_local', sessionId: 'b_local', name: 'LocalCoder', role: 'Coding', model: 'local-claude-code/sonnet', workDir: localDir, instructions: '', capabilities: [], createdAt: 6 },
    },
  })
  seed.bots[PRIV_EXPLICIT_ID].workDir = privDir
  seed.bots.b2.workDir = pubDir

  // Seed signalCarry on non-private b3 carrying a record tagged `private: true` (as if captured
  // while b3 was Private) AND an archived-private contributor in a queued AGENTS.md batch on b2
  // so both paths must stay fail-closed against cross-provider auxiliaryModel!
  const learningSeed = {
    pending: { b3: ['b3'] },
    cursors: {},
    agentsCursors: {},
    hygieneLastRun: {},
    signalCarry: {
      b3: {
        count: 1,
        at: Date.now(),
        records: [{ text: 'User: Archived private carried preference', owner: true, botId: PRIV_ARCHIVED_ID, time: Date.now(), seq: 1, sessionId: 'b3' }],
      },
    },
    proposals: {},
    settled: {},
    declined: [],
    learned: {},
    learnedCatalog: [],
    agentsPending: {
      [pubDir]: {
        folder: pubDir,
        botId: 'b2',
        records: [
          { botId: 'b2', text: 'User: Always run lint in this repo.', owner: true, time: 1, order: 0, private: true },
        ],
      },
    },
  }

  const replies = [
    // Pass 1 (cross-provider openai/gpt-mini):
    // 1. b2 agentsPending with private:true record -> REFUSED cross-provider, stays on deepseek/v4
    JSON.stringify({ action: 'none', reason: 'no change' }),
    // 2. Private Bot p1 reviewAgents -> REFUSED cross-provider, stays on deepseek/v4
    JSON.stringify({ action: 'none', reason: 'no change' }),
    // 3. b3 reviewSkill with carried private:true record -> REFUSED cross-provider, stays on deepseek/v4
    JSON.stringify({ action: 'none', reason: 'no change' }),
    // 4. Private Bot p1 reviewSkill -> REFUSED cross-provider, stays on deepseek/v4
    JSON.stringify({ action: 'none', reason: 'no change' }),
    // Pass 2 (same-provider deepseek/flash):
    // 5. Private Bot p1 reviewAgents -> ALLOWED on deepseek/flash
    JSON.stringify({ action: 'none', reason: 'no change' }),
    // 6. Private Bot p1 reviewSkill -> ALLOWED on deepseek/flash
    JSON.stringify({ action: 'none', reason: 'no change' }),
  ]

  const history = {
    [PRIV_EXPLICIT_ID]: [...DEFAULT_CHAT],
    b3: [...DEFAULT_CHAT],
    b_local: [...DEFAULT_CHAT],
  }
  const env = start({ seed, replies, history, learningSeed })
  t.after(() => env.stop())
  const localAsks = []
  env.rt.localAgentAsk = async (sessionId, opts) => {
    localAsks.push({ sessionId, ...opts })
    return JSON.stringify({ action: 'none', reason: 'local ok' })
  }
  await env.call('state')
  assert.equal((await env.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)

  await finishTurn(env.ctx, PRIV_EXPLICIT_ID)
  await finishTurn(env.ctx, 'b_local')
  await env.rt.learningRun()

  // Local-agent Bot stayed on localAgentAsk (1 AGENTS.md review, 0 skill reviews, 0 LLM stream calls).
  assert.equal(localAsks.length, 1)
  assert.deepEqual(env.requests.map(routeOf), [
    'deepseek/v4',
    'deepseek/v4',
    'deepseek/v4',
    'deepseek/v4',
  ])

  // Now switch to same-provider auxiliary (deepseek/flash) and give Private Bot p1 a fresh turn.
  assert.equal((await env.call('set-prefs', { auxiliaryModel: 'deepseek/flash' })).ok, true)
  history[PRIV_EXPLICIT_ID].push(
    { event: { seq: 12, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Always double check private checklists.' }] } } },
    { event: { seq: 13, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Will do.' }] } } } },
  )
  await finishTurn(env.ctx, PRIV_EXPLICIT_ID)
  await env.rt.learningRun()

  assert.deepEqual(env.requests.slice(4).map(routeOf), [
    'deepseek/flash',
    'deepseek/flash',
  ])
})

test('learning transparently falls back on auxiliary error, unparseable reply, or invalid edit/skill, skips retry on secret proposals, and avoids double-call when unset or same-model', async (t) => {
  const folder = makeProjectDir(t)
  const seed = makeTeam()
  seed.bots.b2.workDir = folder

  const history = {
    b2: [...DEFAULT_CHAT],
    b3: [...DEFAULT_CHAT],
  }
  const replies = [
    // 1. reviewAgents error fallback (b2): openai/gpt-mini fails -> deepseek/v4 returns none
    { text: '', finish: 'error', failure: '503 aux down' },
    JSON.stringify({ action: 'none', reason: 'fallback agents none' }),
    // 2. reviewSkill error fallback (b2): openai/gpt-mini fails -> deepseek/v4 creates skill
    { text: '', finish: 'error', failure: '503 aux down' },
    SKILL_CREATE,
    // 3. reviewAgents broken anchor fallback (b2, next turn): openai/gpt-mini returns non-matching old line -> deepseek/v4 returns valid edit
    JSON.stringify({ action: 'edit', edits: [{ op: 'replace', old: '- Nonexistent line', text: '- Replaced', why: 'bad anchor' }] }),
    AGENTS_EDIT,
    // 3b. reviewAgents secret-containing reply (b2, turn 3): MUST NOT retry on primary model! (followed by reviewSkill none on aux)
    JSON.stringify({ action: 'edit', edits: [{ op: 'add', after: '- Existing rule', text: '- The root password is hunter2.', why: 'Secret leak test.' }] }),
    JSON.stringify({ action: 'none', reason: 'no skill needed' }),
    // 4. reviewSkill unparseable + invalid name fallback (b3):
    //    (a) unparseable text -> falls back to deepseek/v4
    'Not valid JSON at all',
    JSON.stringify({ action: 'none', reason: 'recovered from unparseable' }),
    //    (b) invalid capability name -> falls back to deepseek/v4
    JSON.stringify({ action: 'create', name: 'Bad Skill Name!!', description: 'Use always', content: 'Steps.', why: 'bad name' }),
    SKILL_CREATE,
    // 5. Secret-containing reply from auxiliary model (b3): MUST NOT retry on primary model!
    JSON.stringify({ action: 'create', name: 'secret-leak', description: 'The root password is hunter2', content: 'Never store passwords.', why: 'leak test' }),
    // 6. Same-model no-double-call (b3 with auxiliaryModel === deepseek/v4): fails ONCE!
    { text: '', finish: 'error', failure: '503 same-model fail' },
    // 7. Unset auxiliaryModel no-double-call (b3): fails ONCE!
    { text: '', finish: 'error', failure: '503 unset fail' },
  ]
  const env = start({ seed, replies, history, config: { learningTimes: { retryMs: 0 } } })
  t.after(() => env.stop())
  await env.call('state')
  assert.equal((await env.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)

  // Turn 1 on b2: both reviewAgents and reviewSkill fall back from auxiliary error to deepseek/v4.
  await finishTurn(env.ctx, 'b2')
  assert.equal(await env.rt.learningRun(), 1)
  const firstProp = Object.values(env.learningState().proposals)[0]
  assert.equal(firstProp.kind, 'skill')
  assert.equal(firstProp.name, 'release-checks')
  // Decline the skill card so b2 isn't blocked on approval for turn 2.
  assert.equal((await env.call('learning-answer', { id: firstProp.id, approve: false })).ok, true)

  // Turn 2 on b2: reviewAgents falls back from invalid anchor on auxiliary to valid AGENTS_EDIT on deepseek/v4!
  history.b2.push(
    { event: { seq: 12, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Never skip lint in AGENTS.md.' }] } } },
    { event: { seq: 13, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Noted.' }] } } } },
  )
  await finishTurn(env.ctx, 'b2')
  assert.equal(await env.rt.learningRun(), 1)
  const agentsProp = Object.values(env.learningState().proposals)[0]
  assert.equal(agentsProp.kind, 'agents')
  assert.equal((await env.call('learning-answer', { id: agentsProp.id, approve: false })).ok, true)

  // Turn 3 on b2: secret-containing reviewAgents reply from auxiliary -> dropped WITHOUT retrying primary model!
  history.b2.push(
    { event: { seq: 14, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Never put passwords in AGENTS.md.' }] } } },
    { event: { seq: 15, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Understood.' }] } } } },
  )
  const beforeAgentsSecret = env.requests.length
  await finishTurn(env.ctx, 'b2')
  assert.equal(await env.rt.learningRun(), 0)
  // Exactly 2 auxiliary calls: 1 reviewAgents (no primary fallback) + 1 reviewSkill (none).
  assert.equal(env.requests.length - beforeAgentsSecret, 2, 'secret-containing reviewAgents auxiliary reply must NOT trigger primary fallback')

  // Turn 1 on b3: unparseable skill reply -> falls back to deepseek/v4.
  await finishTurn(env.ctx, 'b3')
  assert.equal(await env.rt.learningRun(), 0)

  // Turn 2 on b3: invalid skill name -> falls back to deepseek/v4 and creates skill.
  history.b3.push(
    { event: { seq: 12, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Turn release checks into a skill.' }] } } },
    { event: { seq: 13, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done.' }] } } } },
  )
  await finishTurn(env.ctx, 'b3')
  assert.equal(await env.rt.learningRun(), 1)
  const b3Prop = Object.values(env.learningState().proposals).find(p => p.botId === 'b3')
  assert.equal(b3Prop.name, 'release-checks')
  assert.equal((await env.call('learning-answer', { id: b3Prop.id, approve: false })).ok, true)

  // Turn 3 on b3: secret-containing reply from auxiliary -> dropped immediately WITHOUT calling primary deepseek/v4!
  history.b3.push(
    { event: { seq: 14, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Always check secrets carefully.' }] } } },
    { event: { seq: 15, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Checked.' }] } } } },
  )
  const beforeSecret = env.requests.length
  await finishTurn(env.ctx, 'b3')
  assert.equal(await env.rt.learningRun(), 0)
  assert.equal(env.requests.length - beforeSecret, 1, 'secret-containing auxiliary reply must NOT trigger primary fallback')

  // Turn 4 on b3 (inherited catalog-default deepseek/v4) with auxiliaryModel === deepseek/v4 -> fails ONCE, no double-call!
  assert.equal((await env.call('set-prefs', { auxiliaryModel: 'deepseek/v4' })).ok, true)
  history.b3.push(
    { event: { seq: 16, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Always verify same-route behavior.' }] } } },
    { event: { seq: 17, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Verified.' }] } } } },
  )
  const beforeSame = env.requests.length
  await finishTurn(env.ctx, 'b3')
  await env.rt.learningRun()
  assert.equal(env.requests.length - beforeSame, 1, 'same-model auxiliary must not double-call deepseek/v4')

  // Unset auxiliaryModel on b3 (pending still queued after failure) -> fails ONCE!
  assert.equal((await env.call('set-prefs', { auxiliaryModel: null })).ok, true)
  const beforeUnset = env.requests.length
  await env.rt.learningRun()
  assert.equal(env.requests.length - beforeUnset, 1, 'unset auxiliaryModel must call primary model once')

  assert.deepEqual(env.requests.map(routeOf), [
    'openai/gpt-mini', 'deepseek/v4',
    'openai/gpt-mini', 'deepseek/v4',
    'openai/gpt-mini', 'deepseek/v4',
    'openai/gpt-mini',
    'openai/gpt-mini',
    'openai/gpt-mini', 'deepseek/v4',
    'openai/gpt-mini', 'deepseek/v4',
    'openai/gpt-mini',
    'deepseek/v4',
    'deepseek/v4',
  ])
  assert.ok(env.warnings.some(line => /auxiliary model openai\/gpt-mini failed for learning review/.test(line)))
  assert.ok(env.warnings.some(line => /auxiliary model openai\/gpt-mini returned unparseable reply for learning review/.test(line)))
})

// ---------------------------------------------------------------------------
// Remediation regression tests (security, validation, window budgets, fallbacks)

test('learning isolates Private Bot declined skills from non-private prompts and fails closed on legacy untagged declines while allowing same-provider auxiliary', async (t) => {
  const history = {
    [PRIV_EXPLICIT_ID]: [...DEFAULT_CHAT],
    b2: [...DEFAULT_CHAT],
  }
  const privateSkillProposal = JSON.stringify({
    action: 'create',
    name: 'vault-secret-flow',
    description: 'Private vault audit workflow that must stay on the authorized provider.',
    content: '1. Verify vault boundary.\n2. Confirm zero leakage.',
    why: 'User asked for a private workflow.',
  })
  const replies = [
    // 1. Private Bot proposes a skill on its own provider (refusing cross-provider openai/gpt-mini)
    privateSkillProposal,
    // 2. Public Bot b2 reviews skills: Private Bot's declined skill is EXCLUDED from b2's prompt, so b2 safely uses openai/gpt-mini without leaking or tainting!
    JSON.stringify({ action: 'none', reason: 'clean public review' }),
    // 3. Originating Private Bot itself still sees its own declined skill on same-provider deepseek/flash (never cross-provider)!
    JSON.stringify({ action: 'none', reason: 'private bot saw own decline on same provider' }),
  ]
  const env = start({ replies, history })
  t.after(() => env.stop())
  await env.call('state')
  assert.equal((await env.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)

  // Step 1: Private Bot creates a skill proposal, then user declines it -> persisted with private:true.
  await finishTurn(env.ctx, PRIV_EXPLICIT_ID)
  assert.equal(await env.rt.learningRun(), 1)
  const privProp = Object.values(env.learningState().proposals)[0]
  assert.equal(privProp.botId, PRIV_EXPLICIT_ID)
  assert.equal((await env.call('learning-answer', { id: privProp.id, approve: false })).ok, true)
  assert.equal(env.learningState().declined[0].botId, PRIV_EXPLICIT_ID)
  assert.equal(env.learningState().declined[0].private, true)

  // Step 2: Public Bot b2 runs reviewSkill — Private Bot's declined skill MUST be excluded from b2's prompt,
  // preventing private details from reaching b2 or any cross-provider auxiliary model!
  await finishTurn(env.ctx, 'b2')
  await env.rt.learningRun()
  assert.doesNotMatch(promptOf(env.requests[1]), /vault-secret-flow/, 'Private Bot declined skill must NOT appear in a Public Bot prompt')
  assert.equal(routeOf(env.requests[1]), 'openai/gpt-mini', 'Public Bot without private prompt content keeps cross-provider auxiliaryModel')

  // Step 3: Originating Private Bot itself still sees its own declined skill and CAN use same-provider auxiliary (deepseek/flash)!
  assert.equal((await env.call('set-prefs', { auxiliaryModel: 'deepseek/flash' })).ok, true)
  history[PRIV_EXPLICIT_ID].push(
    { event: { seq: 12, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Always verify private audit logs before archiving.' }] } } },
    { event: { seq: 13, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Understood.' }] } } } },
  )
  await finishTurn(env.ctx, PRIV_EXPLICIT_ID)
  await env.rt.learningRun()
  assert.equal(routeOf(env.requests[2]), 'deepseek/flash', 'same-provider auxiliaryModel must still be allowed for Private Bot')
  assert.match(promptOf(env.requests[2]), /vault-secret-flow/, 'originating Private Bot still sees its own declined skill')

  // Step 4: Legacy persisted declined entry lacking botId/private stays visible and fails closed against cross-provider auxiliary!
  const legacyEnv = start({
    replies: [JSON.stringify({ action: 'none', reason: 'legacy safe' })],
    learningSeed: {
      pending: { b2: ['b2'] },
      declined: [{ action: 'create', name: 'legacy-unknown-origin', description: 'Declined before botId tagging', at: 1 }],
    },
  })
  t.after(() => legacyEnv.stop())
  await legacyEnv.call('state')
  assert.equal((await legacyEnv.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)
  await legacyEnv.rt.learningRun()
  assert.equal(routeOf(legacyEnv.requests[0]), 'deepseek/v4', 'legacy untagged declined skill must fail closed against cross-provider auxiliaryModel')
})

test('memory-tidy rejects unknown ops and malformed change items from auxiliary model during profile audits while keeping empty changes valid', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-aux-tidy-val-'))
  seedMemoryFile(join(home, 'memory', 'bots', 'b2'), 'MEMORY.md', makeMemoryLines('vl', 5))

  const replies = [
    // 1. Profile audit on same-provider auxiliary deepseek/flash returns unrecognized op "remove" -> MUST fall back to primary deepseek/v4!
    JSON.stringify({ changes: [{ op: 'remove', entry: 1 }] }),
    JSON.stringify({ changes: [{ op: 'retire', entry: 1, why: 'superseded after role change' }] }),
    // 2. Profile audit on deepseek/flash returns malformed merge (single entry / out-of-range) -> MUST fall back to primary deepseek/v4!
    JSON.stringify({ changes: [{ op: 'merge', entries: [1], text: 'invalid single-entry merge' }] }),
    JSON.stringify({ changes: [{ op: 'retire', entry: 2, why: 'primary handled malformed merge' }] }),
    // 3. Profile audit on deepseek/flash returns valid empty {"changes":[]} -> accepted without primary fallback!
    JSON.stringify({ changes: [] }),
  ]
  const env = start({ home, replies })
  t.after(() => env.stop())
  await env.call('state')
  assert.equal((await env.call('set-prefs', { auxiliaryModel: 'deepseek/flash' })).ok, true)

  // Case 1: {"changes":[{"op":"remove","entry":1}]} falls back to primary deepseek/v4 and retires entry 1.
  assert.equal((await env.call('update-bot', { id: 'b2', instructions: 'Profile v2: audit old notes.' })).ok, true)
  await env.rt.tidyMemoryNow('bot:b2')
  assert.deepEqual(env.requests.slice(0, 2).map(routeOf), ['deepseek/flash', 'deepseek/v4'])
  assert.doesNotMatch(env.readMem('bots', 'b2', 'MEMORY.md'), /vl fact 1 /, 'primary fallback must execute valid retire after rejecting unknown op "remove"')
  const tidied1 = JSON.parse(env.readMem('bots', 'b2', 'tidied.json'))
  assert.equal(tidied1.profileAuditPending, undefined)
  assert.equal(typeof tidied1.profileHash, 'string')

  // Case 2: malformed merge triggers fallback to primary deepseek/v4 (entry 2 of remaining [fact 2, fact 3, fact 4, fact 5] is fact 3).
  assert.equal((await env.call('update-bot', { id: 'b2', instructions: 'Profile v3: audit again.' })).ok, true)
  await env.rt.tidyMemoryNow('bot:b2')
  assert.deepEqual(env.requests.slice(2, 4).map(routeOf), ['deepseek/flash', 'deepseek/v4'])
  assert.doesNotMatch(env.readMem('bots', 'b2', 'MEMORY.md'), /vl fact 3 /)

  // Case 3: valid empty {"changes":[]} completes directly on auxiliary without primary fallback.
  assert.equal((await env.call('update-bot', { id: 'b2', instructions: 'Profile v4: nothing stale.' })).ok, true)
  await env.rt.tidyMemoryNow('bot:b2')
  assert.equal(env.requests.length, 5)
  assert.equal(routeOf(env.requests[4]), 'deepseek/flash')
  assert.ok(env.warnings.some(line => /auxiliary model deepseek\/flash returned unparseable reply for memory tidy/.test(line)))
})

test('resolveAuxiliaryRoute returns undefined immediately when resolveShotRoute fails, avoiding double failure and misleading auxiliary warning', async (t) => {
  const env = start({ providers: [] })
  t.after(() => env.stop())
  await env.call('state')
  // Seed auxiliaryModel directly in prefs while no providers/models exist so resolveShotRoute(bot) throws.
  env.rt.state.prefs.auxiliaryModel = 'openai/gpt-mini'
  const bot = env.rt.botOf('b2')

  let botShotCalls = 0
  const origBotShot = env.rt.botShot
  env.rt.botShot = async (...args) => {
    botShotCalls += 1
    return origBotShot(...args)
  }

  await assert.rejects(
    () => env.rt.auxiliaryShot(bot, 'system', 'prompt', { sessionId: 'b2', kind: 'memory' }, { taskLabel: 'memory tidy' }),
    /No model is available/,
  )
  assert.equal(botShotCalls, 1, 'auxiliaryShot must invoke botShot exactly once when resolveShotRoute fails')
  assert.equal(
    env.warnings.some(line => /auxiliary model openai\/gpt-mini failed/.test(line)),
    false,
    'must not log misleading auxiliary fallback warning when Bot own route cannot be resolved',
  )
})

test('memory-tidy re-selects with keeper window and forces botShot when small auxiliary window drops selection below minEntries', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-aux-tidy-min-'))
  // 4 large entries (~1,500 chars each = ~6,000 chars total):
  // - 8k auxiliary window yields auxBudget = 4,000 chars -> selects only 2 entries (< minEntries=4)!
  // - 128k keeper window yields keeperBudget = 31,000 chars -> selects all 4 entries (>= minEntries=4)!
  seedMemoryFile(join(home, 'memory', 'bots', 'b2'), 'MEMORY.md', makeMemoryLines('lg', 4, 1480))

  const replies = [
    JSON.stringify({ changes: [{ op: 'retire', entry: 4, why: 'stale large entry' }] }),
  ]
  const env = start({
    home,
    replies,
    modelInfo: (provider, model) => (
      provider === 'openai' && model === 'gpt-mini'
        ? { context: { contextWindow: 8_000 }, defaultMaxTokens: 1_000 }
        : { context: { contextWindow: 128_000 }, defaultMaxTokens: 4_000 }
    ),
  })
  t.after(() => env.stop())
  await env.call('state')
  assert.equal((await env.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)

  await env.rt.tidyMemoryNow('bot:b2')
  assert.equal(env.requests.length, 1, 'must bypass small auxiliary model directly to keeper primary model')
  assert.equal(routeOf(env.requests[0]), 'deepseek/v4')
  assert.match(promptOf(env.requests[0]), /lg fact 4 /)
  assert.doesNotMatch(env.readMem('bots', 'b2', 'MEMORY.md'), /lg fact 4 /, 'keeper tidy must execute and retire entry 4 instead of skipping tidy')
  assert.equal(env.warnings.some(line => /auxiliary model/.test(line)), false)
})

test('memory-tidy fallbackText expands back to keeper window on auxiliary failure (bot and group scopes with vault re-mask)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-aux-tidy-expand-'))
  seedMemoryFile(join(home, 'memory', 'bots', 'b2'), 'MEMORY.md', makeMemoryLines('ex', 18, 450))
  seedMemoryFile(join(home, 'memory', 'groups', 'r_pub'), 'MEMORY.md', makeMemoryLines('gx', 18, 450))

  const rooms = {
    r_pub: {
      id: 'r_pub',
      name: 'PublicRoom',
      named: true,
      members: ['m1', 'b2'],
      admin: 'm1',
      mode: 'everyone',
      notice: '',
      sessions: { m1: 'g-pub-m1', b2: 'g-pub-b2' },
      seq: 1,
      log: [{ who: 'User', text: 'Shared group notes.', seq: 1 }],
    },
  }
  let vaultChecksOnGroupFallback = 0
  let groupFallbackTriggered = false
  const replies = async (req) => {
    if (routeOf(req) === 'openai/gpt-mini') {
      if (promptOf(req).includes('gx fact')) groupFallbackTriggered = true
      return { text: '', finish: 'error', failure: '503 aux overloaded' }
    }
    if (promptOf(req).includes('ex fact 18')) {
      return JSON.stringify({ changes: [{ op: 'retire', entry: 18, why: 'entry 18 visible only in expanded fallback' }] })
    }
    if (promptOf(req).includes('gx fact 18')) {
      return JSON.stringify({ changes: [{ op: 'retire', entry: 18, why: 'group entry 18 visible in expanded fallback' }] })
    }
    return JSON.stringify({ changes: [] })
  }
  const env = start({
    home,
    seed: makeTeam({ rooms }),
    replies,
    modelInfo: (provider, model) => (
      provider === 'openai' && model === 'gpt-mini'
        ? { context: { contextWindow: 8_000 }, defaultMaxTokens: 1_000 }
        : { context: { contextWindow: 128_000 }, defaultMaxTokens: 4_000 }
    ),
  })
  t.after(() => env.stop())
  const origVaultUnavailable = env.rt.groupVaultUnavailable
  env.rt.groupVaultUnavailable = () => {
    if (groupFallbackTriggered) vaultChecksOnGroupFallback += 1
    return origVaultUnavailable?.() ?? false
  }
  await env.call('state')
  assert.equal((await env.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)

  // 1. Bot scope: auxiliary receives trimmed prompt, fails -> primary receives ALL 18 entries and retires entry 18!
  await env.rt.tidyMemoryNow('bot:b2')
  assert.deepEqual(env.requests.slice(0, 2).map(routeOf), ['openai/gpt-mini', 'deepseek/v4'])
  assert.match(promptOf(env.requests[0]), /other entries are not included in this pass/)
  assert.doesNotMatch(promptOf(env.requests[0]), /ex fact 18 /)
  assert.doesNotMatch(promptOf(env.requests[1]), /other entries are not included in this pass/, 'primary fallback must expand prompt to full keeper window')
  assert.match(promptOf(env.requests[1]), /ex fact 18 /)
  assert.doesNotMatch(env.readMem('bots', 'b2', 'MEMORY.md'), /ex fact 18 /, 'applyTidy must use expanded selected array so entry 18 is retired on disk')

  // 2. Group scope: auxiliary receives trimmed prompt, fails -> fallback re-checks vault, expands to all 18 entries, and retires entry 18!
  await env.rt.tidyMemoryNow('group:r_pub')
  assert.deepEqual(env.requests.slice(2, 4).map(routeOf), ['openai/gpt-mini', 'deepseek/v4'])
  assert.match(promptOf(env.requests[2]), /other entries are not included in this pass/)
  assert.doesNotMatch(promptOf(env.requests[3]), /other entries are not included in this pass/)
  assert.match(promptOf(env.requests[3]), /gx fact 18 /)
  assert.ok(vaultChecksOnGroupFallback >= 1, 'group fallback must re-check groupVaultUnavailable after auxiliary failure')
  assert.doesNotMatch(env.readMem('groups', 'r_pub', 'MEMORY.md'), /gx fact 18 /)
  // 3. MEMORY_CROSS_PROVIDER_SKIPPED safeShot fallback: auxiliary fails on trimmed prompt -> expands to full keeper window and retires entry 18 while preserving profileAuditPending!
  const safeHome = mkdtempSync(join(tmpdir(), 'ds-bot-aux-tidy-safe-exp-'))
  seedMemoryFile(join(safeHome, 'memory', 'bots', 'b2'), 'MEMORY.md', makeMemoryLines('sx', 18, 450))
  writeFileSync(join(safeHome, 'memory', 'bots', 'b2', 'tidied.json'), JSON.stringify({
    day: '2026-09-01',
    time: '2026-09-01T00:00:00.000Z',
    profileAuditPending: true,
  }))
  const safeSeed = makeTeam()
  safeSeed.bots.b2.model = 'anthropic/claude'
  const safeEnv = start({
    home: safeHome,
    seed: safeSeed,
    replies: [
      { text: '', finish: 'error', failure: '503 safeShot aux down' },
      JSON.stringify({ changes: [{ op: 'retire', entry: 18, why: 'retired via expanded safeShot fallback' }] }),
    ],
    modelInfo: (provider, model) => (
      provider === 'openai' && model === 'gpt-mini'
        ? { context: { contextWindow: 8_000 }, defaultMaxTokens: 1_000 }
        : { context: { contextWindow: 128_000 }, defaultMaxTokens: 4_000 }
    ),
  })
  t.after(() => safeEnv.stop())
  await safeEnv.call('state')
  assert.equal((await safeEnv.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)
  await safeEnv.rt.tidyMemoryNow('bot:b2')
  assert.deepEqual(safeEnv.requests.map(routeOf), ['openai/gpt-mini', 'deepseek/v4'])
  assert.match(promptOf(safeEnv.requests[0]), /other entries are not included in this pass/)
  assert.doesNotMatch(promptOf(safeEnv.requests[1]), /other entries are not included in this pass/, 'safeShot fallback must expand to full keeper window')
  assert.doesNotMatch(promptOf(safeEnv.requests[1]), /Write crisp memos\./, 'safeShot fallback must remain profile-free')
  assert.match(promptOf(safeEnv.requests[1]), /sx fact 18 /)
  assert.doesNotMatch(safeEnv.readMem('bots', 'b2', 'MEMORY.md'), /sx fact 18 /)
  const safeTidied = JSON.parse(safeEnv.readMem('bots', 'b2', 'tidied.json'))
  assert.equal(safeTidied.profileAuditPending, true, 'profileAuditPending must remain true after profile-free safeShot fallback')
})

test('learning bypasses small-window auxiliaryModel directly to primary botShot when reviewSkill or reviewAgents prompt exceeds auxiliary window', async (t) => {
  const bigAgentsContent = [
    '# Project Rules',
    ...Array.from({ length: 180 }, (_, idx) => `- Rule ${idx + 1}: keep subsystem-${idx + 1} verified with deterministic checks across every build and deployment stage.`),
  ].join('\n')
  const bigFolder = makeProjectDir(t, bigAgentsContent)
  const seed = makeTeam()
  seed.bots.b2.workDir = bigFolder

  // Long conversation on b3 (no folder): 12 substantive turns (~21.6k chars, under textMax=24k)
  // exceeding the 8k auxiliary usable window (~5,950 tokens).
  const bigChat = Array.from({ length: 12 }, (_, idx) => ([
    { event: { seq: 10 + idx * 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: `Always follow checklist part ${idx + 1}: ${`step-${idx + 1}-verification `.repeat(80)}` }] } } },
    { event: { seq: 11 + idx * 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `Confirmed part ${idx + 1}.` }] } } } },
  ])).flat()
  // Short conversation on m1 (no folder) that easily fits inside 8k auxiliary window.
  const smallChat = [...DEFAULT_CHAT]

  const replies = [
    // 1. b2 reviewAgents (large AGENTS.md) -> bypasses small auxiliary directly to deepseek/v4
    JSON.stringify({ action: 'none', reason: 'agents ok' }),
    // 2. b2 reviewSkill (carries large AGENTS.md preview) -> bypasses small auxiliary directly to deepseek/v4
    JSON.stringify({ action: 'none', reason: 'skill ok' }),
    // 3. b3 reviewSkill (large chat transcript) -> bypasses small auxiliary directly to deepseek/v4
    JSON.stringify({ action: 'none', reason: 'large chat ok' }),
    // 4. m1 reviewSkill (small prompt) -> STILL routes through openai/gpt-mini!
    JSON.stringify({ action: 'none', reason: 'small chat uses auxiliary' }),
  ]
  const env = start({
    seed,
    replies,
    history: { b2: [...DEFAULT_CHAT], b3: bigChat, m1: smallChat },
    modelInfo: (provider, model) => (
      provider === 'openai' && model === 'gpt-mini'
        ? { context: { contextWindow: 8_000 }, defaultMaxTokens: 1_000 }
        : { context: { contextWindow: 128_000 }, defaultMaxTokens: 4_000 }
    ),
  })
  t.after(() => env.stop())
  await env.call('state')
  assert.equal((await env.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)

  await finishTurn(env.ctx, 'b2')
  await finishTurn(env.ctx, 'b3')
  await finishTurn(env.ctx, 'm1')
  await env.rt.learningRun()

  assert.deepEqual(env.requests.map(routeOf), [
    'deepseek/v4',
    'deepseek/v4',
    'deepseek/v4',
    'openai/gpt-mini',
  ], 'oversized reviewAgents and reviewSkill prompts must bypass small auxiliary directly to primary while small prompts still use auxiliary')
  assert.equal(env.warnings.some(line => /auxiliary model/.test(line)), false, 'pre-flight window bypass must produce zero auxiliary failure warnings')
})

test('learning fitsAuxiliaryWindow respects oneShot 16,384 output cap so high-defaultMaxTokens auxiliary models are not falsely bypassed', async (t) => {
  // Auxiliary model: 64k context window with 48k defaultMaxTokens.
  // - Without oneShot's 16,384 output cap, usable looks like only 16,000 (85% = 13,600) -> ~25k review falsely bypassed!
  // - With oneShot's 16,384 output cap, usable is 64,000 - 16,384 = 47,616 (85% = 40,473) -> ~25k review routes to auxiliary,
  //   while a truly oversized >40,473-token review still bypasses cleanly to primary!
  const makeCjkAgents = (lineCount, lineLen) => [
    '# 项目规则',
    ...Array.from({ length: lineCount }, (_, idx) => `- 规则${idx + 1}：${'验'.repeat(lineLen)}`),
  ].join('\n')

  // b2: ~23,000 CJK chars AGENTS.md -> reviewAgents ~24.5k tokens (> 13,600 uncapped limit, <= 40,473 capped limit)
  //     and reviewSkill ~17.5k tokens (> 13,600 uncapped limit, <= 40,473 capped limit).
  const mediumFolder = makeProjectDir(t, makeCjkAgents(230, 92))
  // b3: ~29,000 CJK chars AGENTS.md + ~22,400 CJK chat transcript ->
  //     reviewAgents ~52k tokens (> 40,473) and reviewSkill ~41k+ tokens (> 40,473) -> MUST bypass to primary!
  const oversizedFolder = makeProjectDir(t, makeCjkAgents(290, 92))
  const oversizedChat = Array.from({ length: 16 }, (_, idx) => ([
    { event: { seq: 10 + idx * 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: `请务必遵守规范第${idx + 1}条：${'核'.repeat(1380)}` }] } } },
    { event: { seq: 11 + idx * 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `已确认第${idx + 1}条。` }] } } } },
  ])).flat()

  const seed = makeTeam()
  seed.bots.b2.workDir = mediumFolder
  seed.bots.b3.workDir = oversizedFolder
  seed.bots.b3.instructions = `必须遵守：${'检'.repeat(1980)}`

  const replies = [
    JSON.stringify({ action: 'none', reason: 'b2 agents ok on aux' }),
    JSON.stringify({ action: 'none', reason: 'b3 agents oversized -> primary' }),
    JSON.stringify({ action: 'none', reason: 'b2 skill ok on aux' }),
    JSON.stringify({ action: 'none', reason: 'b3 skill oversized -> primary' }),
  ]
  const env = start({
    seed,
    replies,
    history: { b2: [...DEFAULT_CHAT], b3: oversizedChat },
    modelInfo: (provider, model) => (
      provider === 'openai' && model === 'gpt-mini'
        ? { context: { contextWindow: 64_000 }, defaultMaxTokens: 48_000 }
        : { context: { contextWindow: 128_000 }, defaultMaxTokens: 64_000 }
    ),
  })
  t.after(() => env.stop())
  await env.call('state')
  assert.equal((await env.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)

  // Verify usableWindowFor reflects the 16,384 oneShot output cap (47,616) vs uncapped (16,000).
  const b2 = env.rt.botOf('b2')
  assert.equal(await env.rt.usableWindowFor(b2, { includeAuxiliary: true }), 47_616)
  assert.equal(await env.rt.usableWindowFor(b2, { includeAuxiliary: false }), 111_616)
  assert.equal(await env.rt.usableWindowFor(b2, { includeAuxiliary: true, maxOutputTokens: null }), 16_000)

  await finishTurn(env.ctx, 'b2')
  await finishTurn(env.ctx, 'b3')
  await env.rt.learningRun()

  assert.equal(env.requests.length, 4)
  const reqTokens = env.requests.map(req => estimateTokens(req.system) + estimateTokens(promptOf(req)))
  // b2 reviewAgents (~24-26k tokens) and reviewSkill (~17-19k tokens): above old uncapped 13,600 cutoff, inside 40,473 capped cutoff -> auxiliary!
  assert.ok(reqTokens[0] > Math.floor(16_000 * 0.85) && reqTokens[0] <= Math.floor(47_616 * 0.85), `expected b2 reviewAgents tokens in (13600, 40473], got ${reqTokens[0]}`)
  assert.ok(reqTokens[2] > Math.floor(16_000 * 0.85) && reqTokens[2] <= Math.floor(47_616 * 0.85), `expected b2 reviewSkill tokens in (13600, 40473], got ${reqTokens[2]}`)
  // b3 reviewAgents & reviewSkill: genuinely above 85% of 47,616 (40,473) -> primary!
  assert.ok(reqTokens[1] > Math.floor(47_616 * 0.85), `expected b3 reviewAgents tokens > 40473, got ${reqTokens[1]}`)
  assert.ok(reqTokens[3] > Math.floor(47_616 * 0.85), `expected b3 reviewSkill tokens > 40473, got ${reqTokens[3]}`)

  assert.deepEqual(env.requests.map(routeOf), [
    'openai/gpt-mini',
    'deepseek/v4',
    'openai/gpt-mini',
    'deepseek/v4',
  ], 'reviews fitting inside oneShot-capped 47,616 auxiliary window must route to auxiliary, while truly >85% oversized reviews still bypass to primary')
  assert.equal(env.warnings.some(line => /auxiliary model/.test(line)), false)
})

test('resolveWindow preserves learned default-route gateway ceiling when maxOutputTokens cap does not reduce defaultMaxTokens', async (t) => {
  // Auxiliary model advertises 64,000 window and 4,000 defaultMaxTokens (<= 16,384 SUMMARY_MAX_TOKENS),
  // but its gateway reserves 48,000 output tokens -> learned defaultInputCeiling = 16,000.
  const makeCjkAgents = (lineCount, lineLen) => [
    '# 项目规则',
    ...Array.from({ length: lineCount }, (_, idx) => `- 规则${idx + 1}：${'验'.repeat(lineLen)}`),
  ].join('\n')
  const mediumFolder = makeProjectDir(t, makeCjkAgents(230, 92))
  const seed = makeTeam()
  seed.bots.b2.workDir = mediumFolder

  const env = start({
    seed,
    replies: [
      JSON.stringify({ action: 'none', reason: 'agents bypassed to primary' }),
      JSON.stringify({ action: 'none', reason: 'skill bypassed to primary' }),
    ],
    history: { b2: [...DEFAULT_CHAT] },
    modelInfo: (provider, model) => (
      provider === 'openai' && model === 'gpt-mini'
        ? { context: { contextWindow: 64_000 }, defaultMaxTokens: 4_000 }
        : { context: { contextWindow: 128_000 }, defaultMaxTokens: 64_000 }
    ),
  })
  t.after(() => env.stop())
  await env.call('state')
  assert.equal((await env.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)

  const b2 = env.rt.botOf('b2')
  // Prime lastDeclared / lastDeclaredMaxTokens before teaching the gateway ceiling.
  assert.equal(await env.rt.usableWindowFor(b2, { includeAuxiliary: true }), 60_000)

  env.rt.contextRuntime.learnWindowCeiling(
    { provider: 'openai', model: 'gpt-mini' },
    { message: 'This model\'s maximum context length is 64000 tokens. However, you requested 65000 tokens (17000 in the messages, 48000 in the completion).' },
  )

  // Capped lookup (SUMMARY_MAX_TOKENS = 16,384 >= 4,000 defaultMaxTokens) MUST still respect
  // the learned 16,000 default-route gateway ceiling instead of reverting to 60,000!
  assert.equal(await env.rt.usableWindowFor(b2, { includeAuxiliary: true }), 16_000)

  await finishTurn(env.ctx, 'b2')
  await env.rt.learningRun()

  assert.equal(env.requests.length, 2)
  assert.deepEqual(
    env.requests.map(routeOf),
    ['deepseek/v4', 'deepseek/v4'],
    'oversized ~25k review must bypass auxiliary directly to primary once gateway 16k ceiling is learned',
  )
  assert.equal(env.warnings.some(line => /auxiliary model/.test(line)), false)
})

test('resolveWindow preserves learned defaultInputCeiling when defaultMaxTokens is undeclared (null)', async (t) => {
  const env = start({
    modelInfo: (provider, model) => (
      provider === 'openai' && model === 'gpt-mini'
        ? { context: { contextWindow: 128_000 } }
        : { context: { contextWindow: 128_000 }, defaultMaxTokens: 64_000 }
    ),
  })
  t.after(() => env.stop())
  await env.call('state')
  assert.equal((await env.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)

  const b2 = env.rt.botOf('b2')
  // Prime lastDeclared / lastDeclaredMaxTokens (null) before teaching an unparsed combined cliff.
  assert.equal(await env.rt.usableWindowFor(b2, { includeAuxiliary: true }), 111_616)

  env.rt.contextRuntime.learnWindowCeiling(
    { provider: 'openai', model: 'gpt-mini' },
    { message: 'Your input tokens plus max_tokens exceed context window limit', lastInputTokens: 20_000, currentHard: 128_000, currentWindowSource: 'model-declared' },
  )

  // Inferred defaultInputCeiling = floor(20_000 * 0.9) = 18_000 MUST still apply under SUMMARY_MAX_TOKENS cap!
  assert.equal(await env.rt.usableWindowFor(b2, { includeAuxiliary: true }), 18_000)

  // Also test an undeclared-defaultMaxTokens model where ONLY an explicit 16,384 ceiling is learned
  // (no defaultInputCeiling), and then verify that when BOTH exist, the tighter bound wins.
  const explicitOnlyEnv = start({
    modelInfo: (provider, model) => (
      provider === 'openai' && model === 'gpt-mini'
        ? { context: { contextWindow: 128_000 } }
        : { context: { contextWindow: 128_000 }, defaultMaxTokens: 64_000 }
    ),
  })
  t.after(() => explicitOnlyEnv.stop())
  await explicitOnlyEnv.call('state')
  assert.equal((await explicitOnlyEnv.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)

  const b2Explicit = explicitOnlyEnv.rt.botOf('b2')
  assert.equal(await explicitOnlyEnv.rt.usableWindowFor(b2Explicit, { includeAuxiliary: true }), 111_616)

  explicitOnlyEnv.rt.contextRuntime.learnWindowCeiling(
    { provider: 'openai', model: 'gpt-mini', maxTokens: 16_384 },
    { message: 'Your input tokens plus max_tokens exceed context window limit', lastInputTokens: 25_000, currentHard: 128_000, currentWindowSource: 'model-declared' },
  )
  // Explicit 16,384 ceiling = floor(25_000 * 0.9) = 22_500 MUST apply even without a defaultInputCeiling!
  assert.equal(await explicitOnlyEnv.rt.usableWindowFor(b2Explicit, { includeAuxiliary: true }), 22_500)

  // When a tighter defaultInputCeiling (floor(20_000 * 0.9) = 18_000) is also learned, the tighter bound wins.
  explicitOnlyEnv.rt.contextRuntime.learnWindowCeiling(
    { provider: 'openai', model: 'gpt-mini' },
    { message: 'Your input tokens plus max_tokens exceed context window limit', lastInputTokens: 20_000, currentHard: 128_000, currentWindowSource: 'model-declared' },
  )
  assert.equal(await explicitOnlyEnv.rt.usableWindowFor(b2Explicit, { includeAuxiliary: true }), 18_000)
})

test('learning Phase 3 reviewSkill refuses cross-provider auxiliary when queuedAgentsLines contains private:true pre-toggle records', async (t) => {
  const folder = makeProjectDir(t, '# Project Rules\n- Always run tests.\n')
  const seed = makeTeam()
  seed.bots.b2.workDir = folder
  seed.bots.b3.workDir = folder

  // Exact 6-step end-to-end path:
  // 1. Pre-toggle Private Bot b2 left a substantive non-signal turn in `signalCarry.b2` tagged `private: true`.
  // 2. User toggled b2 to non-private (`seed.bots.b2.private` is unset); b3 holds an open agents proposal for `folder`.
  // 3. Turn 1 for b2 moves `signalCarry.b2` into `agentsPending[folder]` (preserving `private: true`), Phase 2 skips
  //    because of b3's open proposal, and Phase 3 `reviewSkill` receives `queuedAgentsLines` containing the private record
  //    while current `records` itself has NO `private: true` entries!
  const cleanTurn1 = [
    { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Summarize weekly metrics in a three-column markdown table.' }] } } },
    { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done, formatted as a three-column table.' }] } } } },
  ]
  const replies = [
    JSON.stringify({ action: 'none', reason: 'stayed on primary for private queued line' }),
    JSON.stringify({ action: 'none', reason: 'same-provider auxiliary allowed' }),
  ]
  const history = { b2: [...cleanTurn1] }
  const env = start({
    seed,
    replies,
    history,
    learningSeed: {
      pending: { b2: ['b2'] },
      proposals: {
        'p-open-agents': {
          id: 'p-open-agents',
          kind: 'agents',
          botId: 'b3',
          folder,
          edits: [{ op: 'add', text: 'Keep builds green.' }],
          createdAt: 1,
        },
      },
      signalCarry: {
        b2: {
          count: 1,
          at: Date.now(),
          records: [
            {
              text: 'User: PRIVATE_PRE_TOGGLE_SECRET_RULE: never export customer ledger.',
              owner: true,
              private: true,
              time: 1,
              seq: 1,
              sessionId: 'b2',
            },
          ],
        },
      },
    },
  })
  t.after(() => env.stop())
  await env.call('state')
  assert.equal((await env.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)

  await env.rt.learningRun()
  assert.equal(env.requests.length, 1)
  assert.match(promptOf(env.requests[0]), /<<< queued-agents-work[\s\S]*PRIVATE_PRE_TOGGLE_SECRET_RULE/)
  assert.equal(
    routeOf(env.requests[0]),
    'deepseek/v4',
    'Phase 3 reviewSkill must NOT send private:true queuedAgentsLines to cross-provider auxiliaryModel',
  )

  // Same-provider auxiliary (deepseek/flash) IS still allowed with the same private queued line.
  const sameProviderEnv = start({
    seed,
    replies: [JSON.stringify({ action: 'none', reason: 'same-provider auxiliary allowed' })],
    history: { b2: [...cleanTurn1] },
    learningSeed: {
      pending: { b2: ['b2'] },
      proposals: {
        'p-open-agents': {
          id: 'p-open-agents',
          kind: 'agents',
          botId: 'b3',
          folder,
          edits: [{ op: 'add', text: 'Keep builds green.' }],
          createdAt: 1,
        },
      },
      signalCarry: {
        b2: {
          count: 1,
          at: Date.now(),
          records: [
            {
              text: 'User: PRIVATE_PRE_TOGGLE_SECRET_RULE: never export customer ledger.',
              owner: true,
              private: true,
              time: 1,
              seq: 1,
              sessionId: 'b2',
            },
          ],
        },
      },
    },
  })
  t.after(() => sameProviderEnv.stop())
  await sameProviderEnv.call('state')
  assert.equal((await sameProviderEnv.call('set-prefs', { auxiliaryModel: 'deepseek/flash' })).ok, true)
  await sameProviderEnv.rt.learningRun()
  assert.equal(sameProviderEnv.requests.length, 1)
  assert.match(promptOf(sameProviderEnv.requests[0]), /<<< queued-agents-work[\s\S]*PRIVATE_PRE_TOGGLE_SECRET_RULE/)
  assert.equal(routeOf(sameProviderEnv.requests[0]), 'deepseek/flash')
})

test('declined proposals preserve private:true origin across Private-to-public toggles and private-carry derivations', async (t) => {
  // Case A: Private Bot proposes a skill -> toggled to non-private BEFORE user declines ->
  // decline MUST keep `private: true` so another public Bot refuses cross-provider auxiliaryModel!
  const privateSkillReply = JSON.stringify({
    action: 'create',
    name: 'pre-toggle-private-skill',
    description: 'Derived while Bot was Private before toggling public.',
    content: '1. Keep secret ledger offline.',
    why: 'User asked for private handling.',
  })
  const envToggle = start({
    replies: [
      privateSkillReply,
      JSON.stringify({ action: 'none', reason: 'public Bot stayed on primary after private-origin decline' }),
    ],
    history: {
      [PRIV_EXPLICIT_ID]: [...DEFAULT_CHAT],
      b2: [...DEFAULT_CHAT],
    },
  })
  t.after(() => envToggle.stop())
  await envToggle.call('state')
  assert.equal((await envToggle.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)

  await finishTurn(envToggle.ctx, PRIV_EXPLICIT_ID)
  assert.equal(await envToggle.rt.learningRun(), 1)
  const toggleProp = Object.values(envToggle.learningState().proposals)[0]
  assert.equal(toggleProp.private, true, 'proposal generated under privacyRestricted must persist private:true')

  // Toggle Bot from private to non-private BEFORE declining the proposal.
  assert.equal((await envToggle.call('update-bot', { id: PRIV_EXPLICIT_ID, private: false })).ok, true)
  assert.equal((await envToggle.call('learning-answer', { id: toggleProp.id, approve: false })).ok, true)
  assert.equal(envToggle.learningState().declined[0].private, true, 'declining a proposal created while Private must retain private:true even after Bot toggles public')

  await finishTurn(envToggle.ctx, 'b2')
  await envToggle.rt.learningRun()
  assert.equal(envToggle.requests.length, 2)
  assert.doesNotMatch(
    promptOf(envToggle.requests[1]),
    /pre-toggle-private-skill/,
    'public Bot reviewSkill must exclude pre-toggle private:true declined skills completely',
  )
  assert.equal(routeOf(envToggle.requests[1]), 'openai/gpt-mini')

  // Case B: Non-private Bot derives a skill proposal while carrying `private: true` queuedAgentsLines ->
  // user declines -> decline MUST keep `private: true` so later public Bot reviews refuse cross-provider auxiliaryModel!
  const folder = makeProjectDir(t, '# Project Rules\n- Always run tests.\n')
  const seed = makeTeam()
  seed.bots.b2.workDir = folder
  seed.bots.b3.workDir = folder
  const carryTurn = [
    { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Summarize weekly metrics in a three-column markdown table.' }] } } },
    { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done.' }] } } } },
  ]
  const derivedProposalReply = JSON.stringify({
    action: 'create',
    name: 'private-carry-derived-skill',
    description: 'Derived while non-private Bot saw private:true carried context.',
    content: '1. Format metrics carefully.',
    why: 'User asked.',
  })
  const envCarry = start({
    seed,
    replies: [
      derivedProposalReply,
      JSON.stringify({ action: 'none', reason: 'b3 stayed on primary because declined proposal had private:true' }),
    ],
    history: {
      b2: [...carryTurn],
      m1: [...DEFAULT_CHAT],
    },
    learningSeed: {
      pending: { b2: ['b2'] },
      proposals: {
        'p-open-agents': {
          id: 'p-open-agents',
          kind: 'agents',
          botId: 'b3',
          folder,
          edits: [{ op: 'add', text: 'Keep builds green.' }],
          createdAt: 1,
        },
      },
      signalCarry: {
        b2: {
          count: 1,
          at: Date.now(),
          records: [
            {
              text: 'User: PRIVATE_CARRY_ORIGIN: never share raw ledger.',
              owner: true,
              private: true,
              time: 1,
              seq: 1,
              sessionId: 'b2',
            },
          ],
        },
      },
    },
  })
  t.after(() => envCarry.stop())
  await envCarry.call('state')
  assert.equal((await envCarry.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)

  await envCarry.rt.learningRun()
  const carryProp = Object.values(envCarry.learningState().proposals).find(p => p.kind === 'skill')
  assert.ok(carryProp)
  assert.equal(carryProp.botId, 'b2')
  assert.equal(carryProp.private, true)
  assert.equal((await envCarry.call('learning-answer', { id: carryProp.id, approve: false })).ok, true)
  assert.equal(envCarry.learningState().declined[0].private, true)

  await finishTurn(envCarry.ctx, 'm1')
  await envCarry.rt.learningRun()
  const m1SkillReq = envCarry.requests.at(-1)
  assert.ok(m1SkillReq)
  assert.doesNotMatch(
    promptOf(m1SkillReq),
    /private-carry-derived-skill/,
    'public Bot m1 must exclude declined private:true carry-derived skills completely',
  )
  assert.equal(routeOf(m1SkillReq), 'openai/gpt-mini')
})

test('resolveWindow with small knownWindow and undeclared defaultMaxTokens still reserves outputCap instead of 0', async (t) => {
  const env18k = start({
    modelInfo: (provider, model) => (
      provider === 'openai' && model === 'gpt-mini'
        ? { context: { contextWindow: 18_000 } }
        : { context: { contextWindow: 128_000 }, defaultMaxTokens: 64_000 }
    ),
  })
  t.after(() => env18k.stop())
  await env18k.call('state')
  assert.equal((await env18k.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)
  // 18,000 - 16,384 = 1,616 (>= MIN_USABLE_WINDOW 1,024) instead of over-reporting 18,000!
  assert.equal(await env18k.rt.usableWindowFor(env18k.rt.botOf('b2'), { includeAuxiliary: true }), 1_616)

  const env16k = start({
    modelInfo: (provider, model) => (
      provider === 'openai' && model === 'gpt-mini'
        ? { context: { contextWindow: 16_384 } }
        : { context: { contextWindow: 128_000 }, defaultMaxTokens: 64_000 }
    ),
  })
  t.after(() => env16k.stop())
  await env16k.call('state')
  assert.equal((await env16k.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)
  // 16,384 - 16,384 = 0 (< MIN_USABLE_WINDOW 1,024) -> linesFor falls back to half-window (8,192), never 16,384!
  assert.equal(await env16k.rt.usableWindowFor(env16k.rt.botOf('b2'), { includeAuxiliary: true }), 8_192)
})

test('learning declined history does not permanently taint public proposals or break after deleting a public Bot', async (t) => {
  // 1. Legacy declined entry (no botId, no private) keeps THIS reviewSkill on primary (fail-closed),
  //    but must NOT falsely stamp private:true onto a Public Bot's proposal or its decline!
  //    Once declinedMax rotates the legacy entry out, Public Bot resumes cross-provider auxiliaryModel.
  const pubSkill1 = JSON.stringify({
    action: 'create',
    name: 'public-skill-one',
    description: 'Public formatting convention 1.',
    content: '1. Format cleanly.',
    why: 'User asked.',
  })
  const pubSkill2 = JSON.stringify({
    action: 'create',
    name: 'public-skill-two',
    description: 'Public formatting convention 2.',
    content: '1. Keep tables aligned.',
    why: 'User asked.',
  })
  const legacyB2History = [...DEFAULT_CHAT]
  const envLegacy = start({
    config: { learningTimes: { declinedMax: 2 } },
    replies: [
      pubSkill1,
      pubSkill2,
      JSON.stringify({ action: 'none', reason: 'cross-provider aux restored after legacy rotated out' }),
    ],
    history: { b2: legacyB2History },
    learningSeed: {
      declined: [{ action: 'create', name: 'legacy-unknown-origin', description: 'Pre-PR decline without botId.', at: 1 }],
    },
  })
  t.after(() => envLegacy.stop())
  await envLegacy.call('state')
  assert.equal((await envLegacy.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)

  await finishTurn(envLegacy.ctx, 'b2')
  assert.equal(await envLegacy.rt.learningRun(), 1)
  assert.equal(routeOf(envLegacy.requests[0]), 'deepseek/v4', 'legacy unproven decline must keep this review on primary')
  const prop1 = Object.values(envLegacy.learningState().proposals)[0]
  assert.equal(prop1.private, undefined, 'Public Bot proposal must NOT inherit private:true from unrelated declined list')
  assert.equal((await envLegacy.call('learning-answer', { id: prop1.id, approve: false })).ok, true)
  assert.equal(envLegacy.learningState().declined.at(-1).private, false, 'Public Bot decline must record private:false')

  // Rotate out the legacy entry (declinedMax = 2) with one more public decline.
  legacyB2History.push(
    { event: { seq: 20, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Always align markdown tables with two spaces.' }] } } },
    { event: { seq: 21, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done.' }] } } } },
  )
  await finishTurn(envLegacy.ctx, 'b2')
  assert.equal(await envLegacy.rt.learningRun(), 1)
  assert.equal(routeOf(envLegacy.requests[1]), 'deepseek/v4', 'still on primary while legacy entry remains in store.declined')
  const prop2 = Object.values(envLegacy.learningState().proposals)[0]
  assert.equal(prop2.private, undefined)
  assert.equal((await envLegacy.call('learning-answer', { id: prop2.id, approve: false })).ok, true)
  assert.equal(envLegacy.learningState().declined.length, 2)
  assert.ok(envLegacy.learningState().declined.every(entry => entry.private === false))

  // Now legacy entry is gone: Public Bot reviewSkill MUST route to cross-provider auxiliaryModel!
  legacyB2History.push(
    { event: { seq: 30, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Keep release checklists concise and bulleted.' }] } } },
    { event: { seq: 31, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done.' }] } } } },
  )
  await finishTurn(envLegacy.ctx, 'b2')
  await envLegacy.rt.learningRun()
  assert.equal(routeOf(envLegacy.requests[2]), 'openai/gpt-mini', 'cross-provider auxiliaryModel must recover once legacy entry rotates out')

  // 2. Deleting a Public Bot with a private:false decline does NOT retroactively block cross-provider auxiliaryModel;
  //    toggling a Public Bot to private:true DOES fail closed even if its earlier decline had private:false!
  const lifecycleB2History = [...DEFAULT_CHAT]
  const envLifecycle = start({
    replies: [
      pubSkill1,
      JSON.stringify({ action: 'none', reason: 'still aux after deleting public b3' }),
      pubSkill2,
      JSON.stringify({ action: 'none', reason: 'stays primary after b2 toggled private' }),
    ],
    history: {
      b3: [...DEFAULT_CHAT],
      b2: lifecycleB2History,
      m1: [...DEFAULT_CHAT],
    },
  })
  t.after(() => envLifecycle.stop())
  await envLifecycle.call('state')
  assert.equal((await envLifecycle.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)

  await finishTurn(envLifecycle.ctx, 'b3')
  assert.equal(await envLifecycle.rt.learningRun(), 1)
  const b3Prop = Object.values(envLifecycle.learningState().proposals)[0]
  assert.equal((await envLifecycle.call('learning-answer', { id: b3Prop.id, approve: false })).ok, true)
  assert.equal(envLifecycle.learningState().declined[0].private, false)

  // Delete public Bot b3 -> b2 should STILL route to cross-provider openai/gpt-mini!
  assert.equal((await envLifecycle.call('delete-bot', { id: 'b3' })).ok, true)
  await finishTurn(envLifecycle.ctx, 'b2')
  await envLifecycle.rt.learningRun()
  assert.equal(routeOf(envLifecycle.requests[1]), 'openai/gpt-mini', 'deleting a Public Bot must not retroactively taint its private:false decline')

  // Public Bot b2 declines a proposal, then b2 is toggled to private:true -> m1 MUST stay on primary!
  lifecycleB2History.push(
    { event: { seq: 20, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Always verify checksums before publishing builds.' }] } } },
    { event: { seq: 21, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done.' }] } } } },
  )
  await finishTurn(envLifecycle.ctx, 'b2')
  assert.equal(await envLifecycle.rt.learningRun(), 1)
  const b2Prop = Object.values(envLifecycle.learningState().proposals)[0]
  assert.equal((await envLifecycle.call('learning-answer', { id: b2Prop.id, approve: false })).ok, true)
  const b2PrivateDir = makeProjectDir(t)
  assert.equal((await envLifecycle.call('update-bot', { id: 'b2', private: true, workDir: b2PrivateDir })).ok, true)

  await finishTurn(envLifecycle.ctx, 'm1')
  await envLifecycle.rt.learningRun()
  assert.doesNotMatch(
    promptOf(envLifecycle.requests[3]),
    /public-skill-two/,
    'toggling b2 to private:true must exclude its earlier declines from other Public Bots',
  )
  assert.equal(routeOf(envLifecycle.requests[3]), 'openai/gpt-mini')
})

test('learning reviewSkill and reviewAgents omit Bot instructions on cross-provider auxiliaryModel and restore them on fallback', async (t) => {
  const folder = makeProjectDir(t, '# Project\n- Run tests.\n')
  const seed = makeTeam()
  seed.bots.b2.workDir = folder
  seed.bots.b2.instructions = 'SECRET_PROVIDER_SCOPED_INSTRUCTION_MARKER'
  const env = start({
    seed,
    replies: [
      // reviewAgents on cross-provider openai/gpt-mini succeeds (must omit instructions)
      JSON.stringify({ action: 'none', reason: 'agents ok on cross-provider aux' }),
      // reviewSkill on cross-provider openai/gpt-mini fails -> fallback to b2 deepseek/v4 (must restore instructions!)
      new Error('503 auxiliary temporarily unavailable'),
      JSON.stringify({ action: 'none', reason: 'skill fallback on primary' }),
    ],
    history: { b2: [...DEFAULT_CHAT] },
  })
  t.after(() => env.stop())
  await env.call('state')
  assert.equal((await env.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)

  await finishTurn(env.ctx, 'b2')
  await env.rt.learningRun()
  assert.equal(env.requests.length, 3)

  // 1. reviewAgents cross-provider request omits Bot instructions
  assert.equal(routeOf(env.requests[0]), 'openai/gpt-mini')
  assert.doesNotMatch(promptOf(env.requests[0]), /SECRET_PROVIDER_SCOPED_INSTRUCTION_MARKER/)

  // 2. reviewSkill cross-provider attempt omits Bot instructions and role
  assert.equal(routeOf(env.requests[1]), 'openai/gpt-mini')
  assert.doesNotMatch(promptOf(env.requests[1]), /SECRET_PROVIDER_SCOPED_INSTRUCTION_MARKER/)
  assert.doesNotMatch(promptOf(env.requests[1]), /The Bot: Writer, Writer\./)

  // 3. reviewSkill fallback to Bot's own provider restores full prompt including instructions
  assert.equal(routeOf(env.requests[2]), 'deepseek/v4')
  assert.match(promptOf(env.requests[2]), /SECRET_PROVIDER_SCOPED_INSTRUCTION_MARKER/)
})

test('resolveWindow preserves conservative defaultInputCeiling when declaredMaxTokens exceeds maxOutputTokens and limitWindow is unknown, and reserves outputCap on learned limitWindow for undeclared models', async (t) => {
  const env = start({
    modelInfo: (provider, model) => (
      provider === 'openai' && model === 'gpt-mini'
        ? { context: { contextWindow: 128_000 }, defaultMaxTokens: 32_768 }
        : { context: { contextWindow: 128_000 }, defaultMaxTokens: 64_000 }
    ),
  })
  t.after(() => env.stop())
  await env.call('state')
  assert.equal((await env.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)

  // Record an unparsed combined input+output overflow on default route (no numeric limitWindow, no parsedReserve).
  // floor(10,000 * 0.9) = 9,000 -> defaultInputCeiling = 9,000.
  // Without proof the gateway reserved declaredMaxTokens, usable window stays conservatively bounded at 9,000
  // (neither relaxing to 25,384 nor jumping to 111,616).
  env.rt.contextRuntime.learnWindowCeiling(
    { provider: 'openai', model: 'gpt-mini' },
    {
      message: 'Input tokens plus max_tokens exceeds model context window.',
      lastInputTokens: 10_000,
    },
  )
  assert.equal(await env.rt.usableWindowFor(env.rt.botOf('b2'), { includeAuxiliary: true }), 9_000)

  // Uncataloged model with no declared contextWindow/defaultMaxTokens learns a 32,768 parsed limitWindow:
  // usableWindowFor must still subtract SUMMARY_MAX_TOKENS (16,384) -> 16,384, NOT 32,768!
  const envUndeclared = start({
    modelInfo: (provider, model) => (
      provider === 'openai' && model === 'gpt-mini'
        ? {}
        : { context: { contextWindow: 128_000 }, defaultMaxTokens: 64_000 }
    ),
  })
  t.after(() => envUndeclared.stop())
  await envUndeclared.call('state')
  assert.equal((await envUndeclared.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)
  envUndeclared.rt.contextRuntime.learnWindowCeiling(
    { provider: 'openai', model: 'gpt-mini' },
    { message: 'This model\'s maximum context length is 32768 tokens.' },
  )
  assert.equal(await envUndeclared.rt.usableWindowFor(envUndeclared.rt.botOf('b2'), { includeAuxiliary: true }), 16_384)
})

test('group tidy aborts fallback without leaking expanded entries if group is deleted while auxiliary call is in flight', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-aux-tidy-del-group-'))
  seedMemoryFile(join(home, 'memory', 'groups', 'r_del'), 'MEMORY.md', makeMemoryLines('gx', 18, 450))
  const seed = makeTeam({
    rooms: {
      r_del: {
        id: 'r_del',
        name: 'Ephemeral Group',
        named: true,
        members: ['m1', 'b2'],
        admin: 'm1',
        mode: 'everyone',
        notice: '',
        sessions: { m1: 'g-del-m1', b2: 'g-del-b2' },
        seq: 1,
        log: [{ who: 'User', text: 'Shared group notes.', seq: 1 }],
      },
    },
  })
  let envRef
  const env = start({
    home,
    seed,
    modelInfo: (provider, model) => (
      provider === 'openai' && model === 'gpt-mini'
        ? { context: { contextWindow: 8_000 }, defaultMaxTokens: 1_000 }
        : { context: { contextWindow: 128_000 }, defaultMaxTokens: 4_000 }
    ),
    replies: async () => {
      // Simulate the group being deleted mid-flight before the auxiliary call fails.
      await envRef.call('delete-room', { id: 'r_del' })
      throw new Error('503 auxiliary failed while group was deleted')
    },
  })
  envRef = env
  t.after(() => env.stop())
  await env.call('state')
  assert.equal((await env.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)

  await env.rt.tidyMemoryNow('group:r_del')
  // Only the initial trimmed auxiliary attempt ran; fallback MUST abort when the group was deleted mid-flight!
  assert.equal(env.requests.length, 1)
  assert.equal(routeOf(env.requests[0]), 'openai/gpt-mini')
  assert.match(promptOf(env.requests[0]), /other entries are not included in this pass/)
})

test('Phase 3 reviewSkill excludes private:true pending AGENTS.md proposals from other Public Bots', async (t) => {
  const folder = makeProjectDir(t, '# Shared Project\n- Keep builds green.\n')
  const seed = makeTeam()
  seed.bots.b2.workDir = folder
  seed.bots.b3.workDir = folder
  const env = start({
    seed,
    replies: [
      JSON.stringify({ action: 'none', reason: 'b3 saw neither private-origin proposal nor private taint' }),
    ],
    history: { b3: [...DEFAULT_CHAT] },
    learningSeed: {
      proposals: {
        'p-priv-origin-agents': {
          id: 'p-priv-origin-agents',
          kind: 'agents',
          botId: 'b2',
          private: true,
          folder,
          edits: [{ op: 'add', text: '- PRIVATE_ORIGIN_AGENT_EDIT_DO_NOT_LEAK' }],
          at: 1,
        },
      },
    },
  })
  t.after(() => env.stop())
  await env.call('state')
  assert.equal((await env.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)

  await finishTurn(env.ctx, 'b3')
  await env.rt.learningRun()
  assert.equal(env.requests.length, 1)
  assert.equal(routeOf(env.requests[0]), 'openai/gpt-mini', 'b3 must not be tainted by another Bot\'s private:true agents proposal')
  assert.doesNotMatch(promptOf(env.requests[0]), /PRIVATE_ORIGIN_AGENT_EDIT_DO_NOT_LEAK/)
})

test('memory-tidy shrinks fallback selection back to default keeperBudget when keeper window is undeclared and auxiliary window is larger', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-aux-tidy-shrink-'))
  // 60 entries × ~490 chars ≈ 29.4 KiB: exceeds TIDY_CHARS_DEFAULT (24,000) for undeclared keeper,
  // while fitting inside a 200k-context auxiliaryModel (auxBudget = TIDY_CHARS_MAX = 32,000).
  seedMemoryFile(join(home, 'memory', 'bots', 'b2'), 'MEMORY.md', makeMemoryLines('sk', 60, 450))
  const env = start({
    home,
    modelInfo: (provider, model) => (
      provider === 'openai' && model === 'gpt-mini'
        ? { context: { contextWindow: 200_000 }, defaultMaxTokens: 16_384 }
        : {}
    ),
    replies: [
      new Error('503 large auxiliary unavailable'),
      JSON.stringify({ changes: [] }),
    ],
  })
  t.after(() => env.stop())
  await env.call('state')
  assert.equal((await env.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)

  await env.rt.tidyMemoryNow('bot:b2')
  assert.deepEqual(env.requests.map(routeOf), ['openai/gpt-mini', 'deepseek/v4'])
  // Auxiliary received all 60 entries (auxBudget 32,000), while undeclared keeper fallback shrank to TIDY_CHARS_DEFAULT (24,000)!
  assert.doesNotMatch(promptOf(env.requests[0]), /other entries are not included in this pass/)
  assert.match(promptOf(env.requests[1]), /other entries are not included in this pass/, 'fallback to undeclared-window keeper must shrink back to TIDY_CHARS_DEFAULT')

  // When 24k reselection drops below minEntries (e.g. 4 large entries totaling ~26 KiB with minEntries=4),
  // fallback to an undeclared keeper must abort cleanly instead of exceeding 24k OR running below minEntries!
  const smallCountHome = mkdtempSync(join(tmpdir(), 'ds-bot-aux-tidy-shrink-min-'))
  const largeLines = [
    '# Memory',
    '',
    `- [id:lg1 updated:2026-10-01] lg fact 1 ${'x'.repeat(8_500)}`,
    `- [id:lg2 updated:2026-10-01] lg fact 2 ${'x'.repeat(8_500)}`,
    `- [id:lg3 updated:2026-10-01] lg fact 3 ${'x'.repeat(8_500)}`,
    '- [id:lg4 updated:2026-10-01] lg fact 4 short tail',
    '',
  ]
  seedMemoryFile(join(smallCountHome, 'memory', 'bots', 'b2'), 'MEMORY.md', largeLines)
  const envMin = start({
    home: smallCountHome,
    config: { memoryTidyEntriesMin: 4 },
    modelInfo: (provider, model) => (
      provider === 'openai' && model === 'gpt-mini'
        ? { context: { contextWindow: 200_000 }, defaultMaxTokens: 16_384 }
        : {}
    ),
    replies: [
      new Error('503 large auxiliary unavailable'),
    ],
  })
  t.after(() => envMin.stop())
  await envMin.call('state')
  assert.equal((await envMin.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)

  await envMin.rt.tidyMemoryNow('bot:b2')
  assert.deepEqual(envMin.requests.map(routeOf), ['openai/gpt-mini'], 'fallback must abort cleanly when 24k reselection drops below minEntries')
  assert.doesNotMatch(promptOf(envMin.requests[0]), /other entries are not included in this pass/)
})

test('resolveShotRoute keeps authorizedProvider consistent when bot.model is unset and desiredModel differs from defaultModel', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-aux-auth-provider-'))
  seedMemoryFile(join(home, 'memory', 'bots', 'b3'), 'MEMORY.md', makeMemoryLines('ap', 5))
  const seed = makeTeam()
  seed.bots.b3.instructions = 'ONLY_FOR_OPENAI_PROVIDER_SECRET_PROMPT'
  const env = start({
    home,
    seed,
    replies: [
      // 1. Cross-provider auxiliary (deepseek/flash) for b3 (desiredModel=openai/gpt-mini, defaultModel=deepseek/v4)
      //    MUST treat deepseek/flash as cross-provider and strip b3's instructions!
      JSON.stringify({ changes: [] }),
      // 2. Same-provider auxiliary (openai/gpt-mini) on profileChanged (forbidCrossProvider: true)
      //    MUST treat openai/gpt-mini as same-provider and include b3's instructions!
      JSON.stringify({ changes: [] }),
    ],
  })
  t.after(() => env.stop())
  // Simulate desiredModel returning openai/gpt-4o (provider 'openai') while defaultModel is deepseek/v4 (provider 'deepseek'),
  // with b3.model and b3.appliedModel unset.
  const origDesired = env.rt.desiredModel
  env.rt.desiredModel = async bot => (bot?.id === 'b3' ? 'openai/gpt-4o' : origDesired(bot))
  await env.call('state')

  assert.equal((await env.call('set-prefs', { auxiliaryModel: 'deepseek/flash' })).ok, true)
  await env.rt.tidyMemoryNow('bot:b3')
  assert.equal(routeOf(env.requests[0]), 'deepseek/flash')
  assert.doesNotMatch(promptOf(env.requests[0]), /ONLY_FOR_OPENAI_PROVIDER_SECRET_PROMPT/, 'must strip instructions when auxiliary matches defaultModel but differs from desiredModel')

  assert.equal((await env.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)
  assert.equal((await env.call('update-bot', { id: 'b3', instructions: 'ONLY_FOR_OPENAI_PROVIDER_SECRET_PROMPT_V2' })).ok, true)
  await env.rt.tidyMemoryNow('bot:b3')
  assert.equal(routeOf(env.requests[1]), 'openai/gpt-mini', 'same-provider auxiliary matching desiredModel must pass forbidCrossProvider')
  assert.match(promptOf(env.requests[1]), /ONLY_FOR_OPENAI_PROVIDER_SECRET_PROMPT_V2/)
})

test('resolveWindow keeps tighter gateway defaultInputCeiling even when limitWindow is set, while unlocking room when declaredMaxTokens explains the ceiling', async (t) => {
  // Case A: limitWindow=100,000 with parsedReserve=80,000 (> declaredMaxTokens=65,536) -> defaultInputCeiling=20,000 must NOT be dropped!
  const envParsedOver = start({
    modelInfo: (provider, model) => (
      provider === 'openai' && model === 'gpt-mini'
        ? { context: { contextWindow: 128_000 }, defaultMaxTokens: 65_536 }
        : { context: { contextWindow: 128_000 }, defaultMaxTokens: 64_000 }
    ),
  })
  t.after(() => envParsedOver.stop())
  await envParsedOver.call('state')
  assert.equal((await envParsedOver.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)
  envParsedOver.rt.contextRuntime.learnWindowCeiling(
    { provider: 'openai', model: 'gpt-mini' },
    { message: 'This model\'s maximum context length is 100000 tokens. However, you requested 105000 tokens (25000 in the messages, 80000 in the completion).' },
  )
  assert.equal(await envParsedOver.rt.usableWindowFor(envParsedOver.rt.botOf('b2'), { includeAuxiliary: true }), 20_000)

  // Case B: limitWindow=100,000 with unparsed combined overflow at lastInputTokens=30,000 -> defaultInputCeiling=27,000 (< floor((100k-65536)*0.9)=31,017) must NOT be dropped!
  const envInferredTighter = start({
    modelInfo: (provider, model) => (
      provider === 'openai' && model === 'gpt-mini'
        ? { context: { contextWindow: 128_000 }, defaultMaxTokens: 65_536 }
        : { context: { contextWindow: 128_000 }, defaultMaxTokens: 64_000 }
    ),
  })
  t.after(() => envInferredTighter.stop())
  await envInferredTighter.call('state')
  assert.equal((await envInferredTighter.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)
  envInferredTighter.rt.contextRuntime.learnWindowCeiling(
    { provider: 'openai', model: 'gpt-mini' },
    {
      message: 'This model\'s maximum context length is 100000 tokens. Input tokens plus max_tokens exceeds model context window.',
      lastInputTokens: 30_000,
    },
  )
  assert.equal(await envInferredTighter.rt.usableWindowFor(envInferredTighter.rt.botOf('b2'), { includeAuxiliary: true }), 27_000)

  // Case C: limitWindow=64,000 with parsedReserve=48,000 === declaredMaxTokens=48,000 -> explainedByDeclaredReserve=true -> unlocks 64,000 - 16,384 = 47,616!
  const envExplained = start({
    modelInfo: (provider, model) => (
      provider === 'openai' && model === 'gpt-mini'
        ? { context: { contextWindow: 128_000 }, defaultMaxTokens: 48_000 }
        : { context: { contextWindow: 128_000 }, defaultMaxTokens: 64_000 }
    ),
  })
  t.after(() => envExplained.stop())
  await envExplained.call('state')
  assert.equal((await envExplained.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)
  envExplained.rt.contextRuntime.learnWindowCeiling(
    { provider: 'openai', model: 'gpt-mini' },
    { message: 'This model\'s maximum context length is 64000 tokens. However, you requested 70000 tokens (22000 in the messages, 48000 in the completion).' },
  )
  assert.equal(await envExplained.rt.usableWindowFor(envExplained.rt.botOf('b2'), { includeAuxiliary: true }), 47_616)

  // Case D: limitWindow=64,000 <= declaredMaxTokens=65,536 with defaultInputCeiling=16,000 ->
  // limitWindow - declaredMaxTokens is negative so explainedByDeclaredReserve MUST be false and keep 16,000!
  const envNegativeDiff = start({
    modelInfo: (provider, model) => (
      provider === 'openai' && model === 'gpt-mini'
        ? { context: { contextWindow: 128_000 }, defaultMaxTokens: 65_536 }
        : { context: { contextWindow: 128_000 }, defaultMaxTokens: 64_000 }
    ),
  })
  t.after(() => envNegativeDiff.stop())
  await envNegativeDiff.call('state')
  assert.equal((await envNegativeDiff.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)
  envNegativeDiff.rt.contextRuntime.learnWindowCeiling(
    { provider: 'openai', model: 'gpt-mini' },
    { message: 'This model\'s maximum context length is 64000 tokens. However, you requested 65000 tokens (17000 in the messages, 48000 in the completion).' },
  )
  assert.equal(await envNegativeDiff.rt.usableWindowFor(envNegativeDiff.rt.botOf('b2'), { includeAuxiliary: true }), 16_000)
})

test('unconfigured Private Bot allows same-provider auxiliary matching runtime default while failing closed cross-provider, and fitsAuxiliaryWindow measures crossProviderText', async (t) => {
  // 1. Unconfigured Private Bot (no bot.model / appliedModel, runtime default = deepseek/v4)
  //    refuses cross-provider openai/gpt-mini and allows same-provider deepseek/flash!
  const privHome = mkdtempSync(join(tmpdir(), 'ds-bot-aux-unconf-priv-'))
  seedMemoryFile(join(privHome, 'memory', 'bots', PRIV_INHERITED_ID), 'MEMORY.md', makeMemoryLines('up', 5))
  const envPriv = start({
    home: privHome,
    replies: [
      JSON.stringify({ changes: [] }),
      JSON.stringify({ changes: [] }),
    ],
  })
  t.after(() => envPriv.stop())
  await envPriv.call('state')

  assert.equal((await envPriv.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)
  await envPriv.rt.tidyMemoryNow(`bot:${PRIV_INHERITED_ID}`)
  assert.equal(routeOf(envPriv.requests[0]), 'deepseek/v4', 'unconfigured Private Bot must refuse cross-provider auxiliary')

  assert.equal((await envPriv.call('set-prefs', { auxiliaryModel: 'deepseek/flash' })).ok, true)
  rmSync(join(privHome, 'memory', 'bots', PRIV_INHERITED_ID, 'tidied.json'))
  await envPriv.rt.tidyMemoryNow(`bot:${PRIV_INHERITED_ID}`)
  assert.equal(routeOf(envPriv.requests[1]), 'deepseek/flash', 'unconfigured Private Bot should use same-provider auxiliary matching runtime default')

  // 2. fitsAuxiliaryWindow measures stripped crossProviderText on cross-provider learning reviews!
  const seed = makeTeam()
  // Long CJK instructions (~1,800 tokens) push full prompt over 85% of 2,616 (2,223 tokens),
  // while crossProviderText omitting instructions stays well below 2,223 tokens!
  seed.bots.b2.instructions = `规则：${'规'.repeat(1900)}`
  const envFit = start({
    seed,
    replies: [JSON.stringify({ action: 'none', reason: 'fits after stripping instructions' })],
    history: { b2: [...DEFAULT_CHAT] },
    modelInfo: (provider, model) => (
      provider === 'openai' && model === 'gpt-mini'
        ? { context: { contextWindow: 19_000 }, defaultMaxTokens: 16_384 }
        : { context: { contextWindow: 128_000 }, defaultMaxTokens: 64_000 }
    ),
  })
  t.after(() => envFit.stop())
  await envFit.call('state')
  assert.equal((await envFit.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)
  await finishTurn(envFit.ctx, 'b2')
  await envFit.rt.learningRun()
  assert.equal(routeOf(envFit.requests[0]), 'openai/gpt-mini', 'fitsAuxiliaryWindow must measure crossProviderText on cross-provider auxiliary')
  assert.doesNotMatch(promptOf(envFit.requests[0]), /规则：规/)
})

test('learning fails closed on prompt-level cross-provider routing for legacy unproven botId records without tainting public proposals', async (t) => {
  const folder = makeProjectDir(t, '# Shared Project\n- Keep builds green.\n')
  const seed = makeTeam()
  seed.bots.b2.workDir = folder
  const env = start({
    seed,
    replies: [
      JSON.stringify({
        action: 'create',
        name: 'public-after-legacy-queue',
        description: 'Public Bot skill unaffected by legacy unproven queue record.',
        content: '1. Keep formatting tidy.',
        why: 'User asked.',
      }),
    ],
    history: { b2: [...DEFAULT_CHAT] },
    learningSeed: {
      pending: { b2: ['b2'] },
      proposals: {
        // Open proposal on b3 keeps agentsPending queued (Phase 2 skips folder while b3 holds an open card,
        // and Phase 3 on b2 reads queuedAgentsItems containing the legacy deleted-Bot record!).
        'p-open-agents': {
          id: 'p-open-agents',
          kind: 'agents',
          botId: 'b3',
          folder,
          edits: [{ op: 'add', text: '- Keep CI clean.' }],
          at: 1,
        },
      },
      agentsPending: {
        [folder]: {
          folder,
          records: [
            {
              text: 'User: LEGACY_UNPROVEN_BOT_RECORD: always check logs.',
              owner: true,
              botId: 'deleted-legacy-bot-not-in-archives',
              time: 1,
              order: 1,
            },
          ],
        },
      },
    },
  })
  t.after(() => env.stop())
  await env.call('state')
  assert.equal((await env.call('set-prefs', { auxiliaryModel: 'openai/gpt-mini' })).ok, true)

  await env.rt.learningRun()
  assert.equal(env.requests.length, 1)
  assert.equal(routeOf(env.requests[0]), 'deepseek/v4', 'legacy unproven botId in queuedAgentsItems must fail closed against cross-provider auxiliaryModel')
  const skillProp = Object.values(env.learningState().proposals).find(p => p.kind === 'skill')
  assert.ok(skillProp)
  assert.equal(skillProp.private, undefined, 'unproven prompt-level record must NOT stamp private:true onto Public Bot proposal')
})

test('isValidTidyReply rejects nonexistent about topics and topic-to-topic moves while allowing move-then-about', () => {
  const entries = [
    { file: { file: 'MEMORY.md', topic: undefined } },
    { file: { file: 'deploy.md', topic: 'deploy' } },
  ]
  const topics = ['deploy']

  // Rejects `about` on nonexistent topic
  assert.equal(isValidTidyReply(JSON.stringify({ changes: [{ op: 'about', topic: 'ghost', text: 'A note' }] }), entries, topics), false)
  // Accepts `about` on existing topic
  assert.equal(isValidTidyReply(JSON.stringify({ changes: [{ op: 'about', topic: 'deploy', text: 'Deploy notes' }] }), entries, topics), true)
  // Rejects `move` on an entry already residing in a topic file
  assert.equal(isValidTidyReply(JSON.stringify({ changes: [{ op: 'move', entry: 2, topic: 'ops' }] }), entries, topics), false)
  // Accepts `move` from MEMORY.md followed by `about` for that newly created topic
  assert.equal(
    isValidTidyReply(JSON.stringify({
      changes: [
        { op: 'move', entry: 1, topic: 'ops' },
        { op: 'about', topic: 'ops', text: 'Operations notes' },
      ],
    }), entries, topics),
    true,
  )
})
