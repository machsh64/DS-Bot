import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import React from 'react'
import ReactDOM from 'react-dom'
import { stableCacheKey } from '../src/host/cache-key.js'
import { ACCENT_INKS } from '../src/shared/inks.js'
import { INTENT_TEXT_MAX, acceptValue, cleanSpecs, readPlan } from '../src/shared/settings-intent.js'
import { INTENT_SYSTEM, planSettings } from '../src/host/settings-intent.js'
import { redactor } from '../src/host/secrets.js'

const pluginDir = dirname(dirname(fileURLToPath(import.meta.url)))
const req = createRequire(import.meta.url)
const { outputFiles: clientFiles } = await build({
  stdin: {
    contents: `export { DEVICE_SETTLE_TIMEOUT_MS, INTENT_PROPERTY_CSS, evalCssLength, pagesBox, raceWith, readCssLength } from './src/client/settings-intent.js'`,
    resolveDir: pluginDir,
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const clientMod = { exports: {} }
new Function('module', 'exports', 'require', clientFiles[0].text)(clientMod, clientMod.exports, id => (
  id === 'react' ? React : id === 'react-dom' ? ReactDOM : id === '@deepseek-ai/dsh-client-ui-primitives' ? { IconSettingsOutlineMedium: () => null } : req(id)))
const { DEVICE_SETTLE_TIMEOUT_MS, INTENT_PROPERTY_CSS, evalCssLength, pagesBox, raceWith } = clientMod.exports

const SPECS = [
  { id: 'color-mode', kind: 'choice', name: 'Color mode', value: 'light', options: [['light', 'Light'], ['dark', 'Dark']] },
  { id: 'font-size', kind: 'number', name: 'Font size', value: 14, min: 12, max: 20, step: 1 },
  { id: 'line-height', kind: 'number', name: 'Line height', value: 1.55, min: 1.2, max: 2, step: 0.05 },
  { id: 'thinking', kind: 'switch', name: 'Show thinking', value: true },
  { id: 'accent', kind: 'color', name: 'Accent', value: null, nullable: true },
  { id: 'default-model', kind: 'model', name: 'Default model', value: null, nullable: true },
  { id: 'im', kind: 'open', name: 'IM' },
]
const MODELS = [{ ref: 'deepseek/chat', name: 'Chat' }]
const specs = () => cleanSpecs(SPECS)

test('a setting takes only a value it can keep', () => {
  const of = id => specs().get(id)
  assert.deepEqual(acceptValue(of('color-mode'), 'dark'), { value: 'dark' })
  assert.equal(acceptValue(of('color-mode'), 'sepia'), undefined)
  assert.deepEqual(acceptValue(of('font-size'), '16'), { value: 16 })
  assert.deepEqual(acceptValue(of('font-size'), 16.4), { value: 16 })
  assert.equal(acceptValue(of('font-size'), 99), undefined, 'out of range is refused, never clamped to something nobody said')
  assert.equal(acceptValue(of('font-size'), ''), undefined)
  assert.deepEqual(acceptValue(of('line-height'), 1.7), { value: 1.7 })
  assert.deepEqual(acceptValue({ kind: 'number', min: 0, max: 11, step: 3 }, 11), { value: 9 }, 'the last step, not one past the maximum')
  assert.equal(acceptValue(of('thinking'), 'false'), undefined)
  assert.deepEqual(acceptValue(of('accent'), '#AABBCC'), { value: '#aabbcc' })
  assert.deepEqual(acceptValue(of('accent'), null), { value: null })
  assert.equal(acceptValue(of('thinking'), null), undefined)
  assert.deepEqual(acceptValue(of('default-model'), 'deepseek/chat', MODELS), { value: 'deepseek/chat' })
  assert.equal(acceptValue(of('default-model'), 'made/up', MODELS), undefined)
  assert.equal(acceptValue(of('im'), true), undefined)
})

test('specs a control could not draw are left out', () => {
  const kept = cleanSpecs([
    ...SPECS, { id: 'font-size', kind: 'switch', value: false }, null, { id: 'x', kind: 'script' },
    { id: 'empty', kind: 'choice', options: [] }, { id: 'open-range', kind: 'number', min: 1 }, { kind: 'switch' },
  ])
  assert.deepEqual([...kept.keys()], SPECS.map(spec => spec.id))
  assert.equal(kept.get('font-size').kind, 'number', 'the first of two equal ids stays')
})

test('color presets are bounded in count and length and deduplicated', () => {
  const many = Array.from({ length: 80 }, (_, index) => `p${index}`)
  const bounded = cleanSpecs([
    { id: 'accent', kind: 'color', name: 'Accent', presets: ['deepseek', 'deepseek', '', 123, 'x'.repeat(65), 'charcoal'] },
    { id: 'many', kind: 'color', name: 'Many', presets: many },
    { id: 'oversized-only', kind: 'color', name: 'Oversized', presets: ['y'.repeat(65), ''] },
  ])
  assert.deepEqual(bounded.get('accent').presets, ['deepseek', 'charcoal'])
  assert.deepEqual(bounded.get('many').presets, many.slice(0, 32))
  assert.equal(bounded.get('oversized-only').presets, undefined)
})

test('accent preset IDs are exempt on accent while smuggled or oversized presets cannot leak saved secrets', async () => {
  const presetRedact = redactor([
    ...ACCENT_INKS.map((value, index) => ({ name: `INK_${index}`, value })),
    { name: 'PASS', value: 'hunter2' },
    { name: 'LONG_PASS', value: `${'z'.repeat(68)}hunter2` },
  ])
  const accentSpecs = [
    ...SPECS.filter(spec => spec.id !== 'accent'),
    { id: 'accent', kind: 'color', name: 'Accent', value: 'charcoal', nullable: true, presets: ACCENT_INKS },
  ]
  const presetModels = [{ ref: 'acme/chat', name: 'Chat' }]
  for (const preset of ACCENT_INKS) {
    for (const withPresets of [true, false]) {
      const rt = host({ redactSecrets: presetRedact, answer: '{"items":[{"id":"font-size","value":16}],"note":""}' })
      const settings = accentSpecs.map(spec => (spec.id === 'accent'
        ? { id: 'accent', kind: 'color', name: 'Accent', value: preset, nullable: true, ...(withPresets ? { presets: ACCENT_INKS } : {}) }
        : spec))
      assert.deepEqual(await planSettings(rt, { text: 'make font bigger', settings, models: presetModels }), { items: [{ id: 'font-size', value: 16 }], note: '' })
      assert.equal(rt.calls.length, 2)
    }
  }

  for (const badSettings of [
    accentSpecs.map(spec => (spec.id === 'accent' ? { ...spec, presets: ['deepseek', 'hunter2'] } : spec)),
    accentSpecs.map(spec => (spec.id === 'accent' ? { ...spec, value: 'hunter2' } : spec)),
    [...accentSpecs, { id: 'colors-bg', kind: 'color', name: 'Background', value: '#ffffff', presets: ['deepseek'] }],
    [...accentSpecs, { id: 'colors-bg', kind: 'color', name: 'Background', value: '#ffffff', presets: ['hunter2'] }],
    [...accentSpecs, { id: 'colors-bg', kind: 'color', name: 'Background', value: 'rose' }],
  ]) {
    const blocked = host({ redactSecrets: presetRedact })
    await assert.rejects(planSettings(blocked, { text: 'make font bigger', settings: badSettings, models: presetModels }), /saved secret/)
    assert.equal(blocked.calls.length, 0)
  }

  const structuredBlocked = host()
  await assert.rejects(planSettings(structuredBlocked, {
    text: 'make font bigger',
    settings: accentSpecs.map(spec => (spec.id === 'accent' ? { ...spec, presets: [`sk-${'a1B2'.repeat(10)}`] } : spec)),
    models: presetModels,
  }), /contains a secret/)
  assert.equal(structuredBlocked.calls.length, 0)

  const longSecret = `${'z'.repeat(68)}hunter2`
  const rtLong = host({ redactSecrets: presetRedact, answer: '{"items":[],"note":""}' })
  await planSettings(rtLong, {
    text: 'make font bigger',
    settings: accentSpecs.map(spec => (spec.id === 'accent' ? { ...spec, value: 'deepseek', presets: [longSecret, 'deepseek'] } : spec)),
    models: presetModels,
  })
  const sentLong = JSON.parse(rtLong.calls[1].messages[0].content[0].text).settings.find(spec => spec.id === 'accent')
  assert.deepEqual(sentLong.presets, ['deepseek'])

  const overflowPresets = [...Array.from({ length: 32 }, (_, index) => `p${index}`), 'hunter2']
  const rtOverflow = host({ redactSecrets: presetRedact, answer: '{"items":[],"note":""}' })
  await planSettings(rtOverflow, {
    text: 'make font bigger',
    settings: accentSpecs.map(spec => (spec.id === 'accent' ? { ...spec, value: 'deepseek', presets: overflowPresets } : spec)),
    models: presetModels,
  })
  const sentOverflow = JSON.parse(rtOverflow.calls[1].messages[0].content[0].text).settings.find(spec => spec.id === 'accent')
  assert.equal(sentOverflow.presets.length, 32)
  assert.ok(!sentOverflow.presets.includes('hunter2'))
})

test('a plan keeps order, drops unknown ids and shows a setting whose value does not fit', () => {
  const answer = '```json\n{"items":[{"id":"font-size","value":16},{"id":"nope","value":1},{"id":"color-mode","value":"sepia"},{"id":"im","value":"x"},{"id":"thinking"}],"note":" two\\n lines "}\n```'
  assert.deepEqual(readPlan(answer, specs(), MODELS), {
    items: [{ id: 'font-size', value: 16 }, { id: 'color-mode' }, { id: 'im' }, { id: 'thinking' }], note: 'two lines', dropped: 2,
  })
  for (const bad of ['', 'Sure, done!', '[1]', '{"items":', '{}']) assert.equal(readPlan(bad, specs()), undefined, bad)
})

function host({ answer = '{"items":[],"note":""}', finish = { kind: 'stop' }, ref = 'deepseek/chat', ...extra } = {}) {
  const calls = []
  return {
    calls,
    defaultBotModel: async () => ref,
    isLocalAgentRef: value => value.startsWith('agent:'),
    ctx: { llm: { resolveModelInfo: async () => ({ defaultMaxTokens: 4_000 }) } },
    tagUsage: (messages, tag) => { calls.push({ tag }); return messages },
    assembleLlm: async (options) => { calls.push(options); return { finish, blocks: () => [{ type: 'thinking', text: 'hm {"items":[]}' }, { type: 'text', text: answer }] } },
    ...extra,
  }
}

test('the host asks the default model once, counts it as Settings and saves nothing', async () => {
  const rt = host({ answer: '{"items":[{"id":"color-mode","value":"dark"}],"note":""}' })
  const { signal } = new AbortController()
  assert.deepEqual(await planSettings(rt, { text: ' go dark ', settings: SPECS, models: MODELS }, signal), { items: [{ id: 'color-mode', value: 'dark' }], note: '' })
  const [{ tag }, call] = rt.calls
  assert.equal(rt.calls.length, 2)
  assert.equal(tag.kind, 'settings')
  assert.equal(call.system, INTENT_SYSTEM)
  assert.deepEqual([call.provider, call.model, call.maxTokens, call.tools], ['deepseek', 'chat', 4_000, []])
  assert.equal(call.signal, signal)
  const sent = JSON.parse(call.messages[0].content[0].text)
  assert.equal(sent.request, 'go dark')
  assert.deepEqual(sent.settings.map(spec => spec.id), SPECS.map(spec => spec.id))
  assert.equal(call.sessionId, undefined, 'non-pi-ai routes omit synthetic settings sessionId')

  const piAi = host({
    answer: '{"items":[{"id":"color-mode","value":"dark"}],"note":""}',
    isPiAiProvider: provider => provider === 'deepseek',
  })
  await planSettings(piAi, { text: 'go dark', settings: SPECS, models: MODELS }, signal)
  assert.equal(piAi.calls[1].sessionId, stableCacheKey('settings', 'deepseek/chat'), 'active llm-pi-ai routes keep isolated settings cache key')
})

test('the host refuses what it cannot plan, before any model call where it can', async () => {
  const body = { text: 'go dark', settings: SPECS, models: MODELS }
  for (const [rt, request, message] of [
    [host(), { ...body, text: ' ' }, /Say what you want/],
    [host(), { ...body, text: 'x'.repeat(INTENT_TEXT_MAX + 1) }, /too long/],
    [host(), { ...body, settings: [] }, /No settings/],
    [host({ defaultBotModel: async () => undefined }), body, /No model is available yet/],
    [host({ ref: 'agent:codex/default' }), body, /No model is available yet/],
    [host({ redactSecrets: text => text.replace('hunter2', '***') }), { ...body, text: 'password hunter2' }, /saved secret/],
    [host(), { ...body, text: `use sk-${'a1B2'.repeat(10)}` }, /contains a secret/],
  ]) {
    await assert.rejects(planSettings(rt, request), message)
    assert.equal(rt.calls.length, 0, String(message))
  }
  // Saved secrets are read before the request is checked against them, not some time later.
  let redact = text => text
  const early = host({ redactSecrets: text => redact(text), loadSecrets: async () => { redact = text => text.replace('hunter2', '***') } })
  await assert.rejects(planSettings(early, { ...body, text: 'password hunter2' }), /saved secret/)
  await assert.rejects(planSettings(host({ finish: { kind: 'length' } }), body), /did not finish/)
  await assert.rejects(planSettings(host({ finish: { kind: 'error', failure: { message: 'Out of quota' } } }), body), /Out of quota/)
  await assert.rejects(planSettings(host({ answer: 'Done!' }), body), /cannot read/)
})

test('short saved secrets matching static catalog options or bounds do not lock out planSettings, while user text, values, dynamic entities, and models stay blocked', async () => {
  const shortRedact = redactor([
    { name: 'MODE_PIN', value: 'dark' },
    { name: 'ROUTER_PIN', value: 'router' },
    { name: 'AUTO_KEY', value: 'auto' },
    { name: 'CODE_KEY', value: 'code' },
    { name: 'PIN_1000', value: '1000' },
    { name: 'PASS', value: 'hunter2' },
  ])
  const richSpecs = [
    ...SPECS.map(spec => (spec.id === 'color-mode' ? { ...spec, value: 'dark' }
      : spec.id === 'default-model' ? { ...spec, value: 'deepseek/chat' }
        : spec)),
    { id: 'theme-picker', kind: 'choice', name: 'Appearance: Theme', value: 'deepseek', options: [['deepseek', 'DeepSeek'], ['mono', 'Mono'], ['paper', 'Paper']] },
    { id: 'default-work-mode', kind: 'choice', name: 'New Bots: Default work mode', value: 'router', options: [['direct', 'Work directly'], ['router', 'Router']] },
    { id: 'auto-update', kind: 'switch', name: 'Updates: Automatic updates', value: true },
    { id: 'code-font', kind: 'text', name: 'Appearance: Code font', value: null, nullable: true },
    { id: 'memory-limit-team', kind: 'number', name: 'Memory: Team memory size', value: 4000, min: 1000, max: 200000, step: 1000 },
    { id: 'network-proxy-address', kind: 'text', name: 'Network: Proxy address', value: 'http://127.0.0.1:7890', nullable: true },
    { id: 'bot:chief:name', kind: 'text', name: 'Chief: Name', value: 'Chief' },
    { id: 'bot:chief:model', kind: 'model', name: 'Chief: Model (模型)', value: 'deepseek/chat' },
    { id: 'room:r1:mode', kind: 'choice', name: 'Launch: Who answers', value: 'admin', options: [['admin', 'Admin leads'], ['everyone', 'Everyone']] },
    { id: 'go:bot:chief', kind: 'open', name: 'Bot: Chief, all settings' },
    { id: 'go:app:mail', kind: 'open', name: 'Connector: Mailbox, connect or disconnect' },
    { id: 'dsh:agent-presets', kind: 'open', name: 'Agent presets' },
    { id: 'dsh-item:transcript-view', kind: 'open', name: 'Transcript view' },
  ]
  const rt = host({
    redactSecrets: shortRedact,
    answer: '{"items":[{"id":"font-size","value":16}],"note":""}',
  })
  assert.deepEqual(
    await planSettings(rt, { text: 'make font bigger', settings: richSpecs, models: MODELS }),
    { items: [{ id: 'font-size', value: 16 }], note: '' },
  )
  assert.equal(rt.calls.length, 2)

  // A saved secret matching a static bot/room control label (e.g. "Model" or "Hide") still does not
  // false-positive when the trailing control label suffix is stripped cleanly.
  const labelRedact = redactor([
    { name: 'LBL_MODEL', value: 'Model' },
    { name: 'LBL_HIDE', value: 'Hide' },
  ])
  const labelRt = host({
    redactSecrets: labelRedact,
    answer: '{"items":[{"id":"font-size","value":16}],"note":""}',
  })
  assert.deepEqual(
    await planSettings(labelRt, {
      text: 'make font bigger',
      settings: [
        ...richSpecs,
        { id: 'bot:chief:hidden', kind: 'switch', name: 'Chief: Hide from sidebar (从侧边栏隐藏)', value: false },
      ],
      models: MODELS,
    }),
    { items: [{ id: 'font-size', value: 16 }], note: '' },
  )

  const longBotName = `${'A'.repeat(150)} hunter2`
  const clippedColonBotName = `${'A'.repeat(151)}: hunter2`
  const clippedColonRoomName = `${'R'.repeat(151)}: hunter2`
  // Saved secrets in user input, free-text values, dynamic entity names (including clipped >160-char
  // Bot/Group names containing ": ", dsh:*/dsh-item:*, plugins, connectors, providers), custom/unknown
  // choice options, or models are refused.
  for (const badBody of [
    { text: 'set password to hunter2', settings: richSpecs, models: MODELS },
    { text: 'switch to dark mode', settings: richSpecs, models: MODELS },
    {
      text: 'make font bigger',
      settings: [...richSpecs.filter(s => s.id !== 'network-proxy-address'), { id: 'network-proxy-address', kind: 'text', name: 'Network: Proxy address', value: 'http://proxy.internal/hunter2', nullable: true }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [...richSpecs, { id: 'bot:b2:role', kind: 'text', name: 'Ops: Label', value: 'uses hunter2', nullable: true }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [...richSpecs, { id: 'go:bot:b3', kind: 'open', name: 'Bot: hunter2, all settings' }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [...richSpecs, { id: 'go:bot:long', kind: 'open', name: `Bot: ${'x'.repeat(135)} hunter2, all settings` }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [...richSpecs, { id: 'bot:long:model', kind: 'model', name: `${longBotName}: Model`, value: 'deepseek/chat' }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [...richSpecs, { id: 'bot:clipped:model', kind: 'model', name: `${clippedColonBotName}: Model`, value: 'deepseek/chat' }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [...richSpecs, { id: 'room:clipped:mode', kind: 'choice', name: `${clippedColonRoomName}: Who answers`, value: 'admin', options: [['admin', 'Admin leads'], ['everyone', 'Everyone']] }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [...richSpecs, { id: 'bot:b4:model', kind: 'model', name: 'hunter2: Model', value: 'deepseek/chat' }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [...richSpecs, { id: 'go:plugin:custom-1', kind: 'open', name: 'Plugin: https://corp.example/hunter2.git, install, turn on or off' }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [...richSpecs, { id: 'go:plugin:dsh:/tmp/hunter2-plugin', kind: 'open', name: 'Plugin: Tools, install, turn on or off' }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [...richSpecs, { id: 'go:provider:corp-hunter2', kind: 'open', name: 'Model provider: Custom Gateway, API key and models' }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [...richSpecs, { id: 'go:app:mcp-hunter2', kind: 'open', name: 'Connector: Internal Docs, connect or disconnect' }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [...richSpecs.filter(s => s.id !== 'go:app:mail'), { id: 'go:app:mail', kind: 'open', name: 'Connector: hunter2, connect or disconnect' }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [...richSpecs, { id: 'dsh:custom-sec', kind: 'open', name: 'Custom hunter2 Panel' }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [...richSpecs, { id: 'dsh:corp-hunter2', kind: 'open', name: 'Custom Panel' }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [...richSpecs, { id: 'dsh-item:foo', kind: 'open', name: 'Foo hunter2 Item' }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [...richSpecs, { id: 'dsh-item:sync-hunter2', kind: 'open', name: 'Sync Item' }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [...richSpecs, { id: 'bot:hunter2:model', kind: 'model', name: 'Ops: Model', value: 'deepseek/chat' }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [...richSpecs, { id: 'go:app:mcp-1', kind: 'open', name: 'Connector: corp-hunter2-mcp, connect or disconnect' }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [...richSpecs, { id: 'go:provider:p-1', kind: 'open', name: 'Model provider: corp-hunter2, API key and models' }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [
        ...richSpecs.filter(s => s.id !== 'theme-picker'),
        { id: 'theme-picker', kind: 'choice', name: 'Appearance: Theme', value: 'my-custom', options: [['deepseek', 'DeepSeek'], ['my-custom', 'My hunter2 theme']] },
      ],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [
        ...richSpecs.filter(s => s.id !== 'color-mode'),
        { id: 'color-mode', kind: 'choice', name: 'Color mode', value: 'hunter2', options: [['light', 'Light'], ['hunter2', 'Custom']] },
      ],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: [...richSpecs, { id: 'custom-choice', kind: 'choice', name: 'Custom choice', value: 'opt1', options: [['opt1', 'Uses hunter2']] }],
      models: MODELS,
    },
    {
      text: 'make font bigger',
      settings: richSpecs,
      models: [...MODELS, { ref: 'custom/hunter2-7b', name: 'Custom Model' }],
    },
  ]) {
    const blocked = host({ redactSecrets: shortRedact })
    await assert.rejects(planSettings(blocked, badBody), /saved secret/)
    assert.equal(blocked.calls.length, 0)
  }

  // Structured credentials (e.g. credentialed git URL in a custom plugin name or token in a custom model)
  // are still blocked across the entire serialized payload via detectSecrets(input).
  for (const secretBody of [
    {
      text: 'open plugins',
      settings: [...richSpecs, { id: 'go:plugin:priv', kind: 'open', name: `Plugin: https://alice:${`ghp_${'1234567890abcdef'.repeat(2)}1234`}@github.com/org/repo.git, install, turn on or off` }],
      models: MODELS,
    },
    {
      text: 'open providers',
      settings: richSpecs,
      models: [...MODELS, { ref: `custom/sk-${'a1B2'.repeat(10)}`, name: 'Leaked Key Model' }],
    },
  ]) {
    const blocked = host()
    await assert.rejects(planSettings(blocked, secretBody), /contains a secret/)
    assert.equal(blocked.calls.length, 0)
  }
})

test('pagesBox resolves calc() and var() CSS custom properties for Electron titlebar clearance', () => {
  const prevDoc = globalThis.document
  const prevGcs = globalThis.getComputedStyle
  let vars = {}
  const makeStyle = () => ({
    fontSize: '16px',
    getPropertyValue: name => vars[name] ?? '',
  })
  globalThis.document = { body: {}, documentElement: {} }
  globalThis.getComputedStyle = makeStyle
  try {
    // Unresolved calc() string as Chromium returns for unregistered custom properties.
    vars = { '--bt-overlay-top': 'calc(52px + 8px)', '--bt-chrome-top': '0px' }
    const box800 = pagesBox({ width: 1200, height: 800 })
    assert.deepEqual(box800, { width: 1100, height: 680, y: 60, radius: 26 })
    assert.ok(box800.y >= 60 && box800.y + box800.height <= 800)

    // Nested var() + calc() matching app/ui/src/app.css `:root`.
    vars = { '--dsb-band': '52px', '--bt-overlay-top': 'calc(var(--dsb-band) + 8px)', '--bt-chrome-top': '0px' }
    const box900 = pagesBox({ width: 1440, height: 900 })
    assert.deepEqual(box900, { width: 1100, height: 780, y: 60, radius: 26 })
    assert.ok(box900.y >= 60 && box900.y + box900.height <= 900)

    // Desktop and mobile both resolve calc() --bt-chrome-top cleanly; mobile stays full-screen from y = 0.
    vars = { '--dsb-band': '52px', '--bt-overlay-top': 'calc(var(--dsb-band) + 8px)', '--bt-chrome-top': 'calc(20px + 12px)' }
    assert.deepEqual(pagesBox({ width: 1200, height: 800 }), { width: 1100, height: 648, y: 60, radius: 26 })
    assert.deepEqual(pagesBox({ width: 390, height: 844 }), { width: 390, height: 812, y: 0, radius: 0 })

    // CSS expression edge cases: max/min/clamp, rem/vh, env fallback, cyclic var guard, div-by-zero.
    const style = makeStyle()
    const screen = { width: 1200, height: 800 }
    assert.equal(evalCssLength('max(32px, calc(var(--dsb-band) + 8px))', style, screen), 60)
    assert.equal(evalCssLength('min(80px, clamp(40px, 4rem, 70px))', style, screen), 64)
    assert.equal(evalCssLength('calc(10vh - 20px)', style, screen), 60)
    assert.equal(evalCssLength('calc(40px + env(safe-area-inset-top, 12px))', style, screen), 52)
    assert.ok(Number.isNaN(evalCssLength('calc(60px / 0)', style, screen)))
    vars = { '--a': 'var(--b)', '--b': 'var(--a)' }
    assert.ok(Number.isNaN(evalCssLength('var(--a)', makeStyle(), screen)))
    assert.match(INTENT_PROPERTY_CSS, /@property --bt-overlay-top\{syntax:"<length>";inherits:true;initial-value:32px\}/)
    assert.match(INTENT_PROPERTY_CSS, /@property --bt-chrome-top\{syntax:"<length>";inherits:true;initial-value:0px\}/)
  } finally {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    if (prevGcs === undefined) delete globalThis.getComputedStyle
    else globalThis.getComputedStyle = prevGcs
  }
})

test('raceWith bounds hung promises and clears timers cleanly on settlement and abort', async () => {
  assert.ok(DEVICE_SETTLE_TIMEOUT_MS >= 350 && DEVICE_SETTLE_TIMEOUT_MS <= 500)
  const active = new Set()
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  globalThis.setTimeout = (fn, ms, ...args) => {
    const id = origSetTimeout(() => { active.delete(id); fn(...args) }, ms)
    if (ms === 40 || ms === 5_000) active.add(id)
    return id
  }
  globalThis.clearTimeout = (id) => { active.delete(id); return origClearTimeout(id) }
  try {
    // 1. Hung promise resolves after bounded timeout and leaves zero active timers.
    const start = Date.now()
    const ctrl1 = new AbortController()
    await raceWith(new Promise(() => {}), ctrl1.signal, 40)
    const elapsed = Date.now() - start
    assert.ok(elapsed >= 20 && elapsed < 2_000, `waits until bounded timeout elapses (took ${elapsed}ms)`)
    assert.equal(active.size, 0, 'timeout cleans up after firing')

    // 2. Fast promise clears long timeout immediately.
    const ctrl2 = new AbortController()
    await raceWith(Promise.resolve('ok'), ctrl2.signal, 5_000)
    assert.equal(active.size, 0, 'settled promise clears pending timeout')

    // 3. Aborting clears pending timeout synchronously with zero dangling timers.
    const ctrl3 = new AbortController()
    const pending = raceWith(new Promise(() => {}), ctrl3.signal, 5_000)
    assert.equal(active.size, 1)
    ctrl3.abort()
    assert.equal(active.size, 0, 'abort clears pending timeout synchronously')
    await pending
  } finally {
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
  }
})
