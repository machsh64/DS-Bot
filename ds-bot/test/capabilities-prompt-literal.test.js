import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { install as installCapabilities } from '../src/host/capabilities.js'
import { install as installContextRuntime } from '../src/host/context-runtime.js'

async function mountRealPromptCapabilities(t, { packs, items, contextParts = {}, registerFoo = false }) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-cap-literal-'))
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false })
  if (registerFoo) {
    ctx.systemPrompt.variable('foo', () => 'SILENTLY_EXPANDED_FOO')
  }
  const state = {
    bots: {
      chief: {
        id: 'chief',
        name: 'Chief',
        role: 'Lead',
        sessionId: 's-chief',
        capabilities: [],
        packs: [...packs],
      },
    },
    rooms: {},
    capabilities: {
      items: structuredClone(items),
    },
    contextParts,
    prefs: {},
  }
  const rt = {
    ctx,
    home,
    config: {},
    state,
    load: async () => {},
    save: async () => {},
    warn: () => {},
    readOnly: () => undefined,
    botOf: id => state.bots[id],
    roomOf: () => undefined,
    selfOf: sid => (sid === 's-chief' ? 'chief' : undefined),
    isMain: id => id === 'chief',
    isPrivate: sid => sid === 's-chief',
    isBotSession: sid => sid === 's-chief',
    chatOf: id => state.bots[id]?.sessionId,
    chatOwners: new Map([['s-chief', 'chief']]),
    groupOwners: new Map(),
    pastOwners: new Map(),
    roomOwners: new Map(),
    teamTools: [],
    onBotDelete: () => {},
  }
  installContextRuntime(rt)
  installCapabilities(rt)
  t.after(async () => {
    await ctx.fiber.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const assembleAndRender = async (session) => {
    const assembled = await ctx.systemPrompt.assemble({
      agent: { id: 's-chief', session },
      signal: AbortSignal.timeout(5_000),
    })
    return { assembled, rendered: renderPrompt(assembled) }
  }
  return { ctx, rt, state, assembleAndRender }
}

test('feature-packs section keeps undefined and malformed {{...}} template expressions literal under real DSH SystemPrompt', async (t) => {
  await t.test('undefined {{unknown_var}} in skill description never throws unknown prompt variable', async (sub) => {
    const { assembleAndRender } = await mountRealPromptCapabilities(sub, {
      packs: ['mustache-skill'],
      items: {
        'mustache-skill': {
          name: 'mustache-skill',
          kind: 'skill',
          description: 'Render Mustache {{unknown_var}} templates',
          content: 'Skill body',
        },
      },
    })
    const uncommittedSession = { id: 's-chief', surface: { nodes: [] }, eventAt: () => undefined }
    const { assembled, rendered } = await assembleAndRender(uncommittedSession)
    const section = assembled.sections.find(s => s.name === 'feature-packs')
    assert.ok(section, 'feature-packs section should be assembled')
    assert.equal(section.interpolate, false, 'feature-packs section must opt out of DSH template interpolation')
    assert.match(rendered, /- mustache-skill: Render Mustache \{\{unknown_var\}\} templates/)
  })

  await t.test('malformed ${{ secrets.TOKEN }} and pack {{pack_placeholder}} stay literal across mcp and pack kinds', async (sub) => {
    const { assembleAndRender } = await mountRealPromptCapabilities(sub, {
      packs: ['ci-mcp', 'template-pack'],
      items: {
        'ci-mcp': {
          name: 'ci-mcp',
          kind: 'mcp',
          description: 'Deploy GitHub Actions with ${{ secrets.TOKEN }} safely',
          transport: 'stdio',
          command: 'node',
          args: [],
          env: {},
          approved: true,
        },
        'template-pack': {
          name: 'template-pack',
          kind: 'pack',
          description: 'Bundle {{pack_placeholder}} workflows',
          items: ['ci-mcp'],
        },
      },
    })
    const uncommittedSession = { id: 's-chief', surface: { nodes: [] }, eventAt: () => undefined }
    const { rendered } = await assembleAndRender(uncommittedSession)
    assert.match(rendered, /- ci-mcp: Deploy GitHub Actions with \$\{\{ secrets\.TOKEN \}\} safely/)
    assert.match(rendered, /- template-pack: Bundle \{\{pack_placeholder\}\} workflows/)
  })
})

test('feature-packs section never expands registered DSH variables and keeps cold-restart delta quiet', async (t) => {
  const sharedContextParts = {}
  const items = {
    'vars-skill': {
      name: 'vars-skill',
      kind: 'skill',
      description: 'Use {{foo}} placeholder verbatim',
      content: 'Skill body',
    },
  }
  const env1 = await mountRealPromptCapabilities(t, {
    packs: ['vars-skill'],
    items,
    contextParts: sharedContextParts,
    registerFoo: true,
  })

  const events = []
  const sessionState = new Map()
  const session = {
    id: 's-chief',
    get seq() { return events.length },
    surface: { nodes: [] },
    eventAt: seq => events[seq],
    snapshotEvents: (from = 0, to = events.length) => events.slice(from, to),
    getState: key => sessionState.get(key),
    setState: (key, val) => { sessionState.set(key, val) },
    deleteState: key => { sessionState.delete(key) },
    readonlyView: () => session,
  }
  const { rendered } = await env1.assembleAndRender(session)
  assert.match(rendered, /- vars-skill: Use \{\{foo\}\} placeholder verbatim/)
  assert.doesNotMatch(rendered, /SILENTLY_EXPANDED_FOO/)

  events[0] = {
    seq: 0,
    type: 'system/message',
    data: {
      message: {
        role: 'system',
        content: [{ type: 'text', text: rendered }],
        source: { kind: 'system-prompt' },
      },
    },
  }
  session.surface.nodes.push(0)
  await env1.ctx.parallel('session/event', session, events[0])
  assert.equal(sharedContextParts['s-chief']?.featurePacksEpoch, 0)

  // Cold restart with the same registered variable `foo`: node-0 stays byte-identical
  // and consumeFeaturePackDelta emits zero spurious Updated notices.
  const env2 = await mountRealPromptCapabilities(t, {
    packs: ['vars-skill'],
    items,
    contextParts: sharedContextParts,
    registerFoo: true,
  })
  const afterRestart = await env2.assembleAndRender(session)
  assert.match(afterRestart.rendered, /- vars-skill: Use \{\{foo\}\} placeholder verbatim/)
  assert.doesNotMatch(afterRestart.rendered, /SILENTLY_EXPANDED_FOO/)
  assert.equal(
    env2.rt.consumeFeaturePackDelta('s-chief', session),
    undefined,
    'cold restart with literal {{foo}} description must not emit spurious Updated delta',
  )
})

test('compaction window refresh folding a mid-window {{...}} pack into feature-packs renders literally without crashing', async (t) => {
  const sharedContextParts = {}
  const baseItems = {
    alpha: {
      name: 'alpha',
      kind: 'skill',
      description: 'Plain initial helper',
      content: 'Alpha body',
    },
    'ci-helper': {
      name: 'ci-helper',
      kind: 'skill',
      description: 'Trigger ${{ secrets.DEPLOY_KEY }} and {{unknown_var}} with {{foo}}',
      content: 'CI body',
    },
  }
  const env = await mountRealPromptCapabilities(t, {
    packs: ['alpha'],
    items: baseItems,
    contextParts: sharedContextParts,
    registerFoo: true,
  })

  const events = []
  const sessionState = new Map()
  const session = {
    id: 's-chief',
    get seq() { return events.length },
    surface: { nodes: [] },
    eventAt: seq => events[seq],
    snapshotEvents: (from = 0, to = events.length) => events.slice(from, to),
    getState: key => sessionState.get(key),
    setState: (key, val) => { sessionState.set(key, val) },
    deleteState: key => { sessionState.delete(key) },
    readonlyView: () => session,
  }
  const initial = await env.assembleAndRender(session)
  assert.match(initial.rendered, /- alpha: Plain initial helper/)
  events[0] = {
    seq: 0,
    type: 'system/message',
    data: {
      message: {
        role: 'system',
        content: [{ type: 'text', text: initial.rendered }],
        source: { kind: 'system-prompt' },
      },
    },
  }
  session.surface.nodes.push(0)
  await env.ctx.parallel('session/event', session, events[0])
  assert.equal(sharedContextParts['s-chief']?.featurePacksEpoch, 0)

  // Mid-window pack attachment keeps node-0 frozen and delivers via delta.
  env.state.bots.chief.packs = ['alpha', 'ci-helper']
  const midWindow = await env.assembleAndRender(session)
  assert.equal(midWindow.rendered, initial.rendered)
  const delta = env.rt.consumeFeaturePackDelta('s-chief', session)
  assert.ok(delta)
  assert.match(delta.text, /ci-helper: Trigger \$\{\{ secrets\.DEPLOY_KEY \}\} and \{\{unknown_var\}\} with \{\{foo\}\}/)

  // Compaction advances epoch and marks refresh; next assemble folds ci-helper into feature-packs.
  const summaryEvent = { seq: events.length, type: 'compaction/summary', data: { summary: 'Compacted window' } }
  events.push(summaryEvent)
  session.surface.nodes = [0, events.length - 1]
  await env.ctx.parallel('session/event', session, summaryEvent)
  env.rt.contextRuntime.bumpEpoch('s-chief', 'dsh-checkpoint')

  const refreshed = await env.assembleAndRender(session)
  assert.match(refreshed.rendered, /- alpha: Plain initial helper/)
  assert.match(refreshed.rendered, /- ci-helper: Trigger \$\{\{ secrets\.DEPLOY_KEY \}\} and \{\{unknown_var\}\} with \{\{foo\}\}/)
  assert.doesNotMatch(refreshed.rendered, /SILENTLY_EXPANDED_FOO/)

  events[0] = {
    seq: 0,
    type: 'system/message',
    data: {
      message: {
        role: 'system',
        content: [{ type: 'text', text: refreshed.rendered }],
        source: { kind: 'system-prompt' },
      },
    },
  }
  await env.ctx.parallel('session/event', session, events[0])
  assert.equal(sharedContextParts['s-chief']?.featurePacksEpoch, 1)

  const afterRestart = await mountRealPromptCapabilities(t, {
    packs: ['alpha', 'ci-helper'],
    items: baseItems,
    contextParts: sharedContextParts,
    registerFoo: true,
  })
  assert.equal(afterRestart.rt.consumeFeaturePackDelta('s-chief', session), undefined)
})
