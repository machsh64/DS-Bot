// Compatibility tests for DeepSeek Harness (DSH) 0.4.0-alpha.1 changes while
// preserving backward compatibility with DSH 0.2.2-rc.5 and 0.3.x.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { PtcRuntime } from '@deepseek-ai/dsh-ptc-runtime'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createTestAgent, mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { createRuntime } from '../index.js'
import {
  callServiceMethod,
  contextPropertyKeys,
  createSessionStatusSource,
  hasContextProperty,
  readServiceMember,
  resolveServiceInjectKeys,
  resolveServiceKey,
} from '../src/client/host-service.js'
import { installBotCodeMode } from '../src/host/bot-code-mode.js'
import * as codeModePlugin from '../src/host/code-mode.js'
import { codeModeRegistries } from '../src/host/code-mode/registry-view.js'
import { install as installModels } from '../src/host/models.js'
import { onAgentRequestFailure } from '../src/host/services.js'
import { install as installSessionRecovery } from '../src/host/session-recovery.js'
import { manifestEntry } from '../src/host/storage-manifest.js'
import { toolNamesOf, toolSchemasOf } from '../src/host/tools.js'
import { fakeContext } from './fake-ctx.js'

function createObservable(initial) {
  let value = initial
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe: (fn) => {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    set: (next) => {
      value = next
      for (const fn of Array.from(listeners)) fn()
    },
    listenerCount: () => listeners.size,
  }
}

function createStrictCordisProxy(serviceName, separator, plainProps = {}) {
  return new Proxy(plainProps, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && !(prop in target)) {
        throw new Error(`cannot get property "${serviceName}${separator}${prop}" without inject`)
      }
      return Reflect.get(target, prop, receiver)
    },
  })
}

// --- 1. Cordis 4.2.2+ colon-separated associated service keys (DSH 0.4.0-alpha.1) ---

test('contextPropertyKeys, hasContextProperty, resolveServiceKey, and resolveServiceInjectKeys handle both dot and colon spellings', () => {
  assert.deepEqual(contextPropertyKeys('uiSession.sessionStatus'), ['uiSession.sessionStatus', 'uiSession:sessionStatus'])
  assert.deepEqual(contextPropertyKeys('uiSession:sessionStatus'), ['uiSession:sessionStatus', 'uiSession.sessionStatus'])
  assert.deepEqual(contextPropertyKeys('uiSession'), ['uiSession'])
  assert.deepEqual(contextPropertyKeys(''), [])

  const colonCtx = { reflect: { props: { 'uiSession:sessionStatus': { type: 'service' }, 'remote:settings': { type: 'service' } } } }
  const dotCtx = { reflect: { props: { 'uiSession.sessionStatus': { type: 'service' }, 'remote.settings': { type: 'service' } } } }
  const plainCtx = { reflect: { props: {} } }

  assert.equal(hasContextProperty(colonCtx, 'uiSession.sessionStatus'), true)
  assert.equal(hasContextProperty(colonCtx, 'uiSession:sessionStatus'), true)
  assert.equal(hasContextProperty(colonCtx, 'uiSession.pendingInteractions'), false)

  assert.equal(hasContextProperty(dotCtx, 'uiSession.sessionStatus'), true)
  assert.equal(hasContextProperty(dotCtx, 'uiSession:sessionStatus'), true)
  assert.equal(hasContextProperty(plainCtx, 'uiSession.sessionStatus'), false)

  assert.equal(resolveServiceKey(colonCtx, 'remote', 'settings'), 'remote:settings')
  assert.equal(resolveServiceKey(dotCtx, 'remote', 'settings'), 'remote.settings')
  assert.equal(resolveServiceKey(plainCtx, 'remote', 'settings'), 'remote.settings')

  assert.deepEqual(resolveServiceInjectKeys(colonCtx, 'uiSession', 'sessionStatus'), ['uiSession:sessionStatus'])
  assert.deepEqual(resolveServiceInjectKeys(dotCtx, 'uiSession', 'sessionStatus'), ['uiSession.sessionStatus'])
  assert.deepEqual(resolveServiceInjectKeys(plainCtx, 'uiSession', 'sessionStatus'), ['uiSession.sessionStatus', 'uiSession:sessionStatus'])
})

test('readServiceMember and callServiceMethod never hit Cordis proxy throw on colon or dot hosts', () => {
  // DSH 0.4 colon-separated host: `uiSession` proxy throws on direct member read.
  const statusSvc = createObservable(new Map([['s1', { running: true }]]))
  const openTabCalls = []
  const uiSessionProxy = createStrictCordisProxy('uiSession', ':')
  const sidebarProxy = createStrictCordisProxy('sidebarRight', ':')
  const colonStore = new Map([
    ['uiSession', uiSessionProxy],
    ['uiSession:sessionStatus', statusSvc],
    ['sidebarRight', sidebarProxy],
    ['sidebarRight:openTab', (tab) => { openTabCalls.push(tab); return `opened:${tab}` }],
    ['remote:speech', { id: 'speech-colon' }],
  ])
  const colonCtx = {
    reflect: {
      props: {
        'uiSession:sessionStatus': { type: 'service' },
        'uiSession:pendingInteractions': { type: 'service' },
        'sidebarRight:openTab': { type: 'service' },
        'sidebarRight:toggleExpanded': { type: 'service' },
        'remote:speech': { type: 'service' },
      },
    },
    // Strict lookup that only recognizes colon keys (simulating a host without legacy dot normalization).
    get: key => colonStore.get(key),
  }

  assert.equal(readServiceMember(colonCtx, 'uiSession', 'sessionStatus'), statusSvc)
  assert.equal(readServiceMember(colonCtx, 'uiSession', 'pendingInteractions'), undefined, 'registered-but-unprovided colon service must not fall through to proxy')
  assert.deepEqual(readServiceMember(colonCtx, 'remote', 'speech'), { id: 'speech-colon' })
  assert.equal(callServiceMethod(colonCtx, 'sidebarRight', 'openTab', 'files'), 'opened:files')
  assert.deepEqual(openTabCalls, ['files'])
  assert.equal(callServiceMethod(colonCtx, 'sidebarRight', 'toggleExpanded'), undefined, 'registered-but-unprovided colon method must not fall through to proxy')

  // DSH 0.3 dot-separated host.
  const dotUiSessionProxy = createStrictCordisProxy('uiSession', '.')
  const dotCtx = {
    reflect: { props: { 'uiSession.sessionStatus': { type: 'service' } } },
    get: key => (key === 'uiSession' ? dotUiSessionProxy : key === 'uiSession.sessionStatus' ? statusSvc : undefined),
  }
  assert.equal(readServiceMember(dotCtx, 'uiSession', 'sessionStatus'), statusSvc)

  // DSH 0.2.2-rc.5 plain property host.
  const plainCalls = []
  const plainCtx = {
    reflect: { props: {} },
    get: key => (key === 'sidebarRight'
      ? { openTab: tab => { plainCalls.push(tab); return `plain:${tab}` } }
      : key === 'uiSession'
        ? { sessionStatus: statusSvc }
        : undefined),
  }
  assert.equal(readServiceMember(plainCtx, 'uiSession', 'sessionStatus'), statusSvc)
  assert.equal(callServiceMethod(plainCtx, 'sidebarRight', 'openTab', 'terminal'), 'plain:terminal')
  assert.deepEqual(plainCalls, ['terminal'])
})

test('createSessionStatusSource activates cleanly on DSH 0.4 colon-separated Cordis proxy (#4590)', () => {
  const statusObs = createObservable(new Map([['s1', { running: true }]]))
  const pendingObs = createObservable(new Map())
  const uiSession = createStrictCordisProxy('uiSession', ':')
  const injectedDeps = []
  const disposedFibers = []

  const ctx = {
    uiSession,
    reflect: {
      props: {
        'uiSession:sessionStatus': { type: 'service' },
        'uiSession:pendingInteractions': { type: 'service' },
      },
    },
    get: key => (key === 'uiSession' ? uiSession : undefined),
    inject: (deps, run) => {
      injectedDeps.push(deps)
      const cleanups = []
      const scope = {
        effect: (fn) => {
          const cleanup = fn()
          if (typeof cleanup === 'function') cleanups.push(cleanup)
        },
        'uiSession:sessionStatus': statusObs,
        'uiSession:pendingInteractions': pendingObs,
      }
      run(scope)
      return {
        dispose: () => {
          disposedFibers.push(deps)
          for (const fn of cleanups.splice(0).reverse()) fn()
        },
      }
    },
  }

  const bridge = createSessionStatusSource(ctx)
  assert.deepEqual(injectedDeps, [['uiSession:sessionStatus'], ['uiSession:pendingInteractions']])
  assert.equal(bridge.hasActiveSource(), true)
  assert.equal(bridge.source.getSnapshot().get('s1')?.running, true)

  const approval = { kind: 'approval', id: 'apv-4590', toolName: 'bash' }
  let changeEvents = 0
  let pendingEvents = 0
  bridge.source.subscribe(() => { changeEvents += 1 })
  bridge.pendingInteractions.subscribe(() => { pendingEvents += 1 })

  pendingObs.set(new Map([['s1', approval]]))
  assert.equal(pendingEvents, 1)
  assert.equal(changeEvents, 1)
  assert.equal(bridge.source.getSnapshot().get('s1')?.running, true)
  assert.equal(bridge.source.getSnapshot().get('s1')?.pendingInteraction, approval)
  assert.equal(bridge.pendingInteractions.getSnapshot().get('s1'), approval)

  bridge.dispose()
  assert.equal(statusObs.listenerCount(), 0)
  assert.equal(pendingObs.listenerCount(), 0)
  assert.deepEqual(disposedFibers, [['uiSession:sessionStatus'], ['uiSession:pendingInteractions']])
  assert.equal(bridge.hasActiveSource(), false)
})

test('createSessionStatusSource supports late-arriving colon services when reflect.props is initially empty', () => {
  const statusObs = createObservable(new Map([['s-late', { running: true }]]))
  const pendingFibers = new Map()
  const disposedKeys = []

  const ctx = {
    uiSession: {},
    reflect: { props: {} },
    inject: (deps, run) => {
      const key = deps[0]
      let cleanups = []
      pendingFibers.set(key, (value) => {
        run({
          [key]: value,
          effect: (fn) => {
            const c = fn()
            if (typeof c === 'function') cleanups.push(c)
          },
        })
      })
      return {
        dispose: () => {
          disposedKeys.push(key)
          for (const fn of cleanups.splice(0).reverse()) fn()
        },
      }
    },
  }

  const bridge = createSessionStatusSource(ctx)
  assert.equal(bridge.hasActiveSource(), false)
  assert.ok(pendingFibers.has('uiSession.sessionStatus'))
  assert.ok(pendingFibers.has('uiSession:sessionStatus'))

  let updates = 0
  bridge.source.subscribe(() => { updates += 1 })
  pendingFibers.get('uiSession:sessionStatus')(statusObs)

  assert.equal(bridge.hasActiveSource(), true)
  assert.equal(updates, 1)
  assert.equal(bridge.source.getSnapshot().get('s-late')?.running, true)

  bridge.dispose()
  assert.equal(statusObs.listenerCount(), 0)
  assert.equal(disposedKeys.length, 4)
})

// --- 2. Host agent/request-finish dual-event contract (DSH 0.4.0-alpha.1) ---

test('onAgentRequestFailure passes non-failure agent/request-finish straight through and normalizes failures on both events', async () => {
  const listeners = new Map()
  let disposedEvents = 0
  const ctx = {
    on: (event, fn, opts) => {
      listeners.set(event, { fn, opts })
      return () => { disposedEvents += 1 }
    },
  }

  const seen = []
  const dispose = onAgentRequestFailure(ctx, async (payload, next, info) => {
    seen.push({ code: info.failure?.code, provider: info.provider })
    if (info.failure?.code === 'INVALID_REQUEST') {
      return await info.withFailure({ ...info.failure, code: 'SERVER' }, async () => {
        const res = await next()
        return res
      })
    }
    return next()
  }, { prepend: true })

  assert.equal(listeners.get('agent/request-error')?.opts?.prepend, true)
  assert.equal(listeners.get('agent/request-finish')?.opts?.prepend, true)

  // Non-failure completions on agent/request-finish must pass straight to next().
  for (const kind of ['stop', 'tool_calls', 'length']) {
    let nextCalls = 0
    const res = await listeners.get('agent/request-finish').fn(
      { agent: { id: 'b1' }, config: { provider: 'p1' }, reason: { kind } },
      async () => { nextCalls += 1; return undefined },
    )
    assert.equal(res, undefined)
    assert.equal(nextCalls, 1)
  }
  assert.equal(seen.length, 0, 'non-failure request-finish must not invoke failure handler')

  // Failure on agent/request-finish rewrites payload.reason.failure for downstream and restores afterwards.
  const finishPayload = {
    agent: { id: 'b1' },
    config: { provider: 'maas' },
    reason: { kind: 'error', failure: { code: 'INVALID_REQUEST', message: 'server busy' } },
  }
  let downstreamCode
  const finishRes = await listeners.get('agent/request-finish').fn(finishPayload, async () => {
    downstreamCode = finishPayload.reason.failure.code
    return { kind: 'retry' }
  })
  assert.deepEqual(finishRes, { kind: 'retry' })
  assert.equal(downstreamCode, 'SERVER')
  assert.equal(finishPayload.reason.failure.code, 'INVALID_REQUEST', 'original reason.failure must be restored')
  assert.deepEqual(seen.at(-1), { code: 'INVALID_REQUEST', provider: 'maas' })

  // Aborted reason with failure on agent/request-finish is also handled (matching DSH dsh-llm-retry).
  const abortedPayload = {
    agent: { id: 'b1' },
    config: { provider: 'p2' },
    reason: { kind: 'aborted', failure: { code: 'TIMEOUT', message: 'stream closed' } },
  }
  await listeners.get('agent/request-finish').fn(abortedPayload, async () => undefined)
  assert.deepEqual(seen.at(-1), { code: 'TIMEOUT', provider: 'p2' })

  // Legacy agent/request-error continues to rewrite payload.failure and restore afterwards.
  const legacyPayload = {
    agent: { id: 'b1' },
    provider: 'legacy-maas',
    failure: { code: 'INVALID_REQUEST', message: 'legacy server busy' },
  }
  let legacyDownstreamCode
  await listeners.get('agent/request-error').fn(legacyPayload, async () => {
    legacyDownstreamCode = legacyPayload.failure.code
    return { kind: 'retry' }
  })
  assert.equal(legacyDownstreamCode, 'SERVER')
  assert.equal(legacyPayload.failure.code, 'INVALID_REQUEST')
  assert.deepEqual(seen.at(-1), { code: 'INVALID_REQUEST', provider: 'legacy-maas' })

  dispose()
  assert.equal(disposedEvents, 2)
})

test('models.js handles DSH 0.4 agent/request-finish for quota short-circuit, malformed retry, MaaS rewrite, and non-failure pass-through', async () => {
  const contexts = new Map()
  const ctx = fakeContext({
    services: {
      systemPrompt: { context: (entry) => { contexts.set(entry.name, entry); return () => {} } },
      llm: {
        providerRetryPolicy: (provider) => (provider === 'maas'
          ? { mode: 'normal', maxRetries: 2, retryableCodes: ['SERVER'], initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 }
          : { mode: 'normal', maxRetries: 2, retryableCodes: ['TRANSPORT'], initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 }),
      },
    },
  })
  const handlers = new Map()
  const prevOn = ctx.on
  ctx.on = (event, fn, opts) => {
    if (event === 'agent/request-finish' || event === 'agent/request-error') handlers.set(event, fn)
    return prevOn.call(ctx, event, fn, opts)
  }
  const rt = {
    ctx,
    state: { bots: {} },
    isBotSession: id => id === 'bot-040',
    warn: () => {},
  }
  installModels(rt)
  const finishHandler = handlers.get('agent/request-finish')
  assert.equal(typeof finishHandler, 'function')

  const signal = new AbortController().signal

  // 1. Non-failure completion passes straight through to next().
  let passCount = 0
  await finishHandler({
    agent: { id: 'bot-040' },
    turn: 1,
    step: 1,
    config: { provider: 'mock', model: 'm' },
    reason: { kind: 'stop' },
    signal,
  }, async () => { passCount += 1; return undefined })
  assert.equal(passCount, 1)

  // 2. LOCAL_AGENT_QUOTA short-circuits without calling next().
  let quotaNextCalls = 0
  const quotaDecision = await finishHandler({
    agent: { id: 'bot-040' },
    turn: 1,
    step: 1,
    config: { provider: 'local', model: 'codex' },
    reason: { kind: 'error', failure: { code: 'LOCAL_AGENT_QUOTA', message: 'quota exhausted' } },
    retryPolicy: { mode: 'always', initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
    signal,
  }, async () => { quotaNextCalls += 1; return { kind: 'retry' } })
  assert.equal(quotaDecision, undefined)
  assert.equal(quotaNextCalls, 0)

  // 3. INVALID_TOOL_ARGUMENTS triggers retry + single-tool hint via agent/request-finish.
  const retryDecision = await finishHandler({
    agent: { id: 'bot-040' },
    turn: 2,
    step: 1,
    config: { provider: 'mock', model: 'm' },
    reason: { kind: 'error', failure: { code: 'INVALID_TOOL_ARGUMENTS', message: 'Invalid JSON' } },
    retryPolicy: { mode: 'normal', maxRetries: 2, retryableCodes: ['TRANSPORT'], initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
    signal,
  }, async () => undefined)
  assert.deepEqual(retryDecision, { kind: 'retry' })
  const hint = contexts.get('ds-bot:single-tool-retry')?.text({ agent: { id: 'bot-040' }, signal })
  assert.match(hint ?? '', /call at most one tool/)

  // 4. MaaS INVALID_REQUEST (mapped to SERVER) rewrites payload.reason.failure for downstream retry.
  const maasPayload = {
    agent: { id: 'bot-040' },
    turn: 3,
    step: 1,
    config: { provider: 'maas', model: 'm' },
    reason: {
      kind: 'error',
      failure: {
        code: 'INVALID_REQUEST',
        status: 400,
        message: 'Upstream request failed: [400001] The request is invalid: the request was rejected by an internal MaaS component. Please check the request body, required fields, and request format.',
      },
    },
    retryPolicy: { mode: 'normal', maxRetries: 2, retryableCodes: ['SERVER'], initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
    signal,
  }
  let seenByDshRetry
  const maasDecision = await finishHandler(maasPayload, async () => {
    seenByDshRetry = maasPayload.reason.failure.code
    return { kind: 'retry' }
  })
  assert.deepEqual(maasDecision, { kind: 'retry' })
  assert.equal(seenByDshRetry, 'SERVER')
  assert.equal(maasPayload.reason.failure.code, 'INVALID_REQUEST')

  // 5. When DSH's normal retry budget is exhausted on a group turn, MaaS INVALID_REQUEST -> SERVER
  // falls through to the bounded group overload retry while keeping payload.reason.failure restored.
  rt.groupOwners = new Map([['bot-040', { roomId: 'r1', botId: 'b1' }]])
  rt.config = { llmRetryBackoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 } }
  const groupMaasPayload = {
    ...maasPayload,
    turn: 4,
    retryPolicy: { mode: 'normal', maxRetries: 1, retryableCodes: ['SERVER'], initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
  }
  let groupDownstreamCode
  const groupMaasDecision = await finishHandler(groupMaasPayload, async () => {
    groupDownstreamCode = groupMaasPayload.reason.failure.code
    return undefined
  })
  assert.equal(groupDownstreamCode, 'SERVER')
  assert.equal(groupMaasPayload.reason.failure.code, 'INVALID_REQUEST')
  assert.deepEqual(groupMaasDecision, { kind: 'retry' })
  ctx.dispose()
})

test('parts.js handles DSH 0.4 agent/request-finish for LOCAL_AGENT_SESSION_LOST and ignores non-error finishes', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-parts-040-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: '', instructions: '', createdAt: 1 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  await rt.load()

  const finishListeners = ctx.listeners.get('agent/request-finish') ?? []
  assert.ok(finishListeners.length >= 3, 'models.js + both parts.js listeners should register on agent/request-finish')

  const runWaterfall = async (payload, terminal) => {
    let idx = 0
    const next = async () => {
      if (idx >= finishListeners.length) return terminal()
      const fn = finishListeners[idx++]
      return fn(payload, next)
    }
    return next()
  }

  const signal = new AbortController().signal
  let normalReachedEnd = false
  await runWaterfall({
    agent: { id: 'm1', session: { id: 'm1' } },
    turn: 1,
    step: 1,
    config: { provider: 'mock', model: 'm' },
    reason: { kind: 'stop' },
    signal,
  }, async () => { normalReachedEnd = true; return undefined })
  assert.equal(normalReachedEnd, true, 'non-error agent/request-finish must pass through all listeners')

  // LOCAL_AGENT_SESSION_LOST on agent/request-finish should be claimed by parts.js (short-circuits next()).
  const botAgent = {
    id: 'm1',
    status: 'running',
    session: { id: 'm1', snapshotEvents: () => [], header: { cwd: home } },
    cancel: () => {},
  }
  let lostReachedEnd = false
  await runWaterfall({
    agent: botAgent,
    turn: 1,
    step: 1,
    config: { provider: 'local', model: 'codex' },
    reason: { kind: 'error', failure: { code: 'LOCAL_AGENT_SESSION_LOST', message: 'session lost' } },
    signal,
  }, async () => { lostReachedEnd = true; return undefined })
  assert.equal(lostReachedEnd, false, 'LOCAL_AGENT_SESSION_LOST via agent/request-finish must trigger parts.js recovery')
})

// --- 3. session-recovery.js AbortSignal contract for DSH 0.4 sessionController.events() ---

test('session-recovery inspectCorruptSession passes an AbortSignal to sessionController.events()', async () => {
  const calls = []
  const ctx = fakeContext({
    services: {
      sessionController: {
        events: async (req, signal) => {
          // Matches DSH 0.4 HistoryController.usingObservation() calling signal.throwIfAborted().
          signal.throwIfAborted()
          calls.push({ req, isAbortSignal: signal instanceof AbortSignal })
          return { cursor: 0, records: [], hasMore: false }
        },
      },
    },
  })
  const rt = {
    ctx,
    state: { bots: {}, rooms: {} },
    warn: () => {},
    publishState: () => {},
  }
  installSessionRecovery(rt)
  const result = await rt.inspectCorruptSession('session-040-ok')
  assert.equal(result, undefined)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].isAbortSignal, true)
  assert.deepEqual(calls[0].req, { address: { kind: 'session', sessionId: 'session-040-ok' }, maxMessages: 1 })
  ctx.dispose()
})

// --- 4. Deep-audit DSH 0.4.0-rc.1 regressions: office-kit privacy, session_send_message, setHosts/setRoot ---

const officeOwnerDir = sid => `session-${createHash('sha256').update(String(sid)).digest('hex').slice(0, 24)}`

test('privacy.js fences Private Bot office-kit/outputs while allowing Bots to read and copy their own outputs', async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), 'dsb-office-kit-test-'))
  const dshHome = join(rootDir, 'dsh')
  const home = join(dshHome, 'bot')
  const vaultWorkDir = join(rootDir, 'vault-ws')
  const pubWorkDir = join(rootDir, 'pub-ws')
  mkdirSync(home, { recursive: true })
  mkdirSync(vaultWorkDir, { recursive: true })
  mkdirSync(pubWorkDir, { recursive: true })

  // Use mixed-case session IDs to confirm hashing uses raw session IDs before case-folding.
  const vaultSid = 'Sess_Vault_Upper_01'
  const pubSid = 'Sess_Public_Upper_02'
  const vaultOutDir = join(dshHome, 'office-kit', 'outputs', officeOwnerDir(vaultSid), '11111111-1111-4111-8111-111111111111')
  const pubOutDir = join(dshHome, 'office-kit', 'outputs', officeOwnerDir(pubSid), '22222222-2222-4222-8222-222222222222')
  mkdirSync(vaultOutDir, { recursive: true })
  mkdirSync(pubOutDir, { recursive: true })
  const vaultPdf = join(vaultOutDir, 'secret.pdf')
  const pubPdf = join(pubOutDir, 'report.pdf')
  writeFileSync(vaultPdf, '%PDF-1.7 private')
  writeFileSync(pubPdf, '%PDF-1.7 public')

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['bot-pub-1'],
    revision: 1,
    prefs: { workspace: pubWorkDir },
    bots: {
      'bot-pub-1': { id: 'bot-pub-1', sessionId: pubSid, name: 'Public', role: '', instructions: '', workDir: pubWorkDir, createdAt: 1 },
      'bot-vault-2': { id: 'bot-vault-2', sessionId: vaultSid, name: 'Vault', role: '', instructions: '', workDir: vaultWorkDir, private: true, createdAt: 2 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const prevDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = dshHome
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, memoryReview: false })
  t.after(async () => {
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
    await ctx.dispose()
    rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  await rt.load()

  const middleware = ctx.listeners.get('tools/execute') ?? []
  const runTool = async (agentId, cwd, name, args) => {
    let ran = false
    const exec = { name, arguments: args, agent: { id: agentId, session: { id: agentId, cwd } } }
    let idx = 0
    const next = async () => {
      if (idx < middleware.length) return middleware[idx++](exec, next)
      ran = true
      return { isError: false, content: [{ type: 'text', text: 'ok' }] }
    }
    try {
      await next()
      return { ran }
    } catch (error) {
      return { ran, error: error?.message ?? String(error) }
    }
  }

  // Manifest tracks office-kit under dsh-home as bot-region.
  assert.equal(manifestEntry('office-kit', 'dsh-home')?.privacyTier, 'bot-region')

  // Normal Bot CAN read and copy its OWN office-kit output even while a Private Bot exists.
  const pubRead = await runTool(pubSid, pubWorkDir, 'read', { file_path: pubPdf })
  assert.equal(pubRead.ran, true, pubRead.error)
  const pubCp = await runTool(pubSid, pubWorkDir, 'bash', { command: `cp "${pubPdf}" ./report.pdf` })
  assert.equal(pubCp.ran, true, pubCp.error)

  // Private Bot CAN read and copy its OWN office-kit output.
  const vaultRead = await runTool(vaultSid, vaultWorkDir, 'read', { file_path: vaultPdf })
  assert.equal(vaultRead.ran, true, vaultRead.error)
  const vaultCp = await runTool(vaultSid, vaultWorkDir, 'bash', { command: `cp "${vaultPdf}" ./secret.pdf` })
  assert.equal(vaultCp.ran, true, vaultCp.error)

  // Normal Bot CANNOT read, glob, or shell-access Private Bot's office-kit output or the shared outputs root.
  const blockedRead = await runTool(pubSid, pubWorkDir, 'read', { file_path: vaultPdf })
  assert.equal(blockedRead.ran, false)
  assert.match(blockedRead.error, /private Bot/i)

  const blockedBash = await runTool(pubSid, pubWorkDir, 'bash', { command: `cat "${vaultPdf}"` })
  assert.equal(blockedBash.ran, false)
  assert.match(blockedBash.error, /private Bot/i)

  const blockedGlob = await runTool(pubSid, pubWorkDir, 'glob', { path: join(dshHome, 'office-kit', 'outputs'), pattern: '**/*.pdf' })
  assert.equal(blockedGlob.ran, false)
  assert.match(blockedGlob.error, /private Bot/i)

  // Unowned/subagent callerSessionId can present/patch its own office-kit output without false block,
  // while still being blocked from presenting/patching a Private Bot's office-kit output.
  const subSid = 'Sess_Subagent_Upper_03'
  const subOutDir = join(dshHome, 'office-kit', 'outputs', officeOwnerDir(subSid), '33333333-3333-4333-8333-333333333333')
  mkdirSync(subOutDir, { recursive: true })
  const subPdf = join(subOutDir, 'sub.pdf')
  writeFileSync(subPdf, '%PDF-1.7 subagent')
  const ownPresent = await runTool(subSid, pubWorkDir, 'present', { files: [{ path: subPdf }] })
  assert.equal(ownPresent.ran, true, ownPresent.error)
  const ownPatch = await runTool(subSid, pubWorkDir, 'apply_patch', { input: `*** Begin Patch\n*** Update File: ${subPdf}\n*** End Patch` })
  assert.equal(ownPatch.ran, true, ownPatch.error)
  const blockedPresent = await runTool(subSid, pubWorkDir, 'present', { files: [{ path: vaultPdf }] })
  assert.equal(blockedPresent.ran, false)
  assert.match(blockedPresent.error, /private Bot/i)
  const blockedPatch = await runTool(subSid, pubWorkDir, 'apply_patch', { input: `*** Begin Patch\n*** Update File: ${vaultPdf}\n*** End Patch` })
  assert.equal(blockedPatch.ran, false)
  assert.match(blockedPatch.error, /private Bot/i)
})

test('session_send_message is guarded in tools.js, privacy.js, and script-schedules.js', async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), 'dsb-session-send-040-'))
  const home = join(rootDir, 'bot')
  const privWorkDir = join(rootDir, 'priv-ws')
  const pubWorkDir = join(rootDir, 'pub-ws')
  mkdirSync(home, { recursive: true })
  mkdirSync(privWorkDir, { recursive: true })
  mkdirSync(pubWorkDir, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['pub'],
    revision: 1,
    prefs: { workspace: pubWorkDir },
    bots: {
      pub: { id: 'pub', sessionId: 'pub', name: 'Public', role: '', instructions: '', workDir: pubWorkDir, createdAt: 1 },
      priv: { id: 'priv', sessionId: 'priv', name: 'Vault', role: '', instructions: '', workDir: privWorkDir, private: true, createdAt: 2 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const approvalRequests = []
  const ctx = fakeContext({
    services: {
      approval: {
        request: async (req) => {
          approvalRequests.push(req)
          return 'rejected'
        },
      },
    },
  })
  const rt = createRuntime(ctx, { home, memoryReview: false })
  t.after(async () => {
    await ctx.dispose()
    rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  await rt.load()

  // 1. tools.js delegation guard denies session_send_message for any Bot session.
  const guards = ctx.guards ?? []
  const denied = guards.map(fn => fn({ name: 'session_send_message', agent: { id: 'pub' }, arguments: { session_id: 'other', message: 'hi' } })).find(Boolean)
  assert.match(String(denied ?? ''), /delegate_work/i)

  // 2. privacy.js guardTeam blocks other Bots from targeting a Private Bot session and gates Private Bot outbound sends with approval.
  const middleware = ctx.listeners.get('tools/execute') ?? []
  const runExec = async (agentId, args) => {
    const exec = { name: 'session_send_message', arguments: args, agent: { id: agentId, session: { id: agentId } } }
    let idx = 0
    const next = async () => (idx < middleware.length ? middleware[idx++](exec, next) : { isError: false, content: [] })
    return next()
  }
  await assert.rejects(() => runExec('pub', { session_id: 'priv', message: 'leak?' }), /Vault is a private Bot/i)
  await assert.rejects(() => runExec('priv', { session_id: 'pub', message: 'secret' }), /not allowed/i)
  assert.equal(approvalRequests.length, 1)
  assert.equal(approvalRequests[0].toolName, 'session_send_message')

  // 3. script-schedules.js disallows DSH 0.4 mutating/messaging tools inside unattended check scripts.
  const schedSrc = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../src/host/script-schedules.js'), 'utf8')
  for (const forbidden of ['session_send_message', 'enter_worktree', 'exit_worktree', 'terminal_signal', 'team_task_create', 'team_task_update', 'timeline_reply']) {
    assert.ok(schedSrc.includes(`'${forbidden}'`), `DISALLOWED_SCRIPT_TOOLS missing ${forbidden}`)
  }
})

test('tools.js survives occupied ctx.tools.setHosts(), unwraps .origin on CodeModeRegistry, and hands off Router NativeToolRegistry to CodeModeRegistry', async (t) => {
  const root = new Context()
  await mountAgentLoopTestDependencies(root)
  // Simulate @deepseek-ai/dsh-exec-host-policy claiming the global hosts slot before ds-bot boots.
  root.tools.setHosts(new NativeToolRegistry('exec-host-policy'))
  const home = mkdtempSync(join(tmpdir(), 'dsb-hosts-router-040-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: {
      b1: { id: 'b1', sessionId: 'b1', name: 'Lead', role: '', instructions: '', codeMode: 'layered', createdAt: 1 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const warnings = []
  const ctx = fakeContext()
  ctx.tools.setHosts = registry => root.tools.setHosts(registry)
  ctx.logger.warn = (...args) => warnings.push(args.join(' '))
  const rt = createRuntime(ctx, { home, memoryReview: false })
  t.after(async () => {
    await root.fiber.dispose()
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  await rt.load()
  assert.ok(warnings.some(msg => msg.includes('tools.setHosts() unavailable')), 'occupied setHosts must warn and degrade gracefully instead of crashing')

  // Unexpected non-conflict errors from ctx.tools.setHosts() must NOT be swallowed.
  const badCtx = fakeContext()
  badCtx.tools.setHosts = () => { throw new TypeError('unexpected setHosts failure') }
  assert.throws(() => createRuntime(badCtx, { home, memoryReview: false }), /unexpected setHosts failure/)
  await badCtx.dispose()

  // Wrapped `.origin` run_code entry (as produced by execution-host registries) still resolves CodeModeRegistry.
  const rawRunCode = { name: 'run_code', description: 'run', parameters: { type: 'object', properties: {} } }
  const wrappedRunCode = { ...rawRunCode, origin: rawRunCode }
  const fakeReg = {
    registrations: () => [
      { name: 'read', description: 'Read file', parameters: { type: 'object', properties: {} } },
    ],
    visibleTools: list => list,
  }
  codeModeRegistries.set(rawRunCode, fakeReg)
  t.after(() => { codeModeRegistries.delete(rawRunCode) })
  const wrappedCtx = { tools: { getAll: () => [wrappedRunCode] } }
  assert.ok(toolSchemasOf(wrappedCtx, {})?.some(item => item.name === 'read'), 'toolSchemasOf must unwrap .origin before consulting codeModeRegistries')
  assert.equal(toolNamesOf(wrappedCtx, {})?.has('read'), true, 'toolNamesOf must unwrap .origin before consulting codeModeRegistries')

  // Live Router on a real DSH 0.4 PTC root -> normal Bot with Code Mode ON must synchronously
  // release the Router's NativeToolRegistry root without throwing "Only one root tool registry".
  const ptcCtx = new Context()
  t.after(async () => { await ptcCtx.fiber.dispose() })
  class TestPtcRuntime extends PtcRuntime {
    language = 'typescript'
    isolation = 'test'
    get programFormat() { return 'function-body' }
    resolve(request) { return { ...request, cwd: process.cwd() } }
    async run() { assert.fail('Router should never enter the PTC sandbox') }
  }
  await ptcCtx.plugin(TestPtcRuntime)
  await mountAgentLoopTestDependencies(ptcCtx, { tools: { mode: 'ptc' } })
  await mountAgentLoopTestHarness(ptcCtx)
  const ptcAgent = await createTestAgent(ptcCtx, SessionId('b1'), { provider: 'mock', model: 'm' })
  assert.deepEqual(ptcCtx.tools.getAll(ptcAgent).map(tool => tool.name), ['run_code'])

  let routerActive = true
  rt.isRouterPrimarySession = id => id === 'b1' && routerActive
  ptcCtx.inject(['tools', 'systemPrompt'], (child) => {
    installBotCodeMode(rt, { ctx: child, plugin: codeModePlugin, defaultEnabled: true })
  })
  const created = ctx.listeners.get('agent/created').find(listener => String(listener).includes('hideBotUnusedTools(agent)'))
  await created({ agent: ptcAgent })
  // While Router is active, tools.js replaced the PTC root with a NativeToolRegistry tracked in shared fallbacks.
  assert.equal(ptcCtx.tools.getAll(ptcAgent).some(tool => tool.name === 'run_code'), false)
  const sharedFallbacks = globalThis[Symbol.for('ds-bot:code-mode-fallbacks')]
  assert.ok(sharedFallbacks?.has(scopeOf(ptcAgent.ctx)), 'tools.js Router native root must be tracked in shared fallbacks')

  // Flip out of Router mode onto Code Mode on the SAME live Agent — must not throw "Only one root tool registry".
  routerActive = false
  rt.scopeCodeMode(ptcAgent)
  assert.ok(ptcCtx.tools.get('wait_for_script', ptcAgent), 'CodeModeRegistry must mount cleanly after detaching Router NativeToolRegistry')

  // Hybrid host exposing BOTH selectExecutor (outer host wrapper) and selectBaseRoot (inner root)
  // must still dispose a tracked setRoot fallback cleanly when switching to Code Mode.
  const hybridAgent = await createTestAgent(ptcCtx, SessionId('h1'), { provider: 'mock', model: 'm' })
  const hybridScope = scopeOf(hybridAgent.ctx)
  const baseExecutor = new NativeToolRegistry('hybrid-base')
  const outerWrapper = new NativeToolRegistry('hybrid-outer')
  const disposeBase = hybridAgent.ctx.tools.setRoot(baseExecutor)
  let hybridDisposed = false
  sharedFallbacks.set(hybridScope, {
    executor: baseExecutor,
    dispose: () => {
      hybridDisposed = true
      disposeBase()
    },
  })
  rt.state.bots.h1 = { id: 'h1', sessionId: 'h1', name: 'Hybrid', role: '', instructions: '', codeMode: 'layered', createdAt: 2 }
  rt.chatOwners.set('h1', 'h1')
  ptcCtx.tools.selectExecutor = () => outerWrapper
  try {
    await rt.scopeCodeMode(hybridAgent)
    assert.equal(hybridDisposed, true, 'clearFallback must check selectBaseRoot even when selectExecutor returns an outer wrapper')
    assert.ok(ptcCtx.tools.get('wait_for_script', hybridAgent), 'CodeModeRegistry must mount after hybrid clearFallback detaches base root')
  } finally {
    delete ptcCtx.tools.selectExecutor
  }
})
