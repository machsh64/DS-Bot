import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import * as cordis from '@deepseek-ai/cordis'
import * as React from 'react'
import * as ReactJsxRuntime from 'react/jsx-runtime'
import { renderToStaticMarkup } from 'react-dom/server'
import { createSource } from '../src/client/team-core/roster.js'
import { BOT_ACTIVE_VIEW_TARGET, installBotConversationActive } from '../src/client/bot-conversation-active.js'

const { Context } = cordis

// Bundle real DSH `UiConversation`, `conversationPhase`, `ConversationMainPanel`,
// `ConversationContent`, and `DefaultConversationViews` directly from `dev/harness/node_modules`
// so tests assert against DSH's actual TSX phase / hero / inert derivation rather than a mirror.
const dshBundle = await build({
  stdin: {
    contents: `
      export { ClientSessions } from './dev/harness/node_modules/@deepseek-ai/dsh-api-session-controller/src/client/sessions/service.ts'
      export { UiConversation } from './dev/harness/node_modules/@deepseek-ai/dsh-client-ui-conversation/src/client/conversation/assembly.ts'
      export { conversationPhase } from './dev/harness/node_modules/@deepseek-ai/dsh-client-ui-conversation/src/client/contract/snapshot.ts'
      export { ConversationMainPanel } from './dev/harness/node_modules/@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/ConversationMainPanel.tsx'
      export { ConversationContent } from './dev/harness/node_modules/@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/ConversationContent.tsx'
      export { DefaultConversationViews } from './dev/harness/node_modules/@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/DefaultConversationViews.tsx'
    `,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'js',
  },
  bundle: true,
  format: 'cjs',
  platform: 'node',
  jsx: 'automatic',
  write: false,
  logLevel: 'silent',
  external: ['@deepseek-ai/cordis', 'react', 'react/jsx-runtime'],
  plugins: [{
    name: 'dsh-test-shims',
    setup(bundler) {
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-client-store(\/client)?$/ }, () => ({ path: 'store', namespace: 'dsh-store' }))
      bundler.onLoad({ filter: /.*/, namespace: 'dsh-store' }, () => ({
        contents: `
          export function notifySubscribers(listeners) {
            for (const fn of [...listeners]) fn()
          }
          export function defineStore(spec) {
            return {
              create: () => {
                let snapshot = spec.init()
                const listeners = new Set()
                const instance = {
                  getSnapshot: () => snapshot,
                  subscribe: (fn) => { listeners.add(fn); return () => { listeners.delete(fn) } },
                  actions: {},
                }
                for (const [name, mutate] of Object.entries(spec.actions ?? {})) {
                  instance.actions[name] = (...args) => {
                    const draft = { ...snapshot }
                    mutate(draft, ...args)
                    if (Object.keys(draft).some(key => draft[key] !== snapshot[key])) {
                      snapshot = draft
                      notifySubscribers(listeners)
                    }
                  }
                }
                return instance
              },
            }
          }
          export function createSnapshotStore(initial) {
            let value = initial
            const listeners = new Set()
            return {
              getSnapshot: () => value,
              subscribe: (fn) => { listeners.add(fn); return () => { listeners.delete(fn) } },
              set: (next) => {
                const resolved = typeof next === 'function' ? next(value) : next
                if (Object.is(resolved, value)) return
                value = resolved
                notifySubscribers(listeners)
              },
            }
          }
        `,
        loader: 'js',
      }))
      bundler.onResolve({ filter: /\.module\.css$/ }, args => ({ path: args.path, namespace: 'css-module' }))
      bundler.onLoad({ filter: /.*/, namespace: 'css-module' }, () => ({
        contents: 'export default new Proxy({}, { get: (_t, key) => String(key) })',
        loader: 'js',
      }))
      bundler.onResolve({ filter: /^clsx$/ }, () => ({ path: 'clsx', namespace: 'clsx-shim' }))
      bundler.onLoad({ filter: /.*/, namespace: 'clsx-shim' }, () => ({
        contents: 'export default (...args) => args.filter(Boolean).join(" ")',
        loader: 'js',
      }))
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives(\/client)?$/ }, () => ({ path: 'primitives', namespace: 'dsh-primitives' }))
      bundler.onLoad({ filter: /.*/, namespace: 'dsh-primitives' }, () => ({
        contents: `
          import { createElement as h } from 'react'
          export const FISH_LOGO_PATH = 'M0 0'
          export const FISH_LOGO_VIEWBOX = '0 0 24 24'
          export const IconChevronDownOutlineRegular = () => h('svg')
          export const IconFolderCloseRegular = () => h('svg')
          export const IconFolderOpenRegular = () => h('svg')
          export const formatQuoteText = (text) => String(text ?? '')
        `,
        loader: 'js',
      }))
    },
  }],
})
const dshModule = { exports: {} }
runInNewContext(dshBundle.outputFiles[0].text, {
  module: dshModule,
  exports: dshModule.exports,
  require: (id) => {
    if (id === '@deepseek-ai/cordis') return cordis
    if (id === 'react') return React
    if (id === 'react/jsx-runtime') return ReactJsxRuntime
    throw new Error(`unexpected require: ${id}`)
  },
  queueMicrotask,
  console,
  setTimeout,
  clearTimeout,
  AbortController,
  AbortSignal,
  crypto,
  Promise,
  Error,
})
const {
  ClientSessions,
  UiConversation,
  conversationPhase,
  ConversationMainPanel,
  ConversationContent,
  DefaultConversationViews,
} = dshModule.exports

const flushMicrotasks = () => new Promise(resolve => queueMicrotask(resolve))

// Renders DSH's real `ConversationMainPanel`, `ConversationContent`, and `DefaultConversationViews`
// to read the exact `phase`, `hero`, `inert` (`disabled` + `onRequestWorkspace`), and mounted chat view.
function renderDshComposerPosture({ sessionId, session, conversation, summaryBlank, workspaces, cwd = '/tmp/custom-work-dir' }) {
  const shellPhase = session === undefined || conversation === undefined
    ? 'blank'
    : conversationPhase(session, conversation)
  const sessionsState = {
    ids: sessionId ? [sessionId] : [],
    byId: sessionId ? { [sessionId]: { id: sessionId, cwd, blank: summaryBlank } } : {},
  }
  const useSession = sel => sel(session)
  const useSessions = sel => sel(sessionsState)
  const useConversation = sel => sel(conversation)
  const useSessionStatus = sel => sel(new Map())
  const useWorkspaces = sel => sel(workspaces)
  const useWorkspaceMark = sel => sel(false)
  const useInput = sel => sel({ draft: '', attachmentIds: [], phase: 'plain', occurrences: [], queue: [] })
  const useComposerBlock = sel => sel(undefined)
  const useConversationViews = sel => sel([{ id: 'chat', label: 'Chat' }])
  const useInspectCall = sel => sel(undefined)
  const useInspectRequest = sel => sel(undefined)
  const useStore = sel => sel({ view: 'chat', viewRequest: null })

  let capturedContentProps = null
  let capturedBarProps = null
  let chatViewRendered = false

  const renderContentSlot = (name, ownerProps, opts) => {
    if (name === 'conversation.composer.bar') {
      capturedBarProps = ownerProps
      return React.createElement('div', { 'data-test-bar': '', 'data-disabled': String(Boolean(ownerProps.disabled)) })
    }
    if (name === 'conversation.hero.frame') {
      return opts?.children ?? null
    }
    if (name === 'conversation.session') {
      return React.createElement(DefaultConversationViews, {
        view: undefined,
        useSession,
        useConversation,
        useConversationViews,
        inputActions: { persistDraft: () => {} },
        useStore,
        actions: { setDraft: () => {}, completeViewRequest: () => {} },
        bindDraftPersistence: () => () => {},
        openView: () => {},
        useInspectCall,
        useInspectRequest,
        renderSlot: (childName, _props, childOpts) => {
          if (childName === 'conversation.view' && childOpts?.only === 'chat') {
            chatViewRendered = true
            return React.createElement('div', { 'data-chat-flow': '' })
          }
          return null
        },
      })
    }
    return null
  }

  const html = renderToStaticMarkup(
    React.createElement(ConversationMainPanel, {
      sessionId,
      useSession,
      useSessions,
      useConversation,
      renderSlot: () => null,
      renderFactorySlot: (name, ownerProps) => {
        if (name !== 'conversation.content') return null
        capturedContentProps = ownerProps
        return React.createElement(ConversationContent, {
          ...ownerProps,
          sessionId,
          useSession,
          useSessions,
          useSessionStatus,
          useWorkspaces,
          useWorkspaceMark,
          useInput,
          useComposerBlock,
          renderSlot: renderContentSlot,
          renderSlotChain: (_chainName, _owner, chainOpts) => chainOpts?.fallback ?? null,
          selectWorkspace: async () => {},
          t: key => key,
          useFactorySlot: (_slotName, fallback) => props => React.createElement(fallback, { ...props, renderSlot: renderContentSlot }),
        })
      },
    }),
  )

  const phaseMatch = /data-phase="([^"]+)"/.exec(html)
  const contentPhaseMatch = /data-content-phase="([^"]+)"/.exec(html)
  const phase = phaseMatch?.[1]
  assert.equal(phase, contentPhaseMatch?.[1], 'ConversationMainPanel and ConversationContent phases match')
  assert.ok(capturedContentProps, 'ConversationContent rendered')
  assert.ok(capturedBarProps, 'conversation.composer.bar rendered')
  const inert = capturedBarProps.disabled === true && typeof capturedBarProps.onRequestWorkspace === 'function'
  return {
    shellPhase,
    phase,
    hero: capturedContentProps.hero,
    inert,
    barVariant: capturedBarProps.variant,
    barDisabled: Boolean(capturedBarProps.disabled),
    chatViewRendered,
  }
}

function makeFakeSessions(rootCtx) {
  const list = createSource({ ids: [], byId: {}, phase: 'ready' })
  const bindings = new Map()
  const retainInfos = new Map()
  const ensureRetainInfo = (sessionId, retained = false) => {
    let info = retainInfos.get(sessionId)
    if (!info) {
      info = createSource({ retainedFacets: retained ? { conversation: 1 } : {} })
      retainInfos.set(sessionId, info)
    }
    return info
  }

  const addSession = (sessionId, {
    blank = true,
    openState = 'open',
    summaryBlank = blank,
    retain = true,
    cwd = '/tmp/custom-work-dir',
  } = {}) => {
    const sessionSource = createSource({
      sessionId,
      blank,
      awaitingFirstTurn: false,
      running: false,
      promptAttempted: false,
      openState,
      removed: false,
    })
    const eventSource = createSource({
      revision: 0,
      entries: [],
      hasMore: false,
      change: { kind: 'replace', entries: [] },
    })
    let binding
    if (retain) {
      const child = rootCtx.extend()
      binding = {
        sessionId,
        ctx: child,
        session: sessionSource,
        eventSource,
      }
      bindings.set(sessionId, binding)
    }
    ensureRetainInfo(sessionId, retain).set({ retainedFacets: retain ? { conversation: 1 } : {} })
    list.set(prev => ({
      ...prev,
      ids: prev.ids.includes(sessionId) ? prev.ids : [...prev.ids, sessionId],
      byId: {
        ...prev.byId,
        [sessionId]: {
          id: sessionId,
          cwd,
          blank: summaryBlank,
          retainedBy: retain ? { mainView: 1 } : {},
        },
      },
    }))
    return { binding, sessionSource, eventSource }
  }

  const dropBinding = (sessionId) => {
    bindings.delete(sessionId)
    ensureRetainInfo(sessionId, false).set({ retainedFacets: {} })
    list.set(prev => ({
      ...prev,
      byId: prev.byId[sessionId]
        ? { ...prev.byId, [sessionId]: { ...prev.byId[sessionId], retainedBy: {} } }
        : prev.byId,
    }))
  }

  const sessions = {
    list,
    binding: id => bindings.get(id),
    retainInfo: id => ensureRetainInfo(id, bindings.has(id)),
  }
  return { sessions, addSession, dropBinding, bindings }
}

function registerDummyChatView(uiConversation) {
  return uiConversation.views.register({
    target: 'chat',
    create: () => ({
      empty: { order: [] },
      replace: () => ({ order: [] }),
      apply: () => ({ order: [] }),
    }),
    isActive: () => false,
  })
}

test('blank Bot session with custom workDir (no DSH workspace) stays active, mounts chat view, and stays non-inert after /new-part', async (t) => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const { sessions, addSession } = makeFakeSessions(ctx)
  const uiConversation = new UiConversation(ctx, sessions)
  const disposeChat = registerDummyChatView(uiConversation)
  t.after(() => disposeChat())

  const workspaces = { phase: 'ready', items: [{ workspaceId: 'ws-team', title: 'DS Bot', sessionIds: ['main-bot'] }] }
  const roster = createSource({
    ready: true,
    bots: [{ id: 'bot-1', sessionId: 'part-2', parts: ['bot-1'], name: 'CustomBot' }],
    rooms: [],
    byId: {
      'bot-1': { id: 'bot-1', sessionId: 'part-2', parts: ['bot-1'], name: 'CustomBot' },
      'part-2': { id: 'bot-1', sessionId: 'part-2', parts: ['bot-1'], name: 'CustomBot' },
    },
    roomsById: {},
    agentOf: {},
  })

  // Without the fix, real DSH ConversationMainPanel + ConversationContent lock the blank
  // custom-workDir part into inert workspace-picker mode and skip mounting ChatView.
  const { binding: part2 } = addSession('part-2', { blank: true, summaryBlank: true, openState: 'open' })
  const convBefore = uiConversation.binding(part2)
  convBefore.activate('chat')
  const before = renderDshComposerPosture({
    sessionId: 'part-2',
    session: part2.session.getSnapshot(),
    conversation: convBefore.snapshot.getSnapshot(),
    summaryBlank: true,
    workspaces,
  })
  assert.equal(before.phase, 'hero')
  assert.equal(before.inert, true, 'baseline reproduces the DSH inert workspace-trigger lock')
  assert.equal(before.chatViewRendered, false, 'hero blank posture skips mounting ChatView')

  // Installing bot-conversation-active immediately transitions the blank Bot part to active / non-inert.
  const dispose = installBotConversationActive({ uiConversation, sessions, roster })
  await flushMicrotasks()

  const after = renderDshComposerPosture({
    sessionId: 'part-2',
    session: part2.session.getSnapshot(),
    conversation: convBefore.snapshot.getSnapshot(),
    summaryBlank: true,
    workspaces,
  })
  assert.equal(convBefore.snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), true)
  assert.equal(after.shellPhase, 'active')
  assert.equal(after.hero, false)
  assert.equal(after.phase, 'active')
  assert.equal(after.inert, false)
  assert.equal(after.barVariant, 'composer')
  assert.equal(after.chatViewRendered, true, 'active posture mounts ChatView so InlineCleanHistory has its transcript flow')

  // Leaving Bot mode (disposing the conversation group) restores native DSH blank/hero behavior.
  dispose()
  await flushMicrotasks()

  const afterAgentMode = renderDshComposerPosture({
    sessionId: 'part-2',
    session: part2.session.getSnapshot(),
    conversation: convBefore.snapshot.getSnapshot(),
    summaryBlank: true,
    workspaces,
  })
  assert.equal(convBefore.snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), false)
  assert.equal(afterAgentMode.phase, 'hero')
  assert.equal(afterAgentMode.inert, true)
})

test('activates newly retained blank Bot and group parts synchronously, while never touching Classic Agent sessions', async (t) => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const { sessions, addSession } = makeFakeSessions(ctx)
  const uiConversation = new UiConversation(ctx, sessions)
  const disposeChat = registerDummyChatView(uiConversation)
  t.after(() => disposeChat())

  const roster = createSource({
    ready: true,
    bots: [{ id: 'bot-a', sessionId: 'bot-a-p2', parts: ['bot-a'], name: 'A' }],
    rooms: [{ id: 'room-1', sessionId: 'room-1-p2', name: 'Group' }],
    byId: {
      'bot-a': { id: 'bot-a', sessionId: 'bot-a-p2', parts: ['bot-a'], name: 'A' },
      'bot-a-p2': { id: 'bot-a', sessionId: 'bot-a-p2', parts: ['bot-a'], name: 'A' },
    },
    roomsById: {
      'room-1': { id: 'room-1', sessionId: 'room-1-p2', name: 'Group' },
      'room-1-p2': { id: 'room-1', sessionId: 'room-1-p2', name: 'Group' },
    },
    agentOf: { 'agent-blank': 'agent-1' },
  })
  const workspaces = { phase: 'ready', items: [] }

  const dispose = installBotConversationActive({ uiConversation, sessions, roster })
  t.after(() => dispose())

  // 1. Blank Bot new part opened AFTER install activates synchronously on the retain tick.
  const { binding: botBinding } = addSession('bot-a-p2', { blank: true, summaryBlank: true, openState: 'cold' })
  const botPosture = renderDshComposerPosture({
    sessionId: 'bot-a-p2',
    session: botBinding.session.getSnapshot(),
    conversation: uiConversation.binding(botBinding).snapshot.getSnapshot(),
    summaryBlank: true,
    workspaces,
  })
  assert.equal(botPosture.phase, 'active')
  assert.equal(botPosture.inert, false)

  // 2. Blank Group part is also kept active and non-inert.
  const { binding: roomBinding } = addSession('room-1-p2', { blank: true, summaryBlank: true, openState: 'open' })
  const roomPosture = renderDshComposerPosture({
    sessionId: 'room-1-p2',
    session: roomBinding.session.getSnapshot(),
    conversation: uiConversation.binding(roomBinding).snapshot.getSnapshot(),
    summaryBlank: true,
    workspaces,
  })
  assert.equal(roomPosture.phase, 'active')
  assert.equal(roomPosture.inert, false)

  // 3. Classic Agent blank session without a workspace stays untouched as a workspace trigger.
  const { binding: agentBinding } = addSession('agent-blank', { blank: true, summaryBlank: true, openState: 'open' })
  const agentPosture = renderDshComposerPosture({
    sessionId: 'agent-blank',
    session: agentBinding.session.getSnapshot(),
    conversation: uiConversation.binding(agentBinding).snapshot.getSnapshot(),
    summaryBlank: true,
    workspaces,
  })
  assert.equal(agentPosture.phase, 'hero')
  assert.equal(agentPosture.inert, true)
})

test('cold-reload ordering: activates once roster hydrates, and preserves settling for non-blank loading sessions', async (t) => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const { sessions, addSession, dropBinding } = makeFakeSessions(ctx)
  const uiConversation = new UiConversation(ctx, sessions)
  const disposeChat = registerDummyChatView(uiConversation)
  t.after(() => disposeChat())

  const roster = createSource({ ready: false, bots: [], rooms: [], byId: {}, roomsById: {}, agentOf: {} })
  const workspaces = { phase: 'ready', items: [] }

  // Session already mounted before roster hydrates.
  const { binding: blankPart } = addSession('bot-reload', { blank: true, summaryBlank: true, openState: 'open' })
  const { binding: historyPart, sessionSource: historySession } = addSession('bot-history', {
    blank: true,
    summaryBlank: false,
    openState: 'loading',
  })
  const { binding: stalePart, sessionSource: staleSession } = addSession('bot-stale', {
    blank: true,
    summaryBlank: false,
    openState: 'loading',
  })

  const dispose = installBotConversationActive({ uiConversation, sessions, roster })
  t.after(() => dispose())

  // Roster arrives after mount.
  roster.set({
    ready: true,
    bots: [
      { id: 'bot-reload', sessionId: 'bot-reload', name: 'Reload' },
      { id: 'bot-history', sessionId: 'bot-history', name: 'History' },
      { id: 'bot-stale', sessionId: 'bot-stale', name: 'Stale' },
    ],
    rooms: [],
    byId: {
      'bot-reload': { id: 'bot-reload', sessionId: 'bot-reload', name: 'Reload' },
      'bot-history': { id: 'bot-history', sessionId: 'bot-history', name: 'History' },
      'bot-stale': { id: 'bot-stale', sessionId: 'bot-stale', name: 'Stale' },
    },
    roomsById: {},
    agentOf: {},
  })
  await flushMicrotasks()

  // Blank session is active immediately.
  assert.equal(
    renderDshComposerPosture({
      sessionId: 'bot-reload',
      session: blankPart.session.getSnapshot(),
      conversation: uiConversation.binding(blankPart).snapshot.getSnapshot(),
      summaryBlank: true,
      workspaces,
    }).inert,
    false,
  )

  // Non-blank loading session keeps DSH's `settling` phase while loading.
  const loadingPosture = renderDshComposerPosture({
    sessionId: 'bot-history',
    session: historyPart.session.getSnapshot(),
    conversation: uiConversation.binding(historyPart).snapshot.getSnapshot(),
    summaryBlank: false,
    workspaces,
  })
  assert.equal(loadingPosture.phase, 'settling')

  // Once history finishes loading as non-blank, it stays naturally active without our target.
  historySession.set(prev => ({ ...prev, openState: 'open', blank: false }))
  assert.equal(uiConversation.binding(historyPart).snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), false)

  // A session whose stale summary said `blank: false` but opened as truly blank is caught on settle.
  staleSession.set(prev => ({ ...prev, openState: 'open', blank: true }))
  assert.equal(uiConversation.binding(stalePart).snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), true)
  assert.equal(
    renderDshComposerPosture({
      sessionId: 'bot-stale',
      session: stalePart.session.getSnapshot(),
      conversation: uiConversation.binding(stalePart).snapshot.getSnapshot(),
      summaryBlank: false,
      workspaces,
    }).inert,
    false,
  )

  // Releasing and re-retaining a session with a new binding activates the new binding cleanly.
  dropBinding('bot-reload')
  const { binding: retainedAgain } = addSession('bot-reload', { blank: true, summaryBlank: true, openState: 'open' })
  assert.notEqual(retainedAgain, blankPart)
  assert.equal(uiConversation.binding(retainedAgain).snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), true)
})

test('cold retain race preserves settling for non-blank sessions, catches cold->loading->error->open retries, and rebinds coalesced replacements', async (t) => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const { sessions, addSession, bindings } = makeFakeSessions(ctx)
  const uiConversation = new UiConversation(ctx, sessions)
  const disposeChat = registerDummyChatView(uiConversation)
  t.after(() => disposeChat())

  const roster = createSource({
    ready: true,
    bots: [
      { id: 'bot-cold-history', sessionId: 'bot-cold-history', name: 'ColdHistory' },
      { id: 'bot-cold-stale', sessionId: 'bot-cold-stale', name: 'ColdStale' },
      { id: 'bot-error-retry', sessionId: 'bot-error-retry', name: 'ErrorRetry' },
      { id: 'bot-coalesced', sessionId: 'bot-coalesced', name: 'Coalesced' },
    ],
    rooms: [],
    byId: {
      'bot-cold-history': { id: 'bot-cold-history', sessionId: 'bot-cold-history', name: 'ColdHistory' },
      'bot-cold-stale': { id: 'bot-cold-stale', sessionId: 'bot-cold-stale', name: 'ColdStale' },
      'bot-error-retry': { id: 'bot-error-retry', sessionId: 'bot-error-retry', name: 'ErrorRetry' },
      'bot-coalesced': { id: 'bot-coalesced', sessionId: 'bot-coalesced', name: 'Coalesced' },
    },
    roomsById: {},
    agentOf: {},
  })
  const workspaces = { phase: 'ready', items: [] }

  const dispose = installBotConversationActive({ uiConversation, sessions, roster })
  t.after(() => dispose())

  // 1. Real DSH retain ordering: retainScope notifies sessions.list while session is still
  // `openState: 'cold'` and `blank: true` before `open()` moves it to `'loading'`.
  const { binding: coldHist, sessionSource: coldHistSession } = addSession('bot-cold-history', {
    blank: true,
    summaryBlank: false,
    openState: 'cold',
  })
  assert.equal(uiConversation.binding(coldHist).snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), false)
  coldHistSession.set(prev => ({ ...prev, openState: 'loading', blank: true }))
  const settlingPosture = renderDshComposerPosture({
    sessionId: 'bot-cold-history',
    session: coldHist.session.getSnapshot(),
    conversation: uiConversation.binding(coldHist).snapshot.getSnapshot(),
    summaryBlank: false,
    workspaces,
  })
  assert.equal(settlingPosture.phase, 'settling', 'non-blank history session keeps DSH settling phase')
  coldHistSession.set(prev => ({ ...prev, openState: 'open', blank: false }))
  assert.equal(uiConversation.binding(coldHist).snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), false)

  // 2. Stale-summary blank session observed in `cold` with `blank: false` watches across
  // `cold -> loading -> open` and activates once settled blank.
  const { binding: coldStale, sessionSource: coldStaleSession } = addSession('bot-cold-stale', {
    blank: false,
    summaryBlank: false,
    openState: 'cold',
  })
  assert.equal(uiConversation.binding(coldStale).snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), false)
  coldStaleSession.set(prev => ({ ...prev, openState: 'loading', blank: true }))
  assert.equal(uiConversation.binding(coldStale).snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), false)
  coldStaleSession.set(prev => ({ ...prev, openState: 'open', blank: true }))
  assert.equal(uiConversation.binding(coldStale).snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), true)
  assert.equal(
    renderDshComposerPosture({
      sessionId: 'bot-cold-stale',
      session: coldStale.session.getSnapshot(),
      conversation: uiConversation.binding(coldStale).snapshot.getSnapshot(),
      summaryBlank: false,
      workspaces,
    }).inert,
    false,
  )

  // 3. Transient open failure (`cold -> loading -> error -> loading -> open`) on the same
  // binding keeps watching until `open` and activates once settled blank.
  const { binding: retryBinding, sessionSource: retrySession } = addSession('bot-error-retry', {
    blank: false,
    summaryBlank: false,
    openState: 'cold',
  })
  retrySession.set(prev => ({ ...prev, openState: 'loading', blank: true }))
  retrySession.set(prev => ({ ...prev, openState: 'error', blank: true }))
  assert.equal(uiConversation.binding(retryBinding).snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), false)
  retrySession.set(prev => ({ ...prev, openState: 'loading', blank: true }))
  retrySession.set(prev => ({ ...prev, openState: 'open', blank: true }))
  assert.equal(uiConversation.binding(retryBinding).snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), true)
  assert.equal(
    renderDshComposerPosture({
      sessionId: 'bot-error-retry',
      session: retryBinding.session.getSnapshot(),
      conversation: uiConversation.binding(retryBinding).snapshot.getSnapshot(),
      summaryBlank: false,
      workspaces,
    }).inert,
    false,
  )

  // 4. Coalesced binding replacement for the same sessionId unsubscribes the old binding
  // and subscribes the replacement binding without an intervening `undefined` sync tick.
  let oldListenerCount = 0
  const oldSessionBase = createSource({
    sessionId: 'bot-coalesced',
    blank: false,
    awaitingFirstTurn: false,
    running: false,
    promptAttempted: false,
    openState: 'loading',
    removed: false,
  })
  const oldSession = {
    getSnapshot: () => oldSessionBase.getSnapshot(),
    set: next => oldSessionBase.set(next),
    subscribe: (fn) => {
      oldListenerCount += 1
      const off = oldSessionBase.subscribe(fn)
      return () => {
        oldListenerCount -= 1
        off()
      }
    },
  }
  const oldBinding = {
    sessionId: 'bot-coalesced',
    ctx: ctx.extend(),
    session: oldSession,
    eventSource: createSource({ revision: 0, entries: [], hasMore: false, change: { kind: 'replace', entries: [] } }),
  }
  bindings.set('bot-coalesced', oldBinding)
  sessions.list.set(prev => ({
    ...prev,
    ids: [...prev.ids, 'bot-coalesced'],
    byId: {
      ...prev.byId,
      'bot-coalesced': { id: 'bot-coalesced', cwd: '/tmp/custom', blank: false, retainedBy: { mainView: 1 } },
    },
  }))
  assert.equal(oldListenerCount, 1, 'old loading binding is subscribed')

  // Replace directly with a new binding for the same sessionId in one list tick (no undefined gap).
  const { binding: newBinding, sessionSource: newSession } = addSession('bot-coalesced', {
    blank: false,
    summaryBlank: false,
    openState: 'loading',
  })
  assert.notEqual(newBinding, oldBinding)
  assert.equal(oldListenerCount, 0, 'superseded binding subscription was cleaned up')

  // Settling the replacement binding as blank activates the new binding cleanly.
  newSession.set(prev => ({ ...prev, openState: 'open', blank: true }))
  assert.equal(uiConversation.binding(newBinding).snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), true)
})

test('synchronous dispose and re-install (surfaceGroups remount) succeeds without duplicate view registration', async (t) => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const { sessions, addSession } = makeFakeSessions(ctx)
  const uiConversation = new UiConversation(ctx, sessions)
  const disposeChat = registerDummyChatView(uiConversation)
  t.after(() => disposeChat())

  const roster = createSource({
    ready: true,
    bots: [{ id: 'bot-remount', sessionId: 'bot-remount-p2', parts: ['bot-remount'], name: 'Remount' }],
    rooms: [],
    byId: {
      'bot-remount': { id: 'bot-remount', sessionId: 'bot-remount-p2', parts: ['bot-remount'], name: 'Remount' },
      'bot-remount-p2': { id: 'bot-remount', sessionId: 'bot-remount-p2', parts: ['bot-remount'], name: 'Remount' },
    },
    roomsById: {},
    agentOf: {},
  })
  const workspaces = { phase: 'ready', items: [] }
  const { binding } = addSession('bot-remount-p2', { blank: true, summaryBlank: true, openState: 'open' })

  const dispose1 = installBotConversationActive({ uiConversation, sessions, roster })
  await flushMicrotasks()
  assert.equal(uiConversation.binding(binding).snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), true)

  // Synchronously dispose and immediately re-install in the same tick (mirrors `groups.remount('shell')`).
  dispose1()
  const dispose2 = installBotConversationActive({ uiConversation, sessions, roster })
  t.after(() => dispose2())
  await flushMicrotasks()

  const posture = renderDshComposerPosture({
    sessionId: 'bot-remount-p2',
    session: binding.session.getSnapshot(),
    conversation: uiConversation.binding(binding).snapshot.getSnapshot(),
    summaryBlank: true,
    workspaces,
  })
  assert.equal(posture.phase, 'active')
  assert.equal(posture.inert, false)
})

test('degrades cleanly to a no-op when uiConversation.views is unavailable', () => {
  const dispose = installBotConversationActive({
    uiConversation: {},
    sessions: { list: createSource({ byId: {} }), binding: () => undefined },
    roster: createSource({ ready: true, bots: [], rooms: [], byId: {}, roomsById: {} }),
  })
  assert.equal(typeof dispose, 'function')
  assert.doesNotThrow(() => dispose())
})

function makeEmptyJournalRemotes({ openGate } = {}) {
  return {
    $stream: ({ open }) => {
      const ac = new AbortController()
      return {
        signal: ac.signal,
        restart: () => {},
        dispose: async () => { ac.abort() },
        async *[Symbol.asyncIterator]() {
          for await (const value of open(ac.signal)) {
            if (ac.signal.aborted) return
            yield { generation: 1, value, signal: ac.signal, accept() {} }
          }
        },
      }
    },
    commands: { execute: async () => ({ ok: true, value: undefined }) },
    subagents: {
      prompt: async () => ({ ok: true, value: {} }),
      interruptByUser: async () => ({ ok: true, value: {} }),
    },
    session: {
      follow: async function* () {
        if (openGate) await openGate()
        yield {
          type: 'snapshot',
          cursor: -1,
          records: [],
          hasMore: false,
          assistantStream: { revision: 0, attempts: [] },
        }
      },
      page: async () => ({
        ok: true,
        value: { records: [], hasMore: false },
      }),
    },
  }
}

test('real ClientSessions.retainAgentScope activates late-retained blank Bot and group parts without list re-emit, while leaving Agent sessions inert', async (t) => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const sessions = new ClientSessions(ctx, makeEmptyJournalRemotes())
  const uiConversation = new UiConversation(ctx, sessions)
  const disposeChat = registerDummyChatView(uiConversation)
  t.after(() => disposeChat())

  const roster = createSource({
    ready: true,
    bots: [{ id: 'bot-late', sessionId: 'bot-late-p2', parts: ['bot-late'], name: 'LateBot' }],
    rooms: [{ id: 'room-late', sessionId: 'room-late-p2', name: 'LateGroup' }],
    byId: {
      'bot-late': { id: 'bot-late', sessionId: 'bot-late-p2', parts: ['bot-late'], name: 'LateBot' },
      'bot-late-p2': { id: 'bot-late', sessionId: 'bot-late-p2', parts: ['bot-late'], name: 'LateBot' },
    },
    roomsById: {
      'room-late': { id: 'room-late', sessionId: 'room-late-p2', name: 'LateGroup' },
      'room-late-p2': { id: 'room-late', sessionId: 'room-late-p2', name: 'LateGroup' },
    },
    agentOf: { 'agent-late': 'agent-1' },
  })
  const workspaces = { phase: 'ready', items: [] }

  // Install before any binding or list row exists for the new blank parts.
  const dispose = installBotConversationActive({ uiConversation, sessions, roster })
  t.after(() => dispose())

  // Real ClientSessions.retainAgentScope materializes the binding without publishing
  // to sessions.list (no list row exists yet); only retainInfo notifies.
  const botRef = sessions.retainAgentScope('bot-late-p2')
  t.after(() => botRef.release())
  const roomRef = sessions.retainAgentScope('room-late-p2')
  t.after(() => roomRef.release())
  const agentRef = sessions.retainAgentScope('agent-late')
  t.after(() => agentRef.release())

  assert.equal(sessions.list.getSnapshot().byId['bot-late-p2'], undefined)
  await Promise.all([botRef.binding.session.open(), roomRef.binding.session.open(), agentRef.binding.session.open()])
  await flushMicrotasks()

  const botPosture = renderDshComposerPosture({
    sessionId: 'bot-late-p2',
    session: botRef.binding.session.getSnapshot(),
    conversation: uiConversation.binding(botRef.binding).snapshot.getSnapshot(),
    summaryBlank: undefined,
    workspaces,
  })
  assert.equal(uiConversation.binding(botRef.binding).snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), true)
  assert.equal(botPosture.phase, 'active')
  assert.equal(botPosture.inert, false)
  assert.equal(botPosture.chatViewRendered, true)

  const roomPosture = renderDshComposerPosture({
    sessionId: 'room-late-p2',
    session: roomRef.binding.session.getSnapshot(),
    conversation: uiConversation.binding(roomRef.binding).snapshot.getSnapshot(),
    summaryBlank: undefined,
    workspaces,
  })
  assert.equal(uiConversation.binding(roomRef.binding).snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), true)
  assert.equal(roomPosture.phase, 'active')
  assert.equal(roomPosture.inert, false)

  // Classic Agent session must remain hero / inert.
  const agentPosture = renderDshComposerPosture({
    sessionId: 'agent-late',
    session: agentRef.binding.session.getSnapshot(),
    conversation: uiConversation.binding(agentRef.binding).snapshot.getSnapshot(),
    summaryBlank: undefined,
    workspaces,
  })
  assert.equal(uiConversation.binding(agentRef.binding).snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), false)
  assert.equal(agentPosture.phase, 'hero')
  assert.equal(agentPosture.inert, true)

  // Dropping and re-retaining via retainAgentScope activates the replacement binding too.
  const firstBinding = botRef.binding
  botRef.release()
  await flushMicrotasks()
  const botRef2 = sessions.retainAgentScope('bot-late-p2')
  t.after(() => botRef2.release())
  assert.notEqual(botRef2.binding, firstBinding)
  await botRef2.binding.session.open()
  await flushMicrotasks()
  assert.equal(uiConversation.binding(botRef2.binding).snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), true)
})

test('real ClientSessions.retain immediately after handleSessionAdded preserves settling before list flush and activates on open', async (t) => {
  let releaseOpen
  const openGate = new Promise((resolve) => { releaseOpen = resolve })
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const sessions = new ClientSessions(ctx, makeEmptyJournalRemotes({ openGate: () => openGate }))
  const uiConversation = new UiConversation(ctx, sessions)
  const disposeChat = registerDummyChatView(uiConversation)
  t.after(() => disposeChat())

  const roster = createSource({
    ready: true,
    bots: [{ id: 'bot-queued', sessionId: 'bot-queued-p2', parts: ['bot-queued'], name: 'Queued' }],
    rooms: [],
    byId: {
      'bot-queued': { id: 'bot-queued', sessionId: 'bot-queued-p2', parts: ['bot-queued'], name: 'Queued' },
      'bot-queued-p2': { id: 'bot-queued', sessionId: 'bot-queued-p2', parts: ['bot-queued'], name: 'Queued' },
    },
    roomsById: {},
    agentOf: {},
  })
  const dispose = installBotConversationActive({ uiConversation, sessions, roster })
  t.after(() => dispose())

  // Simulate api-session/added for a blank new part before Notifier's microtask flushes list.byId.
  sessions.handleSessionAdded({
    sessionId: 'bot-queued-p2',
    updatedAt: 1,
    running: false,
    blank: true,
    agentAvailable: true,
  })
  assert.equal(sessions.list.getSnapshot().byId['bot-queued-p2'], undefined)

  const ref = sessions.retain('bot-queued-p2', { source: 'mainView' })
  t.after(() => ref.release())
  // Before list flushes, summaryBlank is undefined while openState is 'loading' and blank is true,
  // so DSH keeps the session in settling and ds-bot:active must not activate prematurely.
  const settlingPosture = renderDshComposerPosture({
    sessionId: 'bot-queued-p2',
    session: ref.binding.session.getSnapshot(),
    conversation: uiConversation.binding(ref.binding).snapshot.getSnapshot(),
    summaryBlank: undefined,
    workspaces: { phase: 'ready', items: [] },
  })
  assert.equal(settlingPosture.phase, 'settling')
  assert.equal(uiConversation.binding(ref.binding).snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), false)

  releaseOpen()
  await ref.ready
  await flushMicrotasks()
  assert.equal(ref.binding.session.getSnapshot().openState, 'open')
  assert.equal(uiConversation.binding(ref.binding).snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), true)
  const openedPosture = renderDshComposerPosture({
    sessionId: 'bot-queued-p2',
    session: ref.binding.session.getSnapshot(),
    conversation: uiConversation.binding(ref.binding).snapshot.getSnapshot(),
    summaryBlank: undefined,
    workspaces: { phase: 'ready', items: [] },
  })
  assert.equal(openedPosture.phase, 'active')
  assert.equal(openedPosture.inert, false)
})

test('activates late-retained blank Bot and group parts when uiSession.adapter.current updates without list or roster re-emit, and cleans up all listeners on dispose', async (t) => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const { sessions, addSession, bindings } = makeFakeSessions(ctx)
  const uiConversation = new UiConversation(ctx, sessions)
  const disposeChat = registerDummyChatView(uiConversation)
  t.after(() => disposeChat())

  let currentListeners = 0
  const currentBase = createSource({ key: undefined, hooks: {}, keyedHooks: {}, props: {} })
  const uiSession = {
    adapter: {
      current: {
        getSnapshot: () => currentBase.getSnapshot(),
        subscribe: (fn) => {
          currentListeners += 1
          const off = currentBase.subscribe(fn)
          return () => {
            currentListeners -= 1
            off()
          }
        },
      },
    },
  }

  const retainListenerCounts = new Map()
  const retainSources = new Map()
  const sessionsWithRetain = {
    ...sessions,
    retainInfo: (id) => {
      if (!retainSources.has(id)) {
        const base = createSource({ referenceCount: 0, retainedBy: {} })
        retainListenerCounts.set(id, 0)
        retainSources.set(id, {
          getSnapshot: () => base.getSnapshot(),
          set: next => base.set(next),
          subscribe: (fn) => {
            retainListenerCounts.set(id, (retainListenerCounts.get(id) ?? 0) + 1)
            const off = base.subscribe(fn)
            return () => {
              retainListenerCounts.set(id, (retainListenerCounts.get(id) ?? 1) - 1)
              off()
            }
          },
        })
      }
      return retainSources.get(id)
    },
  }

  // Roster and sessions.list already contain blank Bot/group parts and a non-blank
  // historical team row, with no binding materialized yet.
  const roster = createSource({
    ready: true,
    bots: [{ id: 'bot-ui', sessionId: 'bot-ui-p2', parts: ['bot-ui', 'bot-ui-old'], name: 'UiBot' }],
    rooms: [{ id: 'room-ui', sessionId: 'room-ui-p2', name: 'UiGroup' }],
    byId: {
      'bot-ui': { id: 'bot-ui', sessionId: 'bot-ui-p2', parts: ['bot-ui', 'bot-ui-old'], name: 'UiBot' },
      'bot-ui-p2': { id: 'bot-ui', sessionId: 'bot-ui-p2', parts: ['bot-ui', 'bot-ui-old'], name: 'UiBot' },
      'bot-ui-old': { id: 'bot-ui', sessionId: 'bot-ui-p2', parts: ['bot-ui', 'bot-ui-old'], name: 'UiBot' },
    },
    roomsById: {
      'room-ui': { id: 'room-ui', sessionId: 'room-ui-p2', name: 'UiGroup' },
      'room-ui-p2': { id: 'room-ui', sessionId: 'room-ui-p2', name: 'UiGroup' },
    },
    agentOf: { 'agent-ui': 'agent-1' },
  })
  addSession('bot-ui-p2', { blank: true, summaryBlank: true, openState: 'open', retain: false })
  addSession('room-ui-p2', { blank: true, summaryBlank: true, openState: 'open', retain: false })
  addSession('bot-ui-old', { blank: false, summaryBlank: false, openState: 'open', retain: false })
  addSession('agent-ui', { blank: true, summaryBlank: true, openState: 'open', retain: false })

  const dispose = installBotConversationActive({ uiConversation, sessions: sessionsWithRetain, uiSession, roster })
  await flushMicrotasks()

  const makeLateBinding = (sessionId) => {
    const binding = {
      sessionId,
      ctx: ctx.extend(),
      session: createSource({ sessionId, blank: true, awaitingFirstTurn: false, running: false, promptAttempted: false, openState: 'open', removed: false }),
      eventSource: createSource({ revision: 0, entries: [], hasMore: false, change: { kind: 'replace', entries: [] } }),
    }
    bindings.set(sessionId, binding)
    return binding
  }

  // Materialize bindings without re-emitting sessions.list or roster; only
  // uiSession.adapter.current publishes the switched selection.
  const botBinding = makeLateBinding('bot-ui-p2')
  currentBase.set({ key: 'bot-ui-p2', hooks: {}, keyedHooks: {}, props: {} })
  const botPosture = renderDshComposerPosture({
    sessionId: 'bot-ui-p2',
    session: botBinding.session.getSnapshot(),
    conversation: uiConversation.binding(botBinding).snapshot.getSnapshot(),
    summaryBlank: true,
    workspaces: { phase: 'ready', items: [] },
  })
  assert.equal(uiConversation.binding(botBinding).snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), true)
  assert.equal(botPosture.phase, 'active')
  assert.equal(botPosture.inert, false)
  assert.equal(botPosture.chatViewRendered, true)

  const roomBinding = makeLateBinding('room-ui-p2')
  currentBase.set({ key: 'room-ui-p2', hooks: {}, keyedHooks: {}, props: {} })
  assert.equal(uiConversation.binding(roomBinding).snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), true)

  const agentBinding = makeLateBinding('agent-ui')
  currentBase.set({ key: 'agent-ui', hooks: {}, keyedHooks: {}, props: {} })
  const agentPosture = renderDshComposerPosture({
    sessionId: 'agent-ui',
    session: agentBinding.session.getSnapshot(),
    conversation: uiConversation.binding(agentBinding).snapshot.getSnapshot(),
    summaryBlank: true,
    workspaces: { phase: 'ready', items: [] },
  })
  assert.equal(agentPosture.phase, 'hero')
  assert.equal(agentPosture.inert, true)

  // Non-current non-blank historical row must not hold a retainInfo observer.
  assert.equal(retainSources.has('bot-ui-old'), false)
  assert.equal(retainListenerCounts.get('bot-ui-p2') ?? 0, 0)
  assert.equal(retainListenerCounts.get('room-ui-p2') ?? 0, 0)

  dispose()
  assert.equal(currentListeners, 0, 'uiSession.adapter.current listener cleaned up on dispose')
  for (const count of retainListenerCounts.values()) {
    assert.equal(count, 0, 'all retainInfo listeners cleaned up on dispose')
  }
})
