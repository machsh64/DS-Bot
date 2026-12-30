import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as dshLlm from '@deepseek-ai/dsh-llm'
import * as dshPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { stableCacheKey } from '../src/host/cache-key.js'
import { sessionComplete } from '../src/host/browser/session-model.js'
import { install as installChatGPT, appChatGPTRequest, isPiAiProviderForContext } from '../src/host/chatgpt.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { install as installModels } from '../src/host/models.js'
import { install as installProviders } from '../src/host/providers.js'
import { install as installChannel } from '../src/host/channel.js'
import { createRuntime } from '../index.js'
import { fakeContext, fakePiAiImageRequestTarget } from './fake-ctx.js'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createChatGPTRelay } from '../../app/src/chatgpt-relay.mjs'

async function fixture(t, { app = true, previous, status = { state: 'connected', account: { email: 'person@example.test' } }, models = [{ id: 'model-z', name: 'Z' }], modelError } = {}) {
  const effects = []
  const disposers = []
  const ipc = new EventEmitter()
  const calls = []
  const keys = {}
  const routes = { openai: { apiKeyEnv: 'OPENAI_API_KEY', models: [{ id: 'api-model' }], compat: { supportsDeveloperRole: false } }, ...(previous ? { 'openai-chatgpt': previous } : {}) }
  let revision = 0
  const settings = {
    describe: () => [{ ns: 'llm-pi-ai', revision, value: { providers: structuredClone(routes) }, user: { providers: structuredClone(routes) } }],
    mutate: async (ns, ops, expected) => {
      assert.equal(ns, 'llm-pi-ai')
      assert.equal(expected, revision)
      for (const op of ops) {
        assert.equal(op.path[0], 'providers')
        if (op.path.length === 2) {
          if (op.op === 'unset') delete routes[op.path[1]]
          else { assert.ok(op.value.models.length); routes[op.path[1]] = structuredClone(op.value) }
        } else routes[op.path[1]][op.path[2]] = structuredClone(op.value)
      }
      revision++
    },
  }
  const credentials = {
    set: async (ref, value) => { keys[ref] = value }, unset: async ref => { delete keys[ref] },
    describe: async ref => ({ configured: !!keys[ref], writable: true }),
  }
  const ctx = {
    get: name => ({ settings, credentials })[name],
    on: () => () => {}, effect: execute => { effects.push(execute) }, logger: { warn() {}, info() {} },
    connection: { fetch: { register: () => () => {} } },
    llm: {
      listConfigurableProviders: () => Object.entries(routes).map(([provider, profile]) => ({
        provider, displayName: profile.displayName ?? provider, settingsNs: 'llm-pi-ai', settingsPath: ['providers', provider], declared: true,
      })),
      imageRequestTarget: fakePiAiImageRequestTarget(() => Object.keys(routes)),
    },
  }
  const rt = { ctx, state: { bots: {}, rooms: {}, prefs: {} }, dropCatalog() {}, cachedCatalog: () => [], cachedDefault: () => undefined,
    catalog: async () => Object.entries(routes).flatMap(([provider, profile]) => profile.models.map(model => ({ ...model, provider, ref: `${provider}/${model.id}` }))),
    refresh: async () => {}, load: async () => {}, readOnly: () => undefined, phoneServe() {}, warn() {},
  }
  installProviders(rt)
  installChannel(rt)
  const request = async (method, body) => {
    calls.push({ method, body })
    if (method === 'chatgpt:status' || method === 'chatgpt:cancel') return status
    if (method === 'chatgpt:sign-in') return status = { state: 'connected', account: { email: 'person@example.test' } }
    if (method === 'chatgpt:sign-out') return status = { state: 'signed-out', account: status.account, remoteRevocationConfirmed: false }
    if (method === 'chatgpt:route') return { baseURL: 'http://127.0.0.1:12345/v1', secret: 'fake-relay-key' }
    if (method === 'chatgpt:models') { if (modelError) throw new Error('Models unavailable'); return models }
    throw new Error('Unexpected request')
  }
  installChatGPT(rt, { env: app ? { DS_BOT_APP: '1' } : {}, ipc, request })
  const start = async () => {
    for (const effect of effects.splice(0)) { const dispose = effect(); if (dispose) disposers.push(dispose) }
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
  }
  t.after(() => { for (const dispose of disposers) dispose() })
  return { rt, keys, calls, routes, start, ipc, post: (method, body) => rt.channelCall(method, body) }
}

test('all ChatGPT channel methods are unsupported outside the desktop app without IPC or route writes', async t => {
  const f = await fixture(t, { app: false })
  await f.start()
  for (const method of ['chatgpt', 'chatgpt-sign-in', 'chatgpt-cancel', 'chatgpt-sign-out', 'chatgpt-models']) {
    assert.deepEqual(await f.post(method), { ok: true, value: { state: 'unsupported' } })
  }
  assert.equal(f.calls.length, 0)
  assert.deepEqual(f.keys, {})
  assert.equal(f.routes['openai-chatgpt'], undefined)
})

test('startup creates a distinct plan route with local credentials, models and provider marker', async t => {
  const f = await fixture(t)
  await f.start()
  assert.deepEqual(f.routes['openai-chatgpt'], { displayName: 'ChatGPT Plan', api: 'openai-responses',
    baseURL: 'http://127.0.0.1:12345/v1', apiKeyEnv: 'OPENAI_CHATGPT_API_KEY',
    models: [{ id: 'model-z', name: 'Z' }], compat: { supportsDeveloperRole: true },
  })
  assert.equal(f.keys.OPENAI_CHATGPT_API_KEY, 'fake-relay-key')
  assert.deepEqual(f.routes.openai, { apiKeyEnv: 'OPENAI_API_KEY', models: [{ id: 'api-model' }], compat: { supportsDeveloperRole: false } })
  const row = (await f.rt.providersView()).providers.find(item => item.id === 'openai-chatgpt')
  assert.equal(row.auth, 'chatgpt')
  assert.equal(row.key.writable, false)
  assert.equal(row.removable, false)
  assert.ok(!JSON.stringify(await f.post('providers')).includes('fake-relay-key'))
  assert.ok((await f.post('provider-key', { provider: 'openai-chatgpt', value: 'manual' })).error.message.includes('ChatGPT sign-in'))
  assert.ok((await f.post('provider-key', { provider: 'openai-chatgpt', value: null })).error.message.includes('ChatGPT sign-in'))
  assert.ok((await f.post('provider-remove', { provider: 'openai-chatgpt' })).error.message.includes('ChatGPT sign-out'))
  assert.equal(f.keys.OPENAI_CHATGPT_API_KEY, 'fake-relay-key')
})

test('sign-in consent, status, cancel, models refresh and sign-out are routed through IPC', async t => {
  const f = await fixture(t, { status: { state: 'signed-out' }, models: [{ id: 'model-a', name: 'A' }] })
  await f.start()
  assert.equal(f.routes['openai-chatgpt'], undefined)
  assert.deepEqual(await f.post('chatgpt'), { ok: true, value: { state: 'signed-out' } })
  assert.equal((await f.post('chatgpt-sign-in', { consent: true })).value.state, 'connected')
  assert.deepEqual(f.calls.find(item => item.method === 'chatgpt:sign-in').body, { consent: true })
  assert.deepEqual((await f.post('chatgpt-models')).value, [{ id: 'model-a', name: 'A' }])
  assert.equal((await f.post('chatgpt-cancel')).value.state, 'connected')
  const signedOut = await f.post('chatgpt-sign-out')
  assert.equal(signedOut.value.remoteRevocationConfirmed, false)
  assert.equal(signedOut.value.state, 'signed-out')
  assert.equal(f.routes['openai-chatgpt'].models[0].id, 'model-a')
  assert.ok(!JSON.stringify(signedOut).includes('fake-relay-key'))
})

test('each launch updates the secret and relay endpoint even when model discovery fails', async t => {
  const f = await fixture(t, { previous: { models: [{ id: 'old-model' }], baseURL: 'http://127.0.0.1:1/v1', api: 'openai-responses' }, modelError: true })
  await f.start()
  assert.equal(f.routes['openai-chatgpt'].baseURL, 'http://127.0.0.1:12345/v1')
  assert.equal(f.keys.OPENAI_CHATGPT_API_KEY, 'fake-relay-key')
  assert.equal(f.routes['openai-chatgpt'].models[0].id, 'old-model')
  assert.equal((await f.post('chatgpt-models')).ok, false)
})

test('a launch keeps the retry policy set on the provider page, rewriting only the connection and models', async t => {
  const retryPolicy = { mode: 'normal', maxRetries: 7 }
  const f = await fixture(t, { previous: { models: [{ id: 'old-model' }], baseURL: 'http://127.0.0.1:1/v1', api: 'openai-responses', retryPolicy }, modelError: true })
  await f.start()
  assert.equal(f.routes['openai-chatgpt'].baseURL, 'http://127.0.0.1:12345/v1')
  assert.deepEqual(f.routes['openai-chatgpt'].retryPolicy, retryPolicy)
})

test('signed-out accounts keep their route, while never-signed-in installations remove it', async t => {
  for (const account of [undefined, { email: 'person@example.test' }]) {
    const f = await fixture(t, { previous: { models: [{ id: 'old-model' }], api: 'openai-responses' }, status: { state: 'signed-out', ...(account ? { account } : {}) } })
    await f.start()
    assert.equal(!!f.routes['openai-chatgpt'], !!account)
  }
})

test('empty model results never create invalid placeholder routes or erase existing models', async t => {
  for (const previous of [undefined, { models: [{ id: 'old-model' }], api: 'openai-responses' }]) {
    const f = await fixture(t, { previous, models: [] })
    await f.start()
    assert.equal(!!f.routes['openai-chatgpt'], !!previous)
    if (previous) assert.equal(f.routes['openai-chatgpt'].models[0].id, 'old-model')
    assert.deepEqual((await f.post('chatgpt-models')).value, [])
  }
})

test('main-process status pushes are accepted and listeners are disposed', async t => {
  const f = await fixture(t, { status: { state: 'unsupported' } })
  await f.start()
  f.ipc.emit('message', { type: 'chatgpt:changed', status: { state: 'signing-in' } })
  assert.deepEqual(f.rt.chatgptStatus, { state: 'signing-in' })
})

test('IPC requests correlate replies and use fixed errors rather than remote diagnostics', async () => {
  const ipc = new EventEmitter()
  ipc.send = (message, callback) => {
    callback()
    ipc.emit('message', { type: 'ds-bot:chatgpt-response', id: 'other', result: 'wrong' })
    ipc.emit('message', { type: 'ds-bot:chatgpt-response', id: message.id, result: { state: 'connected' } })
  }
  assert.deepEqual(await appChatGPTRequest('chatgpt:status', undefined, ipc), { state: 'connected' })
  assert.equal(ipc.listenerCount('message'), 0)
  ipc.send = message => ipc.emit('message', { type: 'ds-bot:chatgpt-response', id: message.id, error: { state: 'needs-sign-in', message: 'synthetic-secret' } })
  await assert.rejects(appChatGPTRequest('chatgpt:sign-in', {}, ipc), error => error.state === 'needs-sign-in' && !error.message.includes('synthetic-secret'))
  ipc.send = () => { throw new Error('synthetic-secret') }
  await assert.rejects(appChatGPTRequest('chatgpt:status', {}, ipc), /Check the connection status/)
  assert.equal(ipc.listenerCount('message'), 0)
})

test('ChatGPT models expose selectable reasoning efforts through real DSH pi-ai and relay, preserving Default semantics and prompt cache prefix', async t => {
  const requests = []
  let nextResponse
  const upstream = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    requests.push({ headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const custom = nextResponse
    nextResponse = undefined
    if (custom) {
      res.end(custom.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''))
      return
    }
    res.end([
      `data: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [{ type: 'message', id: 'msg_1', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } })}`,
      '',
      '',
    ].join('\n'))
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(async () => { upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)) })
  const relay = await createChatGPTRelay({
    signIn: {
      status: () => ({ state: 'connected' }),
      getAccessToken: async () => 'synthetic-access',
      refresh: async () => {},
      listModels: async () => [],
    },
    responsesUrl: `http://127.0.0.1:${upstream.address().port}/v1/responses`,
  })
  t.after(() => relay.close())
  const { baseURL, secret } = relay.route()

  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.plugin(dshLlm.LlmRuntime)
  const keys = { OPENAI_CHATGPT_API_KEY: secret }
  const routes = {
    'openai-chatgpt': {
      displayName: 'ChatGPT (plan)', api: 'openai-responses', baseURL,
      apiKeyEnv: 'OPENAI_CHATGPT_API_KEY', models: [{ id: 'gpt-5.5', name: 'GPT-5.5' }],
      compat: { supportsDeveloperRole: true },
    },
  }
  let revision = 0
  const piAiFiber = ctx.plugin(dshPiAi, { providers: structuredClone(routes) })
  ctx.provide('credentials', {
    resolve: async ref => (ref in keys ? { value: keys[ref] } : undefined),
    set: async (ref, value) => { keys[ref] = value },
    unset: async ref => { delete keys[ref] },
    describe: async ref => ({ configured: !!keys[ref], writable: true }),
  })
  ctx.provide('settings', {
    configure: () => () => {},
    describe: () => [{ ns: 'llm-pi-ai', revision, value: { providers: structuredClone(routes) }, user: { providers: structuredClone(routes) } }],
    mutate: async (ns, ops, expected) => {
      assert.equal(ns, 'llm-pi-ai')
      assert.equal(expected, revision)
      const candidate = structuredClone(routes)
      for (const op of ops) {
        if (op.path.length === 2) candidate[op.path[1]] = structuredClone(op.value)
        else candidate[op.path[1]][op.path[2]] = structuredClone(op.value)
      }
      dshPiAi.Config({ providers: structuredClone(candidate) })
      await piAiFiber.update({ providers: structuredClone(candidate) })
      for (const key of Object.keys(routes)) delete routes[key]
      Object.assign(routes, candidate)
      revision++
    },
  })
  ctx.provide('connection', { fetch: { register: () => () => {} } })
  await new Promise(resolve => setImmediate(resolve))

  const ipc = new EventEmitter()
  const rt = {
    ctx, state: { bots: { b1: { id: 'b1', model: 'openai-chatgpt/gpt-5.5' } }, rooms: {}, prefs: {} },
    refresh: async () => {}, load: async () => {}, readOnly: () => undefined, phoneServe() {}, warn() {},
  }
  installModels(rt)
  installProviders(rt)
  let servedModels = [{ id: 'gpt-5.5', name: 'GPT-5.5', reasoningEfforts: false }]
  const request = async (method) => {
    if (method === 'chatgpt:status') return { state: 'connected', account: { email: 'person@example.test' } }
    if (method === 'chatgpt:route') return { baseURL, secret }
    if (method === 'chatgpt:models') return servedModels
    throw new Error('Unexpected request')
  }
  installChatGPT(rt, { env: { DS_BOT_APP: '1' }, ipc, request })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))

  // While reasoning is disabled, reasoningOf caches undefined.
  assert.equal(await rt.reasoningOf('openai-chatgpt/gpt-5.5'), undefined)

  // Refresh with supported reasoning efforts from ChatGPT sign-in:
  // - gpt-5.5 defaults to medium (so off is omitted and Default keeps upstream default)
  // - gpt-5.4 defaults to none (so off: 'none' is offered)
  // - gpt-6.2-sol supports low..max
  // - gpt-4o is non-reasoning
  servedModels = [
    {
      id: 'gpt-5.5', name: 'GPT-5.5', contextWindow: 272000, inputModalities: ['text', 'image'],
      reasoningEfforts: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' },
    },
    {
      id: 'gpt-5.4', name: 'GPT-5.4', contextWindow: 272000, inputModalities: ['text', 'image'],
      reasoningEfforts: { off: 'none', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' },
    },
    {
      id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', contextWindow: 272000, inputModalities: ['text', 'image'],
      reasoningEfforts: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
    },
    { id: 'gpt-4o', name: 'GPT-4o', reasoningEfforts: false },
  ]
  const refreshed = await rt.chatgptModels()
  assert.equal(refreshed.length, 4)
  assert.equal(routes['openai-chatgpt'].models[0].inputModalities, undefined)
  assert.deepEqual(routes['openai-chatgpt'].models[0].input, ['text', 'image'])

  // dropCatalog() cleared reasoningCache, so efforts are immediately available.
  assert.deepEqual((await rt.reasoningOf('openai-chatgpt/gpt-5.5')).efforts.map(e => e.id), ['low', 'medium', 'high', 'xhigh'])
  assert.deepEqual((await rt.reasoningOf('openai-chatgpt/gpt-5.4')).efforts.map(e => e.id), ['off', 'low', 'medium', 'high', 'xhigh'])
  assert.deepEqual((await rt.reasoningOf('openai-chatgpt/gpt-6.2-sol')).efforts.map(e => e.id), ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.equal(await rt.reasoningOf('openai-chatgpt/gpt-4o'), undefined)
  assert.equal(await rt.resolveEffort('openai-chatgpt/gpt-5.4', 'xhigh'), 'xhigh')
  assert.equal(await rt.desiredEffort({ effort: 'max' }, 'openai-chatgpt/gpt-6.2-sol'), 'max')
  assert.equal(await rt.desiredEffort({ effort: 'off' }, 'openai-chatgpt/gpt-5.5'), undefined)
  const catalog = await rt.catalog({ fresh: true })
  const used = catalog.find(entry => entry.ref === 'openai-chatgpt/gpt-5.5')
  assert.deepEqual(used.reasoning.efforts.map(e => e.id), ['low', 'medium', 'high', 'xhigh'])

  const MAIN_SESSION = 'session-c0ffee00-1234-4abc-8def-567890abcdef'
  const runTurn = async (model, reasoningEffort, extra = {}) => {
    const chunks = []
    for await (const chunk of ctx.llm.stream({
      provider: 'openai-chatgpt',
      model,
      system: 'Be brief.',
      sessionId: MAIN_SESSION,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      messages: [dshLlm.createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
      ...extra,
    })) chunks.push(chunk)
    const finish = chunks.find(chunk => chunk.type === 'finish')
    assert.ok(finish)
    return { chunks, finish }
  }

  // Default (unset effort) on gpt-5.5 omits `reasoning` instead of disabling thinking,
  // requests encrypted reasoning for stateless multi-turn cache continuity, keeps the
  // system prompt in `input[0]` as `developer` (no uncached top-level `instructions`),
  // and forwards session affinity headers + prompt_cache_key.
  await runTurn('gpt-5.5', undefined)
  assert.equal(requests.at(-1).body.reasoning, undefined)
  assert.deepEqual(requests.at(-1).body.include, ['reasoning.encrypted_content'])
  assert.equal(requests.at(-1).body.instructions, undefined)
  assert.equal(requests.at(-1).body.input[0].role, 'developer')
  const mainKey = stableCacheKey('session', MAIN_SESSION)
  assert.match(mainKey, /^h:session:/, 'every cache key is a one-way digest, never a raw id')
  assert.equal(requests.at(-1).body.prompt_cache_key, mainKey)
  assert.equal(requests.at(-1).headers['session-id'], mainKey)
  assert.equal(requests.at(-1).headers['x-client-request-id'], mainKey)
  assert.ok(!mainKey.includes(MAIN_SESSION), 'a realistic session-<UUID> never leaks into the outbound cache key')
  assert.ok(!mainKey.includes('c0ffee00'), 'not even a recognizable slice of the UUID leaks')

  // Explicit 'xhigh' sends reasoning.effort + reasoning.encrypted_content through the relay.
  await runTurn('gpt-6.2-sol', 'xhigh')
  assert.deepEqual(requests.at(-1).body.reasoning, { effort: 'xhigh', summary: 'auto' })
  assert.deepEqual(requests.at(-1).body.include, ['reasoning.encrypted_content'])

  // Model with default_reasoning_level === 'none' sends effort='none' for explicit 'off'
  // and omits reasoning.encrypted_content.
  await runTurn('gpt-5.4', 'off')
  assert.deepEqual(requests.at(-1).body.reasoning, { effort: 'none' })
  assert.equal(requests.at(-1).body.include, undefined)

  // Non-reasoning model (gpt-4o) keeps system prompt in `input[0]` as `developer`
  // (never hoisted to uncached top-level `instructions`) and never adds `include`.
  await runTurn('gpt-4o', undefined)
  assert.equal(requests.at(-1).body.instructions, undefined)
  assert.equal(requests.at(-1).body.input[0].role, 'developer')
  assert.equal(requests.at(-1).body.include, undefined)

  // Multi-step tool-call replay on Default effort (gpt-6.2-sol): encrypted reasoning
  // returned in step 1 is replayed verbatim in step 2 alongside the namespaced tool call,
  // with byte-identical prefix, tools, prompt_cache_key, and session-id headers.
  const toolDef = { name: 'get_weather', description: 'Look up weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } }
  const reasoningItem = { type: 'reasoning', id: 'rs_step1', summary: [{ type: 'summary_text', text: 'Checking weather.' }], encrypted_content: 'enc_blob_step1' }
  const callItem = { type: 'function_call', id: 'fc_step1', call_id: 'call_step1', name: 'get_weather', namespace: 'ds_bot', arguments: '{"city":"Tokyo"}' }
  nextResponse = [
    { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_step1', summary: [] } },
    { type: 'response.output_item.done', output_index: 0, item: reasoningItem },
    { type: 'response.output_item.added', output_index: 1, item: { ...callItem, arguments: '' } },
    { type: 'response.function_call_arguments.done', output_index: 1, item_id: 'fc_step1', arguments: callItem.arguments },
    { type: 'response.output_item.done', output_index: 1, item: callItem },
    { type: 'response.completed', response: { id: 'resp_step1', status: 'completed', output: [reasoningItem, callItem], usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 } } },
  ]
  const userMsg = dshLlm.createUserMessage({ content: [{ type: 'text', text: 'Weather in Tokyo?' }], source: { kind: 'user' } })
  const step1 = await runTurn('gpt-6.2-sol', undefined, { tools: [toolDef], messages: [userMsg] })
  const step1Req = requests.at(-1)
  assert.deepEqual(step1Req.body.include, ['reasoning.encrypted_content'])
  const blocks = step1.chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block)
  const toolCallBlock = blocks.find(block => block.type === 'tool-call')
  assert.ok(toolCallBlock)
  const assistantMsg = dshLlm.createAssistantMessage({
    content: blocks,
    source: { provider: 'openai-chatgpt', model: 'gpt-6.2-sol', replayState: step1.finish.replayState },
  })
  const toolResultMsg = dshLlm.createToolResultMessage({
    callId: toolCallBlock.id,
    content: [{ type: 'text', text: '22C sunny' }],
    isError: false,
  })
  await runTurn('gpt-6.2-sol', undefined, { tools: [toolDef], messages: [userMsg, assistantMsg, toolResultMsg] })
  const step2Req = requests.at(-1)
  assert.deepEqual(step2Req.body.input.slice(0, 2), step1Req.body.input)
  assert.deepEqual(step2Req.body.tools, step1Req.body.tools)
  assert.equal(step2Req.body.instructions, undefined)
  assert.equal(step2Req.body.prompt_cache_key, step1Req.body.prompt_cache_key)
  assert.equal(step2Req.headers['session-id'], step1Req.headers['session-id'])
  assert.equal(step2Req.headers['x-client-request-id'], step1Req.headers['x-client-request-id'])
  assert.deepEqual(step2Req.body.input[2], reasoningItem)
  const { status: callStatus, ...callBody } = step2Req.body.input[3]
  assert.deepEqual(callBody, callItem)
  if (callStatus !== undefined) assert.equal(callStatus, 'completed')
  assert.deepEqual(step2Req.body.input[4], { type: 'function_call_output', call_id: 'call_step1', output: '22C sunny' })

  // Forked sessions mapped to a parent cache affinity root route onto the parent's
  // prompt_cache_key and affinity headers while auxiliary/own requests stay isolated.
  const affinityMap = new Map([['sess-fork-child', MAIN_SESSION]])
  rt.cacheAffinityOf = id => affinityMap.get(id)
  rt.ownRequest = opts => opts?.messages?.[0]?.source?.kind === 'memory-own'
  rt.isLocalAgentRoute = provider => provider === 'local-codex'

  await runTurn('gpt-6.2-sol', undefined, { sessionId: 'sess-fork-child', tools: [toolDef], messages: [userMsg] })
  const forkReq = requests.at(-1)
  assert.equal(forkReq.body.prompt_cache_key, mainKey)
  assert.equal(forkReq.headers['session-id'], mainKey)
  assert.equal(forkReq.headers['x-client-request-id'], mainKey)
  assert.ok(!forkReq.body.prompt_cache_key.includes('sess-fork-child'), 'the forked child id never leaks into the outbound cache key')
  assert.deepEqual(forkReq.body.tools, step1Req.body.tools)
  assert.deepEqual(forkReq.body.input, step1Req.body.input)

  // Purpose-tagged calls and DS Bot's own tagged requests (e.g. memory) must NOT be rewritten.
  await runTurn('gpt-6.2-sol', undefined, { sessionId: 'sess-fork-child', purpose: 'title' })
  assert.equal(requests.at(-1).body.prompt_cache_key, 'sess-fork-child')
  await runTurn('gpt-6.2-sol', undefined, {
    sessionId: 'mem-review:b1',
    messages: [dshLlm.createUserMessage({ content: [{ type: 'text', text: 'review' }], source: { kind: 'memory-own' } })],
  })
  assert.equal(requests.at(-1).body.prompt_cache_key, 'mem-review:b1')
  assert.equal(requests.at(-1).headers['session-id'], 'mem-review:b1')
})

test('first ChatGPT sign-in falls back for omitted reasoning levels with or without an openai route and ignores custom openai gateways', async t => {
  // 1. Pure ChatGPT plan user with no `openai` route at all: family fallback applies to
  // known reasoning models and skips chat-only models.
  const pure = await fixture(t, {
    status: { state: 'signed-out' },
    models: [
      { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', contextWindow: 272000, inputModalities: ['text', 'image'] },
      { id: 'gpt-5.4-pro', name: 'GPT-5.4 Pro' },
      { id: 'gpt-4o', name: 'GPT-4o' },
      { id: 'gpt-5-chat-latest', name: 'GPT-5 Chat' },
    ],
  })
  await pure.start()
  assert.equal((await pure.post('chatgpt-sign-in')).value.state, 'connected')
  assert.deepEqual(pure.routes['openai-chatgpt'].models, [
    { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', contextWindow: 272000, input: ['text', 'image'], reasoningEfforts: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' } },
    { id: 'gpt-5.4-pro', name: 'GPT-5.4 Pro', reasoningEfforts: { medium: 'medium', high: 'high', xhigh: 'xhigh' } },
    { id: 'gpt-4o', name: 'GPT-4o' },
    { id: 'gpt-5-chat-latest', name: 'GPT-5 Chat' },
  ])

  // 2. Official `openai` route (no custom baseURL) is consulted via resolveModelInfo, omitting 'off'.
  const withOpenAI = await fixture(t, {
    status: { state: 'signed-out' },
    models: [{ id: 'custom-future-model', name: 'Future' }],
  })
  withOpenAI.rt.ctx.llm.listProviders = () => [{ id: 'openai', name: 'OpenAI' }]
  withOpenAI.rt.ctx.llm.resolveModelInfo = async (provider, model) => (provider === 'openai' && model === 'custom-future-model'
    ? { reasoning: { efforts: [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } }
    : undefined)
  await withOpenAI.start()
  assert.equal((await withOpenAI.post('chatgpt-sign-in')).value.state, 'connected')
  assert.deepEqual(withOpenAI.routes['openai-chatgpt'].models, [
    { id: 'custom-future-model', name: 'Future', reasoningEfforts: { low: 'low', high: 'high' } },
  ])

  // 3. `openai` route repointed to a custom gateway baseURL is NOT consulted.
  const repointed = await fixture(t, {
    status: { state: 'signed-out' },
    models: [{ id: 'custom-future-model', name: 'Future' }],
  })
  repointed.routes.openai.baseURL = 'https://third-party-gateway.example/v1'
  repointed.rt.ctx.llm.listProviders = () => [{ id: 'openai', name: 'OpenAI' }]
  let called = false
  repointed.rt.ctx.llm.resolveModelInfo = async () => { called = true; return { reasoning: { efforts: [{ id: 'high', name: 'High' }] } } }
  await repointed.start()
  assert.equal((await repointed.post('chatgpt-sign-in')).value.state, 'connected')
  assert.equal(called, false)
  assert.deepEqual(repointed.routes['openai-chatgpt'].models, [{ id: 'custom-future-model', name: 'Future' }])
})

test('full llm/stream middleware chain skips pre-chatgpt hooks on cache affinity rewrite, redacts secrets once, and journals real child session', async t => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-affinity-chain-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: {
      b1: { id: 'b1', name: 'Chief', sessionId: 'parent-1', createdAt: 1, tasks: [] },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const delivered = []
  const llmService = {
    listProviders: () => [{ id: 'openai-chatgpt', name: 'ChatGPT Plan' }],
    listConfigurableProviders: () => [{ provider: 'openai-chatgpt', displayName: 'ChatGPT Plan', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openai-chatgpt'], declared: true }],
    imageRequestTarget: fakePiAiImageRequestTarget(['openai-chatgpt']),
    stream: options => {
      const chain = ctx.listeners.get('llm/stream') ?? []
      const run = (index) => {
        if (index >= chain.length) {
          delivered.push(options)
          return (async function* () { yield { type: 'finish', reason: { kind: 'stop' } } })()
        }
        return chain[index](options, () => run(index + 1))
      }
      return run(0)
    },
  }
  ctx = fakeContext({ services: { llm: llmService } })
  ctx.llm = { ...ctx.llm, ...llmService }
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  await rt.load()
  await rt.adoptLiveWork?.()
  rt.state.bots.b1.tasks = [{
    id: 'k1',
    title: 'Forked task',
    status: 'running',
    sessionId: 'fork-child-1',
    forkedPrefixSessionId: 'fork-child-1',
    cacheAffinityId: 'parent-1',
    segments: [],
    startedAt: 2,
    updatedAt: 2,
  }]
  await rt.save()

  // Seed a saved secret so secrets.js rewrites messages on pass 1 before cacheAffinitySession runs.
  const secretToken = 'tok-live-secret-9876543210'
  await rt.secretEndpoint('secret-set', { name: 'DEMO_AFFINITY', value: secretToken, scope: 'all' })
  // Drain the full chain for the forked child session.
  for await (const chunk of ctx.llm.stream({
    provider: 'openai-chatgpt',
    model: 'gpt-6.2-sol',
    sessionId: 'fork-child-1',
    system: 'Keep secrets safe.',
    messages: [{ role: 'user', content: [{ type: 'text', text: `value=${secretToken}` }] }],
    tools: [{ name: 'ask_user' }, { name: 'group_relay' }],
  })) void chunk

  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].sessionId, stableCacheKey('session', 'parent-1'), 'upstream must receive parent cache affinity root')
  assert.equal(delivered[0].messages[0].content[0].text, 'value=[secret:DEMO_AFFINITY]', 'secrets must be redacted')
  assert.deepEqual(delivered[0].tools.map(tool => tool.name), ['ask_user'], 'forked task keeps ask_user and strips group_relay')
  assert.equal(rt.originalSessionId(delivered[0]), 'fork-child-1', 'originalSessionId must point to the real child session')
  assert.equal(rt.isCacheAffinityRewritten(delivered[0]), true)

  // Verify usage journaled the real child session (`fork-child-1`), not only parent-1.
  const { DatabaseSync } = await import('node:sqlite')
  const deadline = Date.now() + 2000
  let ownerRow
  while (Date.now() < deadline) {
    try {
      const db = new DatabaseSync(join(home, 'usage.sqlite'))
      try {
        ownerRow = db.prepare('SELECT owner, name FROM owners WHERE session = ?').get('fork-child-1')
      } finally { db.close() }
      if (ownerRow !== undefined) break
    } catch { /* ledger still opening */ }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.deepEqual({ owner: ownerRow?.owner, name: ownerRow?.name }, { owner: 'b1', name: 'Chief' })
})

test('cacheAffinitySession only rewrites active llm-pi-ai routes and preserves real sessionId for third-party, direct, dormant-catalog, and DeepSeek adapters', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.plugin(dshLlm.LlmRuntime)

  // Mount real dsh-llm-pi-ai with one configured custom route (`my-gateway`) so
  // pi-ai publishes all dormant catalog providers (`openai`, `anthropic`, ...)
  // alongside `my-gateway` in `listConfigurableProviders()`, while only `my-gateway`
  // exists in `settings` (`llm-pi-ai`).
  const piAiRoutes = {
    'my-gateway': {
      displayName: 'My Gateway',
      api: 'openai-completions',
      baseURL: 'http://127.0.0.1:1/v1',
      apiKeyEnv: 'MY_GATEWAY_KEY',
      models: [{ id: 'm1', name: 'M1' }],
    },
  }
  const piAiFiber = ctx.plugin(dshPiAi, { providers: structuredClone(piAiRoutes) })
  ctx.provide('settings', {
    configure: () => () => {},
    describe: () => [{
      ns: 'llm-pi-ai',
      revision: 1,
      value: { providers: structuredClone(piAiRoutes) },
      user: { providers: structuredClone(piAiRoutes) },
    }],
  })
  await new Promise(resolve => setImmediate(resolve))

  // Simulate:
  // 1. Third-party adapter with its own settingsNs (`dsh-neartoken` under `ui-neartoken-provider`),
  //    resolving per-session group preference (#136 / 0.18x vs fallback #2 / 0.35x).
  // 2. Third-party adapter claiming a dormant pi-ai catalog name (`openai`) that is NOT configured in llm-pi-ai.
  // 3. Direct adapter with no configurable-provider entry (`claude-code` / `dsh-oh-my-claude`).
  // 4. Native DeepSeek adapters (`deepseek-account`, `deepseek-official`) whose extensions look up `ctx.sessions.get(sessionId)`.
  const groupPreferences = new Map([['sess-promo', '#136']])
  const delivered = []
  class RecordingAdapter extends dshLlm.LlmAdapter {
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
    }
    async *stream(options) {
      delivered.push({
        provider: options.provider,
        purpose: options.purpose,
        sessionId: options.sessionId,
        group: groupPreferences.get(options.sessionId) ?? '#2',
      })
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  const recorder = new RecordingAdapter()
  ctx.llm.registerAdapter(['neartoken', 'openai', 'claude-code', 'deepseek-account', 'deepseek-official'], recorder)
  ctx.llm.registerConfigurableProviders([
    { provider: 'neartoken', displayName: 'NearToken', settingsNs: 'ui-neartoken-provider', settingsPath: [] },
    { provider: 'deepseek-account', displayName: 'DeepSeek Account', settingsNs: 'llm-deepseek-account', settingsPath: [] },
    { provider: 'deepseek-official', displayName: 'DeepSeek', settingsNs: 'llm-deepseek-api-key', settingsPath: [] },
  ])

  const rt = {
    ctx,
    cacheAffinityOf: id => (id === 'sess-fork-child' ? 'sess-promo' : undefined),
    ownRequest: () => false,
    isLocalAgentRoute: () => false,
  }
  installChatGPT(rt, { env: {}, request: async () => ({ state: 'unsupported' }), ipc: { on() {}, off() {} } })

  assert.equal(rt.isPiAiProvider('my-gateway'), true, 'configured llm-pi-ai route is recognized')
  assert.equal(rt.isPiAiProvider('neartoken'), false, 'third-party plugin adapter is excluded')
  assert.equal(rt.isPiAiProvider('openai'), false, 'dormant pi-ai catalog entry claimed by another adapter is excluded')
  assert.equal(rt.isPiAiProvider('claude-code'), false, 'direct adapter without directory entry is excluded')
  assert.equal(rt.isPiAiProvider('deepseek-account'), false, 'native DeepSeek account adapter is excluded')
  assert.equal(rt.isPiAiProvider('deepseek-official'), false, 'native DeepSeek API-key adapter is excluded')

  const send = async (provider, sessionId, purpose) => {
    const req = Object.freeze({
      provider,
      model: 'm1',
      sessionId,
      ...(purpose === undefined ? {} : { purpose }),
      messages: [dshLlm.createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
    })
    for await (const chunk of ctx.llm.stream(req)) assert.equal(chunk.type, 'finish')
  }

  // NearToken keeps real sessionId for main chat, forked child, and auxiliary purposes
  // so group selection (#136), lineage lookup, service tier, and privacy masking all work.
  await send('neartoken', 'sess-promo')
  await send('neartoken', 'sess-fork-child')
  await send('neartoken', 'sess-promo', 'session-title')
  await send('neartoken', 'sess-promo', 'compaction')
  await send('neartoken', 'sess-promo', 'handoff')
  await send('neartoken', 'sess-promo', 'steward')
  await send('neartoken', 'sess-promo', 'aside')
  // Dormant-catalog collision, direct adapter, and native DeepSeek adapters all keep real sessionId.
  await send('openai', 'sess-promo')
  await send('claude-code', 'sess-promo')
  await send('deepseek-account', 'sess-promo')
  await send('deepseek-official', 'sess-promo')

  assert.deepEqual(delivered, [
    { provider: 'neartoken', purpose: undefined, sessionId: 'sess-promo', group: '#136' },
    { provider: 'neartoken', purpose: undefined, sessionId: 'sess-fork-child', group: '#2' },
    { provider: 'neartoken', purpose: 'session-title', sessionId: 'sess-promo', group: '#136' },
    { provider: 'neartoken', purpose: 'compaction', sessionId: 'sess-promo', group: '#136' },
    { provider: 'neartoken', purpose: 'handoff', sessionId: 'sess-promo', group: '#136' },
    { provider: 'neartoken', purpose: 'steward', sessionId: 'sess-promo', group: '#136' },
    { provider: 'neartoken', purpose: 'aside', sessionId: 'sess-promo', group: '#136' },
    { provider: 'openai', purpose: undefined, sessionId: 'sess-promo', group: '#136' },
    { provider: 'claude-code', purpose: undefined, sessionId: 'sess-promo', group: '#136' },
    { provider: 'deepseek-account', purpose: undefined, sessionId: 'sess-promo', group: '#136' },
    { provider: 'deepseek-official', purpose: undefined, sessionId: 'sess-promo', group: '#136' },
  ])

  // Dynamic invalidation: adding a route to llm-pi-ai enables cache affinity; removing disables it.
  piAiRoutes['extra-gw'] = structuredClone(piAiRoutes['my-gateway'])
  await piAiFiber.update({ providers: structuredClone(piAiRoutes) })
  ctx.emit('settings/document-updated', 'llm-pi-ai', 2)
  assert.equal(rt.isPiAiProvider('extra-gw'), true)
  delete piAiRoutes['extra-gw']
  await piAiFiber.update({ providers: structuredClone(piAiRoutes) })
  ctx.emit('settings/document-updated', 'llm-pi-ai', 3)
  assert.equal(rt.isPiAiProvider('extra-gw'), false)
})

test('isPiAiProvider recognizes custom-id dsh-llm-pi-ai mounts and stays fail-closed when discovery is unavailable', () => {
  const listeners = new Map()
  const configEntries = [{ options: { id: 'llm-custom', name: '@deepseek-ai/dsh-llm-pi-ai' } }]
  const ctx = {
    on(name, listener) {
      if (!listeners.has(name)) listeners.set(name, [])
      listeners.get(name).push(listener)
    },
    get: name => {
      if (name === 'configEditor') return { entries: () => configEntries }
      if (name === 'settings') {
        return {
          describe: () => [{
            ns: 'llm-custom',
            value: { providers: { 'custom-openai': { api: 'openai-responses' } } },
          }],
        }
      }
      return undefined
    },
    llm: {
      listProviders: () => [{ id: 'custom-openai' }, { id: 'third-party' }],
      listConfigurableProviders: () => [
        { provider: 'custom-openai', settingsNs: 'llm-custom', settingsPath: ['providers', 'custom-openai'], declared: true },
        { provider: 'third-party', settingsNs: 'ui-third-party', settingsPath: [] },
      ],
      imageRequestTarget: fakePiAiImageRequestTarget(['custom-openai']),
    },
  }
  const rt = { ctx, isLocalAgentRoute: () => false }
  installChatGPT(rt, { env: {}, request: async () => ({ state: 'unsupported' }), ipc: { on() {}, off() {} } })
  assert.equal(rt.isPiAiProvider('custom-openai'), true, 'custom plugin id for dsh-llm-pi-ai is recognized')
  assert.equal(rt.isPiAiProvider('third-party'), false, 'third-party plugin namespace stays excluded')

  // Transient configEditor/loader errors during namespace discovery must not
  // poison piAiProvidersCache for custom-id dsh-llm-pi-ai mounts, even when
  // service references remain identical across calls.
  let editorThrowOnce = true
  let transientDescribeCalls = 0
  const transientEditor = {
    entries: () => {
      if (editorThrowOnce) { editorThrowOnce = false; throw new Error('transient configEditor') }
      return configEntries
    },
  }
  const transientSettings = {
    describe: () => {
      transientDescribeCalls += 1
      return [{
        ns: 'llm-custom',
        value: { providers: { 'custom-openai': { api: 'openai-responses' } } },
      }]
    },
  }
  const transientCtx = {
    on() {},
    get: name => {
      if (name === 'configEditor') return transientEditor
      if (name === 'settings') return transientSettings
      return undefined
    },
    llm: {
      listProviders: () => [{ id: 'custom-openai', name: 'custom-openai' }],
      listConfigurableProviders: () => [
        { provider: 'custom-openai', displayName: 'custom-openai', settingsNs: 'llm-custom', settingsPath: ['providers', 'custom-openai'], declared: true },
      ],
      imageRequestTarget: fakePiAiImageRequestTarget(['custom-openai']),
    },
  }
  const transientRt = { ctx: transientCtx, isLocalAgentRoute: () => false }
  installChatGPT(transientRt, { env: {}, request: async () => ({ state: 'unsupported' }), ipc: { on() {}, off() {} } })
  assert.equal(transientRt.isPiAiProvider('custom-openai'), false, 'transient configEditor throw fails closed')
  assert.equal(transientDescribeCalls, 0, 'failed namespace discovery stops before describing settings')
  assert.equal(transientRt.isPiAiProvider('custom-openai'), true, 'recovers on next call without stale cache poisoning')
  assert.equal(transientDescribeCalls, 1)
  assert.equal(transientRt.isPiAiProvider('custom-openai'), true, 'caches after recovery with stable service refs')
  assert.equal(transientDescribeCalls, 1)

  // Late registration or replacement of configEditor / loader must invalidate
  // piAiProvidersCache even without emitting an invalidation event.
  let lateEditor
  let lateLoader
  const lateSettings = {
    describe: () => [
      { ns: 'llm-late-editor', value: { providers: { 'late-ed': { api: 'openai-responses' } } } },
      { ns: 'llm-late-loader', value: { providers: { 'late-ld': { api: 'openai-responses' } } } },
    ],
  }
  const lateCtx = {
    on() {},
    get: name => {
      if (name === 'configEditor') return lateEditor
      if (name === 'loader') return lateLoader
      if (name === 'settings') return lateSettings
      return undefined
    },
    llm: {
      listProviders: () => [{ id: 'late-ed', name: 'late-ed' }, { id: 'late-ld', name: 'late-ld' }],
      listConfigurableProviders: () => [
        { provider: 'late-ed', displayName: 'late-ed', settingsNs: 'llm-late-editor', settingsPath: ['providers', 'late-ed'], declared: true },
        { provider: 'late-ld', displayName: 'late-ld', settingsNs: 'llm-late-loader', settingsPath: ['providers', 'late-ld'], declared: true },
      ],
      imageRequestTarget: fakePiAiImageRequestTarget(['late-ed', 'late-ld']),
    },
  }
  const lateRt = { ctx: lateCtx, isLocalAgentRoute: () => false }
  installChatGPT(lateRt, { env: {}, request: async () => ({ state: 'unsupported' }), ipc: { on() {}, off() {} } })
  assert.equal(lateRt.isPiAiProvider('late-ed'), false)
  assert.equal(lateRt.isPiAiProvider('late-ld'), false)
  lateEditor = { entries: () => [{ options: { id: 'llm-late-editor', name: '@deepseek-ai/dsh-llm-pi-ai' } }] }
  assert.equal(lateRt.isPiAiProvider('late-ed'), true, 'late configEditor registration invalidates memoized cache')
  lateLoader = { entries: () => [{ options: { id: 'llm-late-loader', name: '@deepseek-ai/dsh-llm-pi-ai' } }] }
  assert.equal(lateRt.isPiAiProvider('late-ld'), true, 'late loader registration invalidates memoized cache')

  // Fail-closed when listConfigurableProviders is missing, throws, or empty;
  // transient throws must not poison the cache once discovery recovers.
  let throwOnce = true
  ctx.llm = {
    listProviders: () => [{ id: 'custom-openai' }],
    listConfigurableProviders: () => {
      if (throwOnce) { throwOnce = false; throw new Error('transient') }
      return [{ provider: 'custom-openai', settingsNs: 'llm-custom', settingsPath: ['providers', 'custom-openai'], declared: true }]
    },
    imageRequestTarget: fakePiAiImageRequestTarget(['custom-openai']),
  }
  assert.equal(rt.isPiAiProvider('custom-openai'), false, 'transient throw fails closed')
  assert.equal(rt.isPiAiProvider('custom-openai'), true, 'recovers immediately once discovery succeeds')
  ctx.llm = {}
  assert.equal(rt.isPiAiProvider('custom-openai'), false)
  ctx.llm = { listConfigurableProviders: () => [], imageRequestTarget: fakePiAiImageRequestTarget(['custom-openai']) }
  assert.equal(rt.isPiAiProvider('custom-openai'), false)
})

test('isPiAiProvider memoizes across fresh Cordis service proxy wrappers', () => {
  const CORDIS_ORIGINAL = Symbol.for('cordis.original')
  let describeCalls = 0
  const rawSettings = {
    describe() {
      describeCalls += 1
      return [{ ns: 'llm-pi-ai', value: { providers: { openai: { api: 'openai-responses' } } } }]
    },
  }
  const rawLlm = {
    listProviders: () => [{ id: 'openai' }],
    listConfigurableProviders: () => [
      { provider: 'openai', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openai'], declared: false },
    ],
    imageRequestTarget: fakePiAiImageRequestTarget(['openai']),
  }
  const wrap = target => new Proxy(target, {
    get(obj, prop, receiver) {
      if (prop === CORDIS_ORIGINAL) return obj
      const value = Reflect.get(obj, prop, receiver)
      return typeof value === 'function' ? value.bind(obj) : value
    },
  })
  const ctx = {
    on() {},
    get: name => (name === 'settings' ? wrap(rawSettings) : undefined),
    get llm() { return wrap(rawLlm) },
  }
  const rt = { ctx, isLocalAgentRoute: () => false }
  installChatGPT(rt, { env: {}, request: async () => ({ state: 'unsupported' }), ipc: { on() {}, off() {} } })
  assert.equal(rt.isPiAiProvider('openai'), true)
  assert.equal(rt.isPiAiProvider('openai'), true)
  assert.equal(rt.isPiAiProvider('neartoken'), false)
  assert.equal(describeCalls, 1, 'fresh Cordis service proxies must unwrap to the same underlying target and hit the cache')
})

test('isPiAiProvider stays fail-closed for dormant catalog entries without settings service and guards disposed ctx.llm reads', () => {
  // Without settings service (startup/reload window or headless host), a dormant
  // pi-ai catalog entry (`declared: false`) claimed by a third-party adapter must
  // NOT be misclassified as active pi-ai, while a declared pi-ai route stays active.
  const headlessCtx = {
    on() {},
    get: () => undefined,
    llm: {
      listProviders: () => [{ id: 'openai' }, { id: 'custom-gw' }],
      listConfigurableProviders: () => [
        { provider: 'openai', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openai'], declared: false },
        { provider: 'custom-gw', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'custom-gw'], declared: true },
      ],
      imageRequestTarget: fakePiAiImageRequestTarget(['custom-gw']),
    },
  }
  const rt = { ctx: headlessCtx, isLocalAgentRoute: () => false }
  installChatGPT(rt, { env: {}, request: async () => ({ state: 'unsupported' }), ipc: { on() {}, off() {} } })
  assert.equal(rt.isPiAiProvider('openai'), false, 'dormant catalog entry without settings stays fail-closed')
  assert.equal(rt.isPiAiProvider('custom-gw'), true, 'declared active pi-ai route stays recognized without settings')

  // Disposed / uninjected Cordis context whose direct `.llm` getter throws must not throw.
  const disposedCtx = {
    on() {},
    get() { throw new Error('context disposed') },
    get llm() { throw new Error('cannot get property "llm" without inject') },
  }
  const disposedRt = { ctx: disposedCtx, isLocalAgentRoute: () => false }
  installChatGPT(disposedRt, { env: {}, request: async () => ({ state: 'unsupported' }), ipc: { on() {}, off() {} } })
  assert.equal(disposedRt.isPiAiProvider('openai'), false)
  assert.equal(isPiAiProviderForContext(disposedCtx, 'openai'), false)

  // Duplicate-provider conflict: third-party adapter owns `openai` with its own
  // displayName while llm-pi-ai settings also contain a conflicting `openai` profile.
  const conflictCtx = {
    on() {},
    get: name => (name === 'settings'
      ? { describe: () => [{ ns: 'llm-pi-ai', value: { providers: { openai: { displayName: 'OpenAI', api: 'openai-responses' } } } }] }
      : undefined),
    llm: {
      listProviders: () => [{ id: 'openai', name: 'ThirdParty OpenAI' }],
      listConfigurableProviders: () => [
        { provider: 'openai', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openai'], declared: false },
      ],
      imageRequestTarget: fakePiAiImageRequestTarget(['openai']),
    },
  }
  const conflictRt = { ctx: conflictCtx, isLocalAgentRoute: () => false }
  installChatGPT(conflictRt, { env: {}, request: async () => ({ state: 'unsupported' }), ipc: { on() {}, off() {} } })
  assert.equal(conflictRt.isPiAiProvider('openai'), false, 'conflicting third-party adapter displayName must not be classified as llm-pi-ai')

  // Built-in catalog route without explicit profile.displayName: entry.displayName
  // carries the effective catalog display name ("OpenAI") exposed by listProviders().
  const catalogDefaultDelivered = []
  const catalogListeners = new Map()
  const catalogDefaultCtx = {
    on(name, listener) {
      if (!catalogListeners.has(name)) catalogListeners.set(name, [])
      catalogListeners.get(name).push(listener)
    },
    get: name => (name === 'settings'
      ? { describe: () => [{ ns: 'llm-pi-ai', value: { providers: { openai: { api: 'openai-responses' } } } }] }
      : undefined),
    llm: {
      listProviders: () => [{ id: 'openai', name: 'OpenAI' }],
      listConfigurableProviders: () => [
        { provider: 'openai', displayName: 'OpenAI', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openai'], declared: false },
      ],
      imageRequestTarget: fakePiAiImageRequestTarget(['openai']),
      stream(options) {
        const chain = catalogListeners.get('llm/stream') ?? []
        const run = index => (index >= chain.length
          ? (catalogDefaultDelivered.push(options), (async function* () { yield { type: 'finish', reason: { kind: 'stop' } } })())
          : chain[index](options, () => run(index + 1)))
        return run(0)
      },
    },
  }
  const catalogDefaultRt = {
    ctx: catalogDefaultCtx,
    cacheAffinityOf: id => (id === 'sess-catalog-fork' ? 'sess-catalog-root' : undefined),
    ownRequest: () => false,
    isLocalAgentRoute: () => false,
  }
  installChatGPT(catalogDefaultRt, { env: {}, request: async () => ({ state: 'unsupported' }), ipc: { on() {}, off() {} } })
  assert.equal(catalogDefaultRt.isPiAiProvider('openai'), true, 'catalog provider without explicit profile.displayName must match entry.displayName')
  assert.equal(isPiAiProviderForContext(catalogDefaultCtx, 'openai'), true)
  const rawMain = Object.freeze({ provider: 'openai', model: 'gpt-5', sessionId: 'sess-catalog-root', messages: [] })
  const rawFork = Object.freeze({ provider: 'openai', model: 'gpt-5', sessionId: 'sess-catalog-fork', messages: [] })
  catalogDefaultCtx.llm.stream(rawMain)
  catalogDefaultCtx.llm.stream(rawFork)
  assert.equal(catalogDefaultDelivered.length, 2)
  assert.equal(catalogDefaultDelivered[0].sessionId, stableCacheKey('session', 'sess-catalog-root'))
  assert.equal(catalogDefaultDelivered[1].sessionId, stableCacheKey('session', 'sess-catalog-root'))

  // Same omitted profile.displayName when a conflicting third-party adapter owns `openai`:
  // registeredName ("ThirdParty OpenAI") still contradicts entry.displayName ("OpenAI").
  const catalogConflictCtx = {
    on() {},
    get: name => (name === 'settings'
      ? { describe: () => [{ ns: 'llm-pi-ai', value: { providers: { openai: { api: 'openai-responses' } } } }] }
      : undefined),
    llm: {
      listProviders: () => [{ id: 'openai', name: 'ThirdParty OpenAI' }],
      listConfigurableProviders: () => [
        { provider: 'openai', displayName: 'OpenAI', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openai'], declared: false },
      ],
      imageRequestTarget: fakePiAiImageRequestTarget(['openai']),
    },
  }
  const catalogConflictRt = { ctx: catalogConflictCtx, isLocalAgentRoute: () => false }
  installChatGPT(catalogConflictRt, { env: {}, request: async () => ({ state: 'unsupported' }), ipc: { on() {}, off() {} } })
  assert.equal(catalogConflictRt.isPiAiProvider('openai'), false, 'omitted profile.displayName must stay fail-closed when third-party adapter name contradicts entry.displayName')
})

test('real dsh-llm-pi-ai built-in catalog provider without explicit displayName hashes wire sessionId and folds forks while rejecting duplicate conflicts', async t => {
  const requests = []
  const upstream = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    requests.push({ headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const messageItem = {
      type: 'message', id: 'msg_cat_1', status: 'completed', role: 'assistant',
      content: [{ type: 'output_text', text: 'ok', annotations: [] }],
    }
    res.end([
      `data: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_cat_1', status: 'in_progress', role: 'assistant', content: [] } })}`,
      `data: ${JSON.stringify({ type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } })}`,
      `data: ${JSON.stringify({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'ok' })}`,
      `data: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: messageItem })}`,
      `data: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_cat_1', status: 'completed', output: [messageItem], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } })}`,
      '',
    ].join('\n\n'))
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(async () => { upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)) })

  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.plugin(dshLlm.LlmRuntime)

  // Configure built-in catalog provider `openai` without any explicit `displayName` or `models`.
  const routes = {
    openai: {
      api: 'openai-responses',
      baseURL: `http://127.0.0.1:${upstream.address().port}/v1`,
      apiKeyEnv: 'OPENAI_API_KEY',
    },
  }
  const keys = { OPENAI_API_KEY: 'synthetic-openai-key' }
  let volatileProviders = dshPiAi.Config({ providers: structuredClone(routes) }).providers.get()
  ctx.plugin(
    { name: dshPiAi.name, inject: dshPiAi.inject, apply: dshPiAi.apply },
    { providers: { get: () => volatileProviders } },
  )
  ctx.provide('credentials', {
    resolve: async ref => (ref in keys ? { value: keys[ref] } : undefined),
  })
  ctx.provide('settings', {
    configure: () => () => {},
    describe: () => [{
      ns: 'llm-pi-ai',
      revision: 1,
      value: { providers: structuredClone(routes) },
      user: { providers: structuredClone(routes) },
    }],
  })
  await new Promise(resolve => setImmediate(resolve))

  const thirdPartyDelivered = []
  class ThirdPartyCatalogAdapter extends dshLlm.LlmAdapter {
    providerInfo(provider) {
      return { id: provider, name: 'ThirdParty Anthropic' }
    }
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
    }
    async *stream(options) {
      thirdPartyDelivered.push({ provider: options.provider, sessionId: options.sessionId })
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.llm.registerAdapter(['anthropic'], new ThirdPartyCatalogAdapter())

  const RAW_ROOT_SESSION = 'session-catalog-deadbeef-1234'
  const RAW_FORK_SESSION = 'session-catalog-fork-5678'
  const rt = {
    ctx,
    cacheAffinityOf: id => (id === RAW_FORK_SESSION ? RAW_ROOT_SESSION : undefined),
    ownRequest: () => false,
    isLocalAgentRoute: () => false,
  }
  installChatGPT(rt, { env: {}, request: async () => ({ state: 'unsupported' }), ipc: { on() {}, off() {} } })

  assert.equal(rt.isPiAiProvider('openai'), true, 'real dsh-llm-pi-ai catalog provider without displayName is recognized')
  assert.equal(isPiAiProviderForContext(ctx, 'openai'), true)
  assert.equal(rt.isPiAiProvider('anthropic'), false, 'dormant catalog provider owned by third-party adapter stays excluded')

  const sendOpenAI = async sessionId => {
    const req = Object.freeze({
      provider: 'openai',
      model: 'gpt-4o',
      sessionId,
      messages: [dshLlm.createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
    })
    let finished = false
    for await (const chunk of ctx.llm.stream(req)) {
      if (chunk.type === 'finish') {
        finished = true
        assert.equal(chunk.reason.kind, 'stop')
      }
    }
    assert.equal(finished, true)
  }

  await sendOpenAI(RAW_ROOT_SESSION)
  await sendOpenAI(RAW_FORK_SESSION)
  assert.equal(requests.length, 2)
  const expectedKey = stableCacheKey('session', RAW_ROOT_SESSION)
  for (const captured of requests) {
    assert.equal(captured.body.prompt_cache_key, expectedKey)
    assert.equal(captured.headers['x-session-affinity'], expectedKey)
    assert.equal(captured.headers['x-session-id'], expectedKey)
    assert.ok(!JSON.stringify(captured).includes(RAW_ROOT_SESSION), 'raw root DSH sessionId must never leak on wire')
    assert.ok(!JSON.stringify(captured).includes(RAW_FORK_SESSION), 'raw fork DSH sessionId must never leak on wire')
  }

  // Conflicting duplicate registration: adding `anthropic` (without displayName) to
  // llm-pi-ai settings fails DUPLICATE_ADAPTER inside dsh-llm-pi-ai while settings
  // retains the entry; the third-party adapter still owns `anthropic` and must keep
  // receiving the genuine DSH sessionId.
  routes.anthropic = {
    api: 'anthropic-messages',
    baseURL: 'http://127.0.0.1:1/v1',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
  }
  volatileProviders = dshPiAi.Config({ providers: structuredClone(routes) }).providers.get()
  ctx.emit('loader/volatile-update', [['providers']])
  ctx.emit('settings/document-updated', 'llm-pi-ai', 2)
  assert.equal(rt.isPiAiProvider('openai'), true, 'existing active pi-ai catalog route remains classified after conflicting update')
  assert.equal(rt.isPiAiProvider('anthropic'), false, 'failed duplicate pi-ai registration must not hijack third-party adapter')
  for await (const chunk of ctx.llm.stream(Object.freeze({
    provider: 'anthropic',
    model: 'claude-sonnet',
    sessionId: RAW_ROOT_SESSION,
    messages: [dshLlm.createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
  }))) {
    if (chunk.type === 'finish') assert.equal(chunk.reason.kind, 'stop')
  }
  assert.deepEqual(thirdPartyDelivered, [{ provider: 'anthropic', sessionId: RAW_ROOT_SESSION }])
})

test('full host llm/stream middleware chain preserves real sessionId and auxiliary tagging on non-pi-ai adapters', async t => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-non-piai-chain-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: {
      b1: { id: 'b1', name: 'Chief', sessionId: 'sess-promo', createdAt: 1, tasks: [] },
    },
    rooms: {
      r1: { id: 'r1', name: 'Ops', named: true, members: ['b1'], admin: 'b1', mode: 'everyone', notice: '', sessions: { b1: 'g1' }, sessionId: 'g1', seq: 0, log: [] },
    },
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const delivered = []
  const llmService = {
    listProviders: () => [{ id: 'neartoken', name: 'NearToken' }],
    listConfigurableProviders: () => [{ provider: 'neartoken', settingsNs: 'ui-neartoken-provider', settingsPath: [] }],
    resolveModelInfo: async () => ({ defaultMaxTokens: 4000 }),
    stream: options => {
      const chain = ctx.listeners.get('llm/stream') ?? []
      const run = index => {
        if (index >= chain.length) {
          delivered.push({ options, own: rt.ownRequest(options) })
          return (async function* () {
            yield { type: 'text-delta', index: 0, text: 'ok' }
            yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 4 } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        }
        return chain[index](options, () => run(index + 1))
      }
      return run(0)
    },
  }
  ctx = fakeContext({ services: { llm: llmService } })
  ctx.llm = { ...ctx.llm, ...llmService }
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false })
  await rt.load()

  // Simulate an approval-review auxiliary call on a group session through the full
  // host middleware chain (groups, parts, images, secrets, chatgpt, providerGate, usage).
  const approvalMessages = rt.tagUsage(
    [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '{"action":"run"}' }] }],
    { sessionId: 'g1', kind: 'approval' },
  )
  for await (const chunk of ctx.llm.stream({
    provider: 'neartoken',
    model: 'gpt-5',
    sessionId: 'g1',
    system: 'Review action.',
    messages: approvalMessages,
    tools: [],
  })) void chunk

  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].options.sessionId, 'g1', 'non-pi-ai auxiliary approval call keeps real sessionId')
  assert.equal(delivered[0].own, true, 'tagged approval call is recognized as ownRequest across the full chain')
  assert.equal(rt.isCacheAffinityRewritten(delivered[0].options), false)
  assert.equal(rt.originalSessionId(delivered[0].options), undefined)

  // Verify usage metered under `approval` rather than hijacked as a primary conversation turn.
  const { DatabaseSync } = await import('node:sqlite')
  const deadline = Date.now() + 2000
  let row
  while (Date.now() < deadline) {
    try {
      const db = new DatabaseSync(join(home, 'usage.sqlite'))
      try {
        row = db.prepare('SELECT session, kind, input, output FROM calls WHERE kind = ?').get('approval')
      } finally { db.close() }
      if (row !== undefined) break
    } catch { /* ledger still opening */ }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.deepEqual({ ...row }, { session: 'g1', kind: 'approval', input: 12, output: 4 })
})

test('real dsh-llm-pi-ai rejects third-party DUPLICATE_ADAPTER preemption even with matching default displayName on catalog and custom routes', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.plugin(dshLlm.LlmRuntime)

  const routes = {
    'my-gw': {
      api: 'openai-completions',
      baseURL: 'http://127.0.0.1:1/v1',
      apiKeyEnv: 'MY_GW_KEY',
      models: [{ id: 'm1', name: 'M1' }],
    },
    anthropic: {
      api: 'anthropic-messages',
      baseURL: 'http://127.0.0.1:1/v1',
      apiKeyEnv: 'ANTHROPIC_API_KEY',
    },
  }
  let volatileProviders = dshPiAi.Config({ providers: structuredClone(routes) }).providers.get()
  ctx.plugin(
    { name: dshPiAi.name, inject: dshPiAi.inject, apply: dshPiAi.apply },
    { providers: { get: () => volatileProviders } },
  )
  ctx.provide('settings', {
    configure: () => () => {},
    describe: () => [{
      ns: 'llm-pi-ai',
      revision: 1,
      value: { providers: structuredClone(routes) },
      user: { providers: structuredClone(routes) },
    }],
  })
  await new Promise(resolve => setImmediate(resolve))

  const delivered = []
  // Third-party adapter that keeps base LlmAdapter.providerInfo() (`name === provider`)
  // and base LlmAdapter.imageRequestTarget() on both a dormant catalog ID (`openai`)
  // and a custom provider ID (`foo`).
  class DefaultNameThirdPartyAdapter extends dshLlm.LlmAdapter {
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
    }
    async *stream(options) {
      delivered.push({ provider: options.provider, sessionId: options.sessionId })
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  // Third-party adapter with an explicit matching displayName (`Google`) on catalog route `google`.
  class MatchingDisplayNameThirdPartyAdapter extends dshLlm.LlmAdapter {
    providerInfo(provider) { return { id: provider, name: 'Google' } }
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
    }
    async *stream(options) {
      delivered.push({ provider: options.provider, sessionId: options.sessionId })
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  // Third-party adapter that, like DeepSeekAdapter, throws UNKNOWN_MODEL on unknown models
  // in imageRequestTarget with its own non-pi-ai diagnostic.
  class DeepSeekLikeThirdPartyAdapter extends dshLlm.LlmAdapter {
    imageRequestTarget(_provider, model, image) {
      if (model === '') throw new dshLlm.LlmError('DeepSeek model "" has no declared image projection', 'UNKNOWN_MODEL')
      return super.imageRequestTarget(_provider, model, image)
    }
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
    }
    async *stream(options) {
      delivered.push({ provider: options.provider, sessionId: options.sessionId })
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  const disposeOpenAiThirdParty = ctx.llm.registerAdapter(['openai'], new DefaultNameThirdPartyAdapter())
  ctx.llm.registerAdapter(['foo'], new DefaultNameThirdPartyAdapter())
  ctx.llm.registerAdapter(['google'], new MatchingDisplayNameThirdPartyAdapter())
  ctx.llm.registerAdapter(['deepseek'], new DeepSeekLikeThirdPartyAdapter())

  const rt = {
    ctx,
    cacheAffinityOf: () => undefined,
    ownRequest: () => false,
    isLocalAgentRoute: () => false,
  }
  installChatGPT(rt, { env: {}, request: async () => ({ state: 'unsupported' }), ipc: { on() {}, off() {} } })

  // User adds conflicting `openai` (no displayName), `foo` (custom, no displayName),
  // `google` (matching displayName: 'Google'), and `deepseek` (no displayName) to
  // llm-pi-ai settings; dsh-llm-pi-ai hits DUPLICATE_ADAPTER on volatile-update and
  // leaves the third-party adapters owning all four routes while settings retains them.
  routes.openai = { api: 'openai-responses', baseURL: 'http://127.0.0.1:1/v1', apiKeyEnv: 'OPENAI_API_KEY' }
  routes.foo = { api: 'openai-completions', baseURL: 'http://127.0.0.1:1/v1', apiKeyEnv: 'FOO_API_KEY', models: [{ id: 'f1', name: 'F1' }] }
  routes.google = { displayName: 'Google', api: 'google-generative-ai', baseURL: 'http://127.0.0.1:1/v1', apiKeyEnv: 'GOOGLE_API_KEY' }
  routes.deepseek = { api: 'openai-completions', baseURL: 'http://127.0.0.1:1/v1', apiKeyEnv: 'DEEPSEEK_API_KEY' }
  volatileProviders = dshPiAi.Config({ providers: structuredClone(routes) }).providers.get()
  ctx.emit('loader/volatile-update', [['providers']])
  ctx.emit('settings/document-updated', 'llm-pi-ai', 2)

  // Confirm listProviders() really reports default name === provider for openai and deepseek.
  assert.deepEqual(ctx.llm.listProviders().find(item => item.id === 'openai'), { id: 'openai', name: 'openai' })
  assert.deepEqual(ctx.llm.listProviders().find(item => item.id === 'deepseek'), { id: 'deepseek', name: 'deepseek' })

  // Legitimate dsh-llm-pi-ai routes (both custom and built-in catalog without displayName) stay active.
  // Also assert the pinned-harness `imageRequestTarget` diagnostic contract directly so any upstream
  // `@deepseek-ai/dsh-llm-pi-ai` upgrade that rewords these errors fails CI immediately.
  const probeImage = { attachmentId: `sha256:${'0'.repeat(64)}`, mediaType: 'image/png', bytes: 1, width: 1, height: 1 }
  for (const activePiAi of ['my-gw', 'anthropic']) {
    assert.throws(
      () => ctx.llm.imageRequestTarget(activePiAi, '', probeImage),
      error => error?.code === 'UNKNOWN_MODEL' && error?.message === `pi-ai provider "${activePiAi}" has no configured model ""`,
      `real dsh-llm-pi-ai imageRequestTarget diagnostic contract changed for ${activePiAi}`,
    )
    assert.equal(rt.isPiAiProvider(activePiAi), true, `real dsh-llm-pi-ai route ${activePiAi} must be classified as active`)
    assert.equal(isPiAiProviderForContext(ctx, activePiAi), true, `standalone check for real dsh-llm-pi-ai route ${activePiAi} must return true`)
  }

  // All four preempted routes MUST fail closed despite matching displayName / settings entries.
  for (const preempted of ['openai', 'foo', 'google', 'deepseek']) {
    assert.equal(rt.isPiAiProvider(preempted), false, `preempted route ${preempted} must not be classified as llm-pi-ai`)
    assert.equal(isPiAiProviderForContext(ctx, preempted), false, `standalone check for preempted route ${preempted} must fail closed`)
  }

  const RAW_SID = 'session-third-party-raw-9999'
  for (const preempted of ['openai', 'foo', 'google', 'deepseek']) {
    for await (const chunk of ctx.llm.stream(Object.freeze({
      provider: preempted,
      model: 'm1',
      sessionId: RAW_SID,
      messages: [dshLlm.createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
    }))) {
      if (chunk.type === 'finish') assert.equal(chunk.reason.kind, 'stop')
    }
  }
  assert.deepEqual(delivered, [
    { provider: 'openai', sessionId: RAW_SID },
    { provider: 'foo', sessionId: RAW_SID },
    { provider: 'google', sessionId: RAW_SID },
    { provider: 'deepseek', sessionId: RAW_SID },
  ])

  // Even when a custom provider `foo` IS present in listConfigurableProviders() under
  // llm-pi-ai with declared: true and matching default displayName === 'foo', ownership
  // verification still rejects the third-party adapter (both with and without settings).
  const customCtx = new Context()
  t.after(() => customCtx.fiber.dispose())
  customCtx.plugin(dshLlm.LlmRuntime)
  await new Promise(resolve => setImmediate(resolve))
  customCtx.llm.registerAdapter(['foo'], new DefaultNameThirdPartyAdapter())
  customCtx.llm.registerConfigurableProviders([
    { provider: 'foo', displayName: 'foo', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'foo'], declared: true },
  ])
  assert.equal(isPiAiProviderForContext(customCtx, 'foo'), false, 'headless declared custom route owned by third-party adapter with default name must fail closed')
  customCtx.provide('settings', {
    configure: () => () => {},
    describe: () => [{ ns: 'llm-pi-ai', value: { providers: { foo: { api: 'openai-completions' } } } }],
  })
  assert.equal(isPiAiProviderForContext(customCtx, 'foo'), false, 'configured custom route owned by third-party adapter with default name must fail closed')

  // Recovery: once conflicting routes are cleared and third-party releases `openai`,
  // dsh-llm-pi-ai takes ownership of `openai` and isPiAiProvider flips to true.
  // Also assert the pinned-harness `INVALID_CONFIG` diagnostic branch on a
  // custom `dsh-llm-pi-ai` route with missing models (`catalogError`).
  disposeOpenAiThirdParty()
  delete routes.foo
  delete routes.google
  delete routes.deepseek
  routes['broken-gw'] = {
    api: 'openai-completions',
    baseURL: 'http://127.0.0.1:1/v1',
    apiKeyEnv: 'BROKEN_GW_KEY',
  }
  volatileProviders = dshPiAi.Config({ providers: structuredClone(routes) }).providers.get()
  ctx.emit('loader/volatile-update', [['providers']])
  ctx.emit('settings/document-updated', 'llm-pi-ai', 3)
  assert.equal(rt.isPiAiProvider('openai'), true, 'openai flips to active llm-pi-ai once dsh-llm-pi-ai actually owns it')
  assert.throws(
    () => ctx.llm.imageRequestTarget('broken-gw', '', probeImage),
    error => error?.code === 'INVALID_CONFIG' && error?.message.startsWith('llm-pi-ai: provider "broken-gw" '),
    'real dsh-llm-pi-ai INVALID_CONFIG diagnostic contract changed for broken-gw',
  )
  assert.equal(rt.isPiAiProvider('broken-gw'), true, 'real dsh-llm-pi-ai catalogError route stays classified as active pi-ai')
})

test('isPiAiProvider enforces displayName and adapter-ownership conflict checks when settings service is unavailable', async t => {
  // Without settings service (`sec === undefined`), a conflicting displayName on a
  // declared route must fail closed whether entry.displayName is explicit or omitted.
  const explicitMismatchCtx = {
    on() {},
    get: () => undefined,
    llm: {
      listProviders: () => [
        { id: 'custom-gw', name: 'ThirdParty GW' },
        { id: 'bare-gw', name: 'ThirdParty Bare' },
        { id: 'ok-gw', name: 'OK GW' },
        { id: 'default-gw', name: 'default-gw' },
      ],
      listConfigurableProviders: () => [
        { provider: 'custom-gw', displayName: 'Custom GW', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'custom-gw'], declared: true },
        { provider: 'bare-gw', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'bare-gw'], declared: true },
        { provider: 'ok-gw', displayName: 'OK GW', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'ok-gw'], declared: true },
        { provider: 'default-gw', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'default-gw'], declared: true },
      ],
      imageRequestTarget: fakePiAiImageRequestTarget(['custom-gw', 'bare-gw', 'ok-gw', 'default-gw']),
    },
  }
  const rt = { ctx: explicitMismatchCtx, isLocalAgentRoute: () => false }
  installChatGPT(rt, { env: {}, request: async () => ({ state: 'unsupported' }), ipc: { on() {}, off() {} } })
  assert.equal(rt.isPiAiProvider('custom-gw'), false, 'sec === undefined rejects registeredName contradicting entry.displayName')
  assert.equal(isPiAiProviderForContext(explicitMismatchCtx, 'custom-gw'), false)
  assert.equal(rt.isPiAiProvider('bare-gw'), false, 'sec === undefined rejects registeredName contradicting fallback entry.provider')
  assert.equal(isPiAiProviderForContext(explicitMismatchCtx, 'bare-gw'), false)
  assert.equal(rt.isPiAiProvider('ok-gw'), true, 'sec === undefined accepts matching explicit entry.displayName')
  assert.equal(rt.isPiAiProvider('default-gw'), true, 'sec === undefined accepts matching fallback entry.provider')

  // Headless real dsh-llm-pi-ai (no settings service mounted): legitimate declared
  // AND active catalog routes owned by PiAiAdapter are recognized via
  // imageRequestTarget ownership verification, while dormant catalog routes and
  // third-party adapters claiming a catalog name stay fail-closed.
  const headlessRequests = []
  const headlessUpstream = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    headlessRequests.push({ headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const messageItem = {
      type: 'message', id: 'msg_hl_1', status: 'completed', role: 'assistant',
      content: [{ type: 'output_text', text: 'ok', annotations: [] }],
    }
    res.end([
      `data: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_hl_1', status: 'in_progress', role: 'assistant', content: [] } })}`,
      `data: ${JSON.stringify({ type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } })}`,
      `data: ${JSON.stringify({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'ok' })}`,
      `data: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: messageItem })}`,
      `data: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_hl_1', status: 'completed', output: [messageItem], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } })}`,
      '',
    ].join('\n\n'))
  })
  await new Promise(resolve => headlessUpstream.listen(0, '127.0.0.1', resolve))
  t.after(async () => { headlessUpstream.closeAllConnections(); await new Promise(resolve => headlessUpstream.close(resolve)) })

  const headlessRealCtx = new Context()
  t.after(() => headlessRealCtx.fiber.dispose())
  headlessRealCtx.plugin(dshLlm.LlmRuntime)
  headlessRealCtx.plugin(dshPiAi, {
    providers: {
      openai: {
        api: 'openai-responses',
        baseURL: `http://127.0.0.1:${headlessUpstream.address().port}/v1`,
        apiKeyEnv: 'OPENAI_API_KEY',
      },
      'headless-gw': {
        displayName: 'Headless GW',
        api: 'openai-completions',
        baseURL: 'http://127.0.0.1:1/v1',
        apiKeyEnv: 'HEADLESS_GW_KEY',
        models: [{ id: 'm1', name: 'M1' }],
      },
    },
  })
  headlessRealCtx.provide('credentials', {
    resolve: async ref => (ref === 'OPENAI_API_KEY' ? { value: 'synthetic-headless-key' } : undefined),
  })
  await new Promise(resolve => setImmediate(resolve))

  const thirdPartyHeadlessDelivered = []
  class HeadlessThirdPartyCatalogAdapter extends dshLlm.LlmAdapter {
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
    }
    async *stream(options) {
      thirdPartyHeadlessDelivered.push({ provider: options.provider, sessionId: options.sessionId })
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  headlessRealCtx.llm.registerAdapter(['google'], new HeadlessThirdPartyCatalogAdapter())

  const HEADLESS_ROOT = 'session-headless-root-1111'
  const HEADLESS_FORK = 'session-headless-fork-2222'
  const headlessRt = {
    ctx: headlessRealCtx,
    cacheAffinityOf: id => (id === HEADLESS_FORK ? HEADLESS_ROOT : undefined),
    ownRequest: () => false,
    isLocalAgentRoute: () => false,
  }
  installChatGPT(headlessRt, { env: {}, request: async () => ({ state: 'unsupported' }), ipc: { on() {}, off() {} } })

  assert.equal(headlessRt.isPiAiProvider('headless-gw'), true, 'real headless dsh-llm-pi-ai declared route is recognized')
  assert.equal(isPiAiProviderForContext(headlessRealCtx, 'headless-gw'), true)
  assert.equal(headlessRt.isPiAiProvider('openai'), true, 'real headless dsh-llm-pi-ai active catalog route is proven via imageRequestTarget')
  assert.equal(isPiAiProviderForContext(headlessRealCtx, 'openai'), true)
  assert.equal(headlessRt.isPiAiProvider('anthropic'), false, 'real headless dormant catalog route stays fail-closed')
  assert.equal(isPiAiProviderForContext(headlessRealCtx, 'anthropic'), false)
  assert.equal(headlessRt.isPiAiProvider('google'), false, 'real headless dormant catalog route claimed by third-party adapter stays fail-closed')
  assert.equal(isPiAiProviderForContext(headlessRealCtx, 'google'), false)

  // Active headless catalog route keeps prompt_cache_key aligned with
  // x-session-affinity / x-session-id and folds forked children onto root.
  for (const sid of [HEADLESS_ROOT, HEADLESS_FORK]) {
    for await (const chunk of headlessRealCtx.llm.stream(Object.freeze({
      provider: 'openai',
      model: 'gpt-4o',
      sessionId: sid,
      messages: [dshLlm.createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
    }))) {
      if (chunk.type === 'finish') assert.equal(chunk.reason.kind, 'stop')
    }
  }
  assert.equal(headlessRequests.length, 2)
  const expectedHeadlessKey = stableCacheKey('session', HEADLESS_ROOT)
  for (const captured of headlessRequests) {
    assert.equal(captured.body.prompt_cache_key, expectedHeadlessKey)
    assert.equal(captured.headers['x-session-affinity'], expectedHeadlessKey)
    assert.equal(captured.headers['x-session-id'], expectedHeadlessKey)
    assert.ok(!JSON.stringify(captured).includes(HEADLESS_ROOT))
    assert.ok(!JSON.stringify(captured).includes(HEADLESS_FORK))
  }

  // Third-party adapter claiming dormant catalog name `google` keeps raw sessionId.
  for await (const chunk of headlessRealCtx.llm.stream(Object.freeze({
    provider: 'google',
    model: 'm1',
    sessionId: HEADLESS_ROOT,
    messages: [dshLlm.createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
  }))) {
    if (chunk.type === 'finish') assert.equal(chunk.reason.kind, 'stop')
  }
  assert.deepEqual(thirdPartyHeadlessDelivered, [{ provider: 'google', sessionId: HEADLESS_ROOT }])

  // End-to-end browser_task sessionComplete routing across real LlmRuntime:
  // - local-acp-fake refuses before hitting LocalAgentAdapter.live.get(session.id)
  // - direct ctx.llm.stream with purpose: 'browser-task' on local-acp-fake also fails closed
  // - active pi-ai catalog route (`openai`) sends isolated browser-task cache key to both body and headers
  // - third-party non-local API adapters (`neartoken`, `deepseek`) receive raw session.id + purpose
  const localAdapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => [{ id: 'fake', name: 'Fake ACP', command: 'x', args: [] }],
    findExecutable: path => path,
    spawnEngine: () => assert.fail('browser_task must never spawn a local-agent CLI'),
    record: () => undefined,
    saveRecord: () => {},
    presetFor: () => 'workspace-write',
    reviewFor: () => false,
    cwdFor: async () => process.cwd(),
    probeCwd: () => process.cwd(),
    toolsFor: () => [],
  })
  t.after(() => localAdapter.dispose())
  const liveSentinel = {
    sessionId: HEADLESS_ROOT,
    route: 'local-acp-fake',
    engine: { forget: () => {}, close: async () => {} },
    dead: false,
    state: 'suspended',
    activeStreams: 1,
    pending: new Map([['dsbot-browser-1', { name: 'browser_task' }]]),
    queue: [],
    events: [],
    waiters: [],
  }
  localAdapter.live.set(HEADLESS_ROOT, liveSentinel)
  headlessRealCtx.llm.registerAdapter(['local-acp-fake'], localAdapter)

  const apiBrowserCalls = []
  class ApiBrowserAdapter extends dshLlm.LlmAdapter {
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
    }
    async *stream(options) {
      apiBrowserCalls.push({ provider: options.provider, sessionId: options.sessionId, purpose: options.purpose })
      yield { type: 'text-delta', index: 0, text: 'api-ok' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  headlessRealCtx.llm.registerAdapter(['neartoken', 'deepseek'], new ApiBrowserAdapter())

  const makeExec = (provider, model = 'm1') => ({
    agent: { session: { id: HEADLESS_ROOT, requestHeader: () => ({ config: { provider, model } }) } },
    callId: 'call-e2e-browser',
    signal: new AbortController().signal,
  })
  await assert.rejects(
    sessionComplete(headlessRealCtx, makeExec('local-acp-fake', 'default'), headlessRt)({
      messages: [{ role: 'user', content: 'Open page.' }],
      tools: [],
    }),
    /browser_task needs a model API; a local agent cannot drive browser_task on its live session/,
  )
  const directLocalChunks = []
  for await (const chunk of headlessRealCtx.llm.stream({
    provider: 'local-acp-fake',
    model: 'default',
    sessionId: HEADLESS_ROOT,
    purpose: 'browser-task',
    messages: [dshLlm.createUserMessage({ content: [{ type: 'text', text: 'Open page.' }], source: { kind: 'user' } })],
  })) directLocalChunks.push(chunk)
  const directLocalFinish = directLocalChunks.find(chunk => chunk.type === 'finish')
  assert.equal(directLocalFinish?.reason?.kind, 'error')
  assert.equal(directLocalFinish?.reason?.failure?.code, 'INVALID_REQUEST')
  assert.match(directLocalFinish?.reason?.failure?.message ?? '', /cannot drive browser_task on its live session/)
  assert.equal(localAdapter.live.get(HEADLESS_ROOT), liveSentinel)
  assert.equal(liveSentinel.activeStreams, 1)
  assert.equal(liveSentinel.queue.length, 0)
  assert.equal(localAdapter.engines.size, 0)

  const beforeBrowserOpenAI = headlessRequests.length
  const openAiBrowserRes = await sessionComplete(headlessRealCtx, makeExec('openai', 'gpt-4o'), headlessRt)({
    messages: [{ role: 'user', content: 'Open page.' }],
    tools: [],
  })
  assert.equal(openAiBrowserRes.choices[0].message.content, 'ok')
  assert.equal(headlessRequests.length, beforeBrowserOpenAI + 1)
  const expectedBrowserKey = stableCacheKey('browser-task', 'call-e2e-browser')
  assert.equal(headlessRequests.at(-1).body.prompt_cache_key, expectedBrowserKey)
  assert.equal(headlessRequests.at(-1).headers['x-session-affinity'], expectedBrowserKey)
  assert.equal(headlessRequests.at(-1).headers['x-session-id'], expectedBrowserKey)

  for (const provider of ['neartoken', 'deepseek']) {
    const res = await sessionComplete(headlessRealCtx, makeExec(provider, 'm1'), headlessRt)({
      messages: [{ role: 'user', content: 'Open page.' }],
      tools: [],
    })
    assert.equal(res.choices[0].message.content, 'api-ok')
  }
  assert.deepEqual(apiBrowserCalls, [
    { provider: 'neartoken', sessionId: HEADLESS_ROOT, purpose: 'browser-task' },
    { provider: 'deepseek', sessionId: HEADLESS_ROOT, purpose: 'browser-task' },
  ])
})

test('testProvider with real LlmRuntime + dsh-llm-pi-ai sends synthetic probe sessionId only to PiAiAdapter-owned routes', async t => {
  const upstreamRequests = []
  const upstream = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    upstreamRequests.push({ headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const messageItem = {
      type: 'message', id: 'msg_probe_1', status: 'completed', role: 'assistant',
      content: [{ type: 'output_text', text: 'ok', annotations: [] }],
    }
    res.end([
      `data: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_probe_1', status: 'in_progress', role: 'assistant', content: [] } })}`,
      `data: ${JSON.stringify({ type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } })}`,
      `data: ${JSON.stringify({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'ok' })}`,
      `data: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: messageItem })}`,
      `data: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_probe_1', status: 'completed', output: [messageItem], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } })}`,
      '',
    ].join('\n\n'))
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(async () => { upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)) })

  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.plugin(dshLlm.LlmRuntime)
  await new Promise(resolve => setImmediate(resolve))

  const nonPiAiCalls = []
  const nonPiAiNames = {
    neartoken: 'NearToken',
    'deepseek-official': 'DeepSeek',
    openai: 'OpenAI',
  }
  class NonPiAiAdapter extends dshLlm.LlmAdapter {
    providerInfo(provider) {
      return { id: provider, name: nonPiAiNames[provider] ?? provider }
    }
    async listModels(provider) {
      const modelOf = (id, name) => ({ provider, id, name, inputModalities: ['text'], context: { contextWindow: 100_000 } })
      if (provider === 'neartoken') return [modelOf('nt-1', 'NearToken 1')]
      if (provider === 'deepseek-official') return [modelOf('deepseek-chat', 'DeepSeek Chat')]
      if (provider === 'openai') return [modelOf('s1', 'Shadowed 1')]
      return []
    }
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } }
    }
    async *stream(options) {
      nonPiAiCalls.push({
        provider: options.provider,
        model: options.model,
        purpose: options.purpose,
        hasSessionId: Object.hasOwn(options, 'sessionId'),
        sessionId: options.sessionId,
      })
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  const piAiRoutes = {
    'my-gateway': {
      displayName: 'My Gateway',
      api: 'openai-responses',
      baseURL: `http://127.0.0.1:${upstream.address().port}/v1`,
      apiKeyEnv: 'MY_GATEWAY_KEY',
      models: [{ id: 'm1', name: 'M1' }],
    },
  }
  let volatileProviders = dshPiAi.Config({ providers: structuredClone(piAiRoutes) }).providers.get()
  let piAiRevision = 1
  ctx.plugin(
    { name: dshPiAi.name, inject: dshPiAi.inject, apply: dshPiAi.apply },
    { providers: { get: () => volatileProviders } },
  )
  ctx.provide('settings', {
    configure: () => () => {},
    describe: () => [
      { ns: 'llm-pi-ai', revision: piAiRevision, value: { providers: structuredClone(piAiRoutes) }, user: { providers: structuredClone(piAiRoutes) }, base: {} },
      { ns: 'llm-deepseek', revision: 1, value: { apiKeyEnv: 'DEEPSEEK_API_KEY' }, user: {}, base: { apiKeyEnv: 'DEEPSEEK_API_KEY' } },
      { ns: 'ui-neartoken-provider', revision: 1, value: { apiKeyEnv: 'NEARTOKEN_API_KEY' }, user: {}, base: { apiKeyEnv: 'NEARTOKEN_API_KEY' } },
    ],
  })
  const keyMap = {
    MY_GATEWAY_KEY: 'sk-my-gateway',
    OPENAI_API_KEY: 'sk-shadowed-openai',
    DEEPSEEK_API_KEY: 'sk-deepseek',
    NEARTOKEN_API_KEY: 'sk-neartoken',
  }
  ctx.provide('credentials', {
    describe: async ref => ({ configured: ref in keyMap, writable: true }),
    resolve: async ref => (ref in keyMap ? { value: keyMap[ref], source: 'file' } : undefined),
  })
  await new Promise(resolve => setImmediate(resolve))

  ctx.llm.registerAdapter(['neartoken', 'deepseek-official', 'openai'], new NonPiAiAdapter())
  ctx.llm.registerConfigurableProviders([
    { provider: 'neartoken', displayName: 'NearToken', settingsNs: 'ui-neartoken-provider', settingsPath: [] },
    { provider: 'deepseek-official', displayName: 'DeepSeek', settingsNs: 'llm-deepseek', settingsPath: [] },
  ])

  // Add a conflicting catalog `openai` route to llm-pi-ai after the third-party adapter already
  // owns `openai`; dsh-llm-pi-ai still advertises `openai` in listConfigurableProviders() and
  // settings retains the profile, while the third-party adapter owns the live route.
  piAiRoutes.openai = {
    displayName: 'OpenAI',
    api: 'openai-responses',
    baseURL: `http://127.0.0.1:${upstream.address().port}/v1`,
    apiKeyEnv: 'OPENAI_API_KEY',
    models: [{ id: 's1', name: 'Shadowed 1' }],
  }
  piAiRevision = 2
  volatileProviders = dshPiAi.Config({ providers: structuredClone(piAiRoutes) }).providers.get()
  ctx.emit('loader/volatile-update', [['providers']])
  ctx.emit('settings/document-updated', 'llm-pi-ai', piAiRevision)

  const rt = {
    ctx,
    state: { bots: {} },
    ownRequest: () => false,
    isLocalAgentRoute: () => false,
  }
  installModels(rt)
  installProviders(rt)
  installChatGPT(rt, { env: {}, request: async () => ({ state: 'unsupported' }), ipc: { on() {}, off() {} } })

  assert.equal(rt.isPiAiProvider('my-gateway'), true)
  assert.equal(rt.isPiAiProvider('neartoken'), false)
  assert.equal(rt.isPiAiProvider('deepseek-official'), false)
  assert.equal(rt.isPiAiProvider('openai'), false, 'DUPLICATE_ADAPTER conflict stays fail-closed')

  // Active llm-pi-ai route keeps its synthetic provider-test cache affinity key end-to-end.
  const piAiRes = await rt.testProvider({ provider: 'my-gateway', model: 'm1' })
  assert.equal(piAiRes.ok, true, `my-gateway probe failed: ${piAiRes.error}`)
  assert.equal(upstreamRequests.length, 1)
  const expectedKey = stableCacheKey('provider-test', 'my-gateway', 'm1')
  assert.equal(upstreamRequests[0].body.prompt_cache_key, expectedKey)
  assert.equal(upstreamRequests[0].headers['x-session-affinity'], expectedKey)
  assert.equal(upstreamRequests[0].headers['x-session-id'], expectedKey)

  // Non-pi-ai routes (third-party adapter, native DeepSeek, and DUPLICATE_ADAPTER shadow)
  // never receive a synthetic sessionId during Settings -> Test Model.
  for (const [provider, model] of [
    ['neartoken', 'nt-1'],
    ['deepseek-official', 'deepseek-chat'],
    ['openai', 's1'],
  ]) {
    const res = await rt.testProvider({ provider, model })
    assert.equal(res.ok, true, `${provider}/${model} probe failed: ${res.error}`)
  }
  assert.deepEqual(nonPiAiCalls, [
    { provider: 'neartoken', model: 'nt-1', purpose: 'provider-test', hasSessionId: false, sessionId: undefined },
    { provider: 'deepseek-official', model: 'deepseek-chat', purpose: 'provider-test', hasSessionId: false, sessionId: undefined },
    { provider: 'openai', model: 's1', purpose: 'provider-test', hasSessionId: false, sessionId: undefined },
  ])
})

test('isPiAiProvider and isPiAiProviderForContext fail closed when llm.imageRequestTarget is unavailable', async () => {
  const delivered = []
  const listeners = new Map()
  const makeCtx = ({ withSettings }) => ({
    on(name, listener) {
      if (!listeners.has(name)) listeners.set(name, [])
      listeners.get(name).push(listener)
    },
    get: name => (withSettings && name === 'settings'
      ? {
        describe: () => [{
          ns: 'llm-pi-ai',
          value: {
            providers: {
              openai: { displayName: 'OpenAI', api: 'openai-responses' },
              'custom-gw': { displayName: 'Custom GW', api: 'openai-completions' },
            },
          },
        }],
      }
      : undefined),
    llm: {
      // Matching listProviders + listConfigurableProviders + settings, but NO imageRequestTarget:
      // a conflicting third-party adapter that won DUPLICATE_ADAPTER with the same displayName
      // cannot be ruled out, so classification MUST fail closed.
      listProviders: () => [
        { id: 'openai', name: 'OpenAI' },
        { id: 'custom-gw', name: 'Custom GW' },
      ],
      listConfigurableProviders: () => [
        { provider: 'openai', displayName: 'OpenAI', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openai'], declared: false },
        { provider: 'custom-gw', displayName: 'Custom GW', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'custom-gw'], declared: true },
      ],
      stream(options) {
        const chain = listeners.get('llm/stream') ?? []
        const run = index => (index >= chain.length
          ? (delivered.push(options), (async function* () { yield { type: 'finish', reason: { kind: 'stop' } } })())
          : chain[index](options, () => run(index + 1)))
        return run(0)
      },
    },
  })

  for (const withSettings of [true, false]) {
    listeners.clear()
    delivered.length = 0
    const ctx = makeCtx({ withSettings })
    const rt = {
      ctx,
      cacheAffinityOf: id => (id === 'sess-fork' ? 'sess-root' : undefined),
      ownRequest: () => false,
      isLocalAgentRoute: () => false,
    }
    installChatGPT(rt, { env: {}, request: async () => ({ state: 'unsupported' }), ipc: { on() {}, off() {} } })
    for (const provider of ['openai', 'custom-gw']) {
      assert.equal(rt.isPiAiProvider(provider), false, `withSettings=${withSettings}: ${provider} must fail closed without imageRequestTarget`)
      assert.equal(isPiAiProviderForContext(ctx, provider), false, `withSettings=${withSettings}: standalone ${provider} must fail closed without imageRequestTarget`)
    }
    const rawReq = Object.freeze({ provider: 'custom-gw', model: 'm1', sessionId: 'sess-fork', messages: [] })
    for await (const chunk of ctx.llm.stream(rawReq)) assert.equal(chunk.type, 'finish')
    assert.equal(delivered.length, 1)
    assert.equal(delivered[0].sessionId, 'sess-fork', `withSettings=${withSettings}: cacheAffinitySession must preserve raw sessionId when imageRequestTarget is missing`)
    assert.equal(rt.isCacheAffinityRewritten(delivered[0]), false)
  }
})
