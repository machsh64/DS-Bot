import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import { createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { releasedV4SessionFormatCodec } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { apply } from '../index.js'
import {
  OFFLINE_REPAIR_DOCS_URL,
  REMOTE_CORRUPT_SESSION_MESSAGE,
  buildOfflineRepairCommand,
  buildSessionRecoveryCommands,
  corruptLogPathFromError,
  duplicateSessionIdFromError,
  errorSessionId,
  hasExplicitCorruptSessionCode,
  isCorruptSessionError,
  isDirectPersistenceCorruptError,
  isExplicitCorruptSessionError,
  isForeignRawLogPath,
  isForeignSessionError,
  isPersistenceWrappedCorruptSessionError,
} from '../src/shared/session-corruption.js'
import { isCorruptSessionError as isRepairCorruptSessionError } from '../src/host/session-log-repair.js'
import { SessionRecoveryCard, SessionRecoveryTail } from '../src/client/session-recovery-card.js'
import { TAIL_ORDER, defineRequestKinds, makeTailContext, probeSessionRecovery, visibleKinds } from '../src/client/request-registry.js'
import { SESSION_ROUTE } from '../src/host/session-follow.js'
import { fakeContext } from './fake-ctx.js'

const PLUGIN = resolve(import.meta.dirname, '..')
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, 'dev', 'harness'), 'package.json'))('jsdom')

globalThis.IS_REACT_ACT_ENVIRONMENT = true

function zstdFrame(text) {
  return zstdCompressSync(Buffer.from(text, 'utf8'), {
    params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 },
  })
}

function writeV4ZstdLog(filePath, header, rawRows) {
  const headerLine = `${JSON.stringify(releasedV4SessionFormatCodec.encodeHeader(header, 0))}\n`
  const encodedRows = rawRows.map(ev => JSON.stringify(releasedV4SessionFormatCodec.encodeEvent(ev))).join('\n') + '\n'
  writeFileSync(filePath, Buffer.concat([zstdFrame(headerLine), zstdFrame(encodedRows)]))
}

function makeRepairableOutOfTurnRows() {
  return [
    { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 1, type: 'user/message', time: 2, surfaceOp: 'append', data: { turn: 1, source: { kind: 'user' }, message: createUserMessage('hi') } },
    { seq: 2, type: 'step/start', time: 3, data: { turn: 1, step: 1 } },
    {
      seq: 3,
      type: 'assistant/message',
      time: 4,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'assistant',
          content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }],
        },
      },
    },
    { seq: 4, type: 'tool/call', time: 5, data: { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: '{}' } },
    { seq: 5, type: 'tool/result', time: 6, surfaceOp: 'append', sourceEventSeqs: [4], data: { turn: 1, step: 1, message: createToolResultMessage({ callId: 'c1', content: [{ type: 'text', text: 'original tool output' }], isError: false }) } },
    { seq: 6, type: 'step/end', time: 7, data: { turn: 1, step: 1 } },
    { seq: 7, type: 'turn/end', time: 8, data: { turn: 1, reason: { kind: 'completed' } } },
    { seq: 8, type: 'compaction/prune', time: 9, data: { shadowedRange: { start: 5, end: 5 }, shadowedSeqs: [5], shadowedTokenCount: 10 } },
    { seq: 9, type: 'tool/result', time: 10, sourceEventSeqs: [5], surfaceOp: { op: 'replace', startSeq: 5, endSeq: 5 }, data: { turn: 1, step: 1, message: createToolResultMessage({ callId: 'c1', content: [{ type: 'text', text: '[pruned]' }], isError: false }) } },
  ]
}

function makeDom(t) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    MutationObserver: globalThis.MutationObserver,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
  }
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.Node = dom.window.Node
  globalThis.MutationObserver = dom.window.MutationObserver
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true })
  const container = dom.window.document.getElementById('root')
  const root = createRoot(container)
  t.after(async () => {
    await act(async () => { root.unmount() })
    globalThis.window = prev.window
    globalThis.document = prev.document
    globalThis.HTMLElement = prev.HTMLElement
    globalThis.Node = prev.Node
    globalThis.MutationObserver = prev.MutationObserver
    if (prev.navigator) Object.defineProperty(globalThis, 'navigator', prev.navigator)
    dom.window.close()
  })
  return { dom, container, root }
}

test('offline repair command builder safely quotes POSIX and PowerShell paths and rejects control chars', () => {
  const posixPath = "/tmp/my $HOME `id` 'session'/session.v4.jsonl.zstd"
  const posix = buildSessionRecoveryCommands(posixPath, { platform: 'darwin' })
  assert.equal(posix.shell, 'posix')
  assert.equal(posix.hasPath, true)
  assert.ok(posix.repairCommand.includes('-- ds-bot repair-session --in-place '))
  assert.ok(posix.repairCommand.endsWith("'/tmp/my $HOME `id` '\\''session'\\''/session.v4.jsonl.zstd'"))
  assert.ok(posix.checkCommand.includes('-- ds-bot repair-session --check '))

  const winPath = "C:\\Users\\O'Neil\\O\u2019Brien\u2018test\u201a\u201b\\%TEMP%\\$env\\session.v4.jsonl.zstd"
  const win = buildSessionRecoveryCommands(winPath, { platform: 'win32' })
  assert.equal(win.shell, 'powershell')
  assert.equal(win.hasPath, true)
  assert.ok(win.repairCommand.endsWith("'C:\\Users\\O''Neil\\O\u2019\u2019Brien\u2018\u2018test\u201a\u201a\u201b\u201b\\%TEMP%\\$env\\session.v4.jsonl.zstd'"))

  assert.equal(buildOfflineRepairCommand({ args: ['--check'], paths: ['/tmp/bad\npath'], platform: 'linux' }), null)
  const unsafe = buildSessionRecoveryCommands('/tmp/bad\u202epath', { platform: 'linux' })
  assert.equal(unsafe.hasPath, false)
  assert.equal(unsafe.docsUrl, OFFLINE_REPAIR_DOCS_URL)
})

test('host session-recovery endpoint ignores client paths, marks structurally clean logs unverified, and enforces generation & remote boundaries', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-3093-recovery-host-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    workspaceId: 'ws-1',
    mainBotIds: ['m1'],
    revision: 1,
    bots: { m1: { id: 'm1', sessionId: 's-main', name: 'Chief', createdAt: 1 } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  // Log A: real repairable out-of-turn replacement (exact #3093 / #2832 shape)
  const repairablePath = join(home, 's-main.v4.jsonl.zstd')
  const headerA = { version: 4, id: 's-main', createdAt: 1000, cwd: home, isSeeded: false, delegationDepth: 0 }
  writeV4ZstdLog(repairablePath, headerA, makeRepairableOutOfTurnRows())

  // Log B: structurally clean v4 log (simulating both a genuinely healthy session AND a
  // DSH-only format rejection where DSH fails with SessionFormatError while structural
  // inspection sees 0 violations -> must stay healthy for healthy sessions, `unverified` when DSH rejects).
  const unverifiedPath = join(home, 's-unverified.v4.jsonl.zstd')
  const headerB = { version: 4, id: 's-unverified', createdAt: 1000, cwd: home, isSeeded: false, delegationDepth: 0 }
  writeV4ZstdLog(unverifiedPath, headerB, [
    { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 1, type: 'user/message', time: 2, surfaceOp: 'append', data: { turn: 1, source: { kind: 'user' }, message: createUserMessage('hello') } },
    { seq: 2, type: 'turn/end', time: 3, data: { turn: 1, reason: { kind: 'completed' } } },
  ])
  const healthyPath = join(home, 's-healthy.v4.jsonl.zstd')
  const headerC = { version: 4, id: 's-healthy', createdAt: 1000, cwd: home, isSeeded: false, delegationDepth: 0 }
  writeV4ZstdLog(healthyPath, headerC, [
    { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 1, type: 'user/message', time: 2, surfaceOp: 'append', data: { turn: 1, source: { kind: 'user' }, message: createUserMessage('ok') } },
    { seq: 2, type: 'turn/end', time: 3, data: { turn: 1, reason: { kind: 'completed' } } },
  ])

  let releaseSlowStat
  const slowStatGate = new Promise((resolve) => { releaseSlowStat = resolve })
  let slowStatEntered
  const slowStatStarted = new Promise((resolve) => { slowStatEntered = resolve })

  const localFeedEvents = []
  ctx = fakeContext()
  ctx.sessionPersistence = {
    stat: async (id) => {
      if (id === 's-main') return { header: headerA, location: { kind: 'jsonl', path: repairablePath } }
      if (id === 's-unverified') return { header: headerB, location: { kind: 'jsonl', path: unverifiedPath } }
      if (id === 's-healthy') return { header: headerC, location: { kind: 'jsonl', path: healthyPath } }
      if (id === 's-race') {
        slowStatEntered()
        await slowStatGate
        return { header: headerA, location: { kind: 'jsonl', path: repairablePath } }
      }
      return undefined
    },
  }
  ctx.sessionController = {
    events: async ({ address }) => {
      const id = address?.sessionId
      if (id === 's-main' || id === 's-race') {
        throw Object.assign(
          new Error(`stored log is corrupt: SessionFormatError: tool/result is outside an open turn (raw log: ${repairablePath})`),
          { name: 'SessionFormatError' },
        )
      }
      if (id === 's-unverified') {
        throw Object.assign(
          new Error(`stored log is corrupt: SessionFormatError: unrecognized turn/end reason (raw log: ${unverifiedPath})`),
          { name: 'SessionFormatError' },
        )
      }
      if (id === 's-healthy') {
        return { cursor: 2, records: [], hasMore: false }
      }
      throw Object.assign(new Error(`session "${id}" not found`), { code: 'session/not-found' })
    },
    prompt: async ({ sessionId }) => {
      if (sessionId === 's-main') {
        throw Object.assign(
          new Error(`stored log is corrupt: SessionFormatError: tool/result is outside an open turn (raw log: ${repairablePath})`),
          { name: 'SessionFormatError' },
        )
      }
    },
    resolveAgent: async (id) => {
      if (id === 's-main') {
        return {
          error: Object.assign(
            new Error(`stored log is corrupt: SessionFormatError: tool/result is outside an open turn (raw log: ${repairablePath})`),
            { name: 'SessionFormatError' },
          ),
        }
      }
      return { agent: { id, session: { id } } }
    },
  }

  const rt = apply(ctx, { home })
  const origPublishLocal = rt.publishLocalFeed
  rt.publishLocalFeed = (event, data) => {
    localFeedEvents.push({ event, data })
    return origPublishLocal?.(event, data)
  }

  // 1) Local `session-recovery` inspects via DSH stat and ignores client-injected path/error text.
  const localRes = await rt.channelCall('session-recovery', {
    sessionId: 's-main',
    logPath: '/etc/passwd',
    error: '(raw log: /etc/passwd)',
  })
  assert.equal(localRes.ok, true)
  assert.equal(localRes.value.record.status, 'repairable')
  assert.equal(localRes.value.record.repairable, true)
  assert.equal(localRes.value.record.logPath, repairablePath)
  assert.match(localRes.value.record.repairCommand, /npm exec --legacy-peer-deps .*-- ds-bot repair-session --in-place /)
  assert.ok(localFeedEvents.some(e => e.event === 'live'))

  // 2) Healthy and unknown sessions probed via `session-recovery` are NEVER quarantined,
  //    and client-crafted `(raw log: ...)` error text is ignored.
  const healthyRes = await rt.channelCall('session-recovery', { sessionId: 's-healthy' })
  assert.equal(healthyRes.ok, true)
  assert.equal(healthyRes.value.record, null)
  assert.equal(rt.corruptSessionOf('s-healthy'), undefined, 'healthy session must never be quarantined')

  const spoofRes = await rt.channelCall('session-recovery', {
    sessionId: 's-unknown',
    error: `stored log is corrupt (raw log: ${repairablePath})`,
  })
  assert.equal(spoofRes.ok, true)
  assert.equal(spoofRes.value.record, null)
  assert.equal(rt.corruptSessionOf('s-unknown'), undefined, 'unknown session must never be quarantined')

  // 3) Structurally clean log that DSH rejected stays quarantined as `unverified` (never cleared).
  const unverifiedRes = await rt.channelCall('session-recovery', { sessionId: 's-unverified' })
  assert.equal(unverifiedRes.ok, true)
  assert.equal(unverifiedRes.value.record.status, 'unverified')
  assert.equal(unverifiedRes.value.record.repairable, false)
  assert.ok(rt.corruptSessionOf('s-unverified'), 'unverified session must stay quarantined')

  // 4) Generation guard: a slow in-flight check cannot re-quarantine after clearCorruptSession.
  const slowCheck = rt.inspectCorruptSession('s-race')
  await slowStatStarted
  rt.clearCorruptSession('s-race')
  releaseSlowStat()
  const staleResult = await slowCheck
  assert.equal(staleResult, undefined)
  assert.equal(rt.corruptSessionOf('s-race'), undefined, 'stale check must not write back after clear')

  // 5) Remote boundary: `session-recovery` refused, `state` strips `corruptSessions`, and
  //    remote `send` never leaks local filesystem paths or shell commands.
  const remoteRecovery = await rt.channelCall('session-recovery', { sessionId: 's-main' }, undefined, { remote: true })
  assert.equal(remoteRecovery.ok, false)
  assert.equal(remoteRecovery.error.code, 'bot/refused')

  const localState = await rt.channelCall('state', {})
  assert.equal(localState.ok, true)
  assert.equal(localState.value.corruptSessions['s-main']?.status, 'repairable')

  const remoteState = await rt.channelCall('state', {}, undefined, { remote: true })
  assert.equal(remoteState.ok, true)
  assert.equal(remoteState.value.corruptSessions, undefined, 'remoteLive must strip corruptSessions')

  const remoteSend = await rt.channelCall('send', { sessionId: 's-main', text: 'ping' }, undefined, { remote: true })
  assert.equal(remoteSend.ok, false)
  assert.equal(remoteSend.error.code, 'bot/session-corrupt')
  assert.equal(remoteSend.error.message, REMOTE_CORRUPT_SESSION_MESSAGE)
  assert.equal(remoteSend.error.message.includes(home), false, 'remote send error must never leak local paths')
})

test('SessionRecoveryTail triggers host inspection on DSH plugin openError and renders all conditional DeepView states', async (t) => {
  const { container, root } = makeDom(t)
  const copied = []
  const copyText = (text) => { copied.push(text); return true }

  // 1) Repairable state via SessionRecoveryCard
  const repairableRecord = {
    sessionId: 's-1',
    status: 'repairable',
    repairable: true,
    violationCount: 4,
    violationSummary: '4x tool-result-outside-turn',
    logPath: '/var/tmp/demo/.dsh/sessions/s-1/session.v4.jsonl.zstd',
    shell: 'posix',
    hasPath: true,
    checkCommand: "npm exec --legacy-peer-deps --package=ds-bot -- ds-bot repair-session --check '/var/tmp/demo/.dsh/sessions/s-1/session.v4.jsonl.zstd'",
    repairCommand: "npm exec --legacy-peer-deps --package=ds-bot -- ds-bot repair-session --in-place '/var/tmp/demo/.dsh/sessions/s-1/session.v4.jsonl.zstd'",
    docsUrl: OFFLINE_REPAIR_DOCS_URL,
  }
  let startedNewChats = 0
  await act(async () => {
    root.render(React.createElement(SessionRecoveryCard, {
      record: repairableRecord,
      onStartNewChat: async () => { startedNewChats += 1 },
      copyText,
    }))
  })
  const card = container.querySelector('[data-session-recovery]')
  assert.ok(card, 'DeepView recovery card must render')
  assert.equal(card.getAttribute('data-status'), 'repairable')
  assert.equal(card.getAttribute('data-repairable'), 'true')
  assert.equal(card.getAttribute('data-expanded'), 'false')
  assert.match(card.textContent, /This chat history can’t be opened/)
  assert.equal(card.querySelector('[data-sr-drawer]'), null, 'CLI details must be collapsed by default')
  assert.doesNotMatch(card.textContent, /--in-place/, 'raw CLI command must stay hidden until expanded')

  // Primary 1-click CTA starts a new chat cleanly
  const startBtn = card.querySelector('.bt-q-foot .bt-q-submit')
  assert.ok(startBtn, 'primary Start a new chat button must render when recoverable')
  await act(async () => { startBtn.click() })
  assert.equal(startedNewChats, 1)

  // Expanding reveals offline repair details, command, path, and copy actions
  const toggleBtn = card.querySelector('[data-sr-toggle]')
  assert.ok(toggleBtn, 'Recover old history toggle must render')
  await act(async () => { toggleBtn.click() })
  assert.equal(card.getAttribute('data-expanded'), 'true')
  const drawer = card.querySelector('[data-sr-drawer]')
  assert.ok(drawer, 'offline repair drawer must open on toggle click')
  assert.match(drawer.textContent, /4x tool-result-outside-turn/)
  assert.match(drawer.textContent, /--in-place/)
  const drawerBtns = [...drawer.querySelectorAll('.bt-sr-drawer-btns button')]
  assert.equal(drawerBtns.length, 2)
  await act(async () => { drawerBtns[1].click() })
  assert.equal(copied[0], repairableRecord.repairCommand)
  await act(async () => { drawerBtns[0].click() })
  assert.equal(copied[1], repairableRecord.checkCommand)
  const copyPathBtn = card.querySelector('.bt-sr-path button')
  assert.ok(copyPathBtn, 'log path row must expose a copy button')
  await act(async () => { copyPathBtn.click() })
  assert.equal(copied[2], repairableRecord.logPath)

  // 2) Unverified state via SessionRecoveryCard (no onStartNewChat -> only toggle button)
  await act(async () => {
    root.render(React.createElement(SessionRecoveryCard, {
      record: { ...repairableRecord, sessionId: 's-unverified', status: 'unverified', repairable: false, violationSummary: 'none', reason: 'DSH rejected an unknown event.' },
      copyText,
    }))
  })
  const unverifiedCard = container.querySelector('[data-session-recovery]')
  assert.equal(unverifiedCard.getAttribute('data-status'), 'unverified')
  assert.equal(unverifiedCard.getAttribute('data-expanded'), 'false', 'switching sessions must collapse drawer')
  assert.equal(unverifiedCard.querySelector('.bt-q-submit'), null, 'non-recoverable view must omit Start a new chat')
  const unverifiedToggle = unverifiedCard.querySelector('.bt-q-foot button')
  await act(async () => { unverifiedToggle.click() })
  assert.match(unverifiedCard.textContent, /DSH rejected an unknown event\./)

  // 3) DSH Desktop plugin flow (#3093): roster has no quarantine record yet, DSH `useSession`
  //    reports openState === 'error' with `stored log is corrupt: SessionFormatError: ...`.
  //    SessionRecoveryTail inside RequestTail automatically calls inspectSessionRecovery(sessionId)
  //    and wires Start a new chat -> actions.recoverOpening(botId) when sessionId is the Bot's current chat.
  const inspectedIds = []
  const recoveredBotIds = []
  const ctx = makeTailContext({
    sessionId: 's-main',
    botId: 'm1',
    actions: {
      inspectSessionRecovery: async (id) => {
        inspectedIds.push(id)
        return { sessionId: id, record: repairableRecord }
      },
      recoverOpening: async (id) => {
        recoveredBotIds.push(id)
      },
    },
    hooks: {
      useRoster: sel => sel({
        byId: { m1: { id: 'm1', sessionId: 's-main', name: 'Chief' } },
        corruptSessions: {},
      }),
      useSession: sel => sel({
        openState: 'error',
        openError: {
          code: 'gateway/internal',
          message: 'stored log is corrupt: SessionFormatError: tool/result is outside an open turn',
        },
      }),
    },
  })
  assert.equal(isCorruptSessionError({ code: 'gateway/internal', message: 'stored log is corrupt: SessionFormatError: tool/result is outside an open turn' }), true)
  assert.equal(probeSessionRecovery({ corruptSessions: { 's-main': repairableRecord } }, 's-main'), true)
  assert.equal(probeSessionRecovery({ corruptSessions: {} }, 's-main'), false)

  const entries = defineRequestKinds([
    {
      kind: 'session-recovery',
      order: TAIL_ORDER.SESSION_RECOVERY,
      scope: 'any',
      render: tailCtx => React.createElement(SessionRecoveryTail, { ctx: tailCtx }),
    },
  ])
  const shownKinds = visibleKinds(entries, ctx)
  assert.equal(shownKinds.length, 1)
  assert.equal(shownKinds[0].kind, 'session-recovery')
  await act(async () => {
    root.render(shownKinds[0].render(ctx))
  })
  assert.deepEqual(inspectedIds, ['s-main'])
  const pluginCard = container.querySelector('[data-session-recovery]')
  assert.ok(pluginCard)
  assert.equal(pluginCard.getAttribute('data-status'), 'repairable')
  const pluginStartBtn = pluginCard.querySelector('.bt-q-foot .bt-q-submit')
  assert.ok(pluginStartBtn, 'active Bot foreground session must expose Start a new chat')
  await act(async () => { pluginStartBtn.click() })
  assert.deepEqual(recoveredBotIds, ['m1'])
  assert.ok(TAIL_ORDER.SESSION_RECOVERY < TAIL_ORDER.MODEL_CHOICE)

  // 4) Probe cancellation recovery (P2-1): if rosterRecord arrives while an initial probe is
  //    in flight and later clears while DSH still reports openError, SessionRecoveryTail must
  //    not stay stuck in loading=true and must retry inspection cleanly.
  let resolveFirstProbe
  let probeCalls = 0
  const openCorruptErr = { code: 'gateway/internal', message: 'stored log is corrupt: SessionFormatError: tool/result is outside an open turn' }
  const makeRetryCtx = (rosterMap) => makeTailContext({
    sessionId: 's-retry',
    botId: 'm1',
    actions: {
      inspectSessionRecovery: async () => {
        probeCalls += 1
        if (probeCalls === 1) {
          return await new Promise((resolve) => { resolveFirstProbe = resolve })
        }
        return { sessionId: 's-retry', record: { ...repairableRecord, sessionId: 's-retry' } }
      },
    },
    hooks: {
      useRoster: sel => sel({ corruptSessions: rosterMap }),
      useSession: sel => sel({ openState: 'error', openError: openCorruptErr }),
    },
  })
  await act(async () => {
    root.render(React.createElement(SessionRecoveryTail, { ctx: makeRetryCtx({}) }))
  })
  assert.equal(probeCalls, 1)
  assert.equal(container.querySelector('[data-session-recovery]')?.getAttribute('aria-busy'), 'true')
  // Roster record arrives before first probe resolves -> cancels effect cleanly
  await act(async () => {
    root.render(React.createElement(SessionRecoveryTail, { ctx: makeRetryCtx({ 's-retry': { ...repairableRecord, sessionId: 's-retry' } }) }))
  })
  assert.equal(container.querySelector('[data-session-recovery]')?.getAttribute('aria-busy'), null)
  // Roster record clears while DSH openError persists -> must re-probe and settle (not stuck loading)
  await act(async () => {
    root.render(React.createElement(SessionRecoveryTail, { ctx: makeRetryCtx({}) }))
  })
  assert.equal(probeCalls, 2)
  assert.equal(container.querySelector('[data-session-recovery]')?.getAttribute('aria-busy'), null)
  assert.equal(container.querySelector('[data-session-recovery]')?.getAttribute('data-status'), 'repairable')
  resolveFirstProbe?.({ sessionId: 's-retry', record: null })
})

test('session-follow quarantines corrupt logs with bot/session-corrupt and clears quarantine once a clean snapshot loads', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-3093-follow-corrupt-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    workspaceId: 'ws-1',
    mainBotIds: ['m1'],
    revision: 1,
    bots: { m1: { id: 'm1', sessionId: 's-follow', name: 'Chief', createdAt: 1 } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const logPath = join(home, 's-follow.v4.jsonl.zstd')
  const header = { version: 4, id: 's-follow', createdAt: 1000, cwd: home, isSeeded: false, delegationDepth: 0 }
  writeV4ZstdLog(logPath, header, makeRepairableOutOfTurnRows())

  let healthy = false
  const fetchRoutes = new Map()
  ctx = fakeContext()
  const origRegister = ctx.connection.fetch.register
  ctx.connection.fetch.register = (route) => {
    fetchRoutes.set(route.path, route)
    return origRegister(route)
  }
  ctx.sessionPersistence = {
    stat: async (id) => (id === 's-follow' ? { header, location: { kind: 'jsonl', path: logPath } } : undefined),
  }
  ctx.sessionController = {
    follow: async function* () {
      if (!healthy) {
        throw Object.assign(
          new Error(`stored log is corrupt: SessionFormatError: tool/result is outside an open turn (raw log: ${logPath})`),
          { name: 'SessionFormatError' },
        )
      }
      yield { type: 'snapshot', cursor: 1, records: [], hasMore: false }
    },
    events: async () => ({ cursor: 1, records: [], hasMore: false }),
  }

  const rt = apply(ctx, { home })
  const route = fetchRoutes.get(SESSION_ROUTE)
  assert.ok(route, 'session follow route must be registered')

  // 1) Corrupt follow emits `bot/session-corrupt` and quarantines the session in host state.
  const corruptRes = await route.fetch(new Request(`http://localhost${SESSION_ROUTE}?id=s-follow`))
  const corruptSse = await corruptRes.text()
  assert.match(corruptSse, /event: error\ndata: .*"code":"bot\/session-corrupt"/)
  assert.equal(rt.corruptSessionOf('s-follow')?.status, 'repairable')

  // 2) Once repaired and DSH returns a snapshot, quarantine is cleared automatically.
  healthy = true
  const healthyRes = await route.fetch(new Request(`http://localhost${SESSION_ROUTE}?id=s-follow`))
  const healthySse = await healthyRes.text()
  assert.match(healthySse, /event: frame\ndata: .*"type":"snapshot"/)
  assert.equal(rt.corruptSessionOf('s-follow'), undefined)
})

test('inspectCorruptSession fallback without sessionController.events ignores read-error/unsupported-version/ok and reuses its scan', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-3093-fallback-probe-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const missingPath = join(home, 'vanished.v4.jsonl.zstd')
  const v3Path = join(home, 'legacy-v3.jsonl.zstd')
  writeFileSync(v3Path, zstdFrame(`${JSON.stringify({ type: 'session', version: 3, id: 's-v3', createdAt: 1, cwd: home })}\n`))

  const corruptPath = join(home, 's-corrupt-fallback.v4.jsonl.zstd')
  const corruptHeader = { version: 4, id: 's-corrupt-fallback', createdAt: 1000, cwd: home, isSeeded: false, delegationDepth: 0 }
  writeV4ZstdLog(corruptPath, corruptHeader, makeRepairableOutOfTurnRows())

  let statCalls = 0
  ctx = fakeContext()
  ctx.sessionController = {}
  ctx.sessionPersistence = {
    stat: async (id) => {
      statCalls += 1
      if (id === 's-missing') return { location: { kind: 'jsonl', path: missingPath } }
      if (id === 's-v3') return { location: { kind: 'jsonl', path: v3Path } }
      if (id === 's-corrupt-fallback') return { header: corruptHeader, location: { kind: 'jsonl', path: corruptPath } }
      return undefined
    },
  }
  const rt = apply(ctx, { home })

  assert.equal(await rt.inspectCorruptSession('s-missing'), undefined)
  assert.equal(rt.corruptSessionOf('s-missing'), undefined, 'read-error after stat must not quarantine')

  assert.equal(await rt.inspectCorruptSession('s-v3'), undefined)
  assert.equal(rt.corruptSessionOf('s-v3'), undefined, 'unsupported-version legacy log must not quarantine')

  statCalls = 0
  const rec = await rt.inspectCorruptSession('s-corrupt-fallback')
  assert.equal(rec?.status, 'repairable')
  assert.equal(statCalls, 1, 'fallback probe must reuse its stat/scan result without a second read')
})

test('recover-session replaces a corrupt Bot foreground session with a fresh chat, clears quarantine, and leaves raw log bytes untouched', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-3093-recover-corrupt-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    workspaceId: 'ws-1',
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: {
        id: 'm1',
        sessionId: 's-corrupt-bot',
        name: 'Chief',
        role: 'Lead researcher',
        createdAt: 1,
      },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const logPath = join(home, 's-corrupt-bot.v4.jsonl.zstd')
  const header = { version: 4, id: 's-corrupt-bot', createdAt: 1000, cwd: home, isSeeded: false, delegationDepth: 0 }
  writeV4ZstdLog(logPath, header, makeRepairableOutOfTurnRows())
  const bytesBefore = readFileSync(logPath)

  const corruptErr = Object.assign(
    new Error(`stored log is corrupt: SessionFormatError: tool/result is outside an open turn (raw log: ${logPath})`),
    { name: 'SessionFormatError' },
  )
  ctx = fakeContext()
  const workspaces = new Map([['ws-1', { id: 'ws-1', path: home }]])
  let createdSeq = 0
  ctx.workspaceRegistry = {
    get: id => workspaces.get(id),
    resolveByPath: async path => [...workspaces.values()].find(ws => ws.path === path),
    create: async (path) => {
      const ws = { id: `ws-${workspaces.size + 1}`, path }
      workspaces.set(ws.id, ws)
      return ws
    },
    archiveSession: async () => {},
  }
  ctx.sessionController = {
    create: async () => ({ sessionId: `s-fresh-${++createdSeq}` }),
    resolveAgent: async (id) => {
      if (id === 's-corrupt-bot') return { error: corruptErr }
      return {
        agent: {
          session: { id },
          inbox: { nextStep: [], nextTurn: [] },
          followup: () => {},
          inject: () => {},
        },
      }
    },
    selectModel: async () => {},
  }
  ctx.sessionTitle = { rename: async () => {} }
  ctx.sessionPersistence = {
    stat: async (id) => (id === 's-corrupt-bot' ? { header, location: { kind: 'jsonl', path: logPath } } : undefined),
  }

  const rt = apply(ctx, { home })
  await rt.load()
  await rt.noteCorruptSession('s-corrupt-bot', corruptErr)
  assert.equal(rt.corruptSessionOf('s-corrupt-bot')?.status, 'repairable')

  const res = await rt.channelCall('recover-session', { botId: 'm1' })
  assert.equal(res.ok, true, res.error?.message)
  assert.equal(res.value.recovered, true)
  assert.ok(res.value.sessionId && res.value.sessionId !== 's-corrupt-bot')
  assert.equal(rt.chatOf('m1'), res.value.sessionId)
  assert.equal(rt.botOf('m1')?.name, 'Chief')
  assert.equal(rt.botOf('m1')?.role, 'Lead researcher')
  assert.equal(rt.corruptSessionOf('s-corrupt-bot'), undefined, 'quarantine must clear once replaced by a fresh session')
  assert.deepEqual(readFileSync(logPath), bytesBefore, 'raw corrupt log file must remain untouched on disk')
})

test('recover-session refuses to replace a usable foreground session on unrelated errors mentioning corrupt text', async (t) => {
  for (const check of [isCorruptSessionError, isRepairCorruptSessionError]) {
    assert.equal(check(Object.assign(new Error('token cache is corrupt'), { code: 'EACCES' })), false)
    assert.equal(check(Object.assign(new Error('plugin state is corrupt'), { code: 'bot/custom' })), false)
    assert.equal(check({ code: 'gateway/internal', message: 'stored log is corrupt: SessionFormatError: bad frame' }), true)
    assert.equal(check({ code: 'SESSION_QUERY_CORRUPT_SESSION', message: 'stored session "s1" is corrupt: SessionFormatError: bad frame' }), true)
    assert.equal(check({ code: 'SESSION_QUERY_CORRUPT_SESSION' }), false)
  }
  assert.equal(hasExplicitCorruptSessionCode({ code: 'SESSION_QUERY_CORRUPT_SESSION' }), true)
  assert.equal(isExplicitCorruptSessionError({ code: 'SESSION_QUERY_CORRUPT_SESSION' }), true)

  const home = mkdtempSync(join(tmpdir(), 'dsb-4148-recover-guard-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    workspaceId: 'ws-1',
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: {
        id: 'm1',
        sessionId: 's-healthy-bot',
        sessionMissing: 's-healthy-bot',
        name: 'Chief',
        createdAt: 1,
      },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const validLogPath = join(home, 's-healthy-bot.v4.jsonl.zstd')
  const validHeader = { version: 4, id: 's-healthy-bot', createdAt: 1000, cwd: home, isSeeded: false, delegationDepth: 0 }
  writeV4ZstdLog(validLogPath, validHeader, [
    { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 1, type: 'user/message', time: 2, surfaceOp: 'append', data: { turn: 1, source: { kind: 'user' }, message: createUserMessage('hi') } },
    { seq: 2, type: 'turn/end', time: 3, data: { turn: 1, reason: 'completed' } },
  ])

  let createdSeq = 0
  let resolveMode = 'eacces'
  let eventsMode = 'ok'
  const seenSignals = []
  const workspaces = new Map([['ws-1', { id: 'ws-1', path: home }]])
  ctx = fakeContext()
  ctx.workspaceRegistry = {
    get: id => workspaces.get(id),
    resolveByPath: async path => [...workspaces.values()].find(ws => ws.path === path),
    create: async (path) => {
      const ws = { id: `ws-${workspaces.size + 1}`, path }
      workspaces.set(ws.id, ws)
      return ws
    },
    archiveSession: async () => {},
  }
  ctx.sessionController = {
    create: async () => ({ sessionId: `s-fresh-${++createdSeq}` }),
    events: async (_req, signal) => {
      seenSignals.push(signal)
      if (eventsMode === 'message-only-corrupt') {
        throw new Error('startup plugin threw SessionFormatError while booting')
      }
      if (eventsMode === 'eacces-corrupt') {
        throw Object.assign(new Error('cache is corrupt'), { code: 'EACCES' })
      }
      if (eventsMode === 'loose-missing') {
        throw new Error('Session backend not found')
      }
      if (eventsMode === 'dsh-not-found-text') {
        throw new Error('session "s-healthy-bot" not found')
      }
      if (eventsMode === 'timeout') {
        const err = new Error('The operation was aborted due to timeout')
        err.name = 'TimeoutError'
        throw err
      }
      return { cursor: 1, records: [], hasMore: false }
    },
    resolveAgent: async (id) => {
      if (id === 's-healthy-bot' && resolveMode === 'eacces') {
        return { error: Object.assign(new Error('cache is corrupt'), { code: 'EACCES' }) }
      }
      if (id === 's-healthy-bot' && resolveMode === 'codeless-unrelated') {
        return { error: new Error('plugin config is corrupt') }
      }
      if (id === 's-healthy-bot' && resolveMode === 'startup-format-text') {
        // Non-persistence startup error with no explicit corruption code/name whose text
        // hits the SessionFormatError message fallback; session-pool decorates it into an
        // `unverified` quarantine record even though the persisted log on disk is valid.
        return { error: new Error('startup plugin threw SessionFormatError while booting') }
      }
      if (id === 's-healthy-bot' && resolveMode === 'startup-missing-text') {
        // Non-persistence startup error with no explicit code whose message matches the
        // loose `session ... not found` regex even though the session log is readable.
        return { error: new Error('Session startup failed: plugin not found') }
      }
      return {
        agent: {
          session: { id },
          inbox: { nextStep: [], nextTurn: [] },
          followup: () => {},
          inject: () => {},
        },
      }
    },
    selectModel: async () => {},
  }
  ctx.sessionTitle = { rename: async () => {} }
  ctx.sessionPersistence = {
    stat: async (id) => (id === 's-healthy-bot' ? { header: validHeader, location: { kind: 'jsonl', path: validLogPath } } : undefined),
  }

  const rt = apply(ctx, { home })
  await rt.load()

  // 1) Explicit unrelated code with "is corrupt" text must NOT replace the foreground session,
  //    even when events() also rejects with the same unrelated code.
  eventsMode = 'eacces-corrupt'
  const eaccesRes = await rt.channelCall('recover-session', { botId: 'm1' })
  assert.equal(eaccesRes.ok, false)
  assert.equal(createdSeq, 0)
  assert.equal(rt.chatOf('m1'), 's-healthy-bot')

  // 2) Codeless message-only "is corrupt" error without quarantine or log-inspection proof must NOT replace.
  resolveMode = 'codeless-unrelated'
  eventsMode = 'ok'
  const codelessRes = await rt.channelCall('recover-session', { botId: 'm1' })
  assert.equal(codelessRes.ok, false)
  assert.equal(createdSeq, 0)
  assert.equal(rt.chatOf('m1'), 's-healthy-bot')

  // 3) Valid log + non-persistence startup error whose text hits SessionFormatError fallback
  //    must NOT treat the self-generated `unverified` quarantine record as independent proof.
  resolveMode = 'startup-format-text'
  eventsMode = 'ok'
  const startupRes = await rt.channelCall('recover-session', { botId: 'm1' })
  assert.equal(startupRes.ok, false)
  assert.equal(createdSeq, 0, 'startup error on a readable log must never replace the foreground session')
  assert.equal(rt.chatOf('m1'), 's-healthy-bot')
  assert.equal(rt.corruptSessionOf('s-healthy-bot'), undefined, 'passive events success must clear the false unverified quarantine')
  assert.ok(seenSignals.at(-1) instanceof AbortSignal, 'inspectCorruptSession events probe must pass an AbortSignal')

  // 3a) Same message-only corrupt text thrown by BOTH resolveAgent and events() on a structurally
  //     valid log must still refuse to replace the foreground session.
  eventsMode = 'message-only-corrupt'
  const bothMsgRes = await rt.channelCall('recover-session', { botId: 'm1' })
  assert.equal(bothMsgRes.ok, false)
  assert.equal(createdSeq, 0, 'non-explicit message-only corrupt probe error on valid log must not replace')
  assert.equal(rt.chatOf('m1'), 's-healthy-bot')

  // 3b) Valid log + codeless startup error matching loose `session ... not found` text
  //     must NOT bypass protection via the missing-session branch, and probe success must
  //     clear any stale quarantine record while passing an AbortSignal timeout.
  resolveMode = 'startup-missing-text'
  eventsMode = 'ok'
  await rt.noteCorruptSession('s-healthy-bot', new Error('stale startup error'))
  assert.ok(rt.corruptSessionOf('s-healthy-bot'), 'precondition: stale quarantine seeded')
  const signalsBefore = seenSignals.length
  const startupMissingRes = await rt.channelCall('recover-session', { botId: 'm1' })
  assert.equal(startupMissingRes.ok, false)
  assert.equal(createdSeq, 0, 'startup error matching loose missing regex must never replace a readable session')
  assert.equal(rt.chatOf('m1'), 's-healthy-bot')
  assert.equal(rt.corruptSessionOf('s-healthy-bot'), undefined, 'successful missing probe must clear stale quarantine')
  assert.equal(seenSignals.length, signalsBefore + 1)
  assert.ok(seenSignals.at(-1) instanceof AbortSignal, 'missing events probe must pass an AbortSignal')

  // 3c) Timeout from the missing events probe must fail conservatively without replacing.
  eventsMode = 'timeout'
  const timeoutRes = await rt.channelCall('recover-session', { botId: 'm1' })
  assert.equal(timeoutRes.ok, false)
  assert.equal(createdSeq, 0, 'missing probe timeout must not replace the foreground session')
  assert.equal(rt.chatOf('m1'), 's-healthy-bot')

  // 3d) Shared codeless loose-regex error (e.g. "Session backend not found") from events()
  //     must NOT be treated as a missing session.
  eventsMode = 'loose-missing'
  const looseMissingRes = await rt.channelCall('recover-session', { botId: 'm1' })
  assert.equal(looseMissingRes.ok, false)
  assert.equal(createdSeq, 0, 'codeless loose-regex error from events probe must not replace the foreground session')
  assert.equal(rt.chatOf('m1'), 's-healthy-bot')

  // 3e) Both `read-error` (from inspectSessionLogFile catching readFile errors) and synthetic
  //     `inspection-error` unrepairable records (from inspectAndRecord's catch branch) must NOT
  //     satisfy isStructuralCorrupt or bypass passive events() verification.
  resolveMode = 'startup-format-text'
  eventsMode = 'ok'
  const origStat = ctx.sessionPersistence.stat
  ctx.sessionPersistence.stat = async (id) => (id === 's-healthy-bot' ? { header: validHeader, location: { kind: 'jsonl', path: home } } : undefined)
  try {
    const readErrRec = await rt.noteCorruptSession('s-healthy-bot', new Error('startup plugin threw SessionFormatError while booting'))
    assert.equal(readErrRec?.status, 'read-error')
    const readErrRes = await rt.channelCall('recover-session', { botId: 'm1' })
    assert.equal(readErrRes.ok, false)
    assert.equal(createdSeq, 0, 'read-error record must not bypass passive events check')
    assert.equal(rt.chatOf('m1'), 's-healthy-bot')
    assert.equal(rt.corruptSessionOf('s-healthy-bot'), undefined)
  } finally {
    ctx.sessionPersistence.stat = origStat
  }

  const origCorruptOf = rt.corruptSessionOf
  const origInspect = rt.inspectCorruptSession
  const syntheticInspectionError = {
    sessionId: 's-healthy-bot',
    status: 'unrepairable',
    repairable: false,
    violations: [{ code: 'inspection-error', seq: -1, type: 'session', message: 'EACCES: permission denied' }],
  }
  let inspectCalls = 0
  rt.corruptSessionOf = id => (id === 's-healthy-bot' ? syntheticInspectionError : origCorruptOf(id))
  rt.inspectCorruptSession = async (_id, opts) => {
    assert.equal(opts?.bypassCache, true)
    inspectCalls += 1
    return eventsMode === 'message-only-corrupt' ? syntheticInspectionError : undefined
  }
  try {
    eventsMode = 'ok'
    const syntheticOkRes = await rt.channelCall('recover-session', { botId: 'm1' })
    assert.equal(syntheticOkRes.ok, false)
    assert.equal(inspectCalls, 1, 'synthetic inspection-error must NOT bypass inspectCorruptSession')
    assert.equal(createdSeq, 0)
    assert.equal(rt.chatOf('m1'), 's-healthy-bot')

    eventsMode = 'message-only-corrupt'
    const syntheticMsgRes = await rt.channelCall('recover-session', { botId: 'm1' })
    assert.equal(syntheticMsgRes.ok, false)
    assert.equal(inspectCalls, 2, 'synthetic inspection-error + message-only events error must not replace')
    assert.equal(createdSeq, 0)
    assert.equal(rt.chatOf('m1'), 's-healthy-bot')
  } finally {
    rt.corruptSessionOf = origCorruptOf
    rt.inspectCorruptSession = origInspect
  }

  // 3f) Bare name-only `SessionFormatError` (no explicit DSH corruption code) on a readable
  //     log must go through passive `inspectCorruptSession(..., { bypassCache: true })` and
  //     refuse to replace the Bot's foreground session (stub `rt.resolveAgent` directly to
  //     preserve `error.name`, matching owned-agent `presets.mount()` throws).
  const origResolveAgent = rt.resolveAgent
  eventsMode = 'ok'
  inspectCalls = 0
  rt.corruptSessionOf = origCorruptOf
  rt.inspectCorruptSession = async (_id, opts) => {
    assert.equal(opts?.bypassCache, true)
    inspectCalls += 1
    return origInspect(_id, opts)
  }
  rt.resolveAgent = async (id) => {
    if (id === 's-healthy-bot') {
      const err = new Error('unrelated preset failure')
      err.name = 'SessionFormatError'
      throw err
    }
    return origResolveAgent(id)
  }
  try {
    const bareNameRes = await rt.channelCall('recover-session', { botId: 'm1' })
    assert.equal(bareNameRes.ok, false)
    assert.equal(inspectCalls, 1, 'bare SessionFormatError name must verify via inspectCorruptSession')
    assert.equal(createdSeq, 0, 'bare SessionFormatError on readable log must never replace the foreground session')
    assert.equal(rt.chatOf('m1'), 's-healthy-bot')
    assert.equal(rt.corruptSessionOf('s-healthy-bot'), undefined, 'passive events success must clear the false unverified quarantine')
  } finally {
    rt.inspectCorruptSession = origInspect
    rt.resolveAgent = origResolveAgent
  }

  // 3g) Thrown `null` from resolveAgent must NOT be mistaken for successful resolution
  //     and must NOT clear `corruptSession` or `sessionMissing`.
  await rt.noteCorruptSession('s-healthy-bot', new Error('stale startup error'))
  assert.ok(rt.corruptSessionOf('s-healthy-bot'), 'precondition: corrupt quarantine seeded before thrown null')
  assert.equal(rt.botOf('m1')?.sessionMissing, 's-healthy-bot', 'precondition: sessionMissing set before thrown null')
  rt.resolveAgent = async () => { throw null }
  try {
    await assert.rejects(() => rt.recoverMissingSession('m1'), err => err === null)
    assert.equal(createdSeq, 0)
    assert.equal(rt.chatOf('m1'), 's-healthy-bot')
    assert.ok(rt.corruptSessionOf('s-healthy-bot'), 'thrown null must not clear corruptSession quarantine')
    assert.equal(rt.botOf('m1')?.sessionMissing, 's-healthy-bot', 'thrown null must not clear sessionMissing')
  } finally {
    rt.resolveAgent = origResolveAgent
    rt.clearCorruptSession('s-healthy-bot')
  }

  // 3h) Explicit corruption code thrown for a DIFFERENT session during startup/preset mount
  //     must NOT replace a readable foreground session when passive events() succeeds for lostId.
  const crossErr = Object.assign(
    new Error('stored session "s-other-session" is corrupt'),
    { code: 'SESSION_QUERY_CORRUPT_SESSION', sessionId: 's-other-session' },
  )
  eventsMode = 'ok'
  inspectCalls = 0
  rt.inspectCorruptSession = async (_id, opts) => {
    assert.equal(opts?.bypassCache, true)
    inspectCalls += 1
    return origInspect(_id, opts)
  }
  rt.resolveAgent = async (id) => {
    if (id === 's-healthy-bot') throw crossErr
    return origResolveAgent(id)
  }
  try {
    await assert.rejects(() => rt.recoverMissingSession('m1'), err => err === crossErr)
    assert.equal(inspectCalls, 1, 'explicit corruption code must still verify lostId passively')
    assert.equal(createdSeq, 0, 'cross-session corrupt error must never replace a readable foreground session')
    assert.equal(rt.chatOf('m1'), 's-healthy-bot')
  } finally {
    rt.inspectCorruptSession = origInspect
    rt.resolveAgent = origResolveAgent
    rt.clearCorruptSession('s-healthy-bot')
  }

  // 3i) Cross-session explicit missing error and bare name-only SessionPersistenceNotFoundError
  //     must still verify passively via events() and refuse to replace a readable session.
  const crossMissingErr = Object.assign(
    new Error('session "s-other-missing" not found'),
    { code: 'session/not-found', sessionId: 's-other-missing' },
  )
  const bareMissingNameErr = Object.assign(new Error('unrelated missing lookup'), { name: 'SessionPersistenceNotFoundError' })
  for (const injected of [crossMissingErr, bareMissingNameErr]) {
    eventsMode = 'ok'
    const beforeMissingSignals = seenSignals.length
    rt.resolveAgent = async (id) => {
      if (id === 's-healthy-bot') throw injected
      return origResolveAgent(id)
    }
    try {
      await assert.rejects(() => rt.recoverMissingSession('m1'), err => err === injected)
      assert.equal(seenSignals.length, beforeMissingSignals + 1, `must passively verify missing error: ${injected.message}`)
      assert.equal(createdSeq, 0)
      assert.equal(rt.chatOf('m1'), 's-healthy-bot')
    } finally {
      rt.resolveAgent = origResolveAgent
    }
  }

  // 3j) Stale cached `repairable` quarantine record (or foreign raw log path error) must NOT
  //     short-circuit live `bypassCache: true` verification when a verifier is available.
  assert.equal(isForeignRawLogPath('s-healthy-bot', '/data/sessions/s-other-foreign/session.v4.jsonl.zstd'), true)
  assert.equal(isForeignRawLogPath('s-healthy-bot', '/data/sessions/s-healthy-bot/session.v4.jsonl.zstd'), false)
  assert.equal(errorSessionId({ details: { sessionId: 's-det' } }), 's-det')
  assert.equal(errorSessionId({ cause: { details: { sessionId: 's-cause-det' } } }), 's-cause-det')
  const foreignLogPath = join(home, 's-other-foreign.v4.jsonl.zstd')
  writeV4ZstdLog(foreignLogPath, { ...validHeader, id: 's-other-foreign' }, makeRepairableOutOfTurnRows())
  const canonicalForeignDir = join(home, 'sessions', 's-other-canonical')
  mkdirSync(canonicalForeignDir, { recursive: true })
  const canonicalForeignUnreadablePath = join(canonicalForeignDir, 'session.v4.jsonl.zstd')
  writeFileSync(canonicalForeignUnreadablePath, Buffer.from([0x00, 0x01, 0x02, 0x03]))
  const origStatForForeign = ctx.sessionPersistence.stat
  ctx.sessionPersistence.stat = async () => undefined
  try {
    const ignoredForeign = await rt.noteCorruptSession(
      's-healthy-bot',
      new Error(`stored log is corrupt (raw log: ${foreignLogPath})`),
    )
    assert.equal(ignoredForeign?.logPath, undefined, 'resolveLogPath must ignore foreign session raw log path')
    rt.clearCorruptSession('s-healthy-bot')
    const ignoredCanonical = await rt.noteCorruptSession(
      's-healthy-bot',
      new Error(`stored log is corrupt (raw log: ${canonicalForeignUnreadablePath})`),
    )
    assert.equal(ignoredCanonical?.logPath, undefined, 'resolveLogPath must ignore canonical <other>/session.v4.jsonl.zstd when header is unreadable')
    rt.clearCorruptSession('s-healthy-bot')
  } finally {
    ctx.sessionPersistence.stat = origStatForForeign
  }
  // Even if a stale `repairable` entry is already cached in quarantine, live events() clears it.
  const repairableLogPath = join(home, 's-healthy-bot.v4.jsonl.zstd')
  const origBytesHealthy = readFileSync(repairableLogPath)
  writeV4ZstdLog(repairableLogPath, validHeader, makeRepairableOutOfTurnRows())
  await rt.noteCorruptSession('s-healthy-bot', new Error(`stored log is corrupt (raw log: ${repairableLogPath})`))
  assert.equal(rt.corruptSessionOf('s-healthy-bot')?.status, 'repairable', 'precondition: stale repairable cache seeded')
  writeFileSync(repairableLogPath, origBytesHealthy)
  resolveMode = 'startup-format-text'
  eventsMode = 'ok'
  inspectCalls = 0
  rt.inspectCorruptSession = async (_id, opts) => {
    assert.equal(opts?.bypassCache, true)
    inspectCalls += 1
    return origInspect(_id, opts)
  }
  try {
    const staleRes = await rt.channelCall('recover-session', { botId: 'm1' })
    assert.equal(staleRes.ok, false)
    assert.equal(inspectCalls, 1, 'stale cached repairable record must NOT skip bypassCache live verification')
    assert.equal(createdSeq, 0)
    assert.equal(rt.chatOf('m1'), 's-healthy-bot')
    assert.equal(rt.corruptSessionOf('s-healthy-bot'), undefined, 'healthy passive probe must clear stale repairable cache')
  } finally {
    rt.inspectCorruptSession = origInspect
  }

  // 4) Healthy-session cleanup errors (e.g., rt.save throwing "is corrupt") must NOT fall into error classification.
  resolveMode = 'healthy'
  eventsMode = 'ok'
  const origSave = rt.save
  rt.save = async () => { throw new Error('disk state is corrupt') }
  try {
    const saveErrRes = await rt.channelCall('recover-session', { botId: 'm1' })
    assert.equal(saveErrRes.ok, false)
    assert.equal(createdSeq, 0, 'healthy-session save error must never trigger session replacement')
    assert.equal(rt.chatOf('m1'), 's-healthy-bot')
  } finally {
    rt.save = origSave
  }

  // 5) Exact DSH not-found shape from events() (e.g. `session "<id>" not found`) MUST still recover.
  resolveMode = 'startup-missing-text'
  eventsMode = 'dsh-not-found-text'
  const dshNotFoundRes = await rt.channelCall('recover-session', { botId: 'm1' })
  assert.equal(dshNotFoundRes.ok, true)
  assert.equal(createdSeq, 1)
  assert.equal(rt.chatOf('m1'), 's-fresh-1')
})

test('recover-session recovers pathless corrupt session confirmed by events while refusing cached unknown alone', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-4203-pathless-corrupt-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    workspaceId: 'ws-1',
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: {
        id: 'm1',
        sessionId: 's-pathless-corrupt',
        name: 'Chief',
        createdAt: 1,
      },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  let createdSeq = 0
  let eventsMode = 'ok'
  const workspaces = new Map([['ws-1', { id: 'ws-1', path: home }]])
  ctx = fakeContext()
  ctx.workspaceRegistry = {
    get: id => workspaces.get(id),
    resolveByPath: async path => [...workspaces.values()].find(ws => ws.path === path),
    create: async (path) => {
      const ws = { id: `ws-${workspaces.size + 1}`, path }
      workspaces.set(ws.id, ws)
      return ws
    },
    archiveSession: async () => {},
  }
  ctx.sessionController = {
    create: async () => ({ sessionId: `s-fresh-${++createdSeq}` }),
    events: async () => {
      if (eventsMode === 'corrupt-code') {
        throw Object.assign(new Error('stored session "s-pathless-corrupt" is corrupt'), { code: 'SESSION_QUERY_CORRUPT_SESSION' })
      }
      if (eventsMode === 'message-only-corrupt') {
        throw new Error('startup plugin threw SessionFormatError while booting')
      }
      return { cursor: 1, records: [], hasMore: false }
    },
    resolveAgent: async (id) => {
      if (id === 's-pathless-corrupt') {
        // Real DSH session-controller wraps SESSION_QUERY_CORRUPT_SESSION into gateway/internal.
        return { error: Object.assign(new Error('stored session "s-pathless-corrupt" is corrupt'), { code: 'gateway/internal' }) }
      }
      return {
        agent: {
          session: { id },
          inbox: { nextStep: [], nextTurn: [] },
          followup: () => {},
          inject: () => {},
        },
      }
    },
    selectModel: async () => {},
  }
  ctx.sessionTitle = { rename: async () => {} }
  ctx.sessionPersistence = {
    stat: async () => {
      const err = new Error('corrupt persisted session metadata')
      err.name = 'SessionPersistenceCorruptionError'
      throw err
    },
  }

  const rt = apply(ctx, { home })
  await rt.load()

  // Seed a cached pathless `unknown` quarantine record.
  const cached = await rt.noteCorruptSession('s-pathless-corrupt', new Error('previous pathless failure'))
  assert.equal(cached?.status, 'unknown')

  // Cached `unknown` alone with healthy events must NOT replace the session.
  const healthyProbeRes = await rt.channelCall('recover-session', { botId: 'm1' })
  assert.equal(healthyProbeRes.ok, false)
  assert.equal(createdSeq, 0)
  assert.equal(rt.chatOf('m1'), 's-pathless-corrupt')

  // Cached `unknown` + non-explicit message-only events failure must NOT replace.
  await rt.noteCorruptSession('s-pathless-corrupt', new Error('previous pathless failure'))
  eventsMode = 'message-only-corrupt'
  const weakProbeRes = await rt.channelCall('recover-session', { botId: 'm1' })
  assert.equal(weakProbeRes.ok, false)
  assert.equal(createdSeq, 0)
  assert.equal(rt.chatOf('m1'), 's-pathless-corrupt')

  // Pathless explicit SESSION_QUERY_CORRUPT_SESSION from passive events MUST recover.
  eventsMode = 'corrupt-code'
  const recovered = await rt.channelCall('recover-session', { botId: 'm1' })
  assert.equal(recovered.ok, true)
  assert.equal(createdSeq, 1)
  assert.equal(rt.chatOf('m1'), 's-fresh-1')
  assert.equal(rt.corruptSessionOf('s-pathless-corrupt'), undefined)
})

test('recover-session stat fallback without events does not treat stat failures or missing APIs as missing', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-4203-stat-fallback-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    workspaceId: 'ws-1',
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: {
        id: 'm1',
        sessionId: 's-stat-fallback',
        name: 'Chief',
        createdAt: 1,
      },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  let createdSeq = 0
  let statMode = 'eacces'
  const workspaces = new Map([['ws-1', { id: 'ws-1', path: home }]])
  ctx = fakeContext()
  ctx.workspaceRegistry = {
    get: id => workspaces.get(id),
    resolveByPath: async path => [...workspaces.values()].find(ws => ws.path === path),
    create: async (path) => {
      const ws = { id: `ws-${workspaces.size + 1}`, path }
      workspaces.set(ws.id, ws)
      return ws
    },
    archiveSession: async () => {},
  }
  ctx.sessionController = {
    create: async () => ({ sessionId: `s-fresh-${++createdSeq}` }),
    // Intentionally omit `events` to exercise the fallback path.
    resolveAgent: async (id) => {
      if (id === 's-stat-fallback') {
        return { error: new Error('Session startup failed: plugin not found') }
      }
      return {
        agent: {
          session: { id },
          inbox: { nextStep: [], nextTurn: [] },
          followup: () => {},
          inject: () => {},
        },
      }
    },
    selectModel: async () => {},
  }
  ctx.sessionTitle = { rename: async () => {} }
  ctx.sessionPersistence = {
    stat: async () => {
      if (statMode === 'eacces') throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
      if (statMode === 'not-found-err') {
        const err = new Error('missing session')
        err.name = 'SessionPersistenceNotFoundError'
        throw err
      }
      return undefined
    },
  }

  const rt = apply(ctx, { home })
  await rt.load()

  // Stat failure (EACCES) must NOT replace the foreground session.
  const eaccesRes = await rt.channelCall('recover-session', { botId: 'm1' })
  assert.equal(eaccesRes.ok, false)
  assert.equal(createdSeq, 0)
  assert.equal(rt.chatOf('m1'), 's-stat-fallback')

  // Neither events nor stat available must NOT promote a codeless message match to missing.
  const origPersistence = ctx.sessionPersistence
  ctx.sessionPersistence = undefined
  try {
    const noApiRes = await rt.channelCall('recover-session', { botId: 'm1' })
    assert.equal(noApiRes.ok, false)
    assert.equal(createdSeq, 0)
    assert.equal(rt.chatOf('m1'), 's-stat-fallback')
  } finally {
    ctx.sessionPersistence = origPersistence
  }

  // Explicit not-found error from stat MUST allow recovery.
  statMode = 'not-found-err'
  const recovered = await rt.channelCall('recover-session', { botId: 'm1' })
  assert.equal(recovered.ok, true)
  assert.equal(createdSeq, 1)
  assert.equal(rt.chatOf('m1'), 's-fresh-1')
})

test('recover-session without events recovers uncached DSH-strict-corrupt session via persistence.open and observeSession', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-4203-strict-fallback-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const strictLogPath = join(home, 's-strict-corrupt.v4.jsonl.zstd')
  const validHeader = { version: 4, id: 's-strict-corrupt', createdAt: 1000, cwd: home, isSeeded: false, delegationDepth: 0 }
  writeV4ZstdLog(strictLogPath, validHeader, [
    { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 1, type: 'user/message', time: 2, surfaceOp: 'append', data: { turn: 1, source: { kind: 'user' }, message: createUserMessage('hi') } },
    { seq: 2, type: 'turn/end', time: 3, data: { turn: 1, reason: 'completed' } },
  ])

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    workspaceId: 'ws-1',
    mainBotIds: ['m1'],
    revision: 1,
    bots: { m1: { id: 'm1', sessionId: 's-strict-corrupt', name: 'Chief', createdAt: 1 } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  let createdSeq = 0
  let openCalls = 0
  let closedCount = 0
  const workspaces = new Map([['ws-1', { id: 'ws-1', path: home }]])
  ctx = fakeContext()
  ctx.workspaceRegistry = {
    get: id => workspaces.get(id),
    resolveByPath: async path => [...workspaces.values()].find(ws => ws.path === path),
    create: async (path) => {
      const ws = { id: `ws-${workspaces.size + 1}`, path }
      workspaces.set(ws.id, ws)
      return ws
    },
    archiveSession: async () => {},
  }
  ctx.sessionController = {
    create: async () => ({ sessionId: `s-fresh-${++createdSeq}` }),
    // Intentionally omit `events` to exercise persistence.open / observeSession verifier.
    resolveAgent: async (id) => {
      if (id === 's-strict-corrupt') {
        return { error: Object.assign(new Error('stored session "s-strict-corrupt" is corrupt'), { code: 'gateway/internal' }) }
      }
      return {
        agent: {
          session: { id },
          inbox: { nextStep: [], nextTurn: [] },
          followup: () => {},
          inject: () => {},
        },
      }
    },
    selectModel: async () => {},
  }
  ctx.sessionTitle = { rename: async () => {} }
  ctx.sessionPersistence = {
    stat: async id => (id === 's-strict-corrupt' ? { header: validHeader, location: { kind: 'jsonl', path: strictLogPath } } : undefined),
    open: async (id) => {
      openCalls += 1
      assert.equal(id, 's-strict-corrupt')
      return {
        read: async () => {
          const err = new Error('stored log is corrupt: unrecognized turn/end reason')
          err.name = 'SessionFormatError'
          throw err
        },
        close: async () => { closedCount += 1 },
      }
    },
  }

  const rt = apply(ctx, { home })
  await rt.load()
  // No pre-seeded noteCorruptSession: must detect via persistence.open even though structural scan is ok.
  assert.equal(rt.corruptSessionOf('s-strict-corrupt'), undefined)
  const res = await rt.channelCall('recover-session', { botId: 'm1' })
  assert.equal(res.ok, true, res.error?.message)
  assert.equal(openCalls, 1)
  assert.equal(closedCount, 1)
  assert.equal(createdSeq, 1)
  assert.equal(rt.chatOf('m1'), 's-fresh-1')
  assert.equal(rt.corruptSessionOf('s-strict-corrupt'), undefined)

  // Also verify sessionQuery.observeSession fallback when both events and persistence.open are absent:
  // 1) healthy observeSession refuses to replace; 2) corrupt observeSession recovers an uncached strict-corrupt session.
  let observeCalls = 0
  let disposedCount = 0
  let symbolDisposedCount = 0
  let observeMode = 'healthy'
  ctx.sessionPersistence.open = undefined
  ctx.sessionQuery = {
    observeSession: async (id) => {
      observeCalls += 1
      assert.equal(id, 's-fresh-1')
      if (observeMode === 'corrupt') {
        throw Object.assign(new Error('strict catalog validation failed'), { code: 'SESSION_QUERY_CORRUPT_SESSION' })
      }
      if (observeMode === 'healthy-symbol-dispose') {
        return { [Symbol.dispose]: () => { symbolDisposedCount += 1 } }
      }
      return { dispose: () => { disposedCount += 1 } }
    },
  }
  const origResolve = ctx.sessionController.resolveAgent
  ctx.sessionController.resolveAgent = async (id) => {
    if (id === 's-fresh-1') return { error: Object.assign(new Error('stored log is corrupt'), { code: 'gateway/internal' }) }
    return origResolve(id)
  }
  const healthyObserveRes = await rt.channelCall('recover-session', { botId: 'm1' })
  assert.equal(healthyObserveRes.ok, false)
  assert.equal(observeCalls, 1)
  assert.equal(disposedCount, 1)
  assert.equal(createdSeq, 1)
  assert.equal(rt.chatOf('m1'), 's-fresh-1')

  // Also verify Symbol.dispose cleanup path on observeSession.
  observeMode = 'healthy-symbol-dispose'
  const healthySymRes = await rt.channelCall('recover-session', { botId: 'm1' })
  assert.equal(healthySymRes.ok, false)
  assert.equal(observeCalls, 2)
  assert.equal(symbolDisposedCount, 1)
  assert.equal(createdSeq, 1)
  assert.equal(rt.chatOf('m1'), 's-fresh-1')

  // Uncached observeSession corruption (structural scan ok) must recover end-to-end.
  const fresh1LogPath = join(home, 's-fresh-1.v4.jsonl.zstd')
  const fresh1Header = { ...validHeader, id: 's-fresh-1' }
  writeV4ZstdLog(fresh1LogPath, fresh1Header, [
    { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 1, type: 'user/message', time: 2, surfaceOp: 'append', data: { turn: 1, source: { kind: 'user' }, message: createUserMessage('hi') } },
    { seq: 2, type: 'turn/end', time: 3, data: { turn: 1, reason: 'completed' } },
  ])
  const fresh2LogPath = join(home, 's-fresh-2.v4.jsonl.zstd')
  const fresh2Header = { ...validHeader, id: 's-fresh-2' }
  writeV4ZstdLog(fresh2LogPath, fresh2Header, [
    { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 1, type: 'user/message', time: 2, surfaceOp: 'append', data: { turn: 1, source: { kind: 'user' }, message: createUserMessage('hi') } },
    { seq: 2, type: 'turn/end', time: 3, data: { turn: 1, reason: 'completed' } },
  ])
  ctx.sessionPersistence.stat = async (id) => {
    if (id === 's-fresh-1') return { header: fresh1Header, location: { kind: 'jsonl', path: fresh1LogPath } }
    if (id === 's-fresh-2') return { header: fresh2Header, location: { kind: 'jsonl', path: fresh2LogPath } }
    return undefined
  }
  observeMode = 'corrupt'
  assert.equal(rt.corruptSessionOf('s-fresh-1'), undefined)
  const corruptObserveRes = await rt.channelCall('recover-session', { botId: 'm1' })
  assert.equal(corruptObserveRes.ok, true, corruptObserveRes.error?.message)
  assert.equal(observeCalls, 3)
  assert.equal(createdSeq, 2)
  assert.equal(rt.chatOf('m1'), 's-fresh-2')

  // Without any parse-capable verifier (no events, no persistence.open, no observeSession; only stat returning ok):
  // 1) foreign sessionId (top-level, details.sessionId, cause.details.sessionId), quoted foreign session,
  //    or foreign canonical raw log path fail closed and never quarantine or retire s-fresh-2;
  // 2) target session explicit corruption code (uncached, no prior noteCorruptSession) recovers end-to-end.
  ctx.sessionQuery = undefined
  const foreignCases = [
    ['top-level sessionId', Object.assign(new Error('other session corrupt'), { code: 'SESSION_DATA_CORRUPT', sessionId: 's-other' })],
    ['details.sessionId', Object.assign(new Error('other session corrupt'), { code: 'SESSION_DATA_CORRUPT', details: { sessionId: 's-other' } })],
    ['cause.details.sessionId', Object.assign(new Error('other session corrupt'), { code: 'SESSION_DATA_CORRUPT', cause: { details: { sessionId: 's-other' } } })],
    ['quoted foreign session', Object.assign(new Error('session "s-other" is corrupt'), { code: 'SESSION_DATA_CORRUPT' })],
    ['foreign canonical raw log', Object.assign(new Error('stored log is corrupt (raw log: /data/sessions/s-other/session.v4.jsonl.zstd)'), { code: 'SESSION_DATA_CORRUPT' })],
  ]
  for (const [label, foreignErr] of foreignCases) {
    ctx.sessionController.resolveAgent = async (id) => {
      if (id === 's-fresh-2') return { error: foreignErr }
      return origResolve(id)
    }
    assert.equal(rt.corruptSessionOf('s-fresh-2'), undefined, `precondition clean before ${label}`)
    const foreignRes = await rt.channelCall('recover-session', { botId: 'm1' })
    assert.equal(foreignRes.ok, false, `verifier-less fallback must reject ${label}`)
    assert.equal(createdSeq, 2, `must not create fresh session on ${label}`)
    assert.equal(rt.chatOf('m1'), 's-fresh-2', `must not retire target on ${label}`)
    assert.equal(rt.corruptSessionOf('s-fresh-2'), undefined, `must not quarantine target on ${label}`)
  }

  ctx.sessionController.resolveAgent = async (id) => {
    if (id === 's-fresh-2') {
      return { error: Object.assign(new Error('strict catalog validation failed'), { code: 'SESSION_DATA_CORRUPT' }) }
    }
    return origResolve(id)
  }
  assert.equal(rt.corruptSessionOf('s-fresh-2'), undefined)
  const statOnlyRecoverRes = await rt.channelCall('recover-session', { botId: 'm1' })
  assert.equal(statOnlyRecoverRes.ok, true, statOnlyRecoverRes.error?.message)
  assert.equal(createdSeq, 3)
  assert.equal(rt.chatOf('m1'), 's-fresh-3')

  // Passive controller.events probe returning a gateway-wrapped DSH corruption error on an
  // uncached structurally-ok session must set confirmedByDsh and recover end-to-end, while
  // rejecting a gateway-wrapped error naming a foreign session.
  const fresh3LogPath = join(home, 's-fresh-3.v4.jsonl.zstd')
  const fresh3Header = { ...validHeader, id: 's-fresh-3' }
  writeV4ZstdLog(fresh3LogPath, fresh3Header, [
    { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 1, type: 'user/message', time: 2, surfaceOp: 'append', data: { turn: 1, source: { kind: 'user' }, message: createUserMessage('hi') } },
    { seq: 2, type: 'turn/end', time: 3, data: { turn: 1, reason: 'completed' } },
  ])
  ctx.sessionPersistence.stat = async (id) => (id === 's-fresh-3' ? { header: fresh3Header, location: { kind: 'jsonl', path: fresh3LogPath } } : undefined)
  let gwEventsMode = 'foreign'
  ctx.sessionController.events = async () => {
    if (gwEventsMode === 'foreign') {
      throw Object.assign(new Error('stored log is corrupt (raw log: /data/sessions/s-other/session.v4.jsonl.zstd)'), { code: 'gateway/internal' })
    }
    throw Object.assign(new Error('stored session "s-fresh-3" is corrupt: unrecognized turn/end reason'), { code: 'gateway/internal' })
  }
  ctx.sessionController.resolveAgent = async (id) => {
    if (id === 's-fresh-3') {
      return { error: Object.assign(new Error('stored session "s-fresh-3" is corrupt: unrecognized turn/end reason'), { code: 'gateway/internal' }) }
    }
    return origResolve(id)
  }
  const gwForeignRes = await rt.channelCall('recover-session', { botId: 'm1' })
  assert.equal(gwForeignRes.ok, false, 'gateway-wrapped probe naming foreign session must fail closed')
  assert.equal(createdSeq, 3)
  assert.equal(rt.chatOf('m1'), 's-fresh-3')

  gwEventsMode = 'target'
  rt.clearCorruptSession('s-fresh-3')
  const gwTargetRes = await rt.channelCall('recover-session', { botId: 'm1' })
  assert.equal(gwTargetRes.ok, true, gwTargetRes.error?.message)
  assert.equal(createdSeq, 4)
  assert.equal(rt.chatOf('m1'), 's-fresh-4')
})

test('SessionRecoveryCard ignores stale clipboard copy resolution after switching sessions', async (t) => {
  // DeepViewCode resets "Copied" with a 1 s timer that outlives unmount. A real one would fire
  // after this test puts window back, and React reads window.event then.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  const prevHTMLElement = globalThis.HTMLElement
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement

  const container = dom.window.document.getElementById('root')
  const root = createRoot(container)
  t.after(async () => {
    await act(async () => { root.unmount() })
    globalThis.window = prevWindow
    globalThis.document = prevDocument
    globalThis.HTMLElement = prevHTMLElement
    dom.window.close()
  })

  let resolveCopyA
  const copyText = () => new Promise((resolve) => { resolveCopyA = resolve })
  const recordA = {
    sessionId: 's-copy-a',
    status: 'repairable',
    repairable: true,
    violationCount: 1,
    violationSummary: '1x tool-result-outside-turn',
    shell: 'posix',
    hasPath: true,
    logPath: '/var/tmp/s-copy-a.v4.jsonl.zstd',
    checkCommand: 'ds-bot repair-session --check /var/tmp/s-copy-a.v4.jsonl.zstd',
    repairCommand: 'ds-bot repair-session --in-place /var/tmp/s-copy-a.v4.jsonl.zstd',
    recoveryCommand: 'ds-bot repair-session /var/tmp/s-copy-a.v4.jsonl.zstd /var/tmp/s-copy-a.repaired',
    docsUrl: OFFLINE_REPAIR_DOCS_URL,
  }
  const recordB = {
    ...recordA,
    sessionId: 's-copy-b',
    logPath: '/var/tmp/s-copy-b.v4.jsonl.zstd',
  }

  await act(async () => {
    root.render(React.createElement(SessionRecoveryCard, { record: recordA, copyText }))
  })
  await act(async () => {
    container.querySelector('.bt-q-foot button').click()
  })
  const copyBtnA = container.querySelector('.bt-sr-drawer-btns button:last-child')
  await act(async () => { copyBtnA.click() })

  // Switch to session B BEFORE session A's clipboard promise resolves.
  await act(async () => {
    root.render(React.createElement(SessionRecoveryCard, { record: recordB, copyText }))
  })
  await act(async () => {
    container.querySelector('.bt-q-foot button').click()
  })
  await act(async () => {
    resolveCopyA(true)
    await Promise.resolve()
  })
  const copyBtnB = container.querySelector('.bt-sr-drawer-btns button:last-child')
  assert.equal(copyBtnB?.textContent?.trim(), 'Copy repair command', 'stale clipboard resolution from session A must not mark session B as Copied')

  // Same-session upgrade (fallback check command -> repairable repair command) while clipboard promise is pending:
  let resolveFallbackCopy
  const copyFallback = () => new Promise((resolve) => { resolveFallbackCopy = resolve })
  const fallbackSame = {
    ...recordB,
    status: 'unknown',
    repairable: false,
    hasPath: false,
    logPath: undefined,
    checkCommand: 'ds-bot repair-session --check <session.v4.jsonl.zstd>',
    repairCommand: 'ds-bot repair-session --in-place <session.v4.jsonl.zstd>',
  }
  await act(async () => {
    root.render(React.createElement(SessionRecoveryCard, { record: fallbackSame, loading: true, copyText: copyFallback }))
  })
  const fallbackPrimaryBtn = container.querySelector('.bt-sr-drawer-btns button:last-child')
  assert.equal(fallbackPrimaryBtn?.textContent?.trim(), 'Copy check command')
  await act(async () => { fallbackPrimaryBtn.click() })

  // Host returns the real repairable record for the SAME sessionId before clipboard resolves.
  await act(async () => {
    root.render(React.createElement(SessionRecoveryCard, { record: recordB, loading: false, copyText: copyFallback }))
  })
  await act(async () => {
    resolveFallbackCopy(true)
    await Promise.resolve()
  })
  const upgradedPrimaryBtn = container.querySelector('.bt-sr-drawer-btns button:last-child')
  assert.equal(upgradedPrimaryBtn?.textContent?.trim(), 'Copy repair command', 'stale fallback check copy must not mark upgraded repair button as Copied')

  // Subsequent failed copy within the 1500ms window must clear Copied cleanly (never stuck forever).
  let copyOutcome = true
  const flakyCopy = async () => copyOutcome
  await act(async () => {
    root.render(React.createElement(SessionRecoveryCard, { record: recordB, loading: false, copyText: flakyCopy }))
  })
  const flakyPrimaryBtn = container.querySelector('.bt-sr-drawer-btns button:last-child')
  await act(async () => { flakyPrimaryBtn.click() })
  assert.equal(flakyPrimaryBtn.textContent?.trim(), 'Copied')

  copyOutcome = false
  await act(async () => { flakyPrimaryBtn.click() })
  assert.equal(flakyPrimaryBtn.textContent?.trim(), 'Copy repair command', 'failed second copy must clear stale Copied state')

  // Embedded DeepViewCode inline copy button must reset Copied when primaryCommand upgrades on the same session.
  let resolveInlineCopy
  const inlineCopyText = () => new Promise((resolve) => { resolveInlineCopy = resolve })
  await act(async () => {
    root.render(React.createElement(SessionRecoveryCard, { record: fallbackSame, loading: true, copyText: inlineCopyText }))
  })
  const inlineBtnBefore = container.querySelector('.dsb-tool-copy')
  assert.ok(inlineBtnBefore, 'expected embedded DeepViewCode copy button')
  await act(async () => { inlineBtnBefore.click() })
  await act(async () => {
    root.render(React.createElement(SessionRecoveryCard, { record: recordB, loading: false, copyText: inlineCopyText }))
  })
  await act(async () => {
    resolveInlineCopy(true)
    await Promise.resolve()
  })
  const inlineBtnAfter = container.querySelector('.dsb-tool-copy')
  assert.equal(inlineBtnAfter?.getAttribute('aria-label'), 'Copy', 'embedded DeepViewCode copy button must not show Copied after command upgrade')

  // P2-2: Upgrading primaryCommand/checkCommand while a copy of unchanged logPath is in flight
  // must preserve the 'Copied' confirmation for logPath without cancelling it.
  let resolvePathCopy
  const pathCopyText = () => new Promise((resolve) => { resolvePathCopy = resolve })
  const partialRecordWithPath = {
    ...recordB,
    status: 'unknown',
    repairable: false,
    checkCommand: 'ds-bot repair-session --check /var/tmp/s-copy-b.v4.jsonl.zstd',
    repairCommand: 'ds-bot repair-session --check /var/tmp/s-copy-b.v4.jsonl.zstd',
  }
  await act(async () => {
    root.render(React.createElement(SessionRecoveryCard, { record: partialRecordWithPath, loading: true, copyText: pathCopyText }))
  })
  const copyPathBtnBefore = container.querySelector('.bt-sr-path button')
  assert.ok(copyPathBtnBefore, 'expected log path copy button')
  await act(async () => { copyPathBtnBefore.click() })
  await act(async () => {
    root.render(React.createElement(SessionRecoveryCard, { record: recordB, loading: false, copyText: pathCopyText }))
  })
  await act(async () => {
    resolvePathCopy(true)
    await Promise.resolve()
  })
  const copyPathBtnAfter = container.querySelector('.bt-sr-path button')
  assert.equal(copyPathBtnAfter?.getAttribute('aria-label'), 'Copied', 'unchanged logPath copy must keep Copied confirmation when command props upgrade')
})

test('P1-1: SESSION_QUERY_PERSISTENCE_FAILED inspects cause chains for real corruption while excluding abort, timeout, OS errno, SQLite, misconfig, and cross-session migration failures', async (t) => {
  const makeQueryError = (message, code, cause) => Object.assign(
    new Error(message, cause === undefined ? undefined : { cause }),
    { name: 'SessionQueryError', code },
  )

  // 1) Genuine DSH persistence corruption wrapped in SESSION_QUERY_PERSISTENCE_FAILED -> true.
  const realPersistenceCorrupt = [
    [
      'header id mismatch (live DSH 0.2.2-rc.5 contract)',
      makeQueryError(
        'failed to observe session "s-bad": corrupt session log "/tmp/proj/s-bad/session.v4.jsonl.zstd": requested id "s-bad" does not match header id "s-other"',
        'SESSION_QUERY_PERSISTENCE_FAILED',
        new Error('corrupt session log "/tmp/proj/s-bad/session.v4.jsonl.zstd": requested id "s-bad" does not match header id "s-other"'),
      ),
    ],
    [
      'invalid JSON header with SyntaxError inner cause',
      makeQueryError(
        'failed to observe session "s-bad": corrupt session log: header line is not valid JSON',
        'SESSION_QUERY_PERSISTENCE_FAILED',
        new Error('corrupt session log: header line is not valid JSON', { cause: new SyntaxError('Unexpected token') }),
      ),
    ],
    [
      'generation filename/header version mismatch',
      makeQueryError(
        'failed to observe session "s-bad": session generation filename identifies v4, but its header identifies v99',
        'SESSION_QUERY_PERSISTENCE_FAILED',
        new Error('session generation filename identifies v4, but its header identifies v99'),
      ),
    ],
    [
      'retired policy baseline fields',
      makeQueryError(
        'failed to observe session "s-bad": session header uses retired policy baseline fields',
        'SESSION_QUERY_PERSISTENCE_FAILED',
        new Error('session header uses retired policy baseline fields'),
      ),
    ],
    [
      'duplicate JSONL session id',
      makeQueryError(
        'failed to observe session "s-dup": duplicate JSONL session id "s-dup" appears in multiple project directories',
        'SESSION_QUERY_PERSISTENCE_FAILED',
        new Error('duplicate JSONL session id "s-dup" appears in multiple project directories'),
      ),
    ],
    [
      'Zstd decode error with numeric errno inside SessionPersistenceCorruptionError',
      makeQueryError(
        'failed to observe session "s-bad": corrupt frame',
        'SESSION_QUERY_PERSISTENCE_FAILED',
        Object.assign(
          new Error('corrupt Zstandard session log', {
            cause: Object.assign(new Error('Unknown frame descriptor'), { code: 'ZSTD_error_prefix_unknown', errno: 10 }),
          }),
          { name: 'SessionPersistenceCorruptionError' },
        ),
      ),
    ],
    [
      'zlib decode error with numeric errno inside SessionFormatError',
      makeQueryError(
        'failed to read stored session "s-bad": bad frame',
        'SESSION_QUERY_PERSISTENCE_FAILED',
        Object.assign(
          new Error('bad frame', {
            cause: Object.assign(new Error('unexpected end of file'), { code: 'Z_BUF_ERROR', errno: -5 }),
          }),
          { name: 'SessionFormatError' },
        ),
      ),
    ],
    [
      'nested wrapper (session-pool) around serialized SESSION_QUERY_PERSISTENCE_FAILED',
      Object.assign(
        new Error('failed to observe session "s-bad": corrupt session log "/tmp/s-bad": requested id "s-bad" does not match header id "s-other"', {
          cause: {
            code: 'SESSION_QUERY_PERSISTENCE_FAILED',
            message: 'failed to observe session "s-bad": corrupt session log "/tmp/s-bad": requested id "s-bad" does not match header id "s-other"',
          },
        }),
        { code: 'SESSION_QUERY_PERSISTENCE_FAILED' },
      ),
    ],
    [
      'serialized RPC/client SESSION_QUERY_PERSISTENCE_FAILED without live cause',
      {
        code: 'SESSION_QUERY_PERSISTENCE_FAILED',
        message: 'failed to observe session "s-bad": corrupt session log "/tmp/s-bad/session.v4.jsonl.zstd": requested id "s-bad" does not match header id "s-other"',
      },
    ],
    [
      'serialized read stored session wrapper without live cause',
      {
        code: 'SESSION_QUERY_PERSISTENCE_FAILED',
        message: 'failed to read stored session "s-bad": session header uses retired policy baseline fields',
      },
    ],
  ]
  for (const [label, err] of realPersistenceCorrupt) {
    assert.equal(isPersistenceWrappedCorruptSessionError(err), true, `isPersistenceWrappedCorruptSessionError must accept: ${label}`)
    assert.equal(isCorruptSessionError(err), true, `isCorruptSessionError must accept: ${label}`)
    assert.equal(isRepairCorruptSessionError(err), true, `session-log-repair re-export must accept: ${label}`)
  }

  // Gateway wrapper carrying a persistence-wrapped corruption cause must also classify as corrupt.
  const gwWrappedMismatch = Object.assign(
    new Error('failed to observe session "s-bad": version mismatch', {
      cause: makeQueryError(
        'failed to observe session "s-bad": version mismatch',
        'SESSION_QUERY_PERSISTENCE_FAILED',
        new Error('session generation filename identifies v4, but its header identifies v99'),
      ),
    }),
    { code: 'gateway/internal' },
  )
  assert.equal(isCorruptSessionError(gwWrappedMismatch), true)

  // Cyclic cause graph without transient errors must terminate cleanly.
  const cyclicCause = new Error('corrupt session log "/tmp/s-cyc": header mismatch')
  cyclicCause.cause = cyclicCause
  const cyclicErr = makeQueryError('failed to observe session "s-cyc": corrupt session log', 'SESSION_QUERY_PERSISTENCE_FAILED', cyclicCause)
  assert.equal(isCorruptSessionError(cyclicErr), true)

  // 2) Anti-contract: aborts, timeouts, transient OS errno, SQLite, unknown causes, unsupported
  //    versions, whole-root misconfig, and cross-session v3->v4 migration errors MUST return false.
  const deepTimeout = (() => {
    let cur = new DOMException('timed out', 'TimeoutError')
    for (let i = 0; i < 10; i += 1) cur = new Error(`wrap-${i}`, { cause: cur })
    return cur
  })()
  const deepEio = (() => {
    let cur = Object.assign(new Error('EIO: input/output error'), { code: 'EIO', errno: -5, syscall: 'read' })
    for (let i = 0; i < 10; i += 1) cur = new Error(`wrap-${i}`, { cause: cur })
    return cur
  })()
  const excludedCases = [
    [
      'EACCES with hostile path containing "corrupt session log" (live cause)',
      makeQueryError(
        'failed to observe session "s1": EACCES: permission denied, open "/tmp/corrupt session log/s1"',
        'SESSION_QUERY_PERSISTENCE_FAILED',
        Object.assign(new Error('EACCES: permission denied, open "/tmp/corrupt session log/s1"'), { code: 'EACCES', errno: -13, syscall: 'open' }),
      ),
    ],
    [
      'EACCES with hostile path containing "corrupt session log" (serialized without cause)',
      {
        code: 'SESSION_QUERY_PERSISTENCE_FAILED',
        message: 'failed to observe session "s1": EACCES: permission denied, open "/tmp/corrupt session log/s1"',
      },
    ],
    ['EBUSY cause', makeQueryError('failed to observe session "s1": EBUSY', 'SESSION_QUERY_PERSISTENCE_FAILED', Object.assign(new Error('resource busy'), { code: 'EBUSY', errno: -16, syscall: 'open' }))],
    ['EAGAIN cause', makeQueryError('failed to observe session "s1": EAGAIN', 'SESSION_QUERY_PERSISTENCE_FAILED', Object.assign(new Error('try again'), { code: 'EAGAIN', errno: -11, syscall: 'read' }))],
    ['ENOSPC cause', makeQueryError('failed to observe session "s1": ENOSPC', 'SESSION_QUERY_PERSISTENCE_FAILED', Object.assign(new Error('no space left'), { code: 'ENOSPC', errno: -28, syscall: 'write' }))],
    ['EMFILE cause', makeQueryError('failed to observe session "s1": EMFILE', 'SESSION_QUERY_PERSISTENCE_FAILED', Object.assign(new Error('too many open files'), { code: 'EMFILE', errno: -24, syscall: 'open' }))],
    ['ENOENT cause', makeQueryError('failed to observe session "s1": ENOENT', 'SESSION_QUERY_PERSISTENCE_FAILED', Object.assign(new Error('no such file'), { code: 'ENOENT', errno: -2, syscall: 'open' }))],
    ['EACCES code without errno/syscall on corrupt-looking cause', makeQueryError('failed to observe session "s1": corrupt session log', 'SESSION_QUERY_PERSISTENCE_FAILED', Object.assign(new Error('corrupt session log "/tmp/s1"'), { code: 'EACCES' }))],
    ['AbortError cause', makeQueryError('failed to observe session "s1": corrupt session log', 'SESSION_QUERY_PERSISTENCE_FAILED', new DOMException('aborted', 'AbortError'))],
    ['TimeoutError cause', makeQueryError('failed to observe session "s1": corrupt session log', 'SESSION_QUERY_PERSISTENCE_FAILED', new DOMException('timed out', 'TimeoutError'))],
    ['SESSION_QUERY_ABORTED cause', makeQueryError('failed to observe session "s1"', 'SESSION_QUERY_PERSISTENCE_FAILED', makeQueryError('aborted', 'SESSION_QUERY_ABORTED'))],
    ['gateway/cancelled cause', makeQueryError('failed to observe session "s1"', 'SESSION_QUERY_PERSISTENCE_FAILED', Object.assign(new Error('cancelled'), { code: 'gateway/cancelled' }))],
    ['ETIMEDOUT cause', makeQueryError('failed to observe session "s1"', 'SESSION_QUERY_PERSISTENCE_FAILED', Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }))],
    ['10-level deep TimeoutError under corrupt cause', makeQueryError('failed to observe session "s1"', 'SESSION_QUERY_PERSISTENCE_FAILED', new Error('corrupt session log: truncated', { cause: deepTimeout }))],
    ['10-level deep EIO under corrupt cause', makeQueryError('failed to observe session "s1"', 'SESSION_QUERY_PERSISTENCE_FAILED', new Error('corrupt session log: truncated', { cause: deepEio }))],
    ['SQLITE_BUSY cause', makeQueryError('failed to observe session "s1"', 'SESSION_QUERY_PERSISTENCE_FAILED', Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }))],
    ['SQLITE_LOCKED cause', makeQueryError('failed to observe session "s1"', 'SESSION_QUERY_PERSISTENCE_FAILED', Object.assign(new Error('database table is locked'), { code: 'SQLITE_LOCKED' }))],
    ['SQLITE_IOERR cause', makeQueryError('failed to observe session "s1"', 'SESSION_QUERY_PERSISTENCE_FAILED', Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' }))],
    ['Node ERR_SQLITE_ERROR / errcode 8 cause', makeQueryError('failed to observe session "s1"', 'SESSION_QUERY_PERSISTENCE_FAILED', Object.assign(new Error('readonly database'), { code: 'ERR_SQLITE_ERROR', errcode: 8 }))],
    ['SESSION_QUERY_CORRUPT_SESSION wrapping EIO', makeQueryError('stored session "s1" is corrupt', 'SESSION_QUERY_CORRUPT_SESSION', Object.assign(new Error('EIO'), { code: 'EIO', errno: -5, syscall: 'read' }))],
    ['SESSION_QUERY_CORRUPT_SESSION wrapping SQLITE_BUSY', makeQueryError('stored session "s1" is corrupt', 'SESSION_QUERY_CORRUPT_SESSION', Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }))],
    ['generic unknown cause', makeQueryError('failed to observe session "s1": temporary storage stall', 'SESSION_QUERY_PERSISTENCE_FAILED', new Error('temporary storage stall'))],
    ['outer corrupt text with unrelated live cause', makeQueryError('failed to observe session "s1": corrupt session log', 'SESSION_QUERY_PERSISTENCE_FAILED', new Error('temporary storage stall'))],
    ['bare SESSION_QUERY_PERSISTENCE_FAILED without message/cause', { code: 'SESSION_QUERY_PERSISTENCE_FAILED' }],
    ['SessionFormatUnsupportedError (future v99 -> upgrade harness)', makeQueryError('failed to observe session "s1"', 'SESSION_QUERY_PERSISTENCE_FAILED', Object.assign(new Error('session "s1" uses log format v99'), { name: 'SessionFormatUnsupportedError' }))],
    ['whole-root flat-file layout error', makeQueryError('failed', 'SESSION_QUERY_PERSISTENCE_FAILED', new Error('session artifact "/tmp/proj/s1.jsonl.zstd" uses the unsupported flat-file layout'))],
    ['whole-root compression encoding mismatch', makeQueryError('failed', 'SESSION_QUERY_PERSISTENCE_FAILED', new Error('session artifact "/tmp/proj/s1/s1.v4.jsonl" uses .jsonl, but this backend is configured for compression "zstd"'))],
    [
      'cross-session v3->v4 migration failure from sibling corrupt header',
      makeQueryError(
        'stored session "s-v3" is corrupt: Error: corrupt session log "/tmp/proj/s-bad-v4/session.v4.jsonl.zstd": header id mismatch',
        'SESSION_QUERY_CORRUPT_SESSION',
        Object.assign(
          new Error('session "s-v3": stored log is corrupt: Error: corrupt session log "/tmp/proj/s-bad-v4/session.v4.jsonl.zstd": header id mismatch (raw log: /tmp/proj/s-v3/session.v3.jsonl.zstd)', {
            cause: new Error('corrupt session log "/tmp/proj/s-bad-v4/session.v4.jsonl.zstd": header id mismatch'),
          }),
          { name: 'SessionPersistenceCorruptionError' },
        ),
      ),
    ],
  ]
  for (const [label, err] of excludedCases) {
    assert.equal(isPersistenceWrappedCorruptSessionError(err), false, `isPersistenceWrappedCorruptSessionError must reject: ${label}`)
    assert.equal(isCorruptSessionError(err), false, `isCorruptSessionError must reject: ${label}`)
    assert.equal(hasExplicitCorruptSessionCode(err), false, `hasExplicitCorruptSessionCode must reject: ${label}`)
    assert.equal(isExplicitCorruptSessionError(err), false, `isExplicitCorruptSessionError must reject: ${label}`)
  }

  // Foreign duplicate session id & P2-1 ancestor directory guard.
  const foreignDup = makeQueryError(
    'failed to observe session "s-target": duplicate JSONL session id "s-other" appears in multiple project directories',
    'SESSION_QUERY_PERSISTENCE_FAILED',
    new Error('duplicate JSONL session id "s-other" appears in multiple project directories'),
  )
  const ownDup = makeQueryError(
    'failed to observe session "s-other": duplicate JSONL session id "s-other" appears in multiple project directories',
    'SESSION_QUERY_PERSISTENCE_FAILED',
    new Error('duplicate JSONL session id "s-other" appears in multiple project directories'),
  )
  assert.equal(isForeignSessionError(foreignDup, 's-target'), true)
  assert.equal(isForeignSessionError(ownDup, 's-other'), false)
  assert.equal(isForeignSessionError(ownDup, 's-target'), true)
  assert.equal(isForeignRawLogPath('bot', '/tmp/bot/.dsh/sessions/other-session.v4.jsonl.zstd'), true)
  assert.equal(isForeignRawLogPath('bot', '/tmp/bot/.dsh/sessions/bot/session.v4.jsonl.zstd'), false)

  // 3) End-to-end host verification: real DSH SESSION_QUERY_PERSISTENCE_FAILED header-id mismatch
  //    quarantines, redacts remote send errors, and recovers via passive observeSession / events;
  //    hostile-path EACCES does NOT quarantine or replace.
  const home = mkdtempSync(join(tmpdir(), 'dsb-4203-persistence-failed-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const mismatchPath = join(home, 's-mismatch.v4.jsonl.zstd')
  writeV4ZstdLog(mismatchPath, { version: 4, id: 's-wrong-header', createdAt: 1000, cwd: home, isSeeded: false, delegationDepth: 0 }, [
    { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 1, type: 'user/message', time: 2, surfaceOp: 'append', data: { turn: 1, source: { kind: 'user' }, message: createUserMessage('hi') } },
    { seq: 2, type: 'turn/end', time: 3, data: { turn: 1, reason: 'completed' } },
  ])
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    workspaceId: 'ws-1',
    mainBotIds: ['m1'],
    revision: 1,
    bots: { m1: { id: 'm1', sessionId: 's-mismatch', name: 'Chief', createdAt: 1 } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  let createdSeq = 0
  let mode = 'eacces-hostile-path'
  const mismatchErr = makeQueryError(
    `failed to observe session "s-mismatch": corrupt session log "${mismatchPath}": requested id "s-mismatch" does not match header id "s-wrong-header"`,
    'SESSION_QUERY_PERSISTENCE_FAILED',
    new Error(`corrupt session log "${mismatchPath}": requested id "s-mismatch" does not match header id "s-wrong-header"`),
  )
  const eaccesHostileErr = makeQueryError(
    'failed to observe session "s-mismatch": EACCES: permission denied, open "/tmp/corrupt session log/s-mismatch"',
    'SESSION_QUERY_PERSISTENCE_FAILED',
    Object.assign(new Error('EACCES: permission denied, open "/tmp/corrupt session log/s-mismatch"'), { code: 'EACCES', errno: -13, syscall: 'open' }),
  )
  const workspaces = new Map([['ws-1', { id: 'ws-1', path: home }]])
  ctx = fakeContext()
  ctx.workspaceRegistry = {
    get: id => workspaces.get(id),
    resolveByPath: async path => [...workspaces.values()].find(ws => ws.path === path),
    create: async (path) => {
      const ws = { id: `ws-${workspaces.size + 1}`, path }
      workspaces.set(ws.id, ws)
      return ws
    },
    archiveSession: async () => {},
  }
  ctx.sessionPersistence = {
    stat: async id => (id === 's-mismatch' ? { location: { kind: 'jsonl', path: mismatchPath } } : undefined),
  }
  ctx.sessionQuery = {
    observeSession: async (id) => {
      assert.equal(id, 's-mismatch')
      throw mode === 'mismatch' ? mismatchErr : eaccesHostileErr
    },
  }
  ctx.sessionController = {
    create: async () => ({ sessionId: `s-fresh-${++createdSeq}` }),
    resolveAgent: async (id) => {
      if (id === 's-mismatch') return { error: mode === 'mismatch' ? mismatchErr : eaccesHostileErr }
      return {
        agent: {
          session: { id },
          inbox: { nextStep: [], nextTurn: [] },
          followup: () => {},
          inject: () => {},
        },
      }
    },
    prompt: async ({ sessionId }) => {
      if (sessionId === 's-mismatch') throw mismatchErr
    },
    selectModel: async () => {},
  }
  ctx.sessionTitle = { rename: async () => {} }

  const rt = apply(ctx, { home })
  await rt.load()

  // Hostile-path EACCES wrapped in SESSION_QUERY_PERSISTENCE_FAILED must NOT quarantine or recover.
  const eaccesRecover = await rt.channelCall('recover-session', { botId: 'm1' })
  assert.equal(eaccesRecover.ok, false)
  assert.equal(createdSeq, 0)
  assert.equal(rt.chatOf('m1'), 's-mismatch')
  assert.equal(rt.corruptSessionOf('s-mismatch'), undefined)

  // Real header-id-mismatch SESSION_QUERY_PERSISTENCE_FAILED must redact remote send, quarantine on probe, and recover!
  mode = 'mismatch'
  const remoteSend = await rt.channelCall('send', { sessionId: 's-mismatch', text: 'hello' }, undefined, { remote: true })
  assert.equal(remoteSend.ok, false)
  assert.equal(remoteSend.error.code, 'bot/session-corrupt')
  assert.equal(remoteSend.error.message, REMOTE_CORRUPT_SESSION_MESSAGE)
  assert.equal(remoteSend.error.message.includes(home), false)

  const probed = await rt.inspectCorruptSession('s-mismatch', { bypassCache: true })
  assert.equal(probed?.confirmedByDsh, true)
  assert.equal(probed?.status, 'unverified')
  assert.equal(rt.corruptSessionOf('s-mismatch')?.status, 'unverified')

  const recovered = await rt.channelCall('recover-session', { botId: 'm1' })
  assert.equal(recovered.ok, true, recovered.error?.message)
  assert.equal(createdSeq, 1)
  assert.equal(rt.chatOf('m1'), 's-fresh-1')
  assert.equal(rt.corruptSessionOf('s-mismatch'), undefined)
})

test('P1-2: recover-session runs passive read-only probes before treating archived sessions as missing during startup unarchive window', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-4203-archived-unarchive-race-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    workspaceId: 'ws-1',
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: { id: 'm1', sessionId: 's-arch-1', name: 'Chief', createdAt: 1 },
      b2: { id: 'b2', sessionId: 's-arch-2', name: 'Worker', createdAt: 2 },
      b3: { id: 'b3', sessionId: 's-arch-gone', name: 'Vanished', createdAt: 3 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  // Two readable archived foreground chats + one archived chat whose log truly vanished on disk.
  const archivedSet = new Set(['s-arch-1', 's-arch-2', 's-arch-gone'])
  let releaseFirstUnarchive
  const firstUnarchiveStarted = new Promise((resolve) => {
    ctx = fakeContext()
    const workspaces = new Map([['ws-1', { id: 'ws-1', path: home }]])
    ctx.workspaceRegistry = {
      get archivedSessionIds() { return [...archivedSet] },
      get: id => workspaces.get(id),
      resolveByPath: async path => [...workspaces.values()].find(ws => ws.path === path),
      create: async (path) => {
        const ws = { id: `ws-${workspaces.size + 1}`, path }
        workspaces.set(ws.id, ws)
        return ws
      },
      archiveSession: async (id) => { archivedSet.add(id) },
      unarchiveSession: async (id) => {
        if (id === 's-arch-1') {
          resolve()
          await new Promise(r => { releaseFirstUnarchive = r })
        }
        if (id === 's-arch-gone') throw Object.assign(new Error('not found'), { code: 'session/not-found' })
        archivedSet.delete(id)
      },
    }
  })

  let createdSeq = 0
  let eventsProbeCalls = 0
  let statProbeCalls = 0
  let observeProbeCalls = 0
  let observeDisposed = 0
  ctx.sessionController = {
    create: async () => ({ sessionId: `s-fresh-${++createdSeq}` }),
    events: async ({ address }) => {
      eventsProbeCalls += 1
      if (address.sessionId === 's-arch-gone') {
        throw Object.assign(new Error('session "s-arch-gone" not found'), { code: 'session/not-found' })
      }
      return { cursor: 1, records: [], hasMore: false }
    },
    resolveAgent: async (id) => {
      if (id === 's-arch-gone') {
        return { error: Object.assign(new Error(`session "${id}" not found`), { code: 'session/not-found' }) }
      }
      if (archivedSet.has(id)) {
        // Exact error shape thrown by session-pool.js `resumeOwnedAgent` while a foreground session is still archived.
        return { error: Object.assign(new Error(`session "${id}" is no longer resumable`), { code: 'session/not-found', archived: true }) }
      }
      return {
        agent: {
          session: { id },
          inbox: { nextStep: [], nextTurn: [] },
          followup: () => {},
          inject: () => {},
        },
      }
    },
    selectModel: async () => {},
  }
  ctx.sessionTitle = { rename: async () => {} }
  ctx.sessionPersistence = {
    stat: async (id) => {
      statProbeCalls += 1
      return id === 's-arch-gone' ? undefined : { location: { kind: 'jsonl', path: join(home, `${id}.v4.jsonl.zstd`) } }
    },
  }
  ctx.sessionQuery = {
    observeSession: async (id) => {
      observeProbeCalls += 1
      if (id === 's-arch-gone') {
        throw Object.assign(new Error(`session "${id}" not found`), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
      }
      return { [Symbol.dispose]: () => { observeDisposed += 1 } }
    },
  }

  const rt = apply(ctx, { home })
  await rt.load()
  await firstUnarchiveStarted
  assert.equal(archivedSet.has('s-arch-2'), true, 'precondition: b2 is still archived while restoreCurrent awaits m1')

  // 1) With controller.events available: passive probe sees s-arch-2 is readable -> MUST NOT replace b2.
  const whileArchivedEvents = await rt.channelCall('recover-session', { botId: 'b2' })
  assert.equal(whileArchivedEvents.ok, false)
  assert.equal(eventsProbeCalls, 1, 'recover-session must run passive events probe for archived session')
  assert.equal(createdSeq, 0)
  assert.equal(rt.chatOf('b2'), 's-arch-2')
  assert.equal(rt.chatOwners.get('s-arch-2'), 'b2')

  // 2) With only persistence.stat available: passive stat sees s-arch-2 exists -> MUST NOT replace b2.
  const origEvents = ctx.sessionController.events
  ctx.sessionController.events = undefined
  try {
    const whileArchivedStat = await rt.channelCall('recover-session', { botId: 'b2' })
    assert.equal(whileArchivedStat.ok, false)
    assert.equal(statProbeCalls, 1, 'recover-session must run passive stat probe for archived session')
    assert.equal(createdSeq, 0)
    assert.equal(rt.chatOf('b2'), 's-arch-2')

    // 3) With only sessionQuery.observeSession available: passive observe succeeds & disposes -> MUST NOT replace b2.
    const origPersistence = ctx.sessionPersistence
    ctx.sessionPersistence = undefined
    try {
      const whileArchivedObserve = await rt.channelCall('recover-session', { botId: 'b2' })
      assert.equal(whileArchivedObserve.ok, false)
      assert.equal(observeProbeCalls, 1, 'recover-session must run passive observeSession probe for archived session')
      assert.equal(observeDisposed, 1, 'observeSession probe lease must be disposed')
      assert.equal(createdSeq, 0)
      assert.equal(rt.chatOf('b2'), 's-arch-2')

      // 4) With no existence verifiers at all: archived refusal must STILL not treat archived chat as missing.
      const origQuery = ctx.sessionQuery
      ctx.sessionQuery = undefined
      try {
        const whileArchivedNoVerifier = await rt.channelCall('recover-session', { botId: 'b2' })
        assert.equal(whileArchivedNoVerifier.ok, false)
        assert.equal(createdSeq, 0)
        assert.equal(rt.chatOf('b2'), 's-arch-2')
      } finally {
        ctx.sessionQuery = origQuery
      }
    } finally {
      ctx.sessionPersistence = origPersistence
    }
  } finally {
    ctx.sessionController.events = origEvents
  }

  // 5) Conversely, an archived session whose log genuinely vanished on disk MUST still recover once probed.
  const goneRes = await rt.channelCall('recover-session', { botId: 'b3' })
  assert.equal(goneRes.ok, true, goneRes.error?.message)
  assert.equal(createdSeq, 1)
  assert.equal(rt.chatOf('b3'), 's-fresh-1')

  // 6) Once startup unarchiving completes, b2's original readable session resolves cleanly without replacement.
  releaseFirstUnarchive()
  await rt.waitForRestore()
  assert.equal(archivedSet.has('s-arch-2'), false)
  const afterUnarchive = await rt.channelCall('recover-session', { botId: 'b2' })
  assert.equal(afterUnarchive.ok, true, afterUnarchive.error?.message)
  assert.equal(afterUnarchive.value.recovered, false)
  assert.equal(afterUnarchive.value.sessionId, 's-arch-2')
  assert.equal(rt.chatOf('b2'), 's-arch-2')
  assert.equal(createdSeq, 1)
})

test('PR #4203 P1-1 & P1-2: serialized duplicate-id and corrupt [Zstandard] session log paths enforce foreign-session guards across probes and recovery', async (t) => {
  const makeQueryError = (message, cause) => Object.assign(
    new Error(message, cause === undefined ? undefined : { cause }),
    { name: 'SessionQueryError', code: 'SESSION_QUERY_PERSISTENCE_FAILED' },
  )

  // 1) P1-1: Serialized SESSION_QUERY_PERSISTENCE_FAILED wrapping `duplicate JSONL session id "<other>"`
  //    (with observe, read stored, listing, case-variation, and nested session-pool wrappers).
  const serializedForeignDups = [
    [
      'serialized observe wrapper',
      {
        code: 'SESSION_QUERY_PERSISTENCE_FAILED',
        message: 'failed to observe session "bot-a": duplicate JSONL session id "other-id" appears in multiple project directories',
      },
    ],
    [
      'serialized read stored wrapper',
      {
        code: 'SESSION_QUERY_PERSISTENCE_FAILED',
        message: 'failed to read stored session "bot-a": duplicate JSONL session id "other-id" appears in multiple project directories',
      },
    ],
    [
      'serialized listing wrapper',
      {
        code: 'SESSION_QUERY_PERSISTENCE_FAILED',
        message: 'session persistence listing failed: duplicate JSONL session id "other-id" appears in multiple project directories',
      },
    ],
    [
      'serialized case-insensitive wrapper',
      {
        code: 'SESSION_QUERY_PERSISTENCE_FAILED',
        message: 'Failed to observe session "bot-a": Duplicate JSONL session id "other-id" appears in multiple project directories',
      },
    ],
    [
      'nested session-pool wrapper around serialized duplicate-id error',
      Object.assign(
        new Error('failed to observe session "bot-a": duplicate JSONL session id "other-id" appears in multiple project directories', {
          cause: {
            code: 'SESSION_QUERY_PERSISTENCE_FAILED',
            message: 'failed to observe session "bot-a": duplicate JSONL session id "other-id" appears in multiple project directories',
          },
        }),
        { code: 'SESSION_QUERY_PERSISTENCE_FAILED' },
      ),
    ],
  ]
  for (const [label, err] of serializedForeignDups) {
    assert.equal(isPersistenceWrappedCorruptSessionError(err), true, `precondition: must match persistence corrupt (${label})`)
    assert.equal(duplicateSessionIdFromError(err), 'other-id', `duplicateSessionIdFromError must extract other-id (${label})`)
    assert.equal(isForeignSessionError(err, 'bot-a'), true, `isForeignSessionError must reject foreign duplicate id (${label})`)
  }
  assert.equal(
    duplicateSessionIdFromError('session persistence listing failed: duplicate JSONL session id "other-id" appears in multiple project directories'),
    'other-id',
  )

  const serializedOwnDupObserve = {
    code: 'SESSION_QUERY_PERSISTENCE_FAILED',
    message: 'failed to observe session "bot-a": duplicate JSONL session id "bot-a" appears in multiple project directories',
  }
  const serializedOwnDupList = {
    code: 'SESSION_QUERY_PERSISTENCE_FAILED',
    message: 'session persistence listing failed: duplicate JSONL session id "bot-a" appears in multiple project directories',
  }
  for (const err of [serializedOwnDupObserve, serializedOwnDupList]) {
    assert.equal(duplicateSessionIdFromError(err), 'bot-a')
    assert.equal(isForeignSessionError(err, 'bot-a'), false)
    assert.equal(isForeignSessionError(err, 'bot-b'), true)
  }

  // 2) P1-2: Foreign `corrupt [Zstandard] session log "<path>":` (live cause & serialized,
  //    listing & observe/read wrappers, Windows & encoded segments, requested id mismatch,
  //    nested foreign causes, and unattributed corpus-wide listing failures).
  const foreignCorruptPathCases = [
    [
      'live listing corrupt session log',
      makeQueryError(
        'session persistence listing failed: corrupt session log "/data/sessions/other-session/session.v4.jsonl.zstd": header id "other-session" and cwd identify "/other"',
        new Error('corrupt session log "/data/sessions/other-session/session.v4.jsonl.zstd": header id "other-session" and cwd identify "/other"'),
      ),
      '/data/sessions/other-session/session.v4.jsonl.zstd',
    ],
    [
      'serialized listing corrupt session log',
      {
        code: 'SESSION_QUERY_PERSISTENCE_FAILED',
        message: 'session persistence listing failed: corrupt session log "/data/sessions/other-session/session.v4.jsonl.zstd": header id "other-session" and cwd identify "/other"',
      },
      '/data/sessions/other-session/session.v4.jsonl.zstd',
    ],
    [
      'live listing corrupt Zstandard session log',
      makeQueryError(
        'session persistence listing failed: corrupt Zstandard session log "/data/sessions/other-session/session.v4.jsonl.zstd": invalid frame magic at byte 0',
        new Error('corrupt Zstandard session log "/data/sessions/other-session/session.v4.jsonl.zstd": invalid frame magic at byte 0'),
      ),
      '/data/sessions/other-session/session.v4.jsonl.zstd',
    ],
    [
      'serialized listing corrupt Zstandard session log',
      {
        code: 'SESSION_QUERY_PERSISTENCE_FAILED',
        message: 'session persistence listing failed: corrupt Zstandard session log "/data/sessions/other-session/session.v4.jsonl.zstd": invalid frame magic at byte 0',
      },
      '/data/sessions/other-session/session.v4.jsonl.zstd',
    ],
    [
      'serialized observe wrapper around foreign corrupt session log (quoted target must NOT mask foreign log path)',
      {
        code: 'SESSION_QUERY_PERSISTENCE_FAILED',
        message: 'failed to observe session "bot-a": corrupt session log "/data/sessions/other-session/session.v4.jsonl.zstd": header id cannot name a storage path',
      },
      '/data/sessions/other-session/session.v4.jsonl.zstd',
    ],
    [
      'live read stored wrapper around foreign corrupt Zstandard session log',
      makeQueryError(
        'failed to read stored session "bot-a": corrupt Zstandard session log "/data/sessions/other-session.v4.jsonl.zstd": bad frame',
        new Error('corrupt Zstandard session log "/data/sessions/other-session.v4.jsonl.zstd": bad frame'),
      ),
      '/data/sessions/other-session.v4.jsonl.zstd',
    ],
    [
      'Windows foreign corrupt session log path',
      {
        code: 'SESSION_QUERY_PERSISTENCE_FAILED',
        message: 'session persistence listing failed: corrupt session log "C:\\Users\\Public\\.dsh\\sessions\\other-session\\session.v4.jsonl.zstd": header id mismatch',
      },
      'C:\\Users\\Public\\.dsh\\sessions\\other-session\\session.v4.jsonl.zstd',
    ],
    [
      'DSH encodeSegment foreign directory name with dot/escape',
      {
        code: 'SESSION_QUERY_PERSISTENCE_FAILED',
        message: 'session persistence listing failed: corrupt session log "/data/sessions/other~003Asession/session.v4.jsonl.zstd": header id mismatch',
      },
      '/data/sessions/other~003Asession/session.v4.jsonl.zstd',
    ],
  ]
  for (const [label, err, expectedPath] of foreignCorruptPathCases) {
    assert.equal(isPersistenceWrappedCorruptSessionError(err), true, `precondition: must match persistence corrupt (${label})`)
    assert.equal(corruptLogPathFromError(err), expectedPath, `corruptLogPathFromError must extract path (${label})`)
    assert.equal(isForeignSessionError(err, 'bot-a'), true, `isForeignSessionError must reject foreign log path (${label})`)
  }

  // Same-session corrupt log paths (both plain and Zstandard, observe and listing) stay target-owned.
  const ownCorruptPathCases = [
    {
      code: 'SESSION_QUERY_PERSISTENCE_FAILED',
      message: 'session persistence listing failed: corrupt session log "/data/sessions/bot-a/session.v4.jsonl.zstd": header id "wrong" and cwd identify "/other"',
    },
    {
      code: 'SESSION_QUERY_PERSISTENCE_FAILED',
      message: 'failed to observe session "bot-a": corrupt Zstandard session log "/data/sessions/bot-a/session.v4.jsonl.zstd": invalid frame magic at byte 0',
    },
    makeQueryError(
      'failed to observe session "bot-a": corrupt session log "/data/sessions/bot-a/session.v4.jsonl.zstd": requested id "bot-a" does not match header id "other-id"',
      new Error('corrupt session log "/data/sessions/bot-a/session.v4.jsonl.zstd": requested id "bot-a" does not match header id "other-id"'),
    ),
  ]
  for (const err of ownCorruptPathCases) {
    assert.equal(isPersistenceWrappedCorruptSessionError(err), true)
    assert.equal(corruptLogPathFromError(err), '/data/sessions/bot-a/session.v4.jsonl.zstd')
    assert.equal(isForeignSessionError(err, 'bot-a'), false)
    assert.equal(isForeignSessionError(err, 'other-session'), true)
  }

  // Requested id mismatch, query-wrapped foreign (raw log: ...), nested foreign causes,
  // and unattributed corpus-wide listing failures must be rejected.
  assert.equal(
    isForeignSessionError(
      {
        code: 'SESSION_QUERY_PERSISTENCE_FAILED',
        message: 'failed to observe session "bot-a": corrupt Zstandard session log: header frame failed validation (raw log: /data/sessions/other-session/session.v4.jsonl.zstd)',
      },
      'bot-a',
    ),
    true,
    'query wrapper naming bot-a must not mask a foreign (raw log: ...) path',
  )
  assert.equal(
    isForeignSessionError(
      {
        code: 'SESSION_QUERY_PERSISTENCE_FAILED',
        message: 'failed to observe session "bot-a": corrupt session log "/data/sessions/bot-a/session.v4.jsonl.zstd": requested id "other-id" does not match header id "bot-a"',
      },
      'bot-a',
    ),
    true,
    'foreign requested id must fail closed even when log path matches',
  )
  assert.equal(
    isForeignSessionError(
      Object.assign(new Error('failed to observe session "bot-a": nested foreign'), {
        sessionId: 'bot-a',
        cause: Object.assign(new Error('session "other-id": stored log is corrupt'), { sessionId: 'other-id' }),
      }),
      'bot-a',
    ),
    true,
    'nested foreign cause.sessionId/quoted session must not be shadowed by matching outer wrapper',
  )
  for (const unattributedListingErr of [
    {
      code: 'SESSION_QUERY_PERSISTENCE_FAILED',
      message: 'session persistence listing failed: session header uses retired policy baseline fields',
    },
    makeQueryError(
      'session persistence listing failed: session generation filename identifies v4, but its header identifies v3',
      new Error('session generation filename identifies v4, but its header identifies v3'),
    ),
    {
      code: 'SESSION_QUERY_PERSISTENCE_FAILED',
      message: 'session persistence listing failed: corrupt session log: header line is not valid JSON',
    },
  ]) {
    assert.equal(isForeignSessionError(unattributedListingErr, 'bot-a'), true, `unattributed listing error must fail closed: ${unattributedListingErr.message}`)
  }

  // 3) End-to-end host verification: handleProbeCorrupt, decorateCorruptSessionError, and
  //    verifyLostOrCorruptSession (with verifier AND verifier-less fallback).
  const home = mkdtempSync(join(tmpdir(), 'dsb-4203-foreign-extract-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const botDir = join(home, 'sessions', 'bot-a')
  mkdirSync(botDir, { recursive: true })
  const botLogPath = join(botDir, 'session.v4.jsonl.zstd')
  const botHeader = { version: 4, id: 'bot-a', createdAt: 1000, cwd: home, isSeeded: false, delegationDepth: 0 }
  writeV4ZstdLog(botLogPath, botHeader, [
    { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 1, type: 'user/message', time: 2, surfaceOp: 'append', data: { turn: 1, source: { kind: 'user' }, message: createUserMessage('hi') } },
    { seq: 2, type: 'turn/end', time: 3, data: { turn: 1, reason: 'completed' } },
  ])
  const customOwnPath = join(home, 'opaque-custom-log.v4.jsonl.zstd')
  writeV4ZstdLog(customOwnPath, botHeader, [
    { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 1, type: 'user/message', time: 2, surfaceOp: 'append', data: { turn: 1, source: { kind: 'user' }, message: createUserMessage('hi') } },
    { seq: 2, type: 'turn/end', time: 3, data: { turn: 1, reason: 'completed' } },
  ])

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    workspaceId: 'ws-1',
    mainBotIds: ['m1'],
    revision: 1,
    bots: { m1: { id: 'm1', sessionId: 'bot-a', name: 'Chief', createdAt: 1 } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  let createdSeq = 0
  let activeErr
  let statPath = botLogPath
  const workspaces = new Map([['ws-1', { id: 'ws-1', path: home }]])
  ctx = fakeContext()
  ctx.workspaceRegistry = {
    get: id => workspaces.get(id),
    resolveByPath: async path => [...workspaces.values()].find(ws => ws.path === path),
    create: async (path) => {
      const ws = { id: `ws-${workspaces.size + 1}`, path }
      workspaces.set(ws.id, ws)
      return ws
    },
    archiveSession: async () => {},
  }
  ctx.sessionPersistence = {
    stat: async id => (id === 'bot-a' && statPath !== undefined ? { header: botHeader, location: { kind: 'jsonl', path: statPath } } : undefined),
  }
  ctx.sessionController = {
    create: async () => ({ sessionId: `s-fresh-${++createdSeq}` }),
    events: async () => { throw activeErr },
    resolveAgent: async (id) => {
      if (id === 'bot-a') return { error: activeErr }
      return {
        agent: {
          session: { id },
          inbox: { nextStep: [], nextTurn: [] },
          followup: () => {},
          inject: () => {},
        },
      }
    },
    selectModel: async () => {},
  }
  ctx.sessionTitle = { rename: async () => {} }

  const rt = apply(ctx, { home })
  await rt.load()

  const hostForeignCases = [
    ...serializedForeignDups,
    ...foreignCorruptPathCases.map(([label, err]) => [label, err]),
    [
      'unattributed listing retired policy baseline',
      {
        code: 'SESSION_QUERY_PERSISTENCE_FAILED',
        message: 'session persistence listing failed: session header uses retired policy baseline fields',
      },
    ],
  ]

  // With passive controller.events verifier: none of the foreign errors may quarantine or replace bot-a.
  for (const [label, err] of hostForeignCases) {
    activeErr = err
    const probed = await rt.inspectCorruptSession('bot-a', { bypassCache: true })
    assert.equal(probed, undefined, `handleProbeCorrupt must return undefined for ${label}`)
    assert.equal(rt.corruptSessionOf('bot-a'), undefined, `must not quarantine bot-a for ${label}`)

    const decorated = await rt.decorateCorruptSessionError('bot-a', err)
    assert.equal(decorated, err, `decorateCorruptSessionError must pass through foreign error untouched for ${label}`)
    assert.equal(rt.corruptSessionOf('bot-a'), undefined, `decorateCorruptSessionError must not quarantine bot-a for ${label}`)

    const recovered = await rt.channelCall('recover-session', { botId: 'm1' })
    assert.equal(recovered.ok, false, `recover-session must refuse replacement for ${label}`)
    assert.equal(createdSeq, 0, `must not create a replacement session for ${label}`)
    assert.equal(rt.chatOf('m1'), 'bot-a', `must keep bot-a intact for ${label}`)
    assert.equal(rt.corruptSessionOf('bot-a'), undefined, `must leave bot-a unquarantined after recover-session for ${label}`)
  }

  // Without any parse-capable verifier (verifier-less fallback in verifyLostOrCorruptSession):
  // foreign serialized duplicate-id and corrupt log path errors must STILL refuse replacement.
  const origEvents = ctx.sessionController.events
  ctx.sessionController.events = undefined
  try {
    for (const [label, err] of [serializedForeignDups[0], serializedForeignDups[2], [foreignCorruptPathCases[0][0], foreignCorruptPathCases[0][1]], [foreignCorruptPathCases[3][0], foreignCorruptPathCases[3][1]]]) {
      activeErr = err
      const recovered = await rt.channelCall('recover-session', { botId: 'm1' })
      assert.equal(recovered.ok, false, `verifier-less recover-session must refuse replacement for ${label}`)
      assert.equal(createdSeq, 0, `verifier-less fallback must not replace bot-a for ${label}`)
      assert.equal(rt.chatOf('m1'), 'bot-a')
    }
  } finally {
    ctx.sessionController.events = origEvents
  }

  // Authoritative `resolveLogLocation` override: when stat('bot-a') proves ownership of a
  // non-matching custom path, handleProbeCorrupt MUST still confirm corruption.
  statPath = customOwnPath
  activeErr = makeQueryError(
    `failed to observe session "bot-a": corrupt session log "${customOwnPath}": header id cannot name a storage path`,
    new Error(`corrupt session log "${customOwnPath}": header id cannot name a storage path`),
  )
  const overrideProbed = await rt.inspectCorruptSession('bot-a', { bypassCache: true })
  assert.equal(overrideProbed?.confirmedByDsh, true, 'authoritative stat(sessionId) ownership must override suspicious corrupt log path')
  assert.equal(overrideProbed?.logPath, customOwnPath)
  rt.clearCorruptSession('bot-a')

  // Same-session corrupt Zstandard session log path confirms corruption and allows recovery.
  statPath = botLogPath
  activeErr = {
    code: 'SESSION_QUERY_PERSISTENCE_FAILED',
    message: `session persistence listing failed: corrupt Zstandard session log "${botLogPath}": invalid frame magic at byte 0`,
  }
  const ownPathProbed = await rt.inspectCorruptSession('bot-a', { bypassCache: true })
  assert.equal(ownPathProbed?.confirmedByDsh, true, 'same-session corrupt Zstandard session log must confirm corruption')
  assert.equal(ownPathProbed?.logPath, botLogPath)
  rt.clearCorruptSession('bot-a')

  // Same-session serialized duplicate JSONL session id confirms corruption and recovers end-to-end.
  activeErr = serializedOwnDupList
  const ownDupProbed = await rt.inspectCorruptSession('bot-a', { bypassCache: true })
  assert.equal(ownDupProbed?.confirmedByDsh, true, 'same-session serialized duplicate id must confirm corruption')
  const ownRecovered = await rt.channelCall('recover-session', { botId: 'm1' })
  assert.equal(ownRecovered.ok, true, ownRecovered.error?.message)
  assert.equal(createdSeq, 1)
  assert.equal(rt.chatOf('m1'), 's-fresh-1')
  assert.equal(rt.corruptSessionOf('bot-a'), undefined)
})

test('PR #4203 P1: direct sessionPersistence.open probe confirms unwrapped DSH corruption errors, enforces foreign-session guards, and prefers query.observeSession', async (t) => {
  // 1) Unit contract for isDirectPersistenceCorruptError: accepts unwrapped DSH
  //    persistence corruption errors and rejects coded, transient, and unrelated errors.
  const directCorruptCases = [
    ['generation filename/header mismatch', new Error('session generation filename identifies v4, but its header identifies v3')],
    ['retired policy baseline fields', new Error('session header uses retired policy baseline fields')],
    ['duplicate JSONL session id', new Error('duplicate JSONL session id "bot-a" appears in multiple project directories')],
    ['corrupt session log requested id mismatch', new Error('corrupt session log "/data/sessions/bot-a/session.v4.jsonl.zstd": requested id "bot-a" does not match header id "other-id"')],
    ['corrupt session log invalid JSON with SyntaxError cause', new Error('corrupt session log: header line is not valid JSON', { cause: new SyntaxError('Unexpected token') })],
    [
      'corrupt Zstandard session log with ZSTD decode error cause',
      new Error('corrupt Zstandard session log: frame at byte 0 failed validation', {
        cause: Object.assign(new Error('Unknown frame descriptor'), { code: 'ZSTD_error_prefix_unknown', errno: 10 }),
      }),
    ],
  ]
  for (const [label, err] of directCorruptCases) {
    assert.equal(isDirectPersistenceCorruptError(err), true, `isDirectPersistenceCorruptError must accept: ${label}`)
  }

  const directRejectedCases = [
    ['undefined', undefined],
    ['null', null],
    ['primitive string', 'session header uses retired policy baseline fields'],
    ['coded EACCES with corrupt message', Object.assign(new Error('corrupt session log "/tmp/bot-a"'), { code: 'EACCES' })],
    ['coded unrelated error with corrupt message', Object.assign(new Error('session header uses retired policy baseline fields'), { code: 'ERR_UNRELATED' })],
    ['coded SESSION_QUERY_PERSISTENCE_FAILED', Object.assign(new Error('session header uses retired policy baseline fields'), { code: 'SESSION_QUERY_PERSISTENCE_FAILED' })],
    ['unwrapped corrupt message with EIO cause', new Error('corrupt session log: truncated', { cause: Object.assign(new Error('EIO'), { code: 'EIO', errno: -5, syscall: 'read' }) })],
    ['unwrapped corrupt message with AbortError cause', new Error('corrupt session log: truncated', { cause: new DOMException('aborted', 'AbortError') })],
    ['unwrapped corrupt message with TimeoutError cause', new Error('corrupt session log: truncated', { cause: new DOMException('timed out', 'TimeoutError') })],
    ['unwrapped corrupt message with SQLITE_BUSY cause', new Error('corrupt session log: truncated', { cause: Object.assign(new Error('locked'), { code: 'SQLITE_BUSY' }) })],
    ['bare errno without code', Object.assign(new Error('corrupt session log "/tmp/bot-a"'), { errno: -13, syscall: 'open' })],
    ['unanchored hostile path without code', new Error('EACCES: permission denied, open "/tmp/corrupt session log/bot-a"')],
    ['whole-root flat-file layout', new Error('session artifact "/tmp/proj/bot-a.jsonl.zstd" uses the unsupported flat-file layout')],
    ['whole-root compression mismatch', new Error('session artifact "/tmp/proj/bot-a/session.v4.jsonl" uses .jsonl, but this backend is configured for compression "zstd"')],
    ['future unsupported format version', Object.assign(new Error('session "bot-a" uses log format v99'), { name: 'SessionFormatUnsupportedError' })],
    ['generic storage error', new Error('temporary storage stall')],
  ]
  for (const [label, err] of directRejectedCases) {
    assert.equal(isDirectPersistenceCorruptError(err), false, `isDirectPersistenceCorruptError must reject: ${label}`)
  }

  // 2) Host integration: no controller.events; test query.observeSession precedence over
  //    persistence.open AND direct persistence.open unwrapped error confirmation + recovery.
  const home = mkdtempSync(join(tmpdir(), 'dsb-4203-direct-persist-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const botDir = join(home, 'sessions', 'bot-a')
  mkdirSync(botDir, { recursive: true })
  const botLogPath = join(botDir, 'session.v4.jsonl.zstd')
  const botHeader = { version: 4, id: 'bot-a', createdAt: 1000, cwd: home, isSeeded: false, delegationDepth: 0 }
  writeV4ZstdLog(botLogPath, botHeader, [
    { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 1, type: 'user/message', time: 2, surfaceOp: 'append', data: { turn: 1, source: { kind: 'user' }, message: createUserMessage('hi') } },
    { seq: 2, type: 'turn/end', time: 3, data: { turn: 1, reason: 'completed' } },
  ])

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    workspaceId: 'ws-1',
    mainBotIds: ['m1'],
    revision: 1,
    bots: { m1: { id: 'm1', sessionId: 'bot-a', name: 'Chief', createdAt: 1 } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  let createdSeq = 0
  let observeCalls = 0
  let observeDisposed = 0
  let openCalls = 0
  let closeCalls = 0
  let observeBehavior = () => ({ dispose: () => { observeDisposed += 1 } })
  let openBehavior = async () => ({ read: async () => ({ events: [] }), close: async () => { closeCalls += 1 } })
  let resolveErr

  const workspaces = new Map([['ws-1', { id: 'ws-1', path: home }]])
  ctx = fakeContext()
  ctx.workspaceRegistry = {
    get: id => workspaces.get(id),
    resolveByPath: async path => [...workspaces.values()].find(ws => ws.path === path),
    create: async (path) => {
      const ws = { id: `ws-${workspaces.size + 1}`, path }
      workspaces.set(ws.id, ws)
      return ws
    },
    archiveSession: async () => {},
  }
  ctx.sessionPersistence = {
    stat: async id => (id === 'bot-a' ? { header: botHeader, location: { kind: 'jsonl', path: botLogPath } } : undefined),
    open: async (id) => {
      openCalls += 1
      return openBehavior(id)
    },
  }
  ctx.sessionQuery = {
    observeSession: async (id) => {
      observeCalls += 1
      return observeBehavior(id)
    },
  }
  ctx.sessionController = {
    create: async () => ({ sessionId: `s-fresh-${++createdSeq}` }),
    // Intentionally omit `events` to test query.observeSession -> persistence.open ordering.
    resolveAgent: async (id) => {
      if (id === 'bot-a') return { error: resolveErr }
      return {
        agent: {
          session: { id },
          inbox: { nextStep: [], nextTurn: [] },
          followup: () => {},
          inject: () => {},
        },
      }
    },
    selectModel: async () => {},
  }
  ctx.sessionTitle = { rename: async () => {} }

  const rt = apply(ctx, { home })
  await rt.load()

  // 2a) When BOTH query.observeSession and persistence.open are mounted, observeSession
  //     runs first (never touching raw persistence.open).
  observeBehavior = () => ({ dispose: () => { observeDisposed += 1 } })
  const healthyProbe = await rt.inspectCorruptSession('bot-a', { bypassCache: true })
  assert.equal(healthyProbe, undefined)
  assert.equal(observeCalls, 1, 'query.observeSession must be preferred ahead of persistence.open')
  assert.equal(observeDisposed, 1)
  assert.equal(openCalls, 0, 'persistence.open must not be called when query.observeSession is available')

  const wrappedRetiredErr = Object.assign(
    new Error('failed to observe session "bot-a": session header uses retired policy baseline fields', {
      cause: new Error('session header uses retired policy baseline fields'),
    }),
    { name: 'SessionQueryError', code: 'SESSION_QUERY_PERSISTENCE_FAILED' },
  )
  observeBehavior = () => { throw wrappedRetiredErr }
  const observedCorrupt = await rt.inspectCorruptSession('bot-a', { bypassCache: true })
  assert.equal(observedCorrupt?.confirmedByDsh, true)
  assert.equal(observeCalls, 2)
  assert.equal(openCalls, 0, 'corrupt query.observeSession result must not fall through to persistence.open')
  rt.clearCorruptSession('bot-a')

  // 2b) When query.observeSession is absent and only persistence.open is mounted:
  //     unwrapped plain DSH corruption errors for the target session MUST quarantine with
  //     confirmedByDsh: true (even though structural scan sees a valid v4 log -> unverified).
  ctx.sessionQuery = undefined
  const targetDirectErrors = [
    ['open throws generation version mismatch', () => { throw new Error('session generation filename identifies v4, but its header identifies v3') }],
    ['open throws retired policy baseline fields', () => { throw new Error('session header uses retired policy baseline fields') }],
    ['open throws own duplicate session id', () => { throw new Error('duplicate JSONL session id "bot-a" appears in multiple project directories') }],
    ['open throws own corrupt session log requested-id mismatch', () => { throw new Error(`corrupt session log "${botLogPath}": requested id "bot-a" does not match header id "other-id"`) }],
    [
      'handle.read throws own corrupt Zstandard session log',
      () => ({
        read: async () => { throw new Error(`corrupt Zstandard session log "${botLogPath}": invalid frame magic at byte 0`) },
        close: async () => { closeCalls += 1 },
      }),
    ],
  ]
  for (const [label, behavior] of targetDirectErrors) {
    openBehavior = behavior
    const probed = await rt.inspectCorruptSession('bot-a', { bypassCache: true })
    assert.equal(probed?.confirmedByDsh, true, `persistence.open must confirm corruption for: ${label}`)
    assert.equal(probed?.status, 'unverified', `structurally ok log must quarantine as unverified for: ${label}`)
    assert.equal(rt.corruptSessionOf('bot-a')?.status, 'unverified')
    rt.clearCorruptSession('bot-a')
  }
  assert.equal(closeCalls, 1, 'handle.close() must run when handle.read() throws direct persistence error')

  // 2c) Foreign session errors and transient/OS errors thrown by persistence.open MUST still
  //     be rejected (never quarantined by the probe, never confirmed, never replace bot-a).
  resolveErr = wrappedRetiredErr
  const rejectedDirectErrors = [
    ['foreign duplicate session id', new Error('duplicate JSONL session id "other-id" appears in multiple project directories')],
    ['foreign corrupt session log path', new Error('corrupt session log "/data/sessions/other-id/session.v4.jsonl.zstd": header id "other-id" and cwd identify "/other"')],
    ['foreign requested id on target path', new Error(`corrupt session log "${botLogPath}": requested id "other-id" does not match header id "bot-a"`)],
    ['foreign structured sessionId on retired baseline error', Object.assign(new Error('session header uses retired policy baseline fields'), { sessionId: 'other-id' })],
    ['transient EIO cause under corrupt log message', new Error('corrupt session log: truncated', { cause: Object.assign(new Error('EIO'), { code: 'EIO', errno: -5, syscall: 'read' }) })],
  ]
  for (const [label, err] of rejectedDirectErrors) {
    rt.clearCorruptSession('bot-a')
    openBehavior = () => { throw err }
    const probed = await rt.inspectCorruptSession('bot-a', { bypassCache: true })
    assert.equal(probed, undefined, `persistence.open must reject: ${label}`)
    assert.equal(rt.corruptSessionOf('bot-a'), undefined, `must not quarantine bot-a for: ${label}`)
    const refused = await rt.channelCall('recover-session', { botId: 'm1' })
    assert.equal(refused.ok, false, `recover-session must refuse replacement for: ${label}`)
    assert.equal(createdSeq, 0)
    assert.equal(rt.chatOf('m1'), 'bot-a')
  }
  rt.clearCorruptSession('bot-a')

  // 2d) End-to-end recovery via verifyLostOrCorruptSession when resolveAgent fails with
  //     SESSION_QUERY_PERSISTENCE_FAILED and persistence.open throws an unwrapped plain DSH error.
  resolveErr = Object.assign(
    new Error('failed to observe session "bot-a": session generation filename identifies v4, but its header identifies v3', {
      cause: new Error('session generation filename identifies v4, but its header identifies v3'),
    }),
    { name: 'SessionQueryError', code: 'SESSION_QUERY_PERSISTENCE_FAILED' },
  )
  openBehavior = () => { throw new Error('session generation filename identifies v4, but its header identifies v3') }
  const recovered = await rt.channelCall('recover-session', { botId: 'm1' })
  assert.equal(recovered.ok, true, recovered.error?.message)
  assert.equal(createdSeq, 1)
  assert.equal(rt.chatOf('m1'), 's-fresh-1')
  assert.equal(rt.corruptSessionOf('bot-a'), undefined)
})

test('PR #4203 P2: SessionRecoveryCard handles rejecting or throwing copyText without unhandled rejections and clears stale Copied state', async (t) => {
  const { container, root } = makeDom(t)
  const unhandled = []
  const onUnhandled = (reason) => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  t.after(() => {
    process.off('unhandledRejection', onUnhandled)
  })

  let copyImpl = async () => true
  const copyText = text => copyImpl(text)
  const record = {
    sessionId: 's-copy-reject',
    status: 'repairable',
    repairable: true,
    violationCount: 1,
    violationSummary: '1x tool-result-outside-turn',
    shell: 'posix',
    hasPath: true,
    logPath: '/var/tmp/s-copy-reject.v4.jsonl.zstd',
    checkCommand: 'ds-bot repair-session --check /var/tmp/s-copy-reject.v4.jsonl.zstd',
    repairCommand: 'ds-bot repair-session --in-place /var/tmp/s-copy-reject.v4.jsonl.zstd',
    recoveryCommand: 'ds-bot repair-session /var/tmp/s-copy-reject.v4.jsonl.zstd /var/tmp/s-copy-reject.repaired',
    docsUrl: OFFLINE_REPAIR_DOCS_URL,
  }

  await act(async () => {
    root.render(React.createElement(SessionRecoveryCard, { record, copyText }))
  })
  await act(async () => {
    container.querySelector('.bt-q-foot button').click()
  })

  const primaryBtn = container.querySelector('.bt-sr-drawer-btns button:last-child')
  const inlineBtn = container.querySelector('.dsb-tool-copy')
  assert.ok(primaryBtn, 'expected primary copy button')
  assert.ok(inlineBtn, 'expected embedded DeepViewCode copy button')

  // 1) Initial copy succeeds -> button displays Copied.
  await act(async () => { primaryBtn.click() })
  assert.equal(primaryBtn.textContent?.trim(), 'Copied')

  // 2) Subsequent click where copyText returns a rejected Promise -> clears Copied, zero unhandled rejections.
  copyImpl = () => Promise.reject(new Error('clipboard permission denied'))
  await act(async () => {
    primaryBtn.click()
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  assert.equal(primaryBtn.textContent?.trim(), 'Copy repair command', 'rejected copyText must clear stale Copied state')
  assert.equal(unhandled.length, 0, 'rejected copyText must not emit unhandledRejection')

  // 3) Re-establish Copied, then click when copyText throws synchronously -> clears Copied, zero unhandled rejections.
  copyImpl = async () => true
  await act(async () => { primaryBtn.click() })
  assert.equal(primaryBtn.textContent?.trim(), 'Copied')

  copyImpl = () => { throw new Error('clipboard threw synchronously') }
  await act(async () => {
    primaryBtn.click()
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  assert.equal(primaryBtn.textContent?.trim(), 'Copy repair command', 'synchronously throwing copyText must clear stale Copied state')
  assert.equal(unhandled.length, 0, 'synchronously throwing copyText must not emit unhandledRejection')

  // 4) Embedded DeepViewCode inline copy button with rejecting copyText -> stays Copy, zero unhandled rejections.
  copyImpl = () => Promise.reject(new Error('inline clipboard rejected'))
  await act(async () => {
    inlineBtn.click()
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  assert.equal(inlineBtn.getAttribute('aria-label'), 'Copy', 'embedded DeepViewCode copy button must stay Copy when copyText rejects')
  assert.equal(unhandled.length, 0, 'embedded DeepViewCode rejecting copyText must not emit unhandledRejection')
})
