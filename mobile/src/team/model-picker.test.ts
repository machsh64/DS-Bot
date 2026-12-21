import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  agentAvatar,
  avatarAfter,
  currentGroupId,
  effortLabel,
  effortStops,
  engineSwitchPatch,
  filterLocalAgents,
  filterModelGroups,
  groupModels,
  groupOpen,
  isEngineSwitch,
  localAgentModelsFor,
  mergeLocalAgents,
  modelOf,
  modelsFor,
  normalizeLocalAgents,
  orderedEfforts,
  resolveModelPick,
  runModeNotes,
  toggledGroup,
  type LocalAgentEntry,
  type ModelItem,
} from './model-picker.ts'

const MODELS: ModelItem[] = [
  { ref: 'deepseek-official/deepseek-chat', name: 'DeepSeek Chat', provider: 'deepseek-official', providerName: 'DeepSeek' },
  { ref: 'deepseek-official/deepseek-reasoner', name: 'DeepSeek Reasoner', provider: 'deepseek-official', providerName: 'DeepSeek' },
  { ref: 'openai/gpt-5', name: 'GPT-5', provider: 'openai', providerName: 'OpenAI', needsKey: true },
  { ref: 'local-antigravity/gemini-4-neon', id: 'gemini-4-neon', name: 'Gemini 4 Neon', provider: 'local-antigravity', providerName: 'Antigravity' },
  { ref: 'local-codex-cli/default', id: 'default', name: 'default', provider: 'local-codex-cli', providerName: 'Codex' },
  { ref: 'local-codex-cli/gpt-5.4', id: 'gpt-5.4', name: 'GPT-5.4', provider: 'local-codex-cli', providerName: 'Codex' },
]

test('modelsFor excludes local CLIs for built-in tab and isolates one CLI when ref is local', () => {
  assert.deepEqual(
    modelsFor(MODELS).map((m: ModelItem) => m.ref),
    ['deepseek-official/deepseek-chat', 'deepseek-official/deepseek-reasoner', 'openai/gpt-5'],
  )
  assert.deepEqual(
    modelsFor(MODELS, 'local-codex-cli/gpt-5.4').map((m: ModelItem) => m.ref),
    ['local-codex-cli/default', 'local-codex-cli/gpt-5.4'],
  )
})

test('filterModelGroups filters multi-token queries across name, ref, and provider', () => {
  const builtIn = modelsFor(MODELS)
  assert.equal(groupModels(builtIn).length, 2)
  const matched = filterModelGroups(builtIn, 'deep reason')
  assert.equal(matched.length, 1)
  assert.equal(matched[0][0], 'DeepSeek')
  assert.deepEqual(matched[0][1].map(m => m.ref), ['deepseek-official/deepseek-reasoner'])
  assert.deepEqual(filterModelGroups(builtIn, 'nonexistent'), [])
})

test('collapsible groups expand only current provider by default, all when searching, and honor toggles', () => {
  const builtIn = modelsFor(MODELS)
  const groups = groupModels(builtIn)
  const curId = currentGroupId(groups, 'openai/gpt-5')
  assert.equal(curId, 'openai')
  assert.equal(groupOpen({ id: 'deepseek-official', index: 0, currentId: curId, filtering: false, manual: {} }), false)
  assert.equal(groupOpen({ id: 'openai', index: 1, currentId: curId, filtering: false, manual: {} }), true)
  assert.equal(groupOpen({ id: 'deepseek-official', index: 0, currentId: curId, filtering: true, manual: {} }), true)
  const manual = toggledGroup({}, 'deepseek-official', false)
  assert.equal(groupOpen({ id: 'deepseek-official', index: 0, currentId: curId, filtering: false, manual }), true)
  // When no current model is matched, first group opens by default.
  assert.equal(groupOpen({ id: 'deepseek-official', index: 0, currentId: undefined, filtering: false, manual: {} }), true)
  assert.equal(groupOpen({ id: 'openai', index: 1, currentId: undefined, filtering: false, manual: {} }), false)
})

test('normalizeLocalAgents, mergeLocalAgents, and filterLocalAgents cover detected, profiles, custom, and fallback CLI default', () => {
  const normalized = normalizeLocalAgents({
    detected: [{ route: 'local-antigravity', name: 'Antigravity', signedIn: true }],
    profiles: [
      { id: 'work', route: 'local-claude-code@work', baseRoute: 'local-claude-code', name: 'Claude Code', displayName: 'Claude Code (work)', signedIn: false, available: true },
      { id: 'gone', route: 'local-claude-code@gone', name: 'Gone', available: false },
    ],
    custom: [
      { route: 'local-acp-mybot', name: 'My ACP', command: 'my-acp', available: true },
      { route: 'local-acp-off', name: 'Off ACP', available: false },
    ],
  })
  assert.deepEqual(normalized.map(a => a.route), ['local-antigravity', 'local-claude-code@work', 'local-acp-mybot'])

  const merged = mergeLocalAgents(normalized, MODELS, 'local-gemini-cli')
  assert.deepEqual(merged.map(a => a.route), [
    'local-antigravity',
    'local-claude-code@work',
    'local-acp-mybot',
    'local-codex-cli',
    'local-gemini-cli',
  ])

  // Unprobed agent still gets CLI default fallback.
  const fallback = localAgentModelsFor(MODELS, { route: 'local-claude-code@work', name: 'Claude Code (work)' })
  assert.deepEqual(fallback.map(m => m.ref), ['local-claude-code@work/default'])

  // Search matching CLI name keeps all its models; matching one model narrows to it.
  const byCli = filterLocalAgents(merged, MODELS, 'codex')
  assert.equal(byCli.length, 1)
  assert.equal(byCli[0].models.length, 2)
  const byModel = filterLocalAgents(merged, MODELS, 'neon')
  assert.equal(byModel.length, 1)
  assert.equal(byModel[0].agent.route, 'local-antigravity')
  assert.deepEqual(byModel[0].models.map(m => m.ref), ['local-antigravity/gemini-4-neon'])
})

test('resolveModelPick requires engine-switch confirmation across engines and builds changeEngine:true patch', () => {
  const agyBot = { id: 'b-chief', name: '总助理', model: 'local-antigravity/gemini-4-neon', effort: 'high' }
  assert.equal(isEngineSwitch(agyBot, 'deepseek-official/deepseek-chat'), true)
  assert.equal(isEngineSwitch(agyBot, 'local-codex-cli/gpt-5.4'), true)
  assert.equal(isEngineSwitch(agyBot, 'local-antigravity/gemini-4-flash'), false)

  // Cross-engine pick -> confirm
  assert.deepEqual(resolveModelPick(agyBot, 'deepseek-official/deepseek-chat'), {
    kind: 'confirm',
    target: 'deepseek-official/deepseek-chat',
  })
  // Engine switch patch carries changeEngine: true and clears effort (required by host/roster.js).
  assert.deepEqual(engineSwitchPatch(agyBot, 'deepseek-official/deepseek-chat'), {
    model: 'deepseek-official/deepseek-chat',
    effort: null,
    changeEngine: true,
  })
  // Same-engine pick -> direct save
  assert.deepEqual(resolveModelPick(agyBot, 'local-antigravity/gemini-4-flash'), {
    kind: 'save',
    patch: { model: 'local-antigravity/gemini-4-flash' },
  })
  // Same already-saved model -> noop
  assert.deepEqual(resolveModelPick(agyBot, 'local-antigravity/gemini-4-neon'), { kind: 'noop' })
  // Inherited/appliedModel with unset bot.model -> still saves to pin it
  assert.deepEqual(resolveModelPick({ appliedModel: 'deepseek-official/deepseek-chat' }, 'deepseek-official/deepseek-chat'), {
    kind: 'save',
    patch: { model: 'deepseek-official/deepseek-chat' },
  })
})

test('effort ordering, stops, labels, modelOf, and runModeNotes match desktop behavior', () => {
  const reasoning = {
    defaultEffort: 'medium',
    efforts: [
      { id: 'xhigh', name: 'Extra High' },
      { id: 'low', name: 'Low' },
      { id: 'medium', name: 'Medium' },
      { id: 'high', name: 'High' },
    ],
  }
  assert.deepEqual(orderedEfforts(reasoning.efforts).map(e => e.id), ['low', 'medium', 'high', 'xhigh'])
  assert.deepEqual(effortStops(reasoning).map(s => s.effort), ['low', 'medium', 'high', 'xhigh'])
  assert.equal(effortLabel(reasoning, undefined), 'Medium')
  assert.equal(effortLabel(reasoning, 'xhigh'), 'Extra High')

  const noDefault = { efforts: [{ id: 'high', name: 'High' }, { id: 'low', name: 'Low' }] }
  assert.deepEqual(effortStops(noDefault).map(s => s.label), ['Default', 'Low', 'High'])

  const info = modelOf({ model: 'local-codex-cli/default' }, MODELS)
  assert.deepEqual(info, {
    ref: 'local-codex-cli/default',
    name: 'CLI default',
    provider: 'Codex',
    served: true,
    local: true,
  })

  const agent: LocalAgentEntry = { route: 'local-codex-cli', name: 'Codex', signedIn: false }
  const notes = runModeNotes({
    bot: { id: 'b1', capabilities: ['Read files'], private: true },
    rooms: [{ id: 'r1', name: 'Launch', members: ['b1', 'b2'] }],
    target: 'local-codex-cli/gpt-5.4',
    agent,
  })
  assert.equal(notes.length, 5)
  assert.match(notes[0], /1 group chats/)
  assert.match(notes[2], /shared MCP/)
  assert.match(notes[3], /Codex is not signed in/)
  assert.match(notes[4], /privacy rules/)
})

test('avatarAfter strips hydrated imageRef when switching engines so cached old CLI icons never overwrite the new avatar', () => {
  const agyLogo = agentAvatar('local-antigravity')?.image
  const codexLogo = agentAvatar('local-codex-cli')?.image
  assert.ok(agyLogo && codexLogo)

  // Hydrated avatar with no shape: CLI -> built-in clears avatar to null (not { imageRef }).
  const noShape = { model: 'local-antigravity/gemini-4-neon', avatar: { image: agyLogo, imageRef: 'old-hash-1' } }
  assert.deepEqual(avatarAfter(noShape, 'deepseek-official/deepseek-chat'), { avatar: null })

  // Hydrated avatar with shape: CLI -> built-in keeps shape and drops both image and imageRef.
  const withShape = { model: 'local-antigravity/gemini-4-neon', avatar: { shape: 'whale', image: agyLogo, imageRef: 'old-hash-2' } }
  assert.deepEqual(avatarAfter(withShape, 'deepseek-official/deepseek-chat'), { avatar: { shape: 'whale' } })

  // Hydrated avatar: CLI A -> CLI B replaces image with CLI B's logo and drops old imageRef.
  const toCodex = avatarAfter(withShape, 'local-codex-cli/gpt-5.4')
  assert.deepEqual(toCodex, { avatar: { shape: 'whale', image: codexLogo } })
  assert.equal('imageRef' in (toCodex.avatar as Record<string, unknown>), false)

  // Custom user photo stays untouched.
  const custom = { model: 'local-antigravity/gemini-4-neon', avatar: { shape: 'whale', image: 'data:image/jpeg;base64,custom', imageRef: 'user-hash' } }
  assert.deepEqual(avatarAfter(custom, 'deepseek-official/deepseek-chat'), {})
})
