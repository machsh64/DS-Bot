import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mountBrowserPlugin } from '../src/host/browser/mount.js'
import { sessionComplete } from '../src/host/browser/session-model.js'
import { toolDefs as taskTools } from '../src/host/browser/task.js'
import { install as installBuiltinPacks } from '../src/host/builtin-packs.js'
import { stableCacheKey } from '../src/host/cache-key.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { fakePiAiImageRequestTarget } from './fake-ctx.js'

const header = {
  config: { provider: 'mock-provider', model: 'session-model', temperature: 0.25 },
  tools: [{ name: 'session-private-tool', description: 'not for browser_task', parameters: {} }],
}

function fixture(chunks, { attachments, inputModalities, textOnlyModels, isPiAiProvider = () => true } = {}) {
  const requests = []
  const tags = []
  let modelInfoCalls = 0
  const ctx = {
    get: name => name === 'attachments' ? attachments : undefined,
    llm: {
      async *stream(request) {
        requests.push(request)
        yield* chunks
      },
      async resolveModelInfo() {
        modelInfoCalls += 1
        return { inputModalities }
      },
    },
  }
  const session = {
    id: 'session-browser-task',
    requestHeader: () => header,
  }
  const rt = {
    config: { textOnlyModels },
    isPiAiProvider,
    tagUsage(messages, options) {
      tags.push(options)
      return messages
    },
  }
  return { ctx, exec: { agent: { session }, callId: 'call-browser-task', signal: new AbortController().signal }, rt, requests, tags, modelInfoCalls: () => modelInfoCalls }
}

const stop = { type: 'finish', reason: { kind: 'stop' } }

test('session completion converts DSH text to an OpenAI chat response', async () => {
  const setup = fixture([
    { type: 'text-delta', index: 0, text: 'The page title is Example.' },
    stop,
  ])
  const complete = sessionComplete(setup.ctx, setup.exec, setup.rt)
  const result = await complete({
    messages: [{ role: 'system', content: 'Use the browser.' }, { role: 'user', content: 'Read the title.' }],
    tools: [],
  })

  assert.equal(result.choices[0].message.content, 'The page title is Example.')
  assert.deepEqual(setup.tags, [{ sessionId: 'session-browser-task', kind: 'browser-task' }])
  assert.equal(setup.modelInfoCalls(), 0)
})

test('session completion preserves DSH tool-call identity, name, and JSON arguments', async () => {
  const setup = fixture([
    { type: 'tool-call-delta', index: 0, id: 'call-browser-1', name: 'browser_open', argumentsDelta: '{"url":"https://example.com"}' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  const result = await sessionComplete(setup.ctx, setup.exec, setup.rt)({
    messages: [{ role: 'user', content: 'Open example.com.' }],
    tools: [],
  })

  assert.deepEqual(result.choices[0].message.tool_calls, [{
    id: 'call-browser-1',
    type: 'function',
    function: { name: 'browser_open', arguments: '{"url":"https://example.com"}' },
  }])
})

test('follow-up assistant tool call and tool result are converted to DSH messages', async () => {
  const setup = fixture([
    { type: 'text-delta', index: 0, text: 'Done.' },
    stop,
  ])
  const messages = [
    { role: 'system', content: 'Use browser tools.' },
    { role: 'user', content: 'Open the page.' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{
        id: 'call-browser-2',
        type: 'function',
        function: { name: 'browser_open', arguments: '{"url":"https://example.com"}' },
      }],
    },
    { role: 'tool', tool_call_id: 'call-browser-2', content: 'Opened https://example.com' },
  ]
  const result = await sessionComplete(setup.ctx, setup.exec, setup.rt)({
    messages,
    tools: [{
      type: 'function',
      function: { name: 'browser_snapshot', description: 'Read page', parameters: { type: 'object' } },
    }],
  })

  assert.equal(result.choices[0].message.content, 'Done.')
  const request = setup.requests[0]
  assert.deepEqual(request.messages.map(message => message.role), ['system', 'user', 'assistant', 'tool'])
  assert.deepEqual(request.messages[2].content, [{
    type: 'tool-call',
    id: 'call-browser-2',
    name: 'browser_open',
    arguments: '{"url":"https://example.com"}',
  }])
  assert.equal(request.messages[3].toolCallId, 'call-browser-2')
  assert.deepEqual(request.messages[3].content, [{ type: 'text', text: 'Opened https://example.com' }])
  assert.deepEqual(request.tools, [{
    name: 'browser_snapshot',
    description: 'Read page',
    parameters: { type: 'object' },
  }])
  assert.equal(request.model, 'session-model')
  assert.equal(request.provider, 'mock-provider')
  assert.equal(request.sessionId, stableCacheKey('browser-task', 'call-browser-task'))
  assert.deepEqual(setup.tags, [{ sessionId: 'session-browser-task', kind: 'browser-task' }])
})

test('text-only model metadata omits screenshots before saving attachments', async () => {
  let saveCalls = 0
  const attachments = { async saveImages() { saveCalls += 1; return [] } }
  const setup = fixture([stop], { attachments, inputModalities: ['text'] })
  const result = await sessionComplete(setup.ctx, setup.exec, setup.rt)({
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'Screenshot.' },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/4AA=' } },
      ],
    }],
    tools: [],
  })

  assert.deepEqual(setup.requests[0].messages[0].content, [
    { type: 'text', text: 'Screenshot.' },
    { type: 'text', text: '[Browser screenshot omitted.]' },
  ])
  assert.equal(setup.requests[0].messages[0].content.some(part => part.type === 'image'), false)
  assert.equal(saveCalls, 0)
  assert.equal(result.vision, 'rejected')
  assert.equal(setup.modelInfoCalls(), 1)
})

test('configured text-only models omit screenshots without attachment saves', async () => {
  let saveCalls = 0
  const attachments = { async saveImages() { saveCalls += 1; return [] } }
  const setup = fixture([stop], {
    attachments,
    inputModalities: ['text', 'image'],
    textOnlyModels: ['mock-provider/session-model'],
  })
  const result = await sessionComplete(setup.ctx, setup.exec, setup.rt)({
    messages: [{
      role: 'user',
      content: [{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/4AA=' } }],
    }],
    tools: [],
  })

  assert.equal(setup.requests[0].messages[0].content.some(part => part.type === 'image'), false)
  assert.equal(setup.requests[0].messages[0].content[0].text, '[Browser screenshot omitted.]')
  assert.equal(saveCalls, 0)
  assert.equal(result.vision, 'rejected')
  assert.equal(setup.modelInfoCalls(), 0)
})

test('browser screenshots become DSH image blocks when the route supports images', async () => {
  const saved = []
  const attachments = {
    async saveImages(inputs) {
      saved.push(...inputs)
      return [{
        attachmentId: 'sha256:image',
        mediaType: 'image/jpeg',
        bytes: inputs[0].data.length,
        width: 1,
        height: 1,
      }]
    },
  }
  const setup = fixture([stop], { attachments, inputModalities: ['text', 'image'] })
  const result = await sessionComplete(setup.ctx, setup.exec, setup.rt)({
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'Screenshot.' },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/4AA=' } },
      ],
    }],
    tools: [],
  })

  assert.equal(saved.length, 1)
  assert.equal(saved[0].mediaType, 'image/jpeg')
  assert.deepEqual(setup.requests[0].messages[0].content[1], {
    type: 'image',
    attachment: {
      attachmentId: 'sha256:image',
      mediaType: 'image/jpeg',
      bytes: saved[0].data.length,
      width: 1,
      height: 1,
    },
  })
  assert.equal(result.vision, 'accepted')
})

test('missing Bot session model fails with a clear error', async () => {
  const setup = fixture([stop])
  const complete = sessionComplete(setup.ctx, { agent: { session: {} } })
  await assert.rejects(
    complete({ messages: [], tools: [] }),
    { message: 'browser_task needs a Bot session model' },
  )
})

test('session completion retries TRANSPORT failures and cancels during retry backoff on abort', async () => {
  let attempts = 0
  const ctx = {
    get: () => undefined,
    llm: {
      providerRetryPolicy: () => ({ mode: 'normal', maxRetries: 3, retryableCodes: ['TRANSPORT'], initialDelayMs: 1, maxDelayMs: 5, jitterRatio: 0 }),
      async *stream() {
        attempts += 1
        if (attempts < 3) {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TRANSPORT', message: 'DeepSeek Messages transport failed' } } }
          return
        }
        yield { type: 'text-delta', index: 0, text: 'Recovered.' }
        yield stop
      },
    },
  }
  const exec = { agent: { session: { id: 's-browser', requestHeader: () => header } }, signal: new AbortController().signal }
  const result = await sessionComplete(ctx, exec)({ messages: [{ role: 'user', content: 'Open.' }], tools: [] })
  assert.equal(attempts, 3)
  assert.equal(result.choices[0].message.content, 'Recovered.')

  const abort = new AbortController()
  let abortedAttempts = 0
  const slowCtx = {
    get: () => undefined,
    llm: {
      providerRetryPolicy: () => ({ mode: 'normal', maxRetries: 3, retryableCodes: ['TRANSPORT'], initialDelayMs: 5_000, maxDelayMs: 5_000, jitterRatio: 0 }),
      async *stream() {
        abortedAttempts += 1
        setTimeout(() => abort.abort(), 10)
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TRANSPORT', message: 'DeepSeek Messages transport failed' } } }
      },
    },
  }
  await assert.rejects(
    sessionComplete(slowCtx, { agent: { session: { id: 's-browser', requestHeader: () => header } }, signal: abort.signal })({ messages: [{ role: 'user', content: 'Open.' }], tools: [] }),
  )
  assert.equal(abortedAttempts, 1)
})

test('standalone sessionComplete without rt isolates llm-pi-ai routes and preserves real sessionId on non-pi-ai adapters', async () => {
  const seen = []
  const makeCtx = provider => ({
    get: name => (name === 'settings'
      ? { describe: () => [{ ns: 'llm-pi-ai', value: { providers: { openai: { api: 'openai-responses' } } } }] }
      : undefined),
    llm: {
      listProviders: () => [{ id: 'openai' }, { id: 'neartoken' }, { id: 'deepseek' }],
      listConfigurableProviders: () => [
        { provider: 'openai', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openai'], declared: false },
        { provider: 'neartoken', settingsNs: 'ui-neartoken-provider', settingsPath: [] },
        { provider: 'deepseek', settingsNs: 'llm-deepseek-api-key', settingsPath: [] },
      ],
      imageRequestTarget: fakePiAiImageRequestTarget(['openai']),
      async *stream(request) {
        seen.push({ provider, sessionId: request.sessionId, purpose: request.purpose })
        yield { type: 'text-delta', index: 0, text: 'ok' }
        yield stop
      },
    },
  })
  const makeExec = provider => ({
    agent: { session: { id: 'sess-standalone-1', requestHeader: () => ({ config: { provider, model: 'm1' } }) } },
    callId: 'call-standalone',
    signal: new AbortController().signal,
  })

  await sessionComplete(makeCtx('openai'), makeExec('openai'))({ messages: [{ role: 'user', content: 'hi' }], tools: [] })
  await sessionComplete(makeCtx('neartoken'), makeExec('neartoken'))({ messages: [{ role: 'user', content: 'hi' }], tools: [] })
  await sessionComplete(makeCtx('deepseek'), makeExec('deepseek'))({ messages: [{ role: 'user', content: 'hi' }], tools: [] })

  assert.deepEqual(seen, [
    { provider: 'openai', sessionId: stableCacheKey('browser-task', 'call-standalone'), purpose: 'browser-task' },
    { provider: 'neartoken', sessionId: 'sess-standalone-1', purpose: 'browser-task' },
    { provider: 'deepseek', sessionId: 'sess-standalone-1', purpose: 'browser-task' },
  ])
})

test('sessionComplete refuses local-agent routes and LocalAgentAdapter rejects browser-task without touching a live CLI session', async (t) => {
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => [{ id: 'fake', name: 'Fake ACP', command: 'x', args: [] }],
    findExecutable: path => path,
    spawnEngine: () => assert.fail('browser_task must never spawn or reuse a local-agent CLI'),
    record: () => undefined,
    saveRecord: () => {},
    presetFor: () => 'workspace-write',
    reviewFor: () => false,
    cwdFor: async () => process.cwd(),
    probeCwd: () => process.cwd(),
    toolsFor: () => [],
  })
  t.after(() => adapter.dispose())

  // Seed a live suspended CLI bridge under the Bot's session.id, mimicking an
  // active local-agent turn currently waiting on the browser_task tool call.
  const liveSessionId = 'sess-local-live-1'
  const liveSentinel = {
    sessionId: liveSessionId,
    route: 'local-acp-fake',
    engine: { forget: () => {}, close: async () => {} },
    dead: false,
    state: 'suspended',
    activeStreams: 1,
    pending: new Map([['dsbot-1', { name: 'browser_task' }]]),
    queue: [],
    events: [],
    waiters: [],
  }
  adapter.live.set(liveSessionId, liveSentinel)

  let streamCalls = 0
  let saveImageCalls = 0
  const ctx = {
    get: name => (name === 'attachments' ? { async saveImages() { saveImageCalls += 1; return [] } } : undefined),
    llm: {
      stream(options) {
        streamCalls += 1
        return adapter.stream(options)
      },
    },
  }

  for (const [label, provider, rt] of [
    ['built-in local route (standalone)', 'local-codex-cli', undefined],
    ['profile local route (standalone)', 'local-codex-cli@work', undefined],
    ['custom ACP local route (standalone)', 'local-acp-fake', undefined],
    ['rt.isLocalAgentRoute override', 'custom-local-test', { isLocalAgentRoute: p => p === 'custom-local-test', isPiAiProvider: () => false }],
    ['rt.isLocalAgentRef override', 'custom-local-ref', { isLocalAgentRef: ref => ref === 'custom-local-ref/default', isPiAiProvider: () => false }],
  ]) {
    const exec = {
      agent: { session: { id: liveSessionId, requestHeader: () => ({ config: { provider, model: 'default' } }) } },
      callId: 'call-local-browser',
      signal: new AbortController().signal,
    }
    const complete = sessionComplete(ctx, exec, rt)
    await assert.rejects(
      complete({
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Open page.' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/4AA=' } }] }],
        tools: [],
      }),
      /browser_task needs a model API; a local agent cannot drive browser_task on its live session/,
      `${label} must refuse before calling llm.stream`,
    )
  }

  assert.equal(streamCalls, 0, 'sessionComplete must refuse local-agent routes before invoking llm.stream')
  assert.equal(saveImageCalls, 0, 'sessionComplete must not persist screenshots for refused local-agent routes')

  // Defense-in-depth: even a direct LocalAgentAdapter.stream() call carrying
  // purpose: 'browser-task' and the Bot's live sessionId must fail immediately
  // with INVALID_REQUEST without touching adapter.live.get(session.id).
  const directStream = adapter.stream({
    provider: 'local-acp-fake',
    model: 'default',
    sessionId: liveSessionId,
    purpose: 'browser-task',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Open page.' }] }],
    signal: AbortSignal.timeout(5_000),
  })
  await assert.rejects(
    directStream.next(),
    error => error?.code === 'INVALID_REQUEST' && /cannot drive browser_task on its live session/.test(error.message),
  )
  assert.equal(adapter.live.get(liveSessionId), liveSentinel, 'live CLI bridge must remain untouched')
  assert.equal(liveSentinel.activeStreams, 1, 'live CLI bridge activeStreams must not be mutated')
  assert.equal(liveSentinel.queue.length, 0, 'nothing may be queued onto the suspended live CLI bridge')
  assert.equal(adapter.engines.size, 0, 'no CLI engine may be spawned')
})

test('mounted browser_task rejects local-agent and missing session models before launching Chromium', async () => {
  const tools = new Map()
  let openSessionCalls = 0
  let cleanup
  const ctx = {
    effect(create) { cleanup = create() },
    tools: { register(tool) { tools.set(tool.name, tool) } },
    llm: { stream: () => assert.fail('must not call llm.stream') },
  }
  const rt = {
    isLocalAgentRoute: provider => provider === 'custom-local-acp',
    isPiAiProvider: () => false,
  }
  mountBrowserPlugin(ctx, {
    toolDefs: taskTools,
    defineTool: value => value,
    keyOf: async () => 'b2',
    profileRoot: '/unused',
    headless: true,
    completeFor: exec => sessionComplete(ctx, exec, rt),
    openSession: async () => {
      openSessionCalls += 1
      throw new Error('openSession must not be called for refused browser_task routes')
    },
  })
  try {
    for (const provider of ['local-codex-cli', 'local-acp-fake', 'custom-local-acp']) {
      await assert.rejects(
        tools.get('browser_task').execute({ goal: 'Open page.' }, {
          agent: { id: 'b2', session: { id: 'sess-local-1', requestHeader: () => ({ config: { provider, model: 'default' } }) } },
          callId: 'call-local-preopen',
          signal: new AbortController().signal,
        }),
        /browser_task needs a model API; a local agent cannot drive browser_task on its live session/,
        `${provider} must reject before opening browser`,
      )
    }
    await assert.rejects(
      tools.get('browser_task').execute({ goal: 'Open page.' }, {
        agent: { id: 'b2', session: {} },
        callId: 'call-missing-model',
        signal: new AbortController().signal,
      }),
      /browser_task needs a Bot session model/,
      'missing session model must reject before opening browser',
    )
    assert.equal(openSessionCalls, 0, 'Chromium must never launch when browser_task route validation fails')
  } finally {
    await cleanup?.()
  }
})

test('filterBuiltinTools preserves browser_task driver tools on non-pi-ai background task sessions', async () => {
  const listeners = []
  const delivered = []
  const ctx = {
    on(event, fn) {
      if (event === 'llm/stream') listeners.push(fn)
    },
    effect() {},
    llm: {
      stream(options) {
        const run = index => (index >= listeners.length
          ? (delivered.push(options), (async function* () { yield { type: 'finish', reason: { kind: 'stop' } } })())
          : listeners[index](options, () => run(index + 1)))
        return run(0)
      },
    },
  }
  const taskSessionId = 'sess-bg-task-1'
  const rt = {
    ctx,
    isBotSession: id => id === taskSessionId,
    hiddenSessionTools: id => (id === taskSessionId ? new Set(['browser_handoff', 'browser_resume', 'create_bot']) : new Set()),
  }
  installBuiltinPacks(rt)

  const driverToolList = [
    { name: 'browser_open', parameters: {} },
    { name: 'browser_handoff', parameters: {} },
    { name: 'browser_resume', parameters: {} },
  ]
  for await (const chunk of ctx.llm.stream({
    provider: 'neartoken',
    model: 'gpt-5',
    sessionId: taskSessionId,
    purpose: 'browser-task',
    tools: driverToolList,
    messages: [],
  })) assert.equal(chunk.type, 'finish')

  for await (const chunk of ctx.llm.stream({
    provider: 'neartoken',
    model: 'gpt-5',
    sessionId: taskSessionId,
    tools: driverToolList,
    messages: [],
  })) assert.equal(chunk.type, 'finish')

  assert.deepEqual(
    delivered[0].tools.map(tool => tool.name),
    ['browser_open', 'browser_handoff', 'browser_resume'],
    'purpose: browser-task must keep its inner driver tools on non-pi-ai background tasks',
  )
  assert.deepEqual(
    delivered[1].tools.map(tool => tool.name),
    ['browser_open'],
    'normal task-session turns still filter task-hidden global tools',
  )
})

