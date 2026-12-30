import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createToolResultMessage, createUserMessage, LlmAdapter, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import * as llmRetry from '@deepseek-ai/dsh-llm-retry'
import { createScope, scopeOf } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import { apply as applyJsonlPersistence } from '@deepseek-ai/dsh-session-persistence-jsonl'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createRuntime } from '../index.js'
import * as codeModePlugin from '../code-mode.js'
import { repairSessionDetailed } from '../bin/repair-session.mjs'
import { deliverCodeModeNotice } from '../src/host/bot-code-mode.js'
import { install as installChatIndex } from '../src/host/chat-index.js'
import { SessionCatalogLock } from '../src/host/code-mode/catalog-lock.js'
import { ScriptSessionStore } from '../src/host/code-mode/session-store.js'
import { capResultText, CodeModeRegistry } from '../src/host/code-mode.js'
import { CONSECUTIVE_TOOL_ERROR_PAUSE, REPLY_KIND, SOURCE_KIND } from '../src/host/constants.js'
import { isContextOnlyMessage, isContextOnlySource } from '../src/host/context-messages.js'
import { buildReplayPack, extractToolTrail } from '../src/host/context-pack.js'
import { adapters } from '../src/host/im/platforms/index.js'
import { install as installModels } from '../src/host/models.js'
import { install as installProviderGate } from '../src/host/provider-gate.js'
import { diagnoseV4Log, parseSessionLogBuffer, planSessionLogRepair, serializeSessionLogBuffer } from '../src/host/session-log-repair.js'
import { install as installSteer } from '../src/host/steer.js'
import { fakeContext } from './fake-ctx.js'

const fastBackoff = { initialDelayMs: 1, maxDelayMs: 5, jitterRatio: 0 }

async function bootRealSessionRuntime(t, { storageRoot, onTurn }) {
  const root = new Context()
  t.after(async () => {
    try { await root.fiber.dispose() } catch {}
  })
  await mountAgentLoopTestDependencies(root)
  let step = 0
  class TestAdapter extends LlmAdapter {
    providerInfo() { return { id: 'mock', name: 'mock' } }
    async listModels() { return [{ id: 'm', name: 'm', inputModalities: ['text', 'image'] }] }
    async resolveModel(provider, id) {
      return {
        provider,
        id,
        name: id,
        inputModalities: ['text', 'image'],
        context: { contextWindow: 50_000 },
        defaultMaxTokens: 4_000,
      }
    }
    async *stream(req) {
      step += 1
      const plan = await onTurn(step, req)
      if (plan.toolCall) {
        yield { type: 'block-start', index: 0, blockType: 'tool-call', id: plan.toolCall.id, name: plan.toolCall.name }
        yield {
          type: 'block-end',
          index: 0,
          block: { type: 'tool-call', id: plan.toolCall.id, name: plan.toolCall.name, arguments: JSON.stringify(plan.toolCall.args ?? {}) },
        }
      } else {
        const text = plan.text ?? `reply ${step}`
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      }
      yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 20 } }
      yield { type: 'finish', reason: { kind: plan.toolCall ? 'tool-calls' : 'stop' } }
    }
  }
  root.llm.registerAdapter(['mock'], new TestAdapter())
  await applyJsonlPersistence(root, { root: storageRoot })
  await mountAgentLoopTestHarness(root)
  const { agents, tools } = await new Promise(resolve => root.inject(['agents', 'tools'], resolve))
  return { root, agents, tools }
}

// ---------------------------------------------------------------------------
// 1. B3 P0 + B4 P1: Background PTC open-turn guard, toolArgs cloning, logWork
//    error isolation, and session-log-repair Class B self-healing
// ---------------------------------------------------------------------------

test('B3 P0: background run_code after turn/end and across turn 2 never appends outside-turn or cross-turn ptc-dispatch events; cold reload succeeds', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-bg-ptc-p0-'))
  const storageRoot = join(home, 'sessions')
  mkdirSync(storageRoot, { recursive: true })
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const turn1Ended = Promise.withResolvers()
  const bgAfterTurn1Done = Promise.withResolvers()
  const bgAllowCall2 = Promise.withResolvers()
  const bgCall2Started = Promise.withResolvers()
  const bgAllowFinish = Promise.withResolvers()
  const bgDone = Promise.withResolvers()
  let callCount = 0

  const { root, agents, tools } = await bootRealSessionRuntime(t, {
    storageRoot,
    onTurn: (step) => {
      if (step === 1) {
        return {
          toolCall: {
            id: 'rc-bg-1',
            name: 'run_code',
            args: {
              code: [
                '// @script: {"startInBackground": true}',
                'await tools.probe({ phase: "gate" })',
                'const a = await tools.probe({ phase: "after-turn-1" })',
                'const b = await tools.probe({ phase: "during-turn-2" })',
                'return a + ":" + b',
              ].join('\n'),
              description: 'background probe',
            },
          },
        }
      }
      if (step === 2) return { text: 'Started in background.' }
      if (step === 3) {
        return {
          toolCall: {
            id: 'turn2-tool',
            name: 'turn2_waiter',
            args: {},
          },
        }
      }
      return { text: 'Turn 2 done.' }
    },
  })

  tools.register(defineTool({
    name: 'probe',
    description: 'Probe nested call timing',
    parameters: { phase: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    execute: async ({ phase }) => {
      callCount += 1
      if (phase === 'gate') {
        await turn1Ended.promise
        return 'gate-ok'
      }
      if (phase === 'after-turn-1') {
        bgAfterTurn1Done.resolve()
        await bgAllowCall2.promise
        return 'p1'
      }
      bgCall2Started.resolve()
      await bgAllowFinish.promise
      return 'p2'
    },
  }))
  tools.register(defineTool({
    name: 'turn2_waiter',
    description: 'Hold turn 2 open while background script from turn 1 runs',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    execute: async () => {
      bgAllowCall2.resolve()
      await bgCall2Started.promise
      bgAllowFinish.resolve()
      await bgDone.promise
      return 'turn2-ok'
    },
  }))

  const sessionId = SessionId('bot-bg-ptc-p0')
  const { agent } = await agents.create({
    sessionId,
    agentOptions: { provider: 'mock', model: 'm' },
    meta: { cwd: home },
  })
  let executor
  const fiber = root.plugin({
    name: 'test-bg-ptc-p0',
    inject: codeModePlugin.inject,
    apply(child) {
      const scope = createScope(child, scopeOf(agent.ctx))
      executor = codeModePlugin.apply(scope.ctx, { mode: 'script', dryRunPreflight: false }, {
        logDir: join(home, 'logs'),
        onBackgroundComplete: () => bgDone.resolve(),
      })
    },
  })
  await fiber
  t.after(async () => {
    executor?.disposeSync?.()
    await fiber.dispose()
  })

  // Turn 1 launches background `run_code` and finishes.
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Run bg script' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  const rcResult = agent.session.snapshotEvents().find(e => e.type === 'tool/result' && e.data?.message?.toolCallId === 'rc-bg-1')
  assert.equal(rcResult?.data?.message?.isError, false, `run_code must launch cleanly: ${JSON.stringify(rcResult?.data?.message?.content)}`)
  turn1Ended.resolve()
  await bgAfterTurn1Done.promise
  // Yield event loop so any unguarded post-turn/end dispatch-start would have landed.
  await new Promise(resolve => setTimeout(resolve, 40))

  // Turn 2 runs while the Turn 1 background script completes phase 1 and runs phase 2.
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Run turn 2' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  assert.equal(callCount, 3, 'all background nested tool calls must still execute')

  const events = agent.session.snapshotEvents()
  const turn1EndSeq = events.find(e => e.type === 'turn/end' && e.data?.turn === 1)?.seq
  assert.ok(Number.isInteger(turn1EndSeq), 'turn 1 must close cleanly')
  const postTurn1Ptc = events.filter(
    e => e.seq > turn1EndSeq && (e.type === 'tool/ptc-dispatch-start' || e.type === 'tool/ptc-dispatch'),
  )
  assert.deepEqual(postTurn1Ptc, [], 'background script from turn 1 must not append ptc-dispatch events after turn 1/end or inside turn 2')

  await root.sessions.flush(agent.session)
  const { location } = await root.sessionPersistence.stat(sessionId)
  await root.fiber.dispose()

  const parsedLog = parseSessionLogBuffer(readFileSync(location.path))
  const diag = diagnoseV4Log(parsedLog.header, parsedLog.events)
  assert.equal(diag.valid, true, `expected 0 v4 violations on ${location?.path}, got: ${JSON.stringify(diag.violations)}`)

  // Cold reload must succeed cleanly with zero DSH v4 format errors!
  const resumed = await bootRealSessionRuntime(t, { storageRoot, onTurn: () => ({ text: 'Still healthy.' }) })
  const { agent: coldAgent } = await resumed.agents.resume({
    resumeSessionId: sessionId,
    agentOptions: { provider: 'mock', model: 'm' },
  })
  assert.ok(coldAgent.session.deriveMessages().some(m => m.role === 'assistant' && m.content[0]?.text === 'Turn 2 done.'))
})

test('B3 P0 + B4 P1: runNestedTool clones toolArgs against middleware mutation and isolates logWork errors without unhandledRejection', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-ptc-clone-logwork-'))
  const ctx = new Context()
  const warnings = []
  const unhandled = []
  const onUnhandled = err => unhandled.push(err)
  process.on('unhandledRejection', onUnhandled)
  t.after(async () => {
    process.off('unhandledRejection', onUnhandled)
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  await mountAgentLoopTestDependencies(ctx)
  await provideWorkingDirectoryFixture(ctx, { cwd: dir })

  // Middleware replaces/mutates `exec.arguments`, AND an event listener mutates the
  // start event payload in-memory: neither may cause `tool/ptc-dispatch` to diverge.
  ctx.on('tools/execute', (exec, next) => {
    if (exec.name === 'mutate_me' && exec.arguments && typeof exec.arguments === 'object') {
      exec.arguments = { nested: { flag: 'mutated-by-middleware' } }
    }
    return next()
  })

  let seenByTool
  ctx.tools.register(defineTool({
    name: 'mutate_me',
    description: 'Observe mutated args',
    parameters: { nested: { type: 'object', additionalProperties: true, required: true } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    execute: async (args) => {
      seenByTool = structuredClone(args)
      return 'ok'
    },
  }))

  let failDispatchAppend = false
  const events = []
  const agent = {
    id: 'bot-clone-test',
    session: {
      id: 'bot-clone-test',
      header: { cwd: dir },
      append(type, data) {
        if (type === 'tool/ptc-dispatch' && failDispatchAppend) {
          throw new Error('simulated session append failure')
        }
        const ev = { seq: events.length, type, data: structuredClone(data) }
        events.push(ev)
        // Simulate an in-memory subscriber mutating the passed payload after start append.
        if (type === 'tool/ptc-dispatch-start' && data?.arguments?.nested) {
          data.arguments.nested.flag = 'mutated-in-subscriber'
        }
        return ev
      },
    },
  }

  let executor
  const fiber = ctx.plugin({
    name: 'test-clone-logwork',
    inject: codeModePlugin.inject,
    apply(child) {
      const scope = createScope(child, agent)
      const origWarn = scope.ctx.logger?.warn
      if (scope.ctx.logger) {
        scope.ctx.logger.warn = (...args) => {
          warnings.push(args.join(' '))
          return origWarn?.apply(scope.ctx.logger, args)
        }
      }
      agent.ctx = scope.ctx
      executor = codeModePlugin.apply(scope.ctx, { mode: 'script', dryRunPreflight: false }, { logDir: join(dir, 'logs') })
    },
  })
  await fiber
  t.after(async () => {
    executor?.disposeSync?.()
    await fiber.dispose()
  })

  // 1) Cloning keeps start and end dispatch arguments identical despite middleware mutation.
  const res1 = await executor.execute({
    calls: [{
      type: 'tool-call',
      id: 'rc-clone-1',
      name: 'run_code',
      arguments: JSON.stringify({ code: 'return await tools.mutate_me({ nested: { flag: "orig" } })' }),
    }],
    agent,
    log: { turn: 1, step: 1 },
    signal: new AbortController().signal,
  })
  assert.equal(res1.results[0].result.isError, false, `unexpected error: ${JSON.stringify(res1.results[0].result)}`)
  assert.equal(seenByTool.nested.flag, 'mutated-by-middleware')
  const startEv = events.find(e => e.type === 'tool/ptc-dispatch-start')
  const endEv = events.find(e => e.type === 'tool/ptc-dispatch')
  assert.ok(startEv && endEv)
  assert.deepEqual(startEv.data.arguments, { nested: { flag: 'orig' } })
  assert.deepEqual(endEv.data.arguments, startEv.data.arguments)

  // 2) Throwing inside logWork's session.append('tool/ptc-dispatch') is caught and never triggers unhandledRejection.
  failDispatchAppend = true
  const res2 = await executor.execute({
    calls: [{
      type: 'tool-call',
      id: 'rc-logwork-err',
      name: 'run_code',
      arguments: JSON.stringify({ code: 'return await tools.mutate_me({ nested: { flag: "orig2" } })' }),
    }],
    agent,
    log: { turn: 1, step: 2 },
    signal: new AbortController().signal,
  })
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(res2.results[0].result.isError, false, `unexpected error: ${JSON.stringify(res2.results[0].result)}`)
  assert.equal(unhandled.length, 0, 'logWork failure must never produce unhandledRejection')
  assert.ok(warnings.some(w => /ptc-dispatch log failed/.test(w)))
})

test('B3 P0: session-log-repair Class B strips outside-turn ptc-dispatch events and transitive dependents, remaps delivery watermark, and cold-resumes cleanly', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-repair-ptc-'))
  const storageRoot = join(home, 'sessions')
  mkdirSync(storageRoot, { recursive: true })
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  let liveSession
  let injectedInTurn2 = false
  const { root, agents, tools } = await bootRealSessionRuntime(t, {
    storageRoot,
    onTurn: (step) => {
      if (step === 1) return { toolCall: { id: 'rc-1', name: 'echo_tool', args: { text: 't1' } } }
      if (step === 2) return { text: 'Turn 1 complete.' }
      if (step === 3 && liveSession && !injectedInTurn2) {
        injectedInTurn2 = true
        liveSession.append('tool/ptc-dispatch-start', {
          rootCallId: 'rc-1',
          parentCallId: 'rc-1:ptc:cross-turn',
          subCallId: 'rc-1:ptc:cross-turn-child',
          name: 'read',
          arguments: { path: 'b.txt' },
        })
        liveSession.append('tool/ptc-dispatch', {
          rootCallId: 'rc-1',
          parentCallId: 'rc-1:ptc:cross-turn',
          subCallId: 'rc-1:ptc:cross-turn-child',
          name: 'read',
          arguments: { path: 'b.txt' },
          isError: false,
          content: [{ type: 'text', text: 'child' }],
        })
        liveSession.append('tool/ptc-dispatch', {
          rootCallId: 'rc-1',
          parentCallId: 'rc-1',
          subCallId: 'rc-1:ptc:cross-turn',
          name: 'bash',
          arguments: { command: 'echo hi' },
          isError: false,
          content: [{ type: 'text', text: 'cross' }],
        })
      }
      return { text: 'Turn 2 complete.' }
    },
  })
  tools.register(defineTool({
    name: 'echo_tool',
    description: 'Echo',
    parameters: { text: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    execute: async ({ text }) => text,
  }))

  const sessionId = SessionId('bot-repair-ptc')
  const { agent } = await agents.create({
    sessionId,
    agentOptions: { provider: 'mock', model: 'm' },
    meta: { cwd: home },
  })
  const session = agent.session
  liveSession = session

  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'First turn' }], source: { kind: 'user' } }))
  await agent.whenIdle()

  // Inject outside-turn PTC dispatch corruption after turn 1/end:
  // (a) outside-turn start + end pair,
  // (b) outside-turn start whose matching end + nested child landed inside Turn 2,
  // (c) delivery watermark pointing at an outside-turn PTC seq.
  session.append('tool/ptc-dispatch-start', {
    rootCallId: 'rc-1',
    parentCallId: 'rc-1',
    subCallId: 'rc-1:ptc:orphan-pair',
    name: 'read',
    arguments: { path: 'a.txt' },
  })
  const orphanPairEnd = session.append('tool/ptc-dispatch', {
    rootCallId: 'rc-1',
    parentCallId: 'rc-1',
    subCallId: 'rc-1:ptc:orphan-pair',
    name: 'read',
    arguments: { path: 'a.txt' },
    isError: false,
    content: [{ type: 'text', text: 'late' }],
  })
  session.append('tool/ptc-dispatch-start', {
    rootCallId: 'rc-1',
    parentCallId: 'rc-1',
    subCallId: 'rc-1:ptc:cross-turn',
    name: 'bash',
    arguments: { command: 'echo hi' },
  })
  session.append('session-log-deepseek/delivery-accepted', {
    sessionId,
    sessionFormatVersion: 4,
    throughSeq: orphanPairEnd.seq,
  })

  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Second turn' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  assert.equal(injectedInTurn2, true)

  await root.sessions.flush(session)
  const { location } = await root.sessionPersistence.stat(sessionId)
  await root.fiber.dispose()

  const parsedCorrupt = parseSessionLogBuffer(readFileSync(location.path))
  const plan = planSessionLogRepair(parsedCorrupt.header, parsedCorrupt.events)
  assert.equal(plan.status, 'repairable', plan.reason)
  assert.equal(plan.strategy, 'drop-orphan-ptc-dispatches')
  assert.equal(plan.droppedOrphanPtcDispatches, 6)
  assert.equal(diagnoseV4Log(parsedCorrupt.header, plan.events).valid, true)

  const repaired = repairSessionDetailed(location.path, undefined, { inPlace: true })
  assert.equal(repaired.repaired, true)
  assert.equal(repaired.strategy, 'drop-orphan-ptc-dispatches')

  const resumed = await bootRealSessionRuntime(t, { storageRoot, onTurn: () => ({ text: 'Resumed ok.' }) })
  const { agent: coldAgent } = await resumed.agents.resume({
    resumeSessionId: sessionId,
    agentOptions: { provider: 'mock', model: 'm' },
  })
  const texts = coldAgent.session.deriveMessages()
    .filter(m => m.role === 'assistant')
    .map(m => m.content.find(b => b.type === 'text')?.text)
    .filter(Boolean)
  assert.deepEqual(texts, ['Turn 1 complete.', 'Turn 2 complete.'])
})

// ---------------------------------------------------------------------------
// 2. B3 P1: context-messages internal code-mode classification & IM/wake safety
// ---------------------------------------------------------------------------

test('B3 P1: internal code-mode source is context-only, preserves IM proactive/origin, does not pollute replay pack, and still wakes idle Bot via deliverCodeModeNotice', async (t) => {
  const internalSource = { kind: 'code-mode', internal: true }
  assert.equal(isContextOnlySource(internalSource), true)
  assert.equal(isContextOnlySource({ kind: 'code-mode' }), false)
  assert.equal(isContextOnlyMessage({ role: 'user', source: internalSource, content: [{ type: 'text', text: 'nudge' }] }), true)

  // buildReplayPack must NOT tag internal code-mode reminders/images as [Current input].
  const replay = await buildReplayPack({
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Real prompt' }] },
      { role: 'user', source: internalSource, content: [{ type: 'text', text: '[code-mode] soft reminder' }] },
    ],
    blocksOfMessage: async msg => msg.content,
    mergeTextBlocks: blocks => blocks,
    isClockSource: () => false,
    ownMemorySource: 'ds-bot-own-memory',
    groupMemorySource: 'ds-bot-group-memory',
    memoryUpdateSource: 'ds-bot-memory-update',
    ownHeading: 'Own memory',
  })
  const joinedReplay = replay.map(b => b.text).join('\n')
  assert.match(joinedReplay, /Real prompt\n\[Current input\]/)
  assert.doesNotMatch(joinedReplay, /soft reminder\n\[Current input\]/)

  // IM origin & proactive pushes must NOT be tainted by internal code-mode reminders.
  const home = mkdtempSync(join(tmpdir(), 'dsb-im-cm-ctx-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['a'],
    bots: { a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 } },
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 0,
  }))
  const sent = []
  const sends = new EventEmitter()
  let handlers
  const fake = {
    id: 'fake-cm-im',
    async check() { return { account: { id: 'bot1', name: '@fakebot' } } },
    connect(_fields, _env, h) {
      handlers = h
      h.onStatus({ state: 'ready', account: { id: 'bot1', name: '@fakebot' } })
      return {
        send: async (chat, body) => {
          const item = { chat, messageId: String(sent.length + 1), ...body }
          sent.push(item)
          sends.emit('send', item)
          return { messageId: item.messageId }
        },
        stop() {},
      }
    },
  }
  const realTelegram = adapters.telegram
  adapters.telegram = fake
  const ctx = fakeContext()
  let botRoute
  const origImRegister = ctx.connection.fetch.register
  ctx.connection.fetch.register = (opts) => {
    if (opts.path === '/api/bot') botRoute = opts
    return origImRegister(opts)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [] },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessionController: {
      prompt: async () => ({ ok: true }),
      resolveAgent: async sid => ({
        agent: {
          id: sid,
          session: { id: sid, requestHeader: () => undefined, snapshotEvents: () => [] },
          followup() {},
          steer() {},
          cancel() {},
          inbox: { nextStep: [], nextTurn: [], remove: () => false },
          async whenIdle() {},
        },
      }),
      selectModel: async () => {},
    },
    sessions: { flush: async () => true },
  })
  const rt = createRuntime(ctx, { home, memoryReview: false, events: { disableTimers: true } })
  t.after(async () => {
    adapters.telegram = realTelegram
    await rt.ledger?.flush?.()
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const emitEvent = (sid, type, data, seq) => {
    const ev = { type, data, seq, time: Date.now() }
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id: sid }, ev)
    }
  }
  const conn = await rt.imEndpoint('im-add', { platform: 'telegram', botId: 'a', fields: { token: 'tok-cm' } })
  await handlers.onMessage({
    chat: { key: 'dm-u1', kind: 'direct', title: 'Alice' },
    sender: { id: 'u1', name: 'Alice' },
    text: 'hello',
    messageId: 'm-pair',
  })
  await rt.imEndpoint('im-pair', { id: conn.id, senderId: 'u1', allow: true })
  const proRes = await (await botRoute.fetch(new Request('http://localhost/api/bot', {
    method: 'POST',
    body: JSON.stringify({ endpoint: 'im-proactive-set', payload: { connId: conn.id, chatKey: 'dm-u1', schedules: true } }),
  }))).json()
  assert.equal(proRes.ok, true)

  // Start a scheduled turn, inject a code-mode soft reminder mid-turn, then finish:
  // proactive push must NOT be tainted/dropped!
  sent.length = 0
  const pushed = new Promise(resolve => sends.once('send', resolve))
  emitEvent('a', 'turn/start', { turn: 1 }, 10)
  emitEvent('a', 'user/message', { source: { kind: 'schedule', id: 'sch-1' }, content: [{ type: 'text', text: '[SCHEDULE REMINDER]\nCheck build' }] }, 11)
  emitEvent('a', 'user/message', { source: internalSource, content: [{ type: 'text', text: '[code-mode] "read" is available inside run_code' }] }, 12)
  emitEvent('a', 'assistant/message', { turn: 1, message: { content: [{ type: 'text', text: 'Build is green!' }] } }, 13)
  emitEvent('a', 'turn/end', { turn: 1, reason: { kind: 'completed' } }, 14)
  const msg = await Promise.race([pushed, new Promise((_, rej) => setTimeout(() => rej(new Error('proactive IM push was silently dropped')), 2_000))])
  assert.match(msg.text, /Build is green!/)

  // deliverCodeModeNotice must still wake an idle real DSH Agent via followup().
  const wakeHome = mkdtempSync(join(tmpdir(), 'dsb-wake-cm-'))
  const wakeStorage = join(wakeHome, 'sessions')
  mkdirSync(wakeStorage, { recursive: true })
  t.after(() => rmSync(wakeHome, { recursive: true, force: true, maxRetries: 5 }))
  let sawNoticePrompt = false
  const wakeRt = await bootRealSessionRuntime(t, {
    storageRoot: wakeStorage,
    onTurn: (_step, req) => {
      if (req.messages.some(m => m.role === 'user' && m.content?.some?.(b => b.text?.includes('Background script rc-1 completed')))) {
        sawNoticePrompt = true
      }
      return { text: 'Noted background result.' }
    },
  })
  const { agent: idleAgent } = await wakeRt.agents.create({
    sessionId: SessionId('bot-wake-cm'),
    agentOptions: { provider: 'mock', model: 'm' },
    meta: { cwd: wakeHome },
  })
  assert.equal(idleAgent.status, 'idle')
  assert.equal(deliverCodeModeNotice(idleAgent, '[Background script rc-1 completed]\nAll done.'), true)
  await idleAgent.whenIdle()
  assert.equal(sawNoticePrompt, true, 'background script notice must still wake idle DSH Agent')
})

// ---------------------------------------------------------------------------
// 3. B3 P1 + B4 P2: CodeModeExecutor CODE_RUN_FAILED + turns.js v0.5.0 echo
//    matching + forgetSessionTurn clearing sessionTurnGen
// ---------------------------------------------------------------------------

test('B3 P1: CodeModeExecutor attaches CODE_RUN_FAILED and turns.js keeps v0.5.0 child refusal echoes neutral without false TURN_PAUSED_LOOP', async (t) => {
  // 1) Real CodeModeExecutor failure sets error.info.code === 'CODE_RUN_FAILED'.
  const dir = mkdtempSync(join(tmpdir(), 'dsb-cm-errcode-'))
  const cmCtx = new Context()
  t.after(async () => {
    await cmCtx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  await mountAgentLoopTestDependencies(cmCtx)
  await provideWorkingDirectoryFixture(cmCtx, { cwd: dir })
  cmCtx.tools.register(defineTool({
    name: 'deny_me',
    description: 'Always denied',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    execute: async () => {
      const e = new Error('The user rejected the tool call.')
      e.code = 'APPROVAL_REJECTED'
      throw e
    },
  }))
  const agent = {
    id: 'bot-errcode',
    session: { id: 'bot-errcode', header: { cwd: dir }, append: () => ({ seq: 0 }) },
  }
  let executor
  const fiber = cmCtx.plugin({
    name: 'test-cm-errcode',
    inject: codeModePlugin.inject,
    apply(child) {
      const scope = createScope(child, agent)
      agent.ctx = scope.ctx
      executor = codeModePlugin.apply(scope.ctx, { mode: 'script', dryRunPreflight: false }, { logDir: join(dir, 'logs') })
    },
  })
  await fiber
  t.after(async () => {
    executor?.disposeSync?.()
    await fiber.dispose()
  })
  const failedExec = await cmCtx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: 'rc-deny-1',
      name: 'run_code',
      arguments: JSON.stringify({ code: 'await tools.deny_me({})' }),
    }],
    agent,
    log: { turn: 1, step: 1 },
    signal: new AbortController().signal,
  })
  assert.equal(failedExec.results[0].result.isError, true)
  assert.equal(failedExec.results[0].result.error?.info?.code, 'CODE_RUN_FAILED')
  const realOuterText = failedExec.results[0].result.content.map(b => b.text).join('\n')
  assert.match(realOuterText, /\[Script failed · .+\]\n\nError: tools\.deny_me:/)

  // 2) turns.js runaway guard recognizes v0.5.0 `[Script failed · ...]\n\nError: tools.<path>: ...`
  //    (including exact output from CodeModeExecutor & truncated outputs) as neutral echoes,
  //    while rejecting caught-refusal + ReferenceError or spoofed printed footers.
  const home = mkdtempSync(join(tmpdir(), 'dsb-turns-v3-echo-'))
  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true })
  })
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async p => ({ id: 'w1', path: p }), archiveSession: async () => {} },
    sessionController: {
      create: async () => ({ sessionId: 's1' }),
      resolveAgent: async id => ({ agent: { id, status: 'idle', session: { id, header: { cwd: home }, seq: 0, eventAt: () => undefined }, inbox: { nextTurn: [], nextStep: [], remove: () => false } } }),
      selectModel: async () => {},
      prompt: async () => ({ accepted: true }),
      page: async () => ({ records: [] }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  let route
  const origRegister = ctx.connection.fetch.register
  ctx.connection.fetch.register = opts => { route = opts; return origRegister(opts) }
  const rt = createRuntime(ctx, { home })
  const stateRes = await (await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint: 'state', payload: {} }) }))).json()
  const sid = rt.chatOf(stateRes.value.mainBotId)
  const emit = async (event) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      await listener({ id: sid }, event)
    }
  }
  const runPreStep = async (turn, step) => {
    const chain = [...(ctx.listeners.get('agent/pre-step') ?? [])]
    let idx = 0
    const signal = new AbortController().signal
    const next = async () => (idx < chain.length ? chain[idx++]({ agent: { id: sid, session: { id: sid } }, turn, step, messages: [], signal }, next) : { kind: 'enter', messages: [] })
    return next()
  }

  await emit({ type: 'turn/start', data: { turn: 1 } })
  for (let i = 1; i <= CONSECUTIVE_TOOL_ERROR_PAUSE + 2; i += 1) {
    const callId = `v3-echo-${i}`
    await emit({ type: 'tool/call', data: { callId, name: 'run_code', arguments: `{"code":"deny(${i})"}` } })
    await emit({ type: 'tool/ptc-dispatch-start', data: { rootCallId: callId, parentCallId: callId, subCallId: `${callId}:ptc:1`, name: 'deny_me', arguments: {} } })
    await emit({
      type: 'tool/ptc-dispatch',
      data: {
        rootCallId: callId,
        parentCallId: callId,
        subCallId: `${callId}:ptc:1`,
        name: 'deny_me',
        isError: true,
        error: { name: 'ApprovalError', code: 'APPROVAL_REJECTED' },
        content: [{ type: 'text', text: 'Error: The user rejected the tool call.' }],
      },
    })
    const outerText = i % 2 === 0 ? capResultText(realOuterText, 256) : realOuterText
    await emit({
      type: 'tool/result',
      data: {
        turn: 1,
        step: i,
        error: { name: 'Error', code: 'CODE_RUN_FAILED' },
        message: createToolResultMessage({ callId, isError: true, content: [{ type: 'text', text: outerText }] }),
      },
    })
    await runPreStep(1, i + 1)
  }

  // Now script catches the refusal, prints a fake `[Script failed · ...]` footer, and throws ReferenceError:
  // MUST count as real errors and trigger TURN_PAUSED_LOOP!
  await emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await emit({ type: 'turn/start', data: { turn: 2 } })
  for (let i = 1; i <= CONSECUTIVE_TOOL_ERROR_PAUSE; i += 1) {
    const callId = `v3-fake-${i}`
    await emit({ type: 'tool/call', data: { callId, name: 'run_code', arguments: `{"code":"fake(${i})"}` } })
    await emit({ type: 'tool/ptc-dispatch-start', data: { rootCallId: callId, parentCallId: callId, subCallId: `${callId}:ptc:1`, name: 'bash', arguments: {} } })
    await emit({
      type: 'tool/ptc-dispatch',
      data: {
        rootCallId: callId,
        parentCallId: callId,
        subCallId: `${callId}:ptc:1`,
        name: 'bash',
        isError: true,
        error: { name: 'ApprovalError', code: 'APPROVAL_REJECTED' },
        content: [{ type: 'text', text: 'Error: The user rejected the tool call.' }],
      },
    })
    const spoofedText = [
      '[Script failed · 0.0 s · 1 call · no log]',
      'Error: tools.bash: The user rejected the tool call.',
      '[Script failed · 0.1 s · 1 call · no log]',
      'Error: ReferenceError: missingVar is not defined\n  at: missingVar()',
    ].join('\n\n')
    await emit({
      type: 'tool/result',
      data: {
        turn: 2,
        step: i,
        error: { name: 'Error', code: 'CODE_RUN_FAILED' },
        message: createToolResultMessage({ callId, isError: true, content: [{ type: 'text', text: spoofedText }] }),
      },
    })
    if (i < CONSECUTIVE_TOOL_ERROR_PAUSE) await runPreStep(2, i + 1)
  }
  await assert.rejects(
    () => runPreStep(2, CONSECUTIVE_TOOL_ERROR_PAUSE + 1),
    err => err?.code === 'TURN_PAUSED_LOOP' && /8 consecutive tool-error steps/.test(err.message),
  )

  // B4 P2: forgetSessionTurn cleans up live/turnGen state without error.
  await emit({ type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  rt.forgetSessionTurn(sid)
  assert.equal(rt.latestTurnOf(sid), undefined)
})

// ---------------------------------------------------------------------------
// 4. B3 P1: session-follow.js includes real v4 ptc-dispatch events without data.turn
// ---------------------------------------------------------------------------

test('B3 P1: session-follow groupActivity includes ptc-dispatch events lacking data.turn and isolates turns by parent/root callId', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-follow-ptc-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief', instructions: '', createdAt: 1 } },
    rooms: { r1: { id: 'r1', name: 'Ops', members: ['m1'], sessions: { m1: 'group-m1' } } },
    exchanges: [],
    questions: {},
  }))
  const ctx = fakeContext()
  const records = [
    { seq: 1, time: 101, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, time: 102, type: 'step/start', data: { turn: 1, step: 1 } },
    { seq: 3, time: 103, type: 'tool/call', data: { turn: 1, step: 1, callId: 'rc-1', name: 'run_code', arguments: '{}' } },
    { seq: 4, time: 104, type: 'tool/ptc-dispatch-start', data: { rootCallId: 'rc-1', parentCallId: 'rc-1', subCallId: 'rc-1:ptc:1', name: 'read', arguments: { path: 'a.js' } } },
    { seq: 5, time: 105, type: 'tool/ptc-dispatch', data: { rootCallId: 'rc-1', parentCallId: 'rc-1', subCallId: 'rc-1:ptc:1', name: 'read', isError: false, content: [{ type: 'text', text: 'ok' }] } },
    { seq: 6, time: 106, type: 'tool/result', data: { turn: 1, step: 1, message: { toolCallId: 'rc-1', isError: false, content: [] } } },
    { seq: 7, time: 107, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { seq: 8, time: 201, type: 'turn/start', data: { turn: 2 } },
    { seq: 9, time: 202, type: 'step/start', data: { turn: 2, step: 1 } },
    { seq: 10, time: 203, type: 'tool/call', data: { turn: 2, step: 1, callId: 'rc-2', name: 'run_code', arguments: '{}' } },
    // Stray late background sub-call belonging to Turn 1's rc-1 must NOT leak into Turn 2!
    { seq: 11, time: 204, type: 'tool/ptc-dispatch-start', data: { rootCallId: 'rc-1', parentCallId: 'rc-1', subCallId: 'rc-1:ptc:2', name: 'stale_turn1_tool', arguments: {} } },
    { seq: 12, time: 205, type: 'tool/ptc-dispatch', data: { rootCallId: 'rc-1', parentCallId: 'rc-1', subCallId: 'rc-1:ptc:2', name: 'stale_turn1_tool', isError: true, error: 'ignored' } },
    { seq: 13, time: 206, type: 'tool/ptc-dispatch-start', data: { rootCallId: 'rc-2', parentCallId: 'rc-2', subCallId: 'rc-2:ptc:1', name: 'grep', arguments: { pattern: 'TODO' } } },
    { seq: 14, time: 207, type: 'tool/ptc-dispatch', data: { rootCallId: 'rc-2', parentCallId: 'rc-2', subCallId: 'rc-2:ptc:1', name: 'grep', isError: true, error: 'no match' } },
    { seq: 15, time: 208, type: 'tool/result', data: { turn: 2, step: 1, message: { toolCallId: 'rc-2', isError: false, content: [] } } },
    { seq: 16, time: 209, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
  ].map(event => ({ event }))

  ctx.sessionController = {
    resolveAgent: async id => ({ agent: { session: { id, seq: records.length } } }),
    events: async () => ({ records, hasMore: false }),
  }
  const routes = {}
  const origReg = ctx.connection.fetch.register
  ctx.connection.fetch.register = opts => { routes[opts.path] = opts; return origReg(opts) }
  createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  const call = async payload => (await routes['/api/bot'].fetch(new Request('http://localhost/api/bot', {
    method: 'POST',
    body: JSON.stringify({ endpoint: 'session-page', payload }),
  }))).json()

  // Turn 2 (latest): includes rc-2 and grep (without data.turn!), excludes stale_turn1_tool!
  const turn2 = (await call({ groupActivity: { roomId: 'r1', botId: 'm1' } })).value
  assert.deepEqual(turn2.rows.map(r => [r.name, r.status, r.step]), [
    ['run_code', 'done', 1],
    ['grep', 'failed', 1],
  ])
  assert.equal(turn2.recentError, 'A tool call failed.')

  // Turn 1 (via since: 101): includes rc-1 and read (without data.turn!), excludes grep!
  const turn1 = (await call({ groupActivity: { roomId: 'r1', botId: 'm1', since: 101 } })).value
  assert.ok(turn1.rows.some(r => r.name === 'read' && r.status === 'done' && r.step === 1))
  assert.equal(turn1.rows.some(r => r.name === 'grep'), false)
})

// ---------------------------------------------------------------------------
// 5. B3 P1: context-pack extractToolTrail tracks PTC dispatches, description/name,
//    and unpacks mcp_call
// ---------------------------------------------------------------------------

test('B3 P1: extractToolTrail tracks ptc-dispatch pairs, includes description/name args, and unpacks mcp_call', async () => {
  const eventsNewestFirst = [
    { type: 'tool/result', time: 60, data: { message: { toolCallId: 'mc-1', isError: false, content: [{ type: 'text', text: 'issue ok' }] } } },
    { type: 'tool/call', time: 50, data: { callId: 'mc-1', name: 'mcp_call', arguments: JSON.stringify({ name: 'mcp__github__get_issue', arguments: { query: 'auth bug' } }) } },
    { type: 'tool/result', time: 40, data: { message: { toolCallId: 'rc-1', isError: false, content: [{ type: 'text', text: 'done' }] } } },
    { type: 'tool/ptc-dispatch', time: 35, data: { rootCallId: 'rc-1', parentCallId: 'rc-1', subCallId: 'rc-1:ptc:2', name: 'edit', isError: true, content: [{ type: 'text', text: 'secret=TOP_SECRET_123 conflict' }] } },
    { type: 'tool/ptc-dispatch-start', time: 30, data: { rootCallId: 'rc-1', parentCallId: 'rc-1', subCallId: 'rc-1:ptc:2', name: 'edit', arguments: { path: 'src/app.js' } } },
    { type: 'tool/ptc-dispatch', time: 25, data: { rootCallId: 'rc-1', parentCallId: 'rc-1', subCallId: 'rc-1:ptc:1', name: 'mcp_call', isError: false, content: [{ type: 'text', text: 'ok' }] } },
    { type: 'tool/ptc-dispatch-start', time: 20, data: { rootCallId: 'rc-1', parentCallId: 'rc-1', subCallId: 'rc-1:ptc:1', name: 'mcp_call', arguments: { name: 'mcp__linear__list', arguments: { query: 'sprint' } } } },
    { type: 'tool/call', time: 10, data: { callId: 'rc-1', name: 'run_code', arguments: JSON.stringify({ code: '...', description: 'Inspect sprint & edit app' }) } },
  ]
  const trail = await extractToolTrail(eventsNewestFirst, {
    redact: s => String(s).replace(/TOP_SECRET_123/g, '[REDACTED]'),
    clock: t => `t${t}`,
  })
  assert.deepEqual(trail, [
    '- [t10] run_code(Inspect sprint & edit app) -> ok [call_id: rc-1]',
    '- [t20] mcp__linear__list(sprint) -> ok [call_id: rc-1:ptc:1]',
    '- [t30] edit(src/app.js) -> error: secret=[REDACTED] conflict [call_id: rc-1:ptc:2]',
    '- [t50] mcp__github__get_issue(auth bug) -> ok [call_id: mc-1]',
  ])
})

// ---------------------------------------------------------------------------
// 6a. B3 P2: steer.js tracks job_kill / job_output via ptc-dispatch events
// ---------------------------------------------------------------------------

test('B3 P2: steer.js tracks job_kill and job_output dispatched via tool/ptc-dispatch-start and tool/ptc-dispatch', async (t) => {
  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  const followups = []
  const session = { id: 'dm-steer-ptc', header: { cwd: tmpdir() } }
  const agent = {
    id: 'dm-steer-ptc',
    status: 'idle',
    session,
    inbox: { nextStep: [], nextTurn: [], prepend() {}, append() {}, remove: () => false },
    followup: msg => followups.push(msg),
    inject: msg => followups.push(msg),
    send() {},
    cancel() {},
  }
  const agents = new Map([['dm-steer-ptc', agent]])
  const origGet = ctx.get
  ctx.get = name => (name === 'agents' ? agents : origGet(name))

  const rt = {
    ctx,
    state: { prefs: { backgroundAfterSec: 5 } },
    chatOwners: new Map([['dm-steer-ptc', 'b1']]),
    groupOwners: new Map(),
    taskOwners: new Map(),
    live: new Map(),
    isBotSession: id => id === 'dm-steer-ptc',
    warn() {},
  }
  installSteer(rt)
  const emit = (type, data) => {
    for (const fn of ctx.listeners.get('session/event') ?? []) {
      fn(session, { type, data, seq: 1, time: Date.now() })
    }
  }

  // Register a job then simulate job_kill via nested PTC (arguments as plain object!).
  emit('job/registered', { jobId: 'job-ptc-1', toolCall: { callId: 'call-bg-1' } })
  emit('tool/ptc-dispatch-start', {
    rootCallId: 'rc-1',
    parentCallId: 'rc-1',
    subCallId: 'rc-1:ptc:1',
    name: 'job_kill',
    arguments: { job_id: 'job-ptc-1' },
  })
  emit('tool/ptc-dispatch', {
    rootCallId: 'rc-1',
    parentCallId: 'rc-1',
    subCallId: 'rc-1:ptc:1',
    name: 'job_kill',
    arguments: { job_id: 'job-ptc-1' },
    isError: false,
    content: [{ type: 'text', text: 'killed' }],
  })
  // Settling the killed job must not throw and should track cleanly.
  emit('job/settled', { jobId: 'job-ptc-1', status: 'killed', toolCall: { callId: 'call-bg-1' } })

  // Register and exercise job_output via nested PTC (string content + terminal status).
  emit('job/registered', { jobId: 'job-ptc-2', toolCall: { callId: 'call-bg-2' } })
  emit('tool/ptc-dispatch-start', {
    rootCallId: 'rc-2',
    parentCallId: 'rc-2',
    subCallId: 'rc-2:ptc:1',
    name: 'job_output',
    arguments: { job_id: 'job-ptc-2', wait: true },
  })
  emit('tool/ptc-dispatch', {
    rootCallId: 'rc-2',
    parentCallId: 'rc-2',
    subCallId: 'rc-2:ptc:1',
    name: 'job_output',
    isError: false,
    content: '[status: completed, exitCode: 0]\nall green',
  })
  assert.equal(followups.length, 0)
})

// ---------------------------------------------------------------------------
// 6b. B3 P2: api/runs.js emits nested ptc-dispatch on SSE and skips replace tool/result
// ---------------------------------------------------------------------------

test('B3 P2: api/runs.js emits nested ptc-dispatch SSE events for single-Bot and group runs and skips replace tool/result', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-runs-ptc-sse-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    bots: {
      b1: { id: 'b1', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1 },
      b2: { id: 'b2', name: 'Analyst', role: 'Research', instructions: '', createdAt: 2 },
    },
    rooms: {
      r1: { id: 'r1', name: 'Team', named: true, members: ['b1', 'b2'], admin: 'b1', mode: 'everyone', sessions: { b1: 'g_b1', b2: 'g_b2' }, log: [], seq: 0, createdAt: 3 },
    },
    exchanges: [],
    exchangeTurns: {},
    revision: 1,
  }))

  let seq = 10
  const sessions = new Map()
  const agents = new Map()
  const ensureSession = sid => {
    if (!sessions.has(sid)) {
      const s = { id: sid, seq: 1, snapshotEvents: () => [], requestHeader: () => ({ config: { provider: 'mock' } }), header: { cwd: home } }
      sessions.set(sid, s)
      agents.set(sid, { id: sid, session: s, status: 'idle', followup() {}, steer() {}, cancel() {} })
    }
    return sessions.get(sid)
  }

  let ctx
  const emitSessionEvent = (sid, event) => {
    const s = ensureSession(sid)
    s.seq = Math.max(s.seq, (event.seq ?? 0) + 1)
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      listener(s, event)
    }
  }
  ctx = fakeContext({ services: { agents } })
  ctx.sessionController = {
    resolveAgent: async sid => ({ agent: (ensureSession(sid), agents.get(sid)) }),
    prompt: async ({ sessionId, requestId, content }) => {
      if (sessionId === 'b1') {
        emitSessionEvent('b1', { type: 'turn/start', seq: ++seq, time: Date.now(), data: { turn: 1 } })
        emitSessionEvent('b1', { type: 'user/message', seq: ++seq, time: Date.now(), data: { content, source: { kind: 'user', rpcId: requestId } } })
        setTimeout(() => {
          emitSessionEvent('b1', { type: 'tool/call', seq: ++seq, time: Date.now(), data: { turn: 1, callId: 'rc-1', name: 'run_code' } })
          emitSessionEvent('b1', { type: 'tool/ptc-dispatch-start', seq: ++seq, time: Date.now(), data: { rootCallId: 'rc-1', parentCallId: 'rc-1', subCallId: 'rc-1:ptc:1', name: 'read' } })
          emitSessionEvent('b1', { type: 'tool/ptc-dispatch', seq: ++seq, time: Date.now(), data: { rootCallId: 'rc-1', parentCallId: 'rc-1', subCallId: 'rc-1:ptc:1', name: 'read', isError: false } })
          emitSessionEvent('b1', { type: 'tool/result', seq: ++seq, time: Date.now(), surfaceOp: 'append', data: { turn: 1, message: { toolCallId: 'rc-1' } } })
          // Pruned replacement tool/result must NOT emit a duplicate SSE tool.result!
          emitSessionEvent('b1', { type: 'tool/result', seq: ++seq, time: Date.now(), surfaceOp: { op: 'replace', startSeq: 12, endSeq: 12 }, data: { turn: 1, message: { toolCallId: 'rc-pruned-old' } } })
          emitSessionEvent('b1', { type: 'assistant/message', seq: ++seq, time: Date.now(), data: { turn: 1, message: { content: [{ type: 'text', text: 'Done!' }] } } })
          emitSessionEvent('b1', { type: 'turn/end', seq: ++seq, time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
        }, 10)
      }
      return { ok: true }
    },
    page: async () => ({ records: [] }),
    selectModel: async () => {},
  }
  ctx.llm = { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) }
  ctx.workspaceRegistry = { get: () => undefined, resolveByPath: async () => undefined, create: async p => ({ id: 'w1', path: p }), archiveSession: async () => {} }
  ctx.sessions = { flush: async () => {} }

  const rt = createRuntime(ctx, { home, memoryReview: false, events: { disableTimers: true } })
  t.after(async () => {
    await rt.apiServer?.stop?.()
    await rt.ledger?.flush?.()
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  await rt.load()
  const view = await rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const key = await rt.apiEndpoint('api-token-create', {
    name: 'test',
    scopes: ['read', 'message', 'event:ingest', 'memory:write', 'approval', 'team:manage'],
    confirmHighRisk: true,
    targetScope: 'all_public',
  })
  const auth = { Authorization: `Bearer ${key.token}` }

  // 1) Single-Bot SSE stream emits nested ptc-dispatch and skips replacement tool/result.
  const res = await fetch(`${view.baseUrl}/v1/bots/b1/messages`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify({ text: 'Run code', stream: true }),
  })
  assert.equal(res.status, 200)
  const parseSse = sse => sse.split('\n\n').filter(b => b.includes('event: ')).map(b => {
    const lines = b.split('\n')
    const ev = lines.find(l => l.startsWith('event: '))?.slice(7)
    const dataLine = lines.find(l => l.startsWith('data: '))?.slice(6)
    return { event: ev, data: dataLine ? JSON.parse(dataLine) : null }
  })
  const frames = parseSse(await res.text())
  const toolCalls = frames.filter(f => f.event === 'tool.call').map(f => f.data)
  const toolResults = frames.filter(f => f.event === 'tool.result').map(f => f.data)
  assert.ok(toolCalls.some(c => c.callId === 'rc-1:ptc:1' && c.name === 'read' && c.parentCallId === 'rc-1'))
  assert.ok(toolResults.some(r => r.callId === 'rc-1:ptc:1' && r.parentCallId === 'rc-1'))
  assert.equal(toolResults.some(r => r.callId === 'rc-pruned-old'), false, 'replacement tool/result must not emit SSE tool.result')

  // 2) Group-member SSE stream also emits nested ptc-dispatch and skips replacement tool/result.
  const origPrompt = ctx.sessionController.prompt
  ctx.sessionController.prompt = async (req) => {
    if (req.sessionId === 'r1') {
      const room = rt.roomOf('r1')
      let activeFlag = true
      rt.roomActive = () => activeFlag
      rt.roomWorkView = () => (activeFlag ? { r1: [{ botId: 'b1' }] } : {})
      emitSessionEvent('r1', { type: 'turn/start', seq: ++seq, time: Date.now(), data: { turn: 1 } })
      emitSessionEvent('r1', { type: 'user/message', seq: ++seq, time: Date.now(), data: { content: req.content, source: { kind: 'user', rpcId: req.requestId } } })
      setTimeout(() => {
        emitSessionEvent('r1', { type: 'tool/call', seq: ++seq, time: Date.now(), data: { turn: 1, callId: 'rel-1', name: 'group_relay' } })
        rt.roomInbox.delete('r1')
        emitSessionEvent('r1', { type: 'tool/result', seq: ++seq, time: Date.now(), surfaceOp: 'append', data: { turn: 1, message: { toolCallId: 'rel-1', content: [{ type: 'text', text: '{"from":1,"anchor":"a"}' }] } } })
        emitSessionEvent('r1', { type: 'turn/end', seq: ++seq, time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
        emitSessionEvent('g_b1', { type: 'turn/start', seq: ++seq, time: Date.now(), data: { turn: 1 } })
        emitSessionEvent('g_b1', { type: 'tool/ptc-dispatch-start', seq: ++seq, time: Date.now(), data: { rootCallId: 'gm-rc-1', parentCallId: 'gm-rc-1', subCallId: 'gm-rc-1:ptc:1', name: 'grep' } })
        emitSessionEvent('g_b1', { type: 'tool/ptc-dispatch', seq: ++seq, time: Date.now(), data: { rootCallId: 'gm-rc-1', parentCallId: 'gm-rc-1', subCallId: 'gm-rc-1:ptc:1', name: 'grep', isError: false } })
        emitSessionEvent('g_b1', { type: 'tool/result', seq: ++seq, time: Date.now(), surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 }, data: { turn: 1, message: { toolCallId: 'gm-pruned-old' } } })
        rt.logRoom(room, { botId: 'b1', who: 'Chief', text: 'Group member done.' })
        activeFlag = false
        emitSessionEvent('g_b1', { type: 'turn/end', seq: ++seq, time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } })
        rt.publishFeed?.('room', { roomId: 'r1' })
      }, 15)
      return { ok: true }
    }
    return origPrompt(req)
  }
  const grpRes = await fetch(`${view.baseUrl}/v1/groups/r1/messages`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify({ text: 'Group run', stream: true }),
  })
  assert.equal(grpRes.status, 200)
  const grpFrames = parseSse(await grpRes.text())
  const grpCalls = grpFrames.filter(f => f.event === 'tool.call').map(f => f.data)
  const grpResults = grpFrames.filter(f => f.event === 'tool.result').map(f => f.data)
  assert.ok(grpCalls.some(c => c.botId === 'b1' && c.callId === 'gm-rc-1:ptc:1' && c.name === 'grep' && c.parentCallId === 'gm-rc-1'))
  assert.ok(grpResults.some(r => r.botId === 'b1' && r.callId === 'gm-rc-1:ptc:1' && r.parentCallId === 'gm-rc-1'))
  assert.equal(grpResults.some(r => r.callId === 'gm-pruned-old'), false, 'group member replacement tool/result must not emit SSE tool.result')
})

// ---------------------------------------------------------------------------
// 6c. B3 P2: chat-index.js unpacks mcp_call into inner mcp__* name and file/arg meta
// ---------------------------------------------------------------------------

test('B3 P2: chat-index unpacks mcp_call under inner mcp__* targetName and extracts nested file metadata', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-chat-index-mcp-'))
  const events = [
    {
      seq: 0,
      time: 100,
      type: 'tool/call',
      data: {
        callId: 'tc-mcp-1',
        name: 'mcp_call',
        arguments: JSON.stringify({
          name: 'mcp__github__get_file',
          arguments: { path: 'src/auth/token.js', query: 'verifyToken' },
        }),
      },
    },
    {
      seq: 1,
      time: 101,
      type: 'tool/result',
      surfaceOp: 'append',
      data: {
        message: {
          toolCallId: 'tc-mcp-1',
          isError: false,
          content: [{ type: 'text', text: 'export function verifyToken() {}' }],
        },
      },
    },
    {
      seq: 2,
      time: 102,
      type: 'tool/call',
      data: {
        callId: 'tc-mcp-invalid',
        name: 'mcp_call',
        arguments: JSON.stringify({ name: 'bash', arguments: { command: 'ls' } }),
      },
    },
    {
      seq: 3,
      time: 103,
      type: 'tool/result',
      surfaceOp: 'append',
      data: {
        message: {
          toolCallId: 'tc-mcp-invalid',
          isError: true,
          content: [{ type: 'text', text: 'mcp_call only invokes MCP tools' }],
        },
      },
    },
  ]
  const disposers = []
  const rt = {
    home,
    ctx: {
      effect: fn => disposers.push(fn()),
      sessionController: { page: async () => ({ records: events.map(event => ({ event })), hasMore: false }) },
    },
    partsOf: () => [{ sessionId: 's1', number: 1, startedAt: 0 }],
    resolveAgent: async () => ({ session: { seq: events.length } }),
    historyEntry: () => undefined,
    clock: time => String(time),
    warn: (...args) => assert.fail(args.join(' ')),
  }
  t.after(async () => {
    for (const close of disposers) await close()
    rmSync(home, { recursive: true, force: true })
  })
  installChatIndex(rt)

  // Search by inner MCP tool name AND nested file path!
  const byTool = await rt.searchToolsOwnChat('b', { tool: 'mcp__github__get_file', file: 'src/auth/token.js' })
  assert.equal(byTool.lines.length, 1)
  assert.match(byTool.lines[0], /mcp__github__get_file/)
  assert.match(byTool.lines[0], /tc-mcp-1/)

  // Invalid non-mcp__ target stays indexed as `mcp_call` (no spoofing as `bash`).
  const nonMcp = await rt.searchToolsOwnChat('b', { tool: 'bash' })
  assert.equal(nonMcp.lines.length, 0)
  const rawInvalid = await rt.searchToolsOwnChat('b', { tool: 'mcp_call' })
  assert.equal(rawInvalid.lines.length, 1)
  assert.match(rawInvalid.lines[0], /tc-mcp-invalid/)

  // Verify SQLite columns directly.
  const db = new DatabaseSync(join(home, 'chat-index.sqlite'))
  try {
    const row = db.prepare('SELECT name, args, files FROM tool_outputs WHERE call_id = ?').get('tc-mcp-1')
    assert.equal(row?.name, 'mcp__github__get_file')
    assert.match(row?.files ?? '', /src\/auth\/token\.js/)
  } finally {
    db.close()
  }
})

// ---------------------------------------------------------------------------
// 6d. B3 P2: provider-gate.js downgrades background DM turns (event/schedule/code-mode)
//     from priority 0 to priority 1 so live human DMs jump ahead under congestion
// ---------------------------------------------------------------------------

test('B3 P2: provider-gate prioritizes interactive human DM ahead of Watch event, schedule, and code-mode DM turns under congestion', async (t) => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)

  const dmHuman = SessionId('dm-human')
  const dmWatch = SessionId('dm-watch')
  const dmSchedule = SessionId('dm-schedule')
  const dmCodeMode = SessionId('dm-codemode')
  const dmBlocker1 = SessionId('dm-blocker-1')
  const dmBlocker2 = SessionId('dm-blocker-2')

  const chatOwners = new Map([
    [dmHuman, 'b-human'],
    [dmWatch, 'b-watch'],
    [dmSchedule, 'b-schedule'],
    [dmCodeMode, 'b-codemode'],
    [dmBlocker1, 'b-block1'],
    [dmBlocker2, 'b-block2'],
  ])

  const admissionOrder = []
  const blockersEntered = Promise.withResolvers()
  const releaseBlocker1 = Promise.withResolvers()
  const releaseBlocker2 = Promise.withResolvers()
  let blockerCount = 0

  class CongestionAdapter extends LlmAdapter {
    providerRetryPolicy = () => resolveRetryPolicy({ mode: 'normal', maxRetries: 0, backoff: fastBackoff }, 'shared-relay')
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
    }
    async *stream(options) {
      const sid = options.sessionId
      if (sid === dmBlocker1 || sid === dmBlocker2) {
        blockerCount += 1
        if (blockerCount === 2) blockersEntered.resolve()
        if (sid === dmBlocker1) {
          await releaseBlocker1.promise
          // Trigger TIMEOUT under peakConcurrency === 2 -> tightens provider limit to 1!
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'overloaded' } } }
          return
        }
        await releaseBlocker2.promise
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'ok' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      admissionOrder.push(sid)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  ctx.llm.registerAdapter(['shared-relay'], new CongestionAdapter())
  await ctx.plugin(llmRetry).await()
  const rt = {
    ctx,
    state: { bots: {}, rooms: {}, questions: {}, views: {}, exchangeTurns: {} },
    chatOwners,
    groupOwners: new Map(),
    taskOwners: new Map(),
    isBotSession: id => chatOwners.has(id),
    isLocalAgentRoute: () => false,
    ownRequest: () => false,
    warn() {},
    config: { llmRetryBackoff: fastBackoff },
  }
  installModels(rt)
  installProviderGate(rt)
  const harness = await mountAgentLoopTestHarness(ctx)

  const agents = Object.fromEntries(await Promise.all(
    [dmHuman, dmWatch, dmSchedule, dmCodeMode, dmBlocker1, dmBlocker2].map(async sid => [
      sid,
      await harness.create(sid, { provider: 'shared-relay', model: 'm' }),
    ]),
  ))

  // Step 1: induce concurrency=2 TIMEOUT so provider limit tightens to 1 while dmBlocker2 still holds the 1 slot.
  agents[dmBlocker1].followup(createUserMessage({ content: [{ type: 'text', text: 'b1' }], source: { kind: 'user' } }))
  agents[dmBlocker2].followup(createUserMessage({ content: [{ type: 'text', text: 'b2' }], source: { kind: 'user' } }))
  await blockersEntered.promise
  releaseBlocker1.resolve()
  await agents[dmBlocker1].whenIdle()
  assert.equal(rt.providerGateSnapshot()['shared-relay'].limit, 1)

  // Step 2: while dmBlocker2 holds the single slot, queue background DMs FIRST, then human DM LAST!
  agents[dmWatch].followup(createUserMessage({
    content: [{ type: 'text', text: 'Watch alert' }],
    source: { kind: SOURCE_KIND, form: 'event', role: 'event', eventId: 'ev-1' },
  }))
  agents[dmSchedule].followup(createUserMessage({
    content: [{ type: 'text', text: 'Scheduled tick' }],
    source: { kind: 'schedule' },
  }))
  agents[dmCodeMode].followup(createUserMessage({
    content: [{ type: 'text', text: '[Background script rc-1 completed]' }],
    source: { kind: 'code-mode', internal: true },
  }))
  // Wait briefly so all 3 background DMs are queued before human arrives.
  const waitQueued = Date.now() + 2_000
  while (rt.providerGateSnapshot()['shared-relay'].queued < 3 && Date.now() < waitQueued) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(rt.providerGateSnapshot()['shared-relay'].queued, 3)

  // Now enqueue live human DM (also verifying REPLY_KIND stays interactive).
  agents[dmHuman].followup(createUserMessage({
    content: [{ type: 'text', text: 'Human question' }],
    source: { kind: REPLY_KIND },
  }))
  const waitFour = Date.now() + 2_000
  while (rt.providerGateSnapshot()['shared-relay'].queued < 4 && Date.now() < waitFour) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }

  // Release the blocker: human DM MUST be admitted FIRST ahead of all 3 background DMs!
  releaseBlocker2.resolve()
  await Promise.all(Object.values(agents).map(a => a.whenIdle()))
  assert.equal(admissionOrder[0], dmHuman, `expected human DM first, got order: ${JSON.stringify(admissionOrder)}`)
  assert.deepEqual(admissionOrder.slice(1), [dmWatch, dmSchedule, dmCodeMode])
})

// ---------------------------------------------------------------------------
// 7. B4 P2: ScriptSessionStore bounded tombstones + SessionCatalogLock forgetSession
// ---------------------------------------------------------------------------

test('B4 P2: ScriptSessionStore bounds deleted-key tombstones with monotonic deleteEpoch while preserving OCC conflict detection', () => {
  const store = new ScriptSessionStore({ maxKeys: 16 })

  // Seed key-0 and capture an overlapping transaction before churn evicts its tombstone.
  const seed = store.beginTransaction()
  seed.set('key-0', { v: 1 })
  seed.commit()
  const staleExpected = new Map([['key-0', store.revisionOf('key-0')]])

  // Churn 1,200 distinct create -> delete cycles.
  const del0 = store.beginTransaction()
  del0.delete('key-0')
  del0.commit()
  for (let i = 1; i <= 1200; i += 1) {
    const k = `ephemeral-${i}`
    const tx1 = store.beginTransaction()
    tx1.set(k, i)
    tx1.commit()
    const tx2 = store.beginTransaction()
    tx2.delete(k)
    tx2.commit()
  }

  // `_revisions` stays strictly bounded (<= maxTombstones + live entries) and deleteEpoch advanced.
  assert.ok(store._revisions.size <= 512, `expected bounded _revisions, got ${store._revisions.size}`)
  assert.ok(store.defaultRevision() > 0, 'evicting tombstones must advance monotonic deleteEpoch')

  // Overlapping transaction from before eviction STILL detects OCC conflict (no ABA bug!).
  const staleTx = store.beginTransaction({ expectedRevisions: staleExpected })
  staleTx.set('key-0', { v: 2 })
  assert.throws(() => staleTx.commit(), /Store conflict on key "key-0"/)

  // Fresh transaction using current `revisionsSnapshot` + `defaultRevision()` commits cleanly!
  const snap = store.revisionsSnapshot()
  const floor = store.defaultRevision()
  const freshTx = store.beginTransaction({
    expectedRevisions: new Map([
      ['key-0', snap.get('key-0') ?? floor],
      ['brand-new', snap.get('brand-new') ?? floor],
    ]),
  })
  freshTx.set('key-0', { v: 3 })
  freshTx.set('brand-new', { ok: true })
  freshTx.commit()
  assert.deepEqual(store.get('key-0'), { v: 3 })
  assert.deepEqual(store.get('brand-new'), { ok: true })
})

test('B4 P2: SessionCatalogLock.forgetSession and CodeModeExecutor agent/disposed prevent unbounded _invalidations growth', async (t) => {
  const lock = new SessionCatalogLock()
  lock.lockOrGet('s1', () => ({ mode: 'layered', topLevelNames: ['run_code'], staticSdkText: 'sdk' }))
  lock.unlockTools('s1', ['read'])
  lock.invalidateOnBoundary('s1', 'compaction')
  assert.ok(lock.lastInvalidation('s1'))

  assert.equal(lock.forgetSession('s1'), true)
  assert.equal(lock.lastInvalidation('s1'), null)
  assert.equal(lock.isLocked('s1'), false)
  assert.deepEqual(lock.unlockedTools('s1'), [])
  assert.equal(lock.forgetSession('s1'), false)

  // Wired through CodeModeRegistry on agent/disposed (preserving shared 'section' lock).
  const ctx = fakeContext()
  ctx.tools = { setRoot: () => () => {} }
  const executor = new CodeModeRegistry(ctx, { mode: 'layered' })
  t.after(async () => {
    executor.dispose()
    await ctx.dispose()
  })
  executor.catalogLock.lockOrGet('section', () => ({ mode: 'layered', topLevelNames: ['run_code'], staticSdkText: 's' }))
  executor.catalogLock.lockOrGet('ephemeral-s', () => ({ mode: 'layered', topLevelNames: ['run_code'], staticSdkText: 's' }))
  executor.invalidatePrefixLock('ephemeral-s', 'compaction')
  assert.ok(executor.catalogLock.lastInvalidation('ephemeral-s'))

  for (const fn of ctx.listeners.get('agent/disposed') ?? []) {
    fn({ agent: { id: 'ephemeral-s', session: { id: 'ephemeral-s' } } })
  }
  assert.equal(executor.catalogLock.lastInvalidation('ephemeral-s'), null)
  assert.ok(executor.catalogLock.lastInvalidation('section'), 'disposing one session must not erase shared section invalidation')
})

// ---------------------------------------------------------------------------
// 8. Dual-review P1 #1: Non-persisted in-process `ds-bot/ptc-dispatch` preserves
//    `#W` work ownership of background `create_session`/`close_session`, `steer.js`
//    job tracking, and `api/runs.js` SSE without writing out-of-turn v4 log rows
// ---------------------------------------------------------------------------

test('PR #4709 P1-1: background run_code create_session after turn/end avoids v4 log corruption AND preserves #W work ownership via ds-bot/ptc-dispatch', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-p1-bg-work-owner-'))
  const storageRoot = join(home, 'sessions')
  mkdirSync(storageRoot, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['a'],
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
      b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
    },
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 0,
  }))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const turn1Ended = Promise.withResolvers()
  const bgDone = Promise.withResolvers()
  const inProcessDispatches = []
  let bgJobRunning = true

  const { root, agents, tools } = await bootRealSessionRuntime(t, {
    storageRoot,
    onTurn: (step) => {
      // Step 1: foreground in-turn run_code (verifies zero duplicate ds-bot/ptc-dispatch when persisted)
      if (step === 1) {
        return {
          toolCall: {
            id: 'rc-in-turn-1',
            name: 'run_code',
            args: {
              code: 'return await tools.in_turn_probe({ note: "sync" })',
              description: 'in-turn probe',
            },
          },
        }
      }
      // Step 2: background run_code that waits until Turn 1 closes, then invokes create_session
      if (step === 2) {
        return {
          toolCall: {
            id: 'rc-bg-work-1',
            name: 'run_code',
            args: {
              code: [
                '// @script: {"startInBackground": true}',
                'await tools.gate_bg({})',
                'return await tools.create_session({ title: "bg-ptc-review", prompt: "review patch" })',
              ].join('\n'),
              description: 'background create_session',
            },
          },
        }
      }
      return { text: 'Launched background review script.' }
    },
  })

  tools.register(defineTool({
    name: 'in_turn_probe',
    description: 'Synchronous in-turn probe',
    parameters: { note: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    execute: async ({ note }) => `probed:${note}`,
  }))
  tools.register(defineTool({
    name: 'gate_bg',
    description: 'Pause background script until Turn 1 ends',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    execute: async () => {
      await turn1Ended.promise
      return 'turn1-closed'
    },
  }))
  tools.register(defineTool({
    name: 'create_session',
    description: 'Create a child review session',
    parameters: {
      title: { type: 'string', required: true },
      prompt: { type: 'string', required: true },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }],
    },
    execute: async () => ({ session_id: 'bg-ptc-child-1', status: 'running' }),
  }))

  const stubAgents = new Map()
  const stubAgentOf = (sid) => {
    if (!stubAgents.has(sid)) {
      const calls = []
      stubAgents.set(sid, {
        id: sid,
        status: 'idle',
        session: { id: sid, requestHeader: () => undefined, deriveMessages: () => [] },
        calls,
        followup(msg) { calls.push(['followup', msg]) },
        steer(msg) { calls.push(['steer', msg]) },
        inject(msg) { calls.push(['inject', msg]) },
        cancel(cause) { calls.push(['cancel', cause]) },
        async whenIdle() {},
        inbox: { nextStep: [], nextTurn: [], remove: () => false },
      })
    }
    return stubAgents.get(sid)
  }

  root.provide('connection', { fetch: { register: () => () => {} }, listen: () => () => {} })
  root.provide('workspaceRegistry', {
    get: () => undefined,
    resolveByPath: async () => undefined,
    create: async p => ({ id: 'w1', path: p }),
    archiveSession: async () => {},
  })
  root.provide('sessionTitle', { rename: async () => {} })
  root.provide('sessionController', {
    create: async () => ({ sessionId: 's1' }),
    resolveAgent: async sid => ({ agent: agents.get(sid) ?? stubAgentOf(sid) }),
    selectModel: async () => {},
    page: async () => ({ records: [], hasMore: false }),
  })

  const sessionIdB = SessionId('b')
  const { agent: agentB } = await agents.create({
    sessionId: sessionIdB,
    agentOptions: { provider: 'mock', model: 'm' },
    meta: { cwd: home },
  })

  let executor
  const fiber = root.plugin({
    name: 'test-p1-bg-work-owner',
    inject: codeModePlugin.inject,
    apply(child) {
      const scope = createScope(child, scopeOf(agentB.ctx))
      executor = codeModePlugin.apply(scope.ctx, { mode: 'layered', dryRunPreflight: false }, {
        logDir: join(home, 'logs'),
        onBackgroundComplete: () => bgDone.resolve(),
      })
    },
  })
  await fiber
  t.after(async () => {
    executor?.disposeSync?.()
    await fiber.dispose()
  })

  const rt = createRuntime(root, { home, memoryReview: false, events: { disableTimers: true } })
  t.after(async () => {
    await rt.ledger?.flush?.()
  })
  await rt.load()
  const origRunningJobs = rt.runningJobs
  rt.runningJobs = sid => (sid === 'b' && bgJobRunning ? [{ id: 'bg-ptc-job', status: 'running' }] : (origRunningJobs?.(sid) ?? []))
  root.on('ds-bot/ptc-dispatch', payload => inProcessDispatches.push(payload))

  // Delegate tracked work #W1 from Chief (a) -> Writer (b).
  const delegateTool = rt.teamTools.find(d => d.name === 'delegate_work')
  const receipt = await delegateTool.execute(
    { to: 'Writer', goal: 'Run background create_session', deliver_to: 'me' },
    { agent: { id: 'a' } },
  )
  assert.match(receipt, /^Delegated work #W1 to Writer\./)
  const w1 = rt.coordDb.listWorks({ botId: 'b' }).find(w => w.kind !== 'foreground')
  const workId = w1?.workId
  assert.ok(workId, 'tracked #W1 work must exist')

  // Wait for Turn 1 on Writer (real DSH agent) to complete cleanly (`step/end`, `turn/end`).
  await agentB.whenIdle()
  assert.equal(rt.coordDb.getWork(workId).status, 'waiting', '#W1 must stay waiting on background job')
  assert.equal(rt.activeWorkIdOf('b'), undefined, 'active work claim must be cleared after Turn 1 closes')

  // Verify the in-turn `in_turn_probe` WAS persisted and emitted ZERO `ds-bot/ptc-dispatch` duplicates!
  const persistedInTurn = agentB.session.snapshotEvents().filter(
    e => (e.type === 'tool/ptc-dispatch-start' || e.type === 'tool/ptc-dispatch') && e.data?.name === 'in_turn_probe',
  )
  assert.equal(persistedInTurn.length, 2, 'in-turn probe must persist start+end to v4 session log')
  assert.equal(
    inProcessDispatches.some(p => p.data?.name === 'in_turn_probe'),
    false,
    'persisted in-turn dispatches must NOT also emit ds-bot/ptc-dispatch',
  )

  // Now allow the background script to execute `create_session` AFTER Turn 1 has ended!
  turn1Ended.resolve()
  await bgDone.promise
  // Allow async logWork task to emit the non-persisted end notification.
  const waitEnd = Date.now() + 2_000
  while (!inProcessDispatches.some(p => p.type === 'tool/ptc-dispatch' && p.data?.name === 'create_session') && Date.now() < waitEnd) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }

  // (a) NO out-of-turn `tool/ptc-dispatch*` events persisted after Turn 1's `turn/end`!
  const allEvents = agentB.session.snapshotEvents()
  const turn1EndSeq = allEvents.find(e => e.type === 'turn/end' && e.data?.turn === 1)?.seq
  assert.ok(Number.isInteger(turn1EndSeq), 'Turn 1 must have a valid turn/end')
  const outOfTurnPtc = allEvents.filter(
    e => e.seq > turn1EndSeq && (e.type === 'tool/ptc-dispatch-start' || e.type === 'tool/ptc-dispatch'),
  )
  assert.deepEqual(outOfTurnPtc, [], 'background create_session must NOT persist out-of-turn ptc-dispatch events')

  // (b) `turns.js` preserved `#W1` work ownership via `ds-bot/ptc-dispatch` + `ptcCallWorkOwner`!
  assert.ok(
    inProcessDispatches.some(p => p.type === 'tool/ptc-dispatch-start' && p.data?.name === 'create_session' && p.data?.rootCallId === 'rc-bg-work-1'),
    'must emit non-persisted tool/ptc-dispatch-start for background create_session',
  )
  assert.ok(
    inProcessDispatches.some(p => p.type === 'tool/ptc-dispatch' && p.data?.name === 'create_session' && p.data?.rootCallId === 'rc-bg-work-1'),
    'must emit non-persisted tool/ptc-dispatch for background create_session',
  )
  assert.equal(rt.hasDispatchedSessions('b', workId), true, '#W1 must own the background-dispatched child session')
  assert.deepEqual(rt.dispatchedSessionsForWork('b', workId), ['bg-ptc-child-1'])
  assert.equal(rt.coordDb.getWork(workId).meta?.dispatchedSessions?.[0]?.childSessionId, 'bg-ptc-child-1')
  assert.equal(rt.state.foregroundDispatchedSessions?.['bg-ptc-child-1'], undefined, 'must NOT be misclassified as foreground')
  bgJobRunning = false
  assert.equal(rt.coordDb.getWork(workId).status, 'waiting', '#W1 stays waiting on bg-ptc-child-1 after bg job ends')

  // (c) On-disk v4 log is 100% valid and cold resume succeeds cleanly!
  await root.sessions.flush(agentB.session)
  const { location } = await root.sessionPersistence.stat(sessionIdB)
  await root.fiber.dispose()

  const parsedLog = parseSessionLogBuffer(readFileSync(location.path))
  const diag = diagnoseV4Log(parsedLog.header, parsedLog.events)
  assert.equal(diag.valid, true, `expected 0 v4 violations, got: ${JSON.stringify(diag.violations)}`)

  const resumed = await bootRealSessionRuntime(t, { storageRoot, onTurn: () => ({ text: 'Resumed healthy.' }) })
  const { agent: coldAgent } = await resumed.agents.resume({
    resumeSessionId: sessionIdB,
    agentOptions: { provider: 'mock', model: 'm' },
  })
  assert.ok(coldAgent.session.deriveMessages().some(m => m.role === 'assistant' && m.content[0]?.text === 'Launched background review script.'))
})

test('PR #4709 P1-1: steer.js and api/runs.js observe non-persisted ds-bot/ptc-dispatch events cleanly without cross-turn leak', async (t) => {
  // 1) steer.js tracks job_kill / job_output over non-persisted ds-bot/ptc-dispatch.
  const steerCtx = fakeContext()
  t.after(() => steerCtx.dispose())
  const steerSession = { id: 'dm-steer-inproc', header: { cwd: tmpdir() } }
  const steerAgent = {
    id: 'dm-steer-inproc',
    status: 'idle',
    session: steerSession,
    inbox: { nextStep: [], nextTurn: [], prepend() {}, append() {}, remove: () => false },
    followup() {},
    inject() {},
    send() {},
    cancel() {},
  }
  const origSteerGet = steerCtx.get
  steerCtx.get = name => (name === 'agents' ? new Map([['dm-steer-inproc', steerAgent]]) : origSteerGet(name))
  installSteer({
    ctx: steerCtx,
    state: { prefs: { backgroundAfterSec: 5 } },
    chatOwners: new Map([['dm-steer-inproc', 'b1']]),
    groupOwners: new Map(),
    taskOwners: new Map(),
    live: new Map(),
    isBotSession: id => id === 'dm-steer-inproc',
    warn() {},
  })
  for (const fn of steerCtx.listeners.get('session/event') ?? []) {
    fn(steerSession, { type: 'job/registered', data: { jobId: 'job-inproc-1', toolCall: { callId: 'call-1' } }, seq: 1, time: Date.now() })
  }
  for (const fn of steerCtx.listeners.get('ds-bot/ptc-dispatch') ?? []) {
    fn({
      sessionId: 'dm-steer-inproc',
      type: 'tool/ptc-dispatch-start',
      time: Date.now(),
      originTurn: 1,
      data: { rootCallId: 'rc-1', parentCallId: 'rc-1', subCallId: 'rc-1:ptc:kill', name: 'job_kill', arguments: { job_id: 'job-inproc-1' } },
    })
    fn({
      sessionId: 'dm-steer-inproc',
      type: 'tool/ptc-dispatch',
      time: Date.now(),
      originTurn: 1,
      data: { rootCallId: 'rc-1', parentCallId: 'rc-1', subCallId: 'rc-1:ptc:kill', name: 'job_kill', arguments: { job_id: 'job-inproc-1' }, isError: false, content: [{ type: 'text', text: 'killed' }] },
    })
  }
  for (const fn of steerCtx.listeners.get('session/event') ?? []) {
    fn(steerSession, { type: 'job/settled', data: { jobId: 'job-inproc-1', status: 'killed', toolCall: { callId: 'call-1' } }, seq: 2, time: Date.now() })
  }

  // 2) api/runs.js forwards in-process ds-bot/ptc-dispatch to active group SSE and filters stale originTurn on later chat runs.
  const home = mkdtempSync(join(tmpdir(), 'dsb-runs-inproc-ptc-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    bots: { b1: { id: 'b1', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1 } },
    rooms: {
      r1: { id: 'r1', name: 'Team', named: true, members: ['b1'], admin: 'b1', mode: 'everyone', sessions: { b1: 'g_b1' }, log: [], seq: 0, createdAt: 2 },
    },
    exchanges: [],
    exchangeTurns: {},
    revision: 1,
  }))
  let seq = 10
  const sessions = new Map()
  const agents = new Map()
  const ensureSession = sid => {
    if (!sessions.has(sid)) {
      const s = { id: sid, seq: 1, snapshotEvents: () => [], requestHeader: () => ({ config: { provider: 'mock' } }), header: { cwd: home } }
      sessions.set(sid, s)
      agents.set(sid, { id: sid, session: s, status: 'idle', followup() {}, steer() {}, cancel() {} })
    }
    return sessions.get(sid)
  }
  let ctx
  const emitSessionEvent = (sid, event) => {
    const s = ensureSession(sid)
    s.seq = Math.max(s.seq, (event.seq ?? 0) + 1)
    for (const listener of ctx.listeners.get('session/event') ?? []) listener(s, event)
  }
  const emitInProcessPtc = payload => {
    for (const listener of ctx.listeners.get('ds-bot/ptc-dispatch') ?? []) listener(payload)
  }
  ctx = fakeContext({ services: { agents } })
  ctx.llm = { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) }
  ctx.workspaceRegistry = { get: () => undefined, resolveByPath: async () => undefined, create: async p => ({ id: 'w1', path: p }), archiveSession: async () => {} }
  ctx.sessions = { flush: async () => {} }
  ctx.sessionController = {
    resolveAgent: async sid => ({ agent: (ensureSession(sid), agents.get(sid)) }),
    prompt: async (req) => {
      if (req.sessionId === 'b1') {
        emitSessionEvent('b1', { type: 'turn/start', seq: ++seq, time: Date.now(), data: { turn: 2 } })
        emitSessionEvent('b1', { type: 'user/message', seq: ++seq, time: Date.now(), data: { content: req.content, source: { kind: 'user', rpcId: req.requestId } } })
        setTimeout(() => {
          // Stale background dispatch from Turn 1 must be ignored by Turn 2 chat SSE.
          emitInProcessPtc({
            sessionId: 'b1',
            type: 'tool/ptc-dispatch-start',
            time: Date.now(),
            originTurn: 1,
            data: { rootCallId: 'rc-old', parentCallId: 'rc-old', subCallId: 'rc-old:ptc:1', name: 'stale_tool' },
          })
          // Same-turn in-process dispatch (e.g. post-step) IS emitted on Turn 2 chat SSE.
          emitInProcessPtc({
            sessionId: 'b1',
            type: 'tool/ptc-dispatch-start',
            time: Date.now(),
            originTurn: 2,
            data: { rootCallId: 'rc-2', parentCallId: 'rc-2', subCallId: 'rc-2:ptc:1', name: 'live_tool' },
          })
          emitInProcessPtc({
            sessionId: 'b1',
            type: 'tool/ptc-dispatch',
            time: Date.now(),
            originTurn: 2,
            data: { rootCallId: 'rc-2', parentCallId: 'rc-2', subCallId: 'rc-2:ptc:1', name: 'live_tool', isError: false },
          })
          emitSessionEvent('b1', { type: 'assistant/message', seq: ++seq, time: Date.now(), data: { turn: 2, message: { content: [{ type: 'text', text: 'Ok.' }] } } })
          emitSessionEvent('b1', { type: 'turn/end', seq: ++seq, time: Date.now(), data: { turn: 2, reason: { kind: 'completed' } } })
        }, 10)
      }
      return { ok: true }
    },
    page: async () => ({ records: [] }),
    selectModel: async () => {},
  }
  const rt = createRuntime(ctx, { home, memoryReview: false, events: { disableTimers: true } })
  t.after(async () => {
    await rt.apiServer?.stop?.()
    await rt.ledger?.flush?.()
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  await rt.load()
  const view = await rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  const key = await rt.apiEndpoint('api-token-create', {
    name: 'test-inproc',
    scopes: ['read', 'message'],
    confirmHighRisk: true,
    targetScope: 'all_public',
  })
  const res = await fetch(`${view.baseUrl}/v1/bots/b1/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key.token}`, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify({ text: 'Turn 2 chat', stream: true }),
  })
  assert.equal(res.status, 200)
  const frames = (await res.text()).split('\n\n').filter(b => b.includes('event: ')).map(b => {
    const lines = b.split('\n')
    const ev = lines.find(l => l.startsWith('event: '))?.slice(7)
    const dataLine = lines.find(l => l.startsWith('data: '))?.slice(6)
    return { event: ev, data: dataLine ? JSON.parse(dataLine) : null }
  })
  const calls = frames.filter(f => f.event === 'tool.call').map(f => f.data)
  const results = frames.filter(f => f.event === 'tool.result').map(f => f.data)
  assert.equal(calls.some(c => c.name === 'stale_tool'), false, 'stale originTurn=1 in-process dispatch must not leak into Turn 2 chat SSE')
  assert.ok(calls.some(c => c.callId === 'rc-2:ptc:1' && c.name === 'live_tool' && c.parentCallId === 'rc-2'))
  assert.ok(results.some(r => r.callId === 'rc-2:ptc:1' && r.parentCallId === 'rc-2'))
})

// ---------------------------------------------------------------------------
// 9. Dual-review P1 #2: session-log-repair detects & repairs cross-turn PTC
//    contamination inside open Turn 2 AND post-step/end PTC events before turn/end
// ---------------------------------------------------------------------------

test('PR #4709 P1-2: session-log-repair detects and repairs cross-turn ptc-dispatch inside open Turn 2 while preserving Turn 2 tools, and post-step/end ptc-dispatch before turn/end', async (t) => {
  // --- Case A: Cross-turn contamination ONLY (Turn 1 rc-1 leaks into open Turn 2 Step 1) ---
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-repair-cross-turn-ptc-'))
    const storageRoot = join(home, 'sessions')
    mkdirSync(storageRoot, { recursive: true })
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

    let liveSession
    let injectedCrossTurn = false
    const { root, agents, tools } = await bootRealSessionRuntime(t, {
      storageRoot,
      onTurn: (step) => {
        if (step === 1) return { toolCall: { id: 'rc-1', name: 'echo_tool', args: { text: 't1' } } }
        if (step === 2) return { text: 'Turn 1 complete.' }
        if (step === 3) return { toolCall: { id: 't2-tool', name: 'echo_tool', args: { text: 't2' } } }
        return { text: 'Turn 2 complete.' }
      },
    })
    tools.register(defineTool({
      name: 'echo_tool',
      description: 'Echo',
      parameters: { text: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
      execute: async ({ text }) => {
        if (text === 't2' && liveSession && !injectedCrossTurn) {
          injectedCrossTurn = true
          // Legitimate Turn 2 PTC dispatch (owned by t2-tool in Turn 2) — MUST be preserved!
          liveSession.append('tool/ptc-dispatch-start', {
            rootCallId: 't2-tool',
            parentCallId: 't2-tool',
            subCallId: 't2-tool:ptc:valid',
            name: 'read',
            arguments: { path: 'keep.txt' },
          })
          liveSession.append('tool/ptc-dispatch', {
            rootCallId: 't2-tool',
            parentCallId: 't2-tool',
            subCallId: 't2-tool:ptc:valid',
            name: 'read',
            arguments: { path: 'keep.txt' },
            isError: false,
            content: [{ type: 'text', text: 'legit-turn-2' }],
          })
          // Cross-turn contamination from Turn 1's rc-1 (parent + nested child) inside open Turn 2 Step 1!
          liveSession.append('tool/ptc-dispatch-start', {
            rootCallId: 'rc-1',
            parentCallId: 'rc-1',
            subCallId: 'rc-1:ptc:leak',
            name: 'bash',
            arguments: { command: 'echo leaked' },
          })
          liveSession.append('tool/ptc-dispatch-start', {
            rootCallId: 'rc-1',
            parentCallId: 'rc-1:ptc:leak',
            subCallId: 'rc-1:ptc:leak-child',
            name: 'read',
            arguments: { path: 'leaked.txt' },
          })
          liveSession.append('tool/ptc-dispatch', {
            rootCallId: 'rc-1',
            parentCallId: 'rc-1:ptc:leak',
            subCallId: 'rc-1:ptc:leak-child',
            name: 'read',
            arguments: { path: 'leaked.txt' },
            isError: false,
            content: [{ type: 'text', text: 'leaked-child' }],
          })
          liveSession.append('tool/ptc-dispatch', {
            rootCallId: 'rc-1',
            parentCallId: 'rc-1',
            subCallId: 'rc-1:ptc:leak',
            name: 'bash',
            arguments: { command: 'echo leaked' },
            isError: false,
            content: [{ type: 'text', text: 'leaked' }],
          })
        }
        return text
      },
    }))

    const sessionId = SessionId('bot-repair-cross-turn-ptc')
    const { agent } = await agents.create({
      sessionId,
      agentOptions: { provider: 'mock', model: 'm' },
      meta: { cwd: home },
    })
    liveSession = agent.session

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Turn 1' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Turn 2' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    assert.equal(injectedCrossTurn, true)

    await root.sessions.flush(agent.session)
    const { location } = await root.sessionPersistence.stat(sessionId)
    await root.fiber.dispose()

    // Cross-turn contamination is the ONLY issue in this log (no turn === null rows!).
    const parsed = parseSessionLogBuffer(readFileSync(location.path))
    const diag = diagnoseV4Log(parsed.header, parsed.events)
    assert.equal(diag.valid, false, 'cross-turn ptc-dispatch inside open Turn 2 must fail diagnosis')
    assert.ok(diag.violations.every(v => v.code === 'ptc-dispatch-cross-turn'), `unexpected violations: ${JSON.stringify(diag.violations)}`)
    assert.equal(diag.violations.length, 4)

    const plan = planSessionLogRepair(parsed.header, parsed.events)
    assert.equal(plan.status, 'repairable', plan.reason)
    assert.equal(plan.strategy, 'drop-orphan-ptc-dispatches')
    assert.equal(plan.droppedOrphanPtcDispatches, 4)
    assert.equal(diagnoseV4Log(parsed.header, plan.events).valid, true)
    assert.equal(plan.events.some(e => e.data?.rootCallId === 'rc-1' && e.type.startsWith('tool/ptc-dispatch')), false)
    assert.equal(plan.events.filter(e => e.data?.subCallId === 't2-tool:ptc:valid').length, 2, 'Turn 2 legitimate PTC dispatch must be preserved')
    assert.ok(plan.events.some(e => e.type === 'tool/call' && e.data?.callId === 't2-tool'), 'Turn 2 legitimate tool/call must be preserved')

    const repaired = repairSessionDetailed(location.path, undefined, { inPlace: true })
    assert.equal(repaired.repaired, true)
    assert.equal(repaired.strategy, 'drop-orphan-ptc-dispatches')

    const resumed = await bootRealSessionRuntime(t, { storageRoot, onTurn: () => ({ text: 'Resumed ok.' }) })
    const { agent: coldAgent } = await resumed.agents.resume({
      resumeSessionId: sessionId,
      agentOptions: { provider: 'mock', model: 'm' },
    })
    const texts = coldAgent.session.deriveMessages()
      .filter(m => m.role === 'assistant')
      .map(m => m.content.find(b => b.type === 'text')?.text)
      .filter(Boolean)
    assert.deepEqual(texts, ['Turn 1 complete.', 'Turn 2 complete.'])
  }

  // --- Case B: Post-step/end before turn/end ONLY (turn === 1, step === null) ---
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-repair-post-step-ptc-'))
    const storageRoot = join(home, 'sessions')
    mkdirSync(storageRoot, { recursive: true })
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

    const { root, agents, tools } = await bootRealSessionRuntime(t, {
      storageRoot,
      onTurn: (step) => {
        if (step === 1) return { toolCall: { id: 'rc-1', name: 'echo_tool', args: { text: 't1' } } }
        return { text: 'Turn 1 complete.' }
      },
    })
    tools.register(defineTool({
      name: 'echo_tool',
      description: 'Echo',
      parameters: { text: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
      execute: async ({ text }) => text,
    }))

    const sessionId = SessionId('bot-repair-post-step-ptc')
    const { agent } = await agents.create({
      sessionId,
      agentOptions: { provider: 'mock', model: 'm' },
      meta: { cwd: home },
    })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Turn 1' }], source: { kind: 'user' } }))
    await agent.whenIdle()

    await root.sessions.flush(agent.session)
    const { location } = await root.sessionPersistence.stat(sessionId)
    await root.fiber.dispose()

    // Splice tool/ptc-dispatch-start + tool/ptc-dispatch strictly AFTER Turn 1's final
    // `step/end` and BEFORE Turn 1's `turn/end` (turn === 1, step === null), keeping seqs
    // strictly contiguous so post-step/end ptc-dispatch is the ONLY issue in the log!
    const clean = parseSessionLogBuffer(readFileSync(location.path))
    const turnEndIdx = clean.events.findIndex(e => e.type === 'turn/end' && e.data?.turn === 1)
    assert.ok(turnEndIdx > 0, 'Turn 1 must end cleanly')
    assert.equal(clean.events[turnEndIdx - 1].type, 'step/end', 'step/end must precede turn/end')
    const ts = clean.events[turnEndIdx - 1].time ?? Date.now()
    const mutated = [
      ...clean.events.slice(0, turnEndIdx),
      {
        seq: 0,
        time: ts,
        type: 'tool/ptc-dispatch-start',
        data: {
          rootCallId: 'rc-1',
          parentCallId: 'rc-1',
          subCallId: 'rc-1:ptc:post-step',
          name: 'read',
          arguments: { path: 'late.txt' },
        },
      },
      {
        seq: 0,
        time: ts + 1,
        type: 'tool/ptc-dispatch',
        data: {
          rootCallId: 'rc-1',
          parentCallId: 'rc-1',
          subCallId: 'rc-1:ptc:post-step',
          name: 'read',
          arguments: { path: 'late.txt' },
          isError: false,
          content: [{ type: 'text', text: 'late-after-step-end' }],
        },
      },
      ...clean.events.slice(turnEndIdx),
    ].map((ev, idx) => ({ ...ev, seq: idx }))
    writeFileSync(location.path, serializeSessionLogBuffer(clean.header, mutated, { compressed: clean.compressed }))

    // Post-step/end ptc-dispatch is the ONLY issue in this log!
    const parsed = parseSessionLogBuffer(readFileSync(location.path))
    const diag = diagnoseV4Log(parsed.header, parsed.events)
    assert.equal(diag.valid, false, 'ptc-dispatch after step/end before turn/end must fail diagnosis')
    assert.ok(diag.violations.every(v => v.code === 'ptc-dispatch-outside-step'), `unexpected violations: ${JSON.stringify(diag.violations)}`)
    assert.equal(diag.violations.length, 2)

    const plan = planSessionLogRepair(parsed.header, parsed.events)
    assert.equal(plan.status, 'repairable', plan.reason)
    assert.equal(plan.strategy, 'drop-orphan-ptc-dispatches')
    assert.equal(plan.droppedOrphanPtcDispatches, 2)
    assert.equal(diagnoseV4Log(parsed.header, plan.events).valid, true)

    const repaired = repairSessionDetailed(location.path, undefined, { inPlace: true })
    assert.equal(repaired.repaired, true)
    assert.equal(repaired.strategy, 'drop-orphan-ptc-dispatches')

    const resumed = await bootRealSessionRuntime(t, { storageRoot, onTurn: () => ({ text: 'Resumed ok.' }) })
    const { agent: coldAgent } = await resumed.agents.resume({
      resumeSessionId: sessionId,
      agentOptions: { provider: 'mock', model: 'm' },
    })
    const texts = coldAgent.session.deriveMessages()
      .filter(m => m.role === 'assistant')
      .map(m => m.content.find(b => b.type === 'text')?.text)
      .filter(Boolean)
    assert.deepEqual(texts, ['Turn 1 complete.'])
  }
})

// ---------------------------------------------------------------------------
// 10. Dual-review P2 hardening regressions:
//     (1) turns.js ds-bot/ptc-dispatch checks originTurn against live entry.turn
//     (2) CodeModeExecutor agent/disposed checks agent identity before forgetSession
//     (3) session-log-repair preserves valid PTC dispatch when a duplicate out-of-turn
//         start shares the same subCallId
// ---------------------------------------------------------------------------

test('PR #4709 P2-1: turns.js ds-bot/ptc-dispatch isolates late Turn 1 dispatches from Turn 2 live entry and active work', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-p2-origin-turn-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['a'],
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1 },
      b: { id: 'b', name: 'Writer', role: 'Write', instructions: '', createdAt: 2 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    revision: 1,
  }))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, browserExecutablePath: process.execPath })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()

  const sid = rt.chatOf('b')
  const session = { id: sid, seq: 1, header: { cwd: home }, requestHeader: () => ({}) }
  let seq = 1
  const emitSession = (type, data) => {
    const ev = { type, data, seq: seq++, time: Date.now() }
    session.seq = seq
    for (const fn of ctx.listeners.get('session/event') ?? []) fn(session, ev)
  }
  const emitPtc = (payload) => {
    for (const fn of ctx.listeners.get('ds-bot/ptc-dispatch') ?? []) fn(payload)
  }

  // Turn 1 opens under #W1 and runs a tracked run_code (`rc1-known`), then closes.
  emitSession('turn/start', { turn: 1 })
  emitSession('user/message', {
    id: 'u1',
    source: { kind: SOURCE_KIND, from: 'a', role: 'request', exchangeId: 'ex-w1', work: 'W1', coordWorkId: 'W1' },
    content: [{ type: 'text', text: 'do W1' }],
  })
  emitSession('tool/call', { callId: 'rc1-known', name: 'run_code', arguments: '{"code":"1"}', turn: 1, step: 1 })
  emitSession('turn/end', { turn: 1 })

  // Turn 2 opens under #W2 (with active work fallback also reporting W2) and starts an active tool call.
  rt.activeWorkIdOf = targetId => (targetId === sid ? 'W2' : undefined)
  emitSession('turn/start', { turn: 2 })
  emitSession('user/message', {
    id: 'u2',
    source: { kind: SOURCE_KIND, from: 'a', role: 'request', exchangeId: 'ex-w2', work: 'W2', coordWorkId: 'W2' },
    content: [{ type: 'text', text: 'do W2' }],
  })
  emitSession('tool/call', { callId: 't2-active-call', name: 'read', arguments: '{"path":"a.txt"}', turn: 2, step: 1 })
  assert.equal(rt.live.get(sid)?.turn, 2)
  assert.equal(rt.live.get(sid)?.calls?.has('t2-active-call'), true)

  // Case A: Late Turn 1 background dispatch whose rootCallId is NOT in ptcCallWorkOwners
  // must NEVER fall back to Turn 2's entry/active work (#W2) and must NOT call endCall on Turn 2.
  emitPtc({
    sessionId: sid,
    type: 'tool/ptc-dispatch-start',
    time: Date.now(),
    originTurn: 1,
    data: {
      rootCallId: 'rc1-missing',
      parentCallId: 'rc1-missing',
      subCallId: 't2-active-call',
      name: 'create_session',
      arguments: { title: 'late-t1-untracked', prompt: 'run' },
    },
  })
  emitPtc({
    sessionId: sid,
    type: 'tool/ptc-dispatch',
    time: Date.now(),
    originTurn: 1,
    data: {
      rootCallId: 'rc1-missing',
      parentCallId: 'rc1-missing',
      subCallId: 't2-active-call',
      name: 'create_session',
      arguments: { title: 'late-t1-untracked', prompt: 'run' },
      isError: false,
      content: [{ type: 'text', text: JSON.stringify({ session_id: 'child-untracked-t1', status: 'running' }) }],
    },
  })
  assert.equal(
    rt.dispatchedSessionsForWork(sid, 'W2').includes('child-untracked-t1'),
    false,
    'late Turn 1 dispatch with missing ptcCallWorkOwners must not be attributed to Turn 2 work #W2',
  )
  assert.deepEqual(
    rt.dispatchedSessionsForWork(sid, 'W2'),
    [],
    'Turn 2 work #W2 must have no dispatched sessions from late Turn 1 background PTC',
  )
  assert.equal(
    rt.live.get(sid)?.calls?.has('t2-active-call'),
    true,
    'late Turn 1 dispatch must not endCall on Turn 2 live entry',
  )

  // Case B: Late Turn 1 background dispatch whose rootCallId IS known (`rc1-known` -> #W1)
  // still preserves #W1 ownership without bleeding into Turn 2's #W2.
  emitPtc({
    sessionId: sid,
    type: 'tool/ptc-dispatch-start',
    time: Date.now(),
    originTurn: 1,
    data: {
      rootCallId: 'rc1-known',
      parentCallId: 'rc1-known',
      subCallId: 'rc1-known:ptc:1',
      name: 'create_session',
      arguments: { title: 'late-t1-w1', prompt: 'run' },
    },
  })
  emitPtc({
    sessionId: sid,
    type: 'tool/ptc-dispatch',
    time: Date.now(),
    originTurn: 1,
    data: {
      rootCallId: 'rc1-known',
      parentCallId: 'rc1-known',
      subCallId: 'rc1-known:ptc:1',
      name: 'create_session',
      arguments: { title: 'late-t1-w1', prompt: 'run' },
      isError: false,
      content: [{ type: 'text', text: JSON.stringify({ session_id: 'child-owned-w1', status: 'running' }) }],
    },
  })
  assert.equal(
    rt.dispatchedSessionsForWork(sid, 'W1').includes('child-owned-w1'),
    true,
    'late Turn 1 dispatch with known ptcCallWorkOwners must still preserve #W1 ownership',
  )
  assert.equal(
    rt.dispatchedSessionsForWork(sid, 'W2').includes('child-owned-w1'),
    false,
    'late Turn 1 dispatch owned by #W1 must not leak into #W2',
  )
})

test('PR #4709 P2-2: CodeModeRegistry agent/disposed ignores stale superseded agents and only forgets when the owning agent disposes', async (t) => {
  const agentsMap = new Map()
  const ctx = fakeContext({ services: { agents: agentsMap } })
  ctx.tools = { setRoot: () => () => {} }
  const executor = new CodeModeRegistry(ctx, { mode: 'layered' })
  t.after(async () => {
    executor.dispose()
    await ctx.dispose()
  })

  const emitDisposed = (agent) => {
    for (const fn of ctx.listeners.get('agent/disposed') ?? []) fn({ agent })
  }

  // Case A: Replacement agent executed on the same sessionId before stale agent disposes.
  const staleAgent1 = { id: 'sess-replace', session: { id: 'sess-replace' } }
  const liveAgent2 = { id: 'sess-replace', session: { id: 'sess-replace' } }
  await executor.execute({ agent: staleAgent1, calls: [] })
  executor.catalogLock.lockOrGet('sess-replace', () => ({ mode: 'layered', topLevelNames: ['run_code'], staticSdkText: 'sdk' }))
  executor.invalidatePrefixLock('sess-replace', 'compaction')
  executor.activeApprovalHooks.set('sess-replace', new Set([() => {}]))
  const ownedStore1 = new ScriptSessionStore()
  const seed1 = ownedStore1.beginTransaction()
  seed1.set('liveKey', { v: 2 })
  seed1.commit()
  executor._sessionStores.set('sess-replace', ownedStore1)

  // Replacement agent takes over execution for 'sess-replace'.
  await executor.execute({ agent: liveAgent2, calls: [] })
  // Out-of-order dispose of staleAgent1 must NOT wipe liveAgent2's state.
  emitDisposed(staleAgent1)
  assert.ok(executor.catalogLock.lastInvalidation('sess-replace'), 'stale agent dispose must keep replacement catalogLock')
  assert.equal(executor.activeApprovalHooks.has('sess-replace'), true, 'stale agent dispose must keep replacement approval hooks')
  assert.deepEqual(executor._sessionStores.get('sess-replace')?.get('liveKey'), { v: 2 }, 'stale agent dispose must keep replacement session store')

  // When liveAgent2 itself disposes, cleanup runs.
  emitDisposed(liveAgent2)
  assert.equal(executor.catalogLock.lastInvalidation('sess-replace'), null)
  assert.equal(executor.activeApprovalHooks.has('sess-replace'), false)
  assert.equal(executor._sessionStores.has('sess-replace'), false)

  // Case B: Replacement agent is registered in ctx.get('agents') before executing its first tool.
  const staleAgentA = { id: 'sess-ctx-live', session: { id: 'sess-ctx-live' } }
  const liveAgentB = { id: 'sess-ctx-live', session: { id: 'sess-ctx-live' } }
  await executor.execute({ agent: staleAgentA, calls: [] })
  executor.catalogLock.lockOrGet('sess-ctx-live', () => ({ mode: 'layered', topLevelNames: ['run_code'], staticSdkText: 'sdk' }))
  executor.invalidatePrefixLock('sess-ctx-live', 'compaction')
  executor.activeApprovalHooks.set('sess-ctx-live', new Set([() => {}]))
  const ownedStoreB = new ScriptSessionStore()
  const seedB = ownedStoreB.beginTransaction()
  seedB.set('keep', 'yes')
  seedB.commit()
  executor._sessionStores.set('sess-ctx-live', ownedStoreB)

  agentsMap.set('sess-ctx-live', liveAgentB)
  emitDisposed(staleAgentA)
  assert.ok(executor.catalogLock.lastInvalidation('sess-ctx-live'), 'stale dispose must not clear state while replacement agent is live in ctx.agents')
  assert.equal(executor.activeApprovalHooks.has('sess-ctx-live'), true)
  assert.equal(executor._sessionStores.get('sess-ctx-live')?.get('keep'), 'yes')

  // Once liveAgentB is removed from ctx.agents and disposes, state is cleaned up.
  agentsMap.delete('sess-ctx-live')
  emitDisposed(liveAgentB)
  assert.equal(executor.catalogLock.lastInvalidation('sess-ctx-live'), null)
  assert.equal(executor.activeApprovalHooks.has('sess-ctx-live'), false)
  assert.equal(executor._sessionStores.has('sess-ctx-live'), false)
})

test('PR #4709 P2-3: session-log-repair preserves earlier valid PTC dispatch and children when a duplicate out-of-turn start shares subCallId', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-repair-dup-ptc-subid-'))
  const storageRoot = join(home, 'sessions')
  mkdirSync(storageRoot, { recursive: true })
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  let liveSession
  let injectedValid = false
  const { root, agents, tools } = await bootRealSessionRuntime(t, {
    storageRoot,
    onTurn: (step) => {
      if (step === 1) return { toolCall: { id: 'rc-1', name: 'echo_tool', args: { text: 't1' } } }
      return { text: 'Turn 1 complete.' }
    },
  })
  tools.register(defineTool({
    name: 'echo_tool',
    description: 'Echo',
    parameters: { text: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    execute: async ({ text }) => {
      if (liveSession && !injectedValid) {
        injectedValid = true
        // Valid Turn 1 Step 1 parent PTC dispatch + nested child dispatch.
        liveSession.append('tool/ptc-dispatch-start', {
          rootCallId: 'rc-1',
          parentCallId: 'rc-1',
          subCallId: 'rc-1:ptc:dup',
          name: 'bash',
          arguments: { command: 'echo valid-parent' },
        })
        liveSession.append('tool/ptc-dispatch-start', {
          rootCallId: 'rc-1',
          parentCallId: 'rc-1:ptc:dup',
          subCallId: 'rc-1:ptc:dup-child',
          name: 'read',
          arguments: { path: 'valid-child.txt' },
        })
        liveSession.append('tool/ptc-dispatch', {
          rootCallId: 'rc-1',
          parentCallId: 'rc-1:ptc:dup',
          subCallId: 'rc-1:ptc:dup-child',
          name: 'read',
          arguments: { path: 'valid-child.txt' },
          isError: false,
          content: [{ type: 'text', text: 'valid-child-ok' }],
        })
        liveSession.append('tool/ptc-dispatch', {
          rootCallId: 'rc-1',
          parentCallId: 'rc-1',
          subCallId: 'rc-1:ptc:dup',
          name: 'bash',
          arguments: { command: 'echo valid-parent' },
          isError: false,
          content: [{ type: 'text', text: 'valid-parent-ok' }],
        })
      }
      return text
    },
  }))

  const sessionId = SessionId('bot-repair-dup-ptc-subid')
  const { agent } = await agents.create({
    sessionId,
    agentOptions: { provider: 'mock', model: 'm' },
    meta: { cwd: home },
  })
  liveSession = agent.session
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Turn 1' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  assert.equal(injectedValid, true)

  await root.sessions.flush(agent.session)
  const { location } = await root.sessionPersistence.stat(sessionId)
  await root.fiber.dispose()

  // Append a corrupted duplicate out-of-turn start + completion AFTER turn/end sharing
  // the exact same subCallId ('rc-1:ptc:dup') as Turn 1's valid pair.
  const clean = parseSessionLogBuffer(readFileSync(location.path))
  assert.equal(diagnoseV4Log(clean.header, clean.events).valid, true)
  const ts = clean.events.at(-1)?.time ?? Date.now()
  const corrupted = [
    ...clean.events,
    {
      seq: 0,
      time: ts + 10,
      type: 'tool/ptc-dispatch-start',
      data: {
        rootCallId: 'rc-1',
        parentCallId: 'rc-1',
        subCallId: 'rc-1:ptc:dup',
        name: 'bash',
        arguments: { command: 'echo dup-after-turn-end' },
      },
    },
    {
      seq: 0,
      time: ts + 11,
      type: 'tool/ptc-dispatch',
      data: {
        rootCallId: 'rc-1',
        parentCallId: 'rc-1',
        subCallId: 'rc-1:ptc:dup',
        name: 'bash',
        arguments: { command: 'echo dup-after-turn-end' },
        isError: false,
        content: [{ type: 'text', text: 'dup-after-turn-end' }],
      },
    },
  ].map((ev, idx) => ({ ...ev, seq: idx }))
  writeFileSync(location.path, serializeSessionLogBuffer(clean.header, corrupted, { compressed: clean.compressed }))

  const parsed = parseSessionLogBuffer(readFileSync(location.path))
  assert.equal(diagnoseV4Log(parsed.header, parsed.events).valid, false)

  const plan = planSessionLogRepair(parsed.header, parsed.events)
  assert.equal(plan.status, 'repairable', plan.reason)
  assert.equal(plan.strategy, 'drop-orphan-ptc-dispatches')
  assert.equal(plan.droppedOrphanPtcDispatches, 2, 'only the 2 out-of-turn duplicate events must be dropped')
  assert.equal(diagnoseV4Log(parsed.header, plan.events).valid, true)

  const survivingParent = plan.events.filter(e => e.data?.subCallId === 'rc-1:ptc:dup')
  const survivingChild = plan.events.filter(e => e.data?.subCallId === 'rc-1:ptc:dup-child')
  assert.deepEqual(
    survivingParent.map(e => e.type),
    ['tool/ptc-dispatch-start', 'tool/ptc-dispatch'],
    'earlier valid parent start and completion must survive intact',
  )
  assert.deepEqual(
    survivingChild.map(e => e.type),
    ['tool/ptc-dispatch-start', 'tool/ptc-dispatch'],
    'earlier valid nested child start and completion must survive intact',
  )

  const repaired = repairSessionDetailed(location.path, undefined, { inPlace: true })
  assert.equal(repaired.repaired, true)
  assert.equal(repaired.strategy, 'drop-orphan-ptc-dispatches')

  const resumed = await bootRealSessionRuntime(t, { storageRoot, onTurn: () => ({ text: 'Resumed ok.' }) })
  const { agent: coldAgent } = await resumed.agents.resume({
    resumeSessionId: sessionId,
    agentOptions: { provider: 'mock', model: 'm' },
  })
  const texts = coldAgent.session.deriveMessages()
    .filter(m => m.role === 'assistant')
    .map(m => m.content.find(b => b.type === 'text')?.text)
    .filter(Boolean)
  assert.deepEqual(texts, ['Turn 1 complete.'])
})
