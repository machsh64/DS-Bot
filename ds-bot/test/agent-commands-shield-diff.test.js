import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import { bindScopeParent, createScope } from '@deepseek-ai/dsh-scope'
import { install } from '../src/host/agent-commands.js'

async function flushMicrotasks(rounds = 4) {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve()
}

async function createRealDshWorld(t, { config = {}, beforeInstall } = {}) {
  const ctx = new Context()
  await ctx.plugin(CommandRuntime)
  const warnings = []
  const loggerErrors = []
  const origWarn = ctx.logger.warn.bind(ctx.logger)
  const origError = ctx.logger.error.bind(ctx.logger)
  ctx.logger.warn = (...args) => { loggerErrors.push(args.map(String).join(' ')); return origWarn(...args) }
  ctx.logger.error = (...args) => { loggerErrors.push(args.map(String).join(' ')); return origError(...args) }
  t.after(async () => { await ctx.fiber.dispose() })

  let commandsService
  let globalCtx
  await ctx.plugin({
    name: 'test-global-commands-host',
    inject: ['commands'],
    apply(inner) {
      globalCtx = inner
      commandsService = inner.commands
    },
  })

  let changeEvents = 0
  ctx.on('commands/change', () => { changeEvents += 1 })

  const chatOwners = new Map()
  const rooms = new Map()
  const rt = {
    ctx,
    config,
    state: { bots: {}, rooms: {} },
    chatOwners,
    roomOf: id => rooms.get(id),
    chatOf: () => undefined,
    sessionOfRoom: () => undefined,
    warn: (...args) => warnings.push(args.map(String).join(' ')),
  }
  beforeInstall?.(ctx, commandsService, globalCtx)
  install(rt)

  const scopes = []
  const makeAgent = (sessionId, { parent, bindParent = false, covered = 'bot' } = {}) => {
    const events = []
    const agent = {
      session: { id: sessionId, append: (type, data) => events.push({ type, data }) },
      ctx: undefined,
    }
    let parentBinding
    const scope = bindParent
      ? createScope(ctx, agent)
      : createScope(ctx, agent, parent === undefined ? undefined : { parent })
    if (bindParent && parent !== undefined) {
      parentBinding = bindScopeParent(agent, parent)
    }
    scopes.push(scope)
    t.after(async () => { await scope.dispose() })
    agent.ctx = scope.ctx
    if (covered === 'bot') chatOwners.set(sessionId, `bot-${sessionId}`)
    else if (covered === 'group') rooms.set(sessionId, { id: sessionId })
    return { agent, scope, parentBinding, events }
  }

  return {
    ctx,
    rt,
    globalCtx,
    commands: commandsService,
    chatOwners,
    rooms,
    warnings,
    loggerErrors,
    makeAgent,
    resetEvents: () => { changeEvents = 0 },
    events: () => changeEvents,
  }
}

test('incremental diff eliminates 1 + S*(2C+1) amplification for 10x10 and 20x10 sessions on real DSH CommandRuntime and minimal repro', async (t) => {
  for (const [sessionCount, commandCount] of [[10, 10], [20, 10]]) {
    const w = await createRealDshWorld(t)
    const globalRuns = new Map()
    for (let i = 0; i < commandCount; i += 1) {
      const name = `c${i}`
      w.globalCtx.commands.register({
        name,
        description: `Global ${name}`,
        handler: () => {
          globalRuns.set(name, (globalRuns.get(name) ?? 0) + 1)
          return { kind: 'success', text: `ran ${name}` }
        },
      })
    }

    const mounted = []
    for (let i = 0; i < sessionCount; i += 1) {
      const entry = w.makeAgent(`bot-${sessionCount}-${i}`, { covered: 'bot' })
      mounted.push(entry)
      await w.ctx.serial('agent/created', { agent: entry.agent })
    }
    const uncovered = w.makeAgent(`plain-${sessionCount}`, { covered: false })
    await w.ctx.serial('agent/created', { agent: uncovered.agent })

    // 1. Registering 1 new global command emits 1 external + S shadow registrations (not 1 + S*(2C+1)).
    w.resetEvents()
    const liftExtra = w.globalCtx.commands.register({
      name: 'extra',
      description: 'Global extra',
      handler: () => ({ kind: 'success', text: 'ran extra' }),
    })
    await flushMicrotasks()
    assert.equal(
      w.events(),
      1 + sessionCount,
      `${sessionCount}x${commandCount} add must emit 1 + S events, not 1 + S*(2C+1)`,
    )
    const signal = new AbortController().signal
    const blockedExtra = await w.commands.execute(mounted[0].agent, '/extra arg', [], signal)
    assert.equal(blockedExtra.result.kind, 'error')
    assert.match(blockedExtra.result.text, /DSH \/extra command does not run/)

    // 2. Unrelated commands/change on an uncovered session triggers 0 shadow events.
    w.resetEvents()
    const liftUncovered = uncovered.agent.ctx.get('commands').register({
      name: 'plain-only',
      description: 'Uncovered agent command',
      handler: () => ({ kind: 'success', text: 'plain only' }),
    })
    await flushMicrotasks()
    assert.equal(w.events(), 1, 'unrelated agent-scoped command must emit 0 shadow events')
    liftUncovered()
    await flushMicrotasks()

    // 3. Unregistering 1 global command lifts ONLY its shadow across S sessions (1 + S events, no zombie).
    w.resetEvents()
    liftExtra()
    await flushMicrotasks()
    assert.equal(
      w.events(),
      1 + sessionCount,
      `${sessionCount}x${commandCount} remove must emit 1 + S events`,
    )
    assert.equal(w.commands.find(mounted[0].agent, 'extra'), undefined, 'removed command must not leave a zombie shadow')
    assert.equal(w.commands.find(mounted[sessionCount - 1].agent, 'extra'), undefined)
    // Existing commands remain shadowed.
    const stillBlocked = await w.commands.execute(mounted[0].agent, '/c0', [], signal)
    assert.equal(stillBlocked.result.kind, 'error')
    assert.equal(globalRuns.size, 0)
    assert.deepEqual(w.warnings, [])
    assert.deepEqual(w.loggerErrors, [])
  }

  // Also verify Issue #4597's exact minimal non-dsh-scope stand-in drops from 211/421 to 11/21.
  const runMinimalRepro = async (sessions, commands) => {
    let events = 0
    const listeners = {}
    const on = (name, fn) => { (listeners[name] ??= []).push(fn) }
    const notify = () => { events += 1; for (const fn of listeners['commands/change'] ?? []) fn() }
    const globals = new Map()
    const service = layer => ({
      list: agent => [...new Map([...globals, ...agent.layer]).values()],
      register(def) {
        if (layer.has(def.name)) throw new Error(`command "${def.name}" is already registered in this scope`)
        layer.set(def.name, def)
        notify()
        return () => { if (layer.delete(def.name)) notify() }
      },
    })
    const host = service(globals)
    for (let i = 0; i < commands; i += 1) host.register({ name: `c${i}`, handler() {} })
    const agents = Array.from({ length: sessions }, (_, i) => {
      const agent = { session: { id: `s${i}` }, layer: new Map() }
      agent.ctx = { plugin(p) { p.apply({ get: () => service(agent.layer) }); return { dispose() {} } } }
      return agent
    })
    install({
      config: {},
      state: {},
      chatOf: () => undefined,
      chatOwners: new Set(agents.map(a => a.session.id)),
      ctx: { on, effect() {}, get: () => ({ list: () => [] }) },
    })
    for (const agent of agents) for (const fn of listeners['agent/created'] ?? []) await fn({ agent })
    events = 0
    host.register({ name: 'extra', handler() {} })
    await flushMicrotasks()
    return { events, agents }
  }
  const r10 = await runMinimalRepro(10, 10)
  const r20 = await runMinimalRepro(20, 10)
  assert.equal(r10.events, 11, '10x10 minimal repro must drop from 211 to 11')
  assert.equal(r20.events, 21, '20x10 minimal repro must drop from 421 to 21')
  assert.match(r20.agents[0].layer.get('extra').description, /Not available/)
})

test('three-layer global + preset parent + agent scope preserves /goal /plan /compact shadows and lifts them on preset unload or rebind', async (t) => {
  const w = await createRealDshWorld(t)
  let presetRuns = 0
  let globalRuns = 0
  let agentScopedRuns = 0

  // Layer 1: global commands
  w.globalCtx.commands.register({
    name: 'help',
    description: 'Global help',
    handler: () => { globalRuns += 1; return { kind: 'success', text: 'global help' } },
  })

  // Layer 2: preset parent scopes (like dsh-web-app presets/standard.patch.yml)
  const presetKeyA = { id: 'preset-standard' }
  const presetScopeA = createScope(w.ctx, presetKeyA)
  t.after(async () => { await presetScopeA.dispose() })
  let presetCmdsA
  await presetScopeA.ctx.plugin({
    name: 'preset-standard-commands',
    inject: ['commands'],
    apply(inner) { presetCmdsA = inner.commands },
  })
  const liftPresetGoal = presetCmdsA.register({
    name: 'goal',
    description: 'Preset goal',
    definitionId: 'dsh:goal',
    input: { hint: 'goal description' },
    handler: () => { presetRuns += 1; return { kind: 'success', text: 'preset goal ran' } },
  })
  presetCmdsA.register({
    name: 'plan',
    description: 'Preset plan',
    definitionId: 'dsh:plan',
    handler: () => { presetRuns += 1; return { kind: 'success', text: 'preset plan ran' } },
  })
  presetCmdsA.register({
    name: 'compact',
    description: 'Preset compact',
    definitionId: 'dsh:compact',
    handler: () => { presetRuns += 1; return { kind: 'success', text: 'preset compact ran' } },
  })

  const presetKeyB = { id: 'preset-alt' }
  const presetScopeB = createScope(w.ctx, presetKeyB)
  t.after(async () => { await presetScopeB.dispose() })
  let presetCmdsB
  await presetScopeB.ctx.plugin({
    name: 'preset-alt-commands',
    inject: ['commands'],
    apply(inner) { presetCmdsB = inner.commands },
  })
  presetCmdsB.register({
    name: 'plan',
    description: 'Alt preset plan',
    definitionId: 'dsh:plan',
    handler: () => { presetRuns += 1; return { kind: 'success', text: 'alt plan ran' } },
  })
  presetCmdsB.register({
    name: 'review',
    description: 'Alt preset review',
    handler: () => { presetRuns += 1; return { kind: 'success', text: 'alt review ran' } },
  })

  // Layer 3: agents inheriting from presetScopeA
  const bot = w.makeAgent('bot-preset', { parent: presetKeyA, bindParent: true, covered: 'bot' })
  const group = w.makeAgent('room-preset', { parent: presetKeyA, covered: 'group' })
  const plain = w.makeAgent('plain-preset', { parent: presetKeyA, covered: false })

  // Register an agent-scoped command on `bot` to verify #3298 stays intact alongside presets.
  await bot.agent.ctx.plugin({
    name: 'bot-computer-use',
    inject: ['commands'],
    apply(inner) {
      inner.commands.register({
        name: 'computer-use',
        description: 'Agent computer-use',
        handler: () => { agentScopedRuns += 1; return { kind: 'success', text: 'cu ok' } },
      })
    },
  })

  await w.ctx.serial('agent/created', { agent: bot.agent })
  await w.ctx.serial('agent/created', { agent: group.agent })
  await w.ctx.serial('agent/created', { agent: plain.agent })

  const signal = new AbortController().signal
  // Initial: global + preset commands are all shielded on bot and group; agent-scoped keeps its handler.
  for (const cmd of ['/help', '/goal', '/plan', '/compact']) {
    assert.equal((await w.commands.execute(bot.agent, cmd, [], signal)).result.kind, 'error', `bot must block ${cmd}`)
    assert.equal((await w.commands.execute(group.agent, cmd, [], signal)).result.kind, 'error', `group must block ${cmd}`)
  }
  assert.match((await w.commands.execute(group.agent, '/goal ship it', [], signal)).result.text, /group Goal/)
  assert.equal((await w.commands.execute(bot.agent, '/computer-use', [], signal)).result.text, 'cu ok')
  assert.equal(agentScopedRuns, 1)
  assert.equal((await w.commands.execute(plain.agent, '/goal ship it', [], signal)).result.text, 'preset goal ran')
  assert.equal(presetRuns, 1)

  // Adding & removing an unrelated global command must NOT drop preset shadows (/goal, /plan, /compact).
  w.resetEvents()
  const liftExtra = w.globalCtx.commands.register({
    name: 'extra',
    description: 'Global extra',
    handler: () => ({ kind: 'success', text: 'extra' }),
  })
  await flushMicrotasks()
  assert.equal(w.events(), 1 + 2, 'only the 2 covered sessions register /extra; preset shadows stay untouched')
  for (const cmd of ['/goal', '/plan', '/compact']) {
    assert.equal((await w.commands.execute(bot.agent, cmd, [], signal)).result.kind, 'error', `${cmd} must stay shadowed`)
    assert.equal((await w.commands.execute(group.agent, cmd, [], signal)).result.kind, 'error', `${cmd} must stay shadowed on group`)
  }
  w.resetEvents()
  liftExtra()
  await flushMicrotasks()
  assert.equal(w.events(), 1 + 2)

  // Unregistering /goal from the preset scope must cleanly lift /goal shadow without touching /plan or /compact.
  w.resetEvents()
  liftPresetGoal()
  await flushMicrotasks()
  assert.equal(w.events(), 1 + 2, 'removing preset /goal lifts only /goal across the 2 covered sessions')
  assert.equal(w.commands.find(bot.agent, 'goal'), undefined, 'uninstalled preset /goal must not leave a zombie shadow')
  assert.equal(w.commands.find(group.agent, 'goal'), undefined)
  assert.equal((await w.commands.execute(bot.agent, '/plan', [], signal)).result.kind, 'error')
  assert.equal((await w.commands.execute(bot.agent, '/compact', [], signal)).result.kind, 'error')

  // Rebinding bot's parent scope from presetA to presetB lifts /compact and shadows /review while keeping /plan untouched.
  w.resetEvents()
  bot.parentBinding.rebind(presetKeyB)
  w.ctx.emit('commands/change')
  await flushMicrotasks()
  // Only /compact lifted (1) + /review registered (1) on `bot`; `group` had 0 changes -> 2 shadow events + 1 emitted = 3.
  assert.equal(w.events(), 3)
  assert.equal(w.commands.find(bot.agent, 'compact'), undefined)
  assert.equal((await w.commands.execute(bot.agent, '/review', [], signal)).result.kind, 'error')
  assert.equal((await w.commands.execute(bot.agent, '/plan', [], signal)).result.kind, 'error')
  assert.equal(globalRuns, 0)
  assert.equal(presetRuns, 1)
  assert.deepEqual(w.warnings, [])
  assert.deepEqual(w.loggerErrors, [])
})

test('preset rebind resyncs the shield from the host tools/change signal alone (both presets stay alive)', async (t) => {
  const w = await createRealDshWorld(t)
  let presetRuns = 0
  let globalRuns = 0
  w.globalCtx.commands.register({
    name: 'help',
    description: 'Global help',
    handler: () => { globalRuns += 1; return { kind: 'success', text: 'global help' } },
  })

  const presetKeyA = { id: 'rebind-preset-a' }
  const presetScopeA = createScope(w.ctx, presetKeyA)
  t.after(async () => { await presetScopeA.dispose() })
  let presetCmdsA
  await presetScopeA.ctx.plugin({
    name: 'rebind-preset-a-commands',
    inject: ['commands'],
    apply(inner) { presetCmdsA = inner.commands },
  })
  presetCmdsA.register({
    name: 'plan',
    description: 'Preset A plan',
    definitionId: 'dsh:plan',
    handler: () => { presetRuns += 1; return { kind: 'success', text: 'preset A plan ran' } },
  })
  presetCmdsA.register({
    name: 'compact',
    description: 'Preset A compact',
    definitionId: 'dsh:compact',
    handler: () => { presetRuns += 1; return { kind: 'success', text: 'preset A compact ran' } },
  })

  const presetKeyB = { id: 'rebind-preset-b' }
  const presetScopeB = createScope(w.ctx, presetKeyB)
  t.after(async () => { await presetScopeB.dispose() })
  let presetCmdsB
  await presetScopeB.ctx.plugin({
    name: 'rebind-preset-b-commands',
    inject: ['commands'],
    apply(inner) { presetCmdsB = inner.commands },
  })
  presetCmdsB.register({
    name: 'plan',
    description: 'Preset B plan',
    definitionId: 'dsh:plan',
    handler: () => { presetRuns += 1; return { kind: 'success', text: 'preset B plan ran' } },
  })
  presetCmdsB.register({
    name: 'review',
    description: 'Preset B review',
    definitionId: 'dsh:review',
    handler: () => { presetRuns += 1; return { kind: 'success', text: 'preset B review ran' } },
  })

  const bot = w.makeAgent('rebind-bot', { parent: presetKeyA, bindParent: true, covered: 'bot' })
  const stayed = w.makeAgent('rebind-stayed', { parent: presetKeyA, covered: 'bot' })
  await w.ctx.serial('agent/created', { agent: bot.agent })
  await w.ctx.serial('agent/created', { agent: stayed.agent })

  const signal = new AbortController().signal
  assert.equal((await w.commands.execute(bot.agent, '/compact', [], signal)).result.kind, 'error')
  assert.equal(w.commands.find(bot.agent, 'review'), undefined)

  w.resetEvents()
  // Upstream recompose() emits tools/change only — never commands/change.
  bot.parentBinding.rebind(presetKeyB)
  w.ctx.emit('tools/change')
  await flushMicrotasks()

  assert.equal(
    w.events(),
    2,
    'only the A-only /compact lift and the B-only /review shadow are events: unchanged commands and the sibling session emit zero',
  )
  assert.equal(w.commands.find(bot.agent, 'compact'), undefined, 'A-only shadow must be lifted after the rebind')
  assert.equal((await w.commands.execute(bot.agent, '/review', [], signal)).result.kind, 'error', 'B-only command must be shadowed')
  assert.equal((await w.commands.execute(bot.agent, '/plan', [], signal)).result.kind, 'error')
  assert.equal((await w.commands.execute(bot.agent, '/help', [], signal)).result.kind, 'error')
  assert.ok(w.commands.find(stayed.agent, 'compact'), 'the sibling still on preset A keeps /compact shadowed')
  assert.equal(w.commands.find(stayed.agent, 'review'), undefined)
  assert.equal(presetRuns, 0)
  assert.equal(globalRuns, 0)
  assert.deepEqual(w.warnings, [])
  assert.deepEqual(w.loggerErrors, [])
})

test('!exact fallback: a Bot→group flip re-shadows from the lifted view and drops a command removed in the same tick', async () => {
  const listeners = new Map()
  const on = (name, fn) => {
    const set = listeners.get(name) ?? new Set()
    set.add(fn)
    listeners.set(name, set)
    return () => set.delete(fn)
  }
  const emit = (name) => { for (const fn of listeners.get(name) ?? []) fn() }
  let events = 0
  const notify = () => { events += 1; emit('commands/change') }
  const globals = new Map()
  const cmd = (name, description) => ({ name, description, handler: () => ({ kind: 'success', text: `${name} ran` }) })
  globals.set('plan', cmd('plan', 'global plan'))
  globals.set('compact', cmd('compact', 'global compact'))

  const chatOwners = new Set(['a'])
  const rooms = new Map()
  const rt = {
    config: {},
    state: { rooms: {}, bots: {} },
    chatOwners,
    roomOf: id => rooms.get(id),
    chatOf: () => undefined,
    ctx: { on, effect() {}, get: () => ({ list: () => [] }) },
  }

  const agent = { session: { id: 'a' }, layer: new Map() }
  const commands = {
    list: who => [...new Map([...globals, ...who.layer]).values()],
    register(def) {
      if (agent.layer.has(def.name)) throw new Error(`command "${def.name}" is already registered in this scope`)
      agent.layer.set(def.name, def)
      notify()
      return () => { if (agent.layer.delete(def.name)) notify() }
    },
  }
  agent.ctx = {
    // No dsh-scope on this stand-in: listUnderlying() tries commands.list(PROBE_AGENT),
    // which this merged-view double cannot answer, and takes the !exact fallback.
    plugin(p) {
      p.apply({ get: name => (name === 'commands' ? commands : undefined) })
      return { dispose() {} }
    },
  }

  install(rt)
  for (const fn of listeners.get('agent/created') ?? []) await fn({ agent })
  assert.match(agent.layer.get('compact').description, /Bot chat/, 'the Bot chat shadow is installed via the !exact path')
  assert.ok(agent.layer.has('plan'))

  // Bot chat becomes a group chat, and the global `plan` command is removed in the
  // same tick: after the shields refresh, only `compact` (with the group copy) stays.
  chatOwners.delete('a')
  rooms.set('a', { id: 'a' })
  globals.delete('plan')
  events = 0
  emit('commands/change')
  await flushMicrotasks()

  assert.equal(agent.layer.has('plan'), false, 'a shadow for a command removed during the flip must not stay as a zombie')
  assert.ok(agent.layer.get('compact'), 'the still-present /compact keeps its shadow')
  assert.match(agent.layer.get('compact').description, /group chat/, 'the refreshed shadow uses the group-chat copy')
  assert.equal(events, 3, 'lift /plan + lift /compact + register its refreshed group shadow = 3 events exactly')
})

test('definitionId and input changes replace only the modified command while unchanged commands emit zero events', async (t) => {
  const w = await createRealDshWorld(t)
  const lifts = new Map()
  for (let i = 0; i < 5; i += 1) {
    const name = `cmd${i}`
    lifts.set(name, w.globalCtx.commands.register({
      name,
      description: `Global ${name}`,
      definitionId: `dsh:${name}:v1`,
      input: { hint: `hint-${i}` },
      handler: () => ({ kind: 'success', text: name }),
    }))
  }
  const sessions = []
  for (let i = 0; i < 5; i += 1) {
    const entry = w.makeAgent(`meta-${i}`, { covered: 'bot' })
    sessions.push(entry)
    await w.ctx.serial('agent/created', { agent: entry.agent })
  }

  // Replace cmd2 with updated definitionId + input (attachments: true) in one turn.
  w.resetEvents()
  lifts.get('cmd2')()
  w.globalCtx.commands.register({
    name: 'cmd2',
    description: 'Global cmd2 v2',
    definitionId: 'dsh:cmd2:v2',
    input: { hint: 'new hint', attachments: true },
    handler: () => ({ kind: 'success', text: 'cmd2-v2' }),
  })
  await flushMicrotasks()
  // 2 external (lift + register) + 5 sessions * (1 lift + 1 register) = 12 (vs 2 + 5 * 10 = 52 full resync)
  assert.equal(w.events(), 2 + 5 * 2, 'only the modified command should be lifted and re-registered')
  const updatedDesc = w.commands.list(sessions[0].agent).find(d => d.name === 'cmd2')
  assert.equal(updatedDesc.definitionId, 'dsh:cmd2:v2')
  assert.deepEqual(updatedDesc.input, { hint: 'new hint', attachments: true })

  // Replace cmd3 with identical definitionId & input (only underlying description changed) -> 0 shadow events!
  w.resetEvents()
  lifts.get('cmd3')()
  w.globalCtx.commands.register({
    name: 'cmd3',
    description: 'Different global description only',
    definitionId: 'dsh:cmd3:v1',
    input: { hint: 'hint-3' },
    handler: () => ({ kind: 'success', text: 'cmd3-v2' }),
  })
  await flushMicrotasks()
  assert.equal(w.events(), 2, 'unchanged signature across same-turn replace must emit 0 shadow events')
  assert.deepEqual(w.warnings, [])
  assert.deepEqual(w.loggerErrors, [])
})

test('disposing a shielded session via scope.dispose() before agent/disposed triggers zero resync storm and zero inactive-context warnings', async (t) => {
  const w = await createRealDshWorld(t)
  const sessionCount = 20
  const commandCount = 10
  for (let i = 0; i < commandCount; i += 1) {
    w.globalCtx.commands.register({
      name: `c${i}`,
      description: `Global c${i}`,
      handler: () => ({ kind: 'success', text: `c${i}` }),
    })
  }
  const mounted = []
  for (let i = 0; i < sessionCount; i += 1) {
    const entry = w.makeAgent(`dispose-${i}`, { covered: 'bot' })
    mounted.push(entry)
    await w.ctx.serial('agent/created', { agent: entry.agent })
  }

  // Also mount an agent-scoped command AFTER the shield on victim #0 to verify that even
  // if another plugin disposes first during `scope.dispose()`, victim's inactive parent fiber
  // prevents any re-registration onto the disposing context.
  const victim = mounted[0]
  await victim.agent.ctx.plugin({
    name: 'late-agent-command',
    inject: ['commands'],
    apply(inner) {
      inner.commands.register({
        name: 'late-local',
        description: 'Late local command',
        handler: () => ({ kind: 'success', text: 'late' }),
      })
    },
  })
  await flushMicrotasks()

  // Real DSH teardown sequence: `scope.dispose()` runs BEFORE `agent/disposed`.
  w.resetEvents()
  await victim.scope.dispose()
  await flushMicrotasks()
  // Only the victim's own 10 shadows + 1 late-local command are lifted (11 total),
  // NEVER `C + (S-1)*2C = 390+` and ZERO inactive-context warnings.
  assert.equal(
    w.events(),
    commandCount + 1,
    `disposing 1 of ${sessionCount} sessions must only emit victim's own lifts (${commandCount + 1}), never sibling re-registration storm`,
  )
  assert.deepEqual(w.warnings, [], 'must emit zero rt.warn during scope.dispose()')
  assert.deepEqual(w.loggerErrors, [], 'must emit zero Cordis inactive-context warnings during scope.dispose()')

  // Emitting agent/disposed afterwards is a clean no-op.
  w.resetEvents()
  w.ctx.emit('agent/disposed', { agent: victim.agent })
  await flushMicrotasks()
  assert.equal(w.events(), 0)

  // All 19 sibling sessions remain fully shielded.
  const signal = new AbortController().signal
  for (const sibling of mounted.slice(1)) {
    const res = await w.commands.execute(sibling.agent, '/c0', [], signal)
    assert.equal(res.result.kind, 'error')
  }
})

test('burst coalescing, synchronous mountReady barrier, commandShield:false, and plugin dispose cleanup', async (t) => {
  // 1. Synchronous burst of external commands/change coalesces into a single resync pass.
  {
    const w = await createRealDshWorld(t)
    const bot = w.makeAgent('burst-bot', { covered: 'bot' })
    await w.ctx.serial('agent/created', { agent: bot.agent })

    let listCalls = 0
    const origList = w.commands.list.bind(w.commands)
    w.commands.list = (scope) => {
      listCalls += 1
      return origList(scope)
    }

    w.resetEvents()
    // Burst: add 5 commands + churn 3 temporary commands (add then immediately remove in same tick).
    for (let i = 0; i < 5; i += 1) {
      w.globalCtx.commands.register({
        name: `burst${i}`,
        description: `Burst ${i}`,
        handler: () => ({ kind: 'success', text: `burst${i}` }),
      })
    }
    for (let i = 0; i < 3; i += 1) {
      const lift = w.globalCtx.commands.register({
        name: `ephemeral${i}`,
        description: `Ephemeral ${i}`,
        handler: () => ({ kind: 'success', text: `ephemeral${i}` }),
      })
      lift()
    }
    await flushMicrotasks()
    // Coalesced into 1 sync pass (1 `list()` call) and only the 5 surviving commands were shadowed!
    assert.equal(listCalls, 1, 'synchronous burst of 11 commands/change events must coalesce into 1 resync pass')
    assert.equal(w.events(), 5 + 6 + 5, 'ephemeral add+remove inside burst must produce 0 shadow churn')
    assert.equal(w.commands.find(bot.agent, 'ephemeral0'), undefined)
    const signal = new AbortController().signal
    assert.equal((await w.commands.execute(bot.agent, '/burst4', [], signal)).result.kind, 'error')
  }

  // 2. Synchronous mountReady barrier: immediately after `agent/created`, first `/` command is blocked.
  {
    const w = await createRealDshWorld(t)
    let globalRan = 0
    w.globalCtx.commands.register({
      name: 'plan',
      description: 'Global plan',
      handler: () => { globalRan += 1; return { kind: 'success', text: 'ran' } },
    })
    const fresh = w.makeAgent('fresh-bot', { covered: 'bot' })
    await w.ctx.serial('agent/created', { agent: fresh.agent })
    // No extra flushMicrotasks() — shield must ALREADY be active via mountReady barrier.
    const signal = new AbortController().signal
    const res = await w.commands.execute(fresh.agent, '/plan right now', [], signal)
    assert.equal(res.result.kind, 'error')
    assert.equal(globalRan, 0)
  }

  // 3. `commandShield: false` leaves commands completely unshadowed and causes zero amplification.
  {
    const w = await createRealDshWorld(t, { config: { commandShield: false } })
    let ran = 0
    w.globalCtx.commands.register({
      name: 'plan',
      description: 'Global plan',
      handler: () => { ran += 1; return { kind: 'success', text: 'ok' } },
    })
    const bot = w.makeAgent('off-bot', { covered: 'bot' })
    await w.ctx.serial('agent/created', { agent: bot.agent })
    w.resetEvents()
    w.globalCtx.commands.register({
      name: 'extra',
      description: 'Extra',
      handler: () => ({ kind: 'success', text: 'extra' }),
    })
    await flushMicrotasks()
    assert.equal(w.events(), 1)
    const signal = new AbortController().signal
    assert.equal((await w.commands.execute(bot.agent, '/plan', [], signal)).result.kind, 'success')
    assert.equal(ran, 1)
  }

  // 4. Plugin unload lifts all shadows from live agents and cancels any pending queued resync cleanly.
  {
    const ctx = new Context()
    await ctx.plugin(CommandRuntime)
    t.after(async () => { await ctx.fiber.dispose() })

    let commandsService
    let globalCtx
    await ctx.plugin({
      inject: ['commands'],
      apply(inner) {
        globalCtx = inner
        commandsService = inner.commands
      },
    })
    let globalRan = 0
    globalCtx.commands.register({
      name: 'plan',
      description: 'Global plan',
      handler: () => { globalRan += 1; return { kind: 'success', text: 'global ran' } },
    })

    const warnings = []
    let pluginFiber
    await ctx.plugin({
      name: 'ds-bot-host-plugin',
      apply(pluginCtx) {
        pluginFiber = pluginCtx.fiber
        install({
          ctx: pluginCtx,
          config: {},
          state: { bots: {}, rooms: {} },
          chatOwners: new Map([['live-bot', 'bot-1']]),
          roomOf: () => undefined,
          warn: (...args) => warnings.push(args.map(String).join(' ')),
        })
      },
    })

    const agent = { session: { id: 'live-bot', append: () => ({}) }, ctx: undefined }
    const scope = createScope(ctx, agent)
    t.after(async () => { await scope.dispose() })
    agent.ctx = scope.ctx
    await ctx.serial('agent/created', { agent })

    const signal = new AbortController().signal
    assert.equal((await commandsService.execute(agent, '/plan', [], signal)).result.kind, 'error')

    // Queue a pending commands/change microtask right before unloading the plugin.
    globalCtx.commands.register({
      name: 'late',
      description: 'Late command',
      handler: () => ({ kind: 'success', text: 'late ran' }),
    })
    await pluginFiber.dispose()
    await flushMicrotasks()

    assert.deepEqual(warnings, [])
    assert.equal((await commandsService.execute(agent, '/plan', [], signal)).result.kind, 'success')
    assert.equal((await commandsService.execute(agent, '/late', [], signal)).result.kind, 'success')
    assert.equal(globalRan, 1)

    // The tools/change resync listener is owned by the plugin fiber and goes with it.
    let listCalls = 0
    const origList = commandsService.list.bind(commandsService)
    commandsService.list = (...args) => { listCalls += 1; return origList(...args) }
    ctx.emit('tools/change')
    await flushMicrotasks()
    assert.equal(listCalls, 0, 'a disposed plugin must not resync on tools/change')
  }
})

test('external commands/change during an applying pass is queued and coalesced into one trailing resync', async (t) => {
  const w = await createRealDshWorld(t)
  w.globalCtx.commands.register({
    name: 'base',
    description: 'Global base',
    handler: () => ({ kind: 'success', text: 'base' }),
  })
  const bot = w.makeAgent('pending-commands-bot', { covered: 'bot' })
  await w.ctx.serial('agent/created', { agent: bot.agent })
  await flushMicrotasks()

  const signal = new AbortController().signal
  assert.equal((await w.commands.execute(bot.agent, '/base', [], signal)).result.kind, 'error')

  let listCalls = 0
  let injected = false
  const originalList = w.commands.list.bind(w.commands)
  w.commands.list = (...args) => {
    listCalls += 1
    const result = originalList(...args)
    if (!injected) {
      injected = true
      // These synchronous external registrations fire commands/change while the pass
      // is inside applying > 0; they must be remembered, not dropped, and coalesce.
      for (let i = 0; i < 3; i += 1) {
        w.globalCtx.commands.register({
          name: `late${i}`,
          description: `Late ${i}`,
          handler: () => ({ kind: 'success', text: `late${i}` }),
        })
      }
    }
    return result
  }

  w.ctx.emit('commands/change')
  await flushMicrotasks(10)

  assert.equal(injected, true)
  assert.equal(listCalls, 2, 'the applying pass plus exactly one trailing resync pass')
  for (let i = 0; i < 3; i += 1) {
    assert.match(w.commands.find(bot.agent, `late${i}`).description, /Not available/, `late${i} must be shadowed`)
  }
})

test('external tools/change during an applying pass is queued and coalesced into one trailing resync', async (t) => {
  const w = await createRealDshWorld(t)
  w.globalCtx.commands.register({
    name: 'base',
    description: 'Global base',
    handler: () => ({ kind: 'success', text: 'base' }),
  })
  const bot = w.makeAgent('pending-tools-bot', { covered: 'bot' })
  await w.ctx.serial('agent/created', { agent: bot.agent })
  await flushMicrotasks()

  let listCalls = 0
  let injected = false
  const originalList = w.commands.list.bind(w.commands)
  w.commands.list = (...args) => {
    listCalls += 1
    const result = originalList(...args)
    if (!injected) {
      injected = true
      // A preset rebind emits only tools/change; firing it while applying must not be
      // dropped, and multiple notifications in one pass must coalesce.
      for (let i = 0; i < 3; i += 1) w.ctx.emit('tools/change')
    }
    return result
  }

  w.ctx.emit('tools/change')
  await flushMicrotasks(10)

  assert.equal(injected, true)
  assert.equal(listCalls, 2, 'one applying pass plus exactly one coalesced trailing pass')
})

test('shield-owned command registrations and lifts do not schedule echo resyncs', async (t) => {
  const w = await createRealDshWorld(t)
  for (let i = 0; i < 3; i += 1) {
    w.globalCtx.commands.register({
      name: `base${i}`,
      description: `Global base${i}`,
      handler: () => ({ kind: 'success', text: `base${i}` }),
    })
  }

  let listCalls = 0
  const originalList = w.commands.list.bind(w.commands)
  w.commands.list = (...args) => { listCalls += 1; return originalList(...args) }

  const bot = w.makeAgent('echo-bot', { covered: 'bot' })
  await w.ctx.serial('agent/created', { agent: bot.agent })
  await flushMicrotasks(10)
  assert.equal(listCalls, 1, 'mount registers its shadows without queuing an echo resync')

  // One external command registration: one resync pass, no echo follow-up from the
  // shadow registration it triggers.
  const liftExtra = w.globalCtx.commands.register({
    name: 'extra',
    description: 'Global extra',
    handler: () => ({ kind: 'success', text: 'extra' }),
  })
  await flushMicrotasks(10)
  assert.equal(listCalls, 2, 'one external change must produce exactly one resync pass')
  assert.match(w.commands.find(bot.agent, 'extra').description, /Not available/)

  // Removing the global command triggers one pass; lifting its shadow inside that
  // pass must not queue yet another echo pass.
  liftExtra()
  await flushMicrotasks(10)
  assert.equal(listCalls, 3, 'one external removal must produce exactly one resync pass')
  assert.equal(w.commands.find(bot.agent, 'extra'), undefined)
})

test('a nested ownChange fired by an earlier listener cannot resurrect spent echo credit', async (t) => {
  let victim
  let arm = false
  let depth = 0
  let injected = false
  let globalCommands
  const w = await createRealDshWorld(t, {
    beforeInstall: (ctx, _commands, globalCtx) => {
      globalCommands = globalCtx
      // Registered before agent-commands.install(rt), so it runs before onCommandsChange.
      ctx.on('commands/change', () => {
        if (!arm) return
        depth += 1
        try {
          if (depth === 1 && !injected) {
            // The outer ownChange's echo runs this listener; teardown re-enters ownChange.
            ctx.emit('agent/disposed', { agent: victim.agent })
          } else if (depth === 2 && !injected) {
            // Inside the nested echo (before onCommandsChange handles it), add an external command.
            injected = true
            globalCommands.commands.register({
              name: 'late',
              description: 'External late command',
              handler: () => ({ kind: 'success', text: 'late' }),
            })
          }
        } finally {
          depth -= 1
        }
      })
    },
  })
  w.globalCtx.commands.register({
    name: 'plan',
    description: 'Global plan',
    handler: () => ({ kind: 'success', text: 'plan' }),
  })
  victim = w.makeAgent('nested-victim', { covered: 'bot' })
  await w.ctx.serial('agent/created', { agent: victim.agent })
  await flushMicrotasks()

  const outer = w.makeAgent('nested-outer', { covered: 'bot' })
  arm = true
  await w.ctx.serial('agent/created', { agent: outer.agent })
  await flushMicrotasks(12)
  arm = false

  assert.equal(injected, true, 'the nested listener must have fired')
  const late = w.commands.find(outer.agent, 'late')
  assert.ok(late, 'the external late command must be visible to the outer shield')
  assert.match(late.description, /Not available/, 'the external late command must end up shadowed')
  const signal = new AbortController().signal
  assert.equal((await w.commands.execute(outer.agent, '/late', [], signal)).result.kind, 'error')
})
