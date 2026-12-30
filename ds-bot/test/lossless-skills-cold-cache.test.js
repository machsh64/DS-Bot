import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createLiveSession, mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as jsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import {
  collapseRepeatedLines,
  compactPrettyJson,
  installToolResultNormalizer,
  normalizeToolResultContent,
  stripAnsiAndProgress,
} from '../src/host/tool-result-normalize.js'
import {
  buildFullSkillCatalogText,
  buildSkillCatalogDiffText,
  compactSkillCatalogMessage,
  installSkillCatalogDiff,
  scanSurfaceCatalogState,
} from '../src/host/skill-catalog-diff.js'
import { isContextOnlyMessage } from '../src/host/context-messages.js'
import { inspectDeliveryStatusFromEvents } from '../src/host/dsh-adapter.js'
import {
  collectCandidateSkillNames,
  compactColdCacheSurface,
  planColdCacheCompaction,
  protectedColdCutoff,
  renderCanonicalSkillContent,
} from '../src/host/cold-cache-compactor.js'

function createFakeSession({ cwd = '/repo' } = {}) {
  const events = []
  const surface = { nodes: [] }
  const session = {
    id: 'sess-1',
    baseSeq: 0,
    get seq() { return events.length },
    header: { cwd },
    requestHeader: () => ({ cwd }),
    surface,
    eventAt(seq) { return events[seq] },
    deriveEventMessage(event) {
      if (event.type === 'user/message') return event.data
      if (event.type === 'tool/result' || event.type === 'assistant/message' || event.type === 'system/message') {
        return event.data?.message
      }
      return undefined
    },
    append(type, data, meta = {}) {
      const seq = events.length
      const event = { seq, type, data, time: 1_700_000_000_000 + seq * 1_000, ...meta }
      events.push(event)
      if (meta.surfaceOp === 'append') {
        surface.nodes.push(seq)
      } else if (meta.surfaceOp && meta.surfaceOp.op === 'replace') {
        const startIdx = surface.nodes.indexOf(meta.surfaceOp.startSeq)
        const endIdx = surface.nodes.indexOf(meta.surfaceOp.endSeq)
        assert.notEqual(startIdx, -1, `startSeq ${meta.surfaceOp.startSeq} not on surface`)
        assert.notEqual(endIdx, -1, `endSeq ${meta.surfaceOp.endSeq} not on surface`)
        surface.nodes.splice(startIdx, endIdx - startIdx + 1, seq)
      }
      return event
    },
  }
  return { session, events }
}

describe('tool-result-normalize (lossless ingestion)', () => {
  test('strips ANSI escapes and resolves carriage-return progress overwrites', () => {
    const raw = [
      '\x1b[32mPASS\x1b[0m suite-a',
      'Downloading 10%\rDownloading 45%\rDownloading 100% done',
      'Plain line\r\nNext line',
    ].join('\n')
    const cleaned = stripAnsiAndProgress(raw)
    assert.equal(cleaned, 'PASS suite-a\nDownloading 100% done\nPlain line\nNext line')
  })

  test('collapses consecutive identical log lines and excessive blank floods', () => {
    const raw = [
      'start',
      ...Array.from({ length: 12 }, () => 'WARN: retrying connection'),
      'done',
      '', '', '', '', '', '', '',
      'tail',
    ].join('\n')
    const collapsed = collapseRepeatedLines(raw)
    assert.ok(collapsed.includes('WARN: retrying connection\n[... repeated 11 more times ...]'))
    assert.ok(collapsed.includes('done\n\n[... 6 more blank lines ...]\ntail'))
  })

  test('preserves raw bare carriage returns that are not terminal progress bars', () => {
    const rawData = `${'A'.repeat(100)}\rB`
    assert.equal(stripAnsiAndProgress(rawData), rawData)
    // Shared-prefix CR-delimited records (e.g. URLs/CSV/dates/fractions) must NOT be collapsed without progress indicators.
    const crUrls = 'https://example.com/1\rhttps://example.com/2\rhttps://example.com/3'
    assert.equal(stripAnsiAndProgress(crUrls), crUrls)
    const crDates = '2024/01/01 ERROR module A failed\r2024/01/02 ERROR module B failed\r2024/01/03 ERROR module C failed'
    assert.equal(stripAnsiAndProgress(crDates), crDates)
    const crFractions = 'Batch 1/10 failed: timeout\rBatch 2/10 failed: 502\rBatch 3/10 ok'
    assert.equal(stripAnsiAndProgress(crFractions), crFractions)
    // Distinct CR-delimited completed transfer records with transfer rates or bracketed times/rates must NOT be collapsed!
    const crTransfers = 'backup customer-media.tar copied to staging in 1h at 2.5MiB/s\rbackup finance-reports.tar copied to staging in 2h at 1.1MiB/s\rbackup finished'
    assert.equal(stripAnsiAndProgress(crTransfers), crTransfers)
    assert.equal(normalizeToolResultContent('bash', [{ type: 'text', text: crTransfers }]), null)
    const crBracketedTransfers = 'media-archive.tar copied to staging [00:10, 12.50MiB/s]\rfinance-archive.tar copied to staging [00:20, 10.50MiB/s]\rbackup finished'
    assert.equal(stripAnsiAndProgress(crBracketedTransfers), crBracketedTransfers)
    assert.equal(normalizeToolResultContent('bash', [{ type: 'text', text: crBracketedTransfers }]), null)
    // Unknown-total tqdm progress (`[00:01, 120.00it/s]`) with identical stream template DOES collapse cleanly.
    const tqdmUnknown = '120it [00:01, 120.00it/s]\r240it [00:02, 120.00it/s]\r360it [00:03, 120.00it/s]'
    assert.equal(stripAnsiAndProgress(tqdmUnknown), '360it [00:03, 120.00it/s]')
    // Multi-frame progress updates (with % or ANSI erase) still collapse to final frame.
    const progress = 'Downloading 10%\rDownloading 50%\rDownloading 100%'
    assert.equal(stripAnsiAndProgress(progress), 'Downloading 100%')
    const ansiErase = '\x1b[2K\rStep 1\r\x1b[2K\rDone'
    assert.equal(stripAnsiAndProgress(ansiErase), 'Done')
    const ansiCrRight = 'Step 1\x1b[K\rStep 2\x1b[K\rDone\x1b[K'
    assert.equal(stripAnsiAndProgress(ansiCrRight), 'Done')
    const ansiCrCol = '\r\x1b[1GStep 1\r\x1b[1GDone'
    assert.equal(stripAnsiAndProgress(ansiCrCol), 'Done')
    // DEC private mode toggles (e.g. bracketed paste) must NOT trigger CR collapse of non-progress records.
    const bracketedPaste = '\x1b[?2004hRecord A\rRecord B\x1b[?2004l'
    assert.equal(stripAnsiAndProgress(bracketedPaste), 'Record A\rRecord B')
  })

  test('preserves GNU grep --color=always \\x1b[m\\x1b[K bare-CR records and meaningful Braille CR records while collapsing cycling spinners', () => {
    // GNU `grep --color=always` emits `\x1b[01;31m\x1b[K<match>\x1b[m\x1b[K` on every match.
    // Both mid-segment and segment-trailing matches on bare-CR lines MUST preserve every segment.
    const pad = 'x'.repeat(80)
    const grepMid = `alpha-${pad} \x1b[01;31m\x1b[Khit\x1b[m\x1b[K tail\rbeta-${pad} \x1b[01;31m\x1b[Khit\x1b[m\x1b[K tail\rgamma-${pad} \x1b[01;31m\x1b[Khit\x1b[m\x1b[K tail`
    assert.equal(
      stripAnsiAndProgress(grepMid),
      `alpha-${pad} hit tail\rbeta-${pad} hit tail\rgamma-${pad} hit tail`,
    )
    const grepEnd = `rec1-${pad} \x1b[01;31m\x1b[Khit\x1b[m\x1b[K\rrec2-${pad} \x1b[01;31m\x1b[Khit\x1b[m\x1b[K\rrec3-${pad} \x1b[01;31m\x1b[Khit\x1b[m\x1b[K`
    assert.equal(
      stripAnsiAndProgress(grepEnd),
      `rec1-${pad} hit\rrec2-${pad} hit\rrec3-${pad} hit`,
    )
    const grepNorm = normalizeToolResultContent('bash', [{ type: 'text', text: `${grepMid}\n${grepEnd}` }])
    assert.ok(grepNorm !== null)
    assert.ok(grepNorm[0].text.includes(`alpha-${pad} hit tail\rbeta-${pad} hit tail\rgamma-${pad} hit tail`))
    assert.ok(grepNorm[0].text.includes(`rec1-${pad} hit\rrec2-${pad} hit\rrec3-${pad} hit`))

    // Meaningful CR-separated records containing Braille characters MUST be preserved verbatim.
    const brailleRecords = `⠁ alpha-${pad}\r⠃ beta-${pad}\r⠇ gamma-${pad}`
    assert.equal(stripAnsiAndProgress(brailleRecords), brailleRecords)
    assert.equal(normalizeToolResultContent('bash', [{ type: 'text', text: brailleRecords }]), null)

    const brailleWords = `⠓⠑⠇⠇⠕ alpha-${pad}\r⠺⠕⠗⠇⠙ beta-${pad}\r⠋⠕⠕ gamma-${pad}`
    assert.equal(stripAnsiAndProgress(brailleWords), brailleWords)

    // Real cycling Braille spinners with coherent templates still collapse cleanly.
    const cyclingSpinner = '⠋ Loading modules...\r⠙ Loading modules...\r⠹ Loading modules...'
    assert.equal(stripAnsiAndProgress(cyclingSpinner), '⠹ Loading modules...')
    const spinnerWithDone = '⠋ Building (1/10, 0.5s)\r⠙ Building (5/10, 1.2s)\r⠹ Building (10/10, 2.0s)\r✓ Built cleanly'
    assert.equal(stripAnsiAndProgress(spinnerWithDone), '✓ Built cleanly')
    // Mismatched final Braille record prevents accidental dropping.
    const mismatchedFinalBraille = '⠋ Loading...\r⠙ Loading...\r⠇ unrelated braille record'
    assert.equal(stripAnsiAndProgress(mismatchedFinalBraille), mismatchedFinalBraille)

    // Static bracket markers on distinct records stay intact while animated bracket bars collapse.
    const staticBrackets = '[---] alpha\r[---] beta\r[---] gamma'
    assert.equal(stripAnsiAndProgress(staticBrackets), staticBrackets)
    const animatedBrackets = '[=>   ] Syncing\r[===> ] Syncing\r[=====] Syncing'
    assert.equal(stripAnsiAndProgress(animatedBrackets), '[=====] Syncing')
  })

  test('compacts pretty-printed JSON lexically while preserving 64-bit integers, high-precision decimals, exponents, and duplicate keys verbatim', () => {
    const payload = {
      items: Array.from({ length: 10 }, (_, i) => ({
        id: i + 1,
        title: `Issue number ${i + 1}`,
        labels: ['bug', 'triage'],
        nested: { author: 'alice', state: 'open' },
      })),
    }
    const pretty = JSON.stringify(payload, null, 2)
    const compact = compactPrettyJson(pretty)
    assert.ok(compact !== null)
    assert.deepEqual(JSON.parse(compact), payload)
    assert.ok(compact.length < pretty.length * 0.85)

    // 64-bit integers, high-precision decimals, out-of-range exponents, escaped quotes,
    // and duplicate keys must ALL survive byte-for-byte verbatim!
    const padding = Array.from({ length: 10 }, (_, i) => `    {"key": "k${i}", "val": "value with \\"quotes\\" and   spaces ${i}"}`).join(',\n')
    const rawExact = `{\n  "padding": [\n${padding}\n  ],\n  "tweetId": 1234567890123456789,\n  "precise": 123.456789012345678,\n  "huge": 1e400,\n  "dup": 1,\n  "dup": 2\n}`
    const exactCompact = compactPrettyJson(rawExact)
    assert.ok(exactCompact !== null)
    assert.ok(exactCompact.includes('"tweetId":1234567890123456789'))
    assert.ok(exactCompact.includes('"precise":123.456789012345678'))
    assert.ok(exactCompact.includes('"huge":1e400'))
    assert.ok(exactCompact.includes('"dup":1,"dup":2'))
    assert.ok(exactCompact.includes('value with \\"quotes\\" and   spaces 0'))
  })

  test('never mutates exact-text tools like read, skill, or read_own_chat', () => {
    const pretty = JSON.stringify({ items: Array.from({ length: 10 }, (_, i) => ({ a: i, b: 'text' })) }, null, 2)
    assert.equal(normalizeToolResultContent('read', [{ type: 'text', text: pretty }]), null)
    assert.equal(normalizeToolResultContent('skill', [{ type: 'text', text: pretty }]), null)
    assert.equal(normalizeToolResultContent('read_own_chat', [{ type: 'text', text: pretty }]), null)
    // MCP tools DO get compacted cleanly.
    const mcp = normalizeToolResultContent('mcp__github__list_issues', [{ type: 'text', text: pretty }])
    assert.ok(mcp !== null && mcp[0].text.length < pretty.length * 0.85)
  })

  test('post-execute hook cleans Bot shell and MCP outputs while skipping local agents and nested PTC calls', async () => {
    let listener
    const rt = {
      ctx: { on(event, fn) { if (event === 'tools/post-execute') listener = fn; return () => {} } },
      isBotSession: id => id === 'bot-1',
      contextRuntime: { isLocal: () => false },
    }
    installToolResultNormalizer(rt)
    assert.equal(typeof listener, 'function')

    const noisy = Array.from({ length: 20 }, () => '\x1b[33mCompiling module...\x1b[0m').join('\n')
    const res = await listener(
      { name: 'bash', agent: { session: { id: 'bot-1' } } },
      { isError: false, content: [{ type: 'text', text: noisy }] },
      async () => ({ kind: 'accept' }),
    )
    assert.equal(res.kind, 'accept')
    assert.ok(Array.isArray(res.content))
    assert.ok(res.content[0].text.includes('repeated 19 more times'))
    assert.ok(!res.content[0].text.includes('\x1b['))

    // Nested PTC calls are skipped.
    const nested = await listener(
      { name: 'bash', parent: { callId: 'c0' }, agent: { session: { id: 'bot-1' } } },
      { isError: false, content: [{ type: 'text', text: noisy }] },
      async () => ({ kind: 'accept' }),
    )
    assert.equal(nested.content, undefined)
  })
})

describe('skill-catalog-diff (incremental updates)', () => {
  const baseEntries = Array.from({ length: 15 }, (_, i) => ({
    name: `skill-${i}`,
    description: `Detailed instructions for workflow ${i} covering diagnostics and verification steps.`,
  }))

  test('rewrites full replacement catalog update into compact lossless diff while keeping full source.entries', () => {
    const nextEntries = [
      ...baseEntries.filter(e => e.name !== 'skill-2'),
      { name: 'new-pack-skill', description: 'Handles special pack workflow.' },
    ]
    const fullText = [
      '<system-reminder>',
      'The available skill catalog changed. This complete catalog replaces every earlier available-skills list in this session:',
      '<available_skills>',
      ...nextEntries.map(e => `- \`${e.name}\`: ${e.description}`),
      '</available_skills>',
      '</system-reminder>',
    ].join('\n')
    const msg = createUserMessage({
      content: [{ type: 'text', text: fullText }],
      source: { kind: 'skill-catalog', form: 'catalog', update: true, entries: nextEntries },
    })

    const compacted = compactSkillCatalogMessage(msg, baseEntries)
    assert.ok(compacted !== null)
    assert.equal(compacted.source.compactDiff, true)
    assert.deepEqual(compacted.source.entries, nextEntries)
    assert.ok(compacted.content[0].text.includes('`new-pack-skill`'))
    assert.ok(compacted.content[0].text.includes('`skill-2`'))
    assert.ok(!compacted.content[0].text.includes('`skill-14`'))
    assert.ok(compacted.content[0].text.length < fullText.length * 0.4)
  })

  test('keeps full catalog when incomplete or when no prior baseline exists', () => {
    assert.equal(buildSkillCatalogDiffText([], baseEntries), null)
    assert.equal(buildSkillCatalogDiffText(baseEntries, baseEntries, { incomplete: true }), null)
  })

  test('pre-step hook compacts skill-catalog update when session has prior visible catalog', async () => {
    const { session } = createFakeSession()
    session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'initial catalog' }],
      source: { kind: 'skill-catalog', form: 'catalog', entries: baseEntries },
    }), { surfaceOp: 'append' })

    let listener
    const rt = {
      ctx: { on(event, fn) { if (event === 'agent/pre-step') listener = fn; return () => {} } },
      isBotSession: id => id === session.id,
      contextRuntime: { isLocal: () => false },
    }
    installSkillCatalogDiff(rt)

    const nextEntries = [...baseEntries, { name: 'extra-skill', description: 'Extra workflow.' }]
    const fullText = nextEntries.map(e => `- \`${e.name}\`: ${e.description}`).join('\n')
    const updateMsg = createUserMessage({
      content: [{ type: 'text', text: fullText }],
      source: { kind: 'skill-catalog', form: 'catalog', update: true, entries: nextEntries },
    })

    const decision = await listener(
      { agent: { id: session.id, session }, signal: new AbortController().signal },
      async () => ({ kind: 'allow', messages: [updateMsg] }),
    )
    assert.equal(decision.messages.length, 1)
    assert.equal(decision.messages[0].source.compactDiff, true)
    assert.deepEqual(decision.messages[0].source.entries, nextEntries)
    assert.ok(decision.messages[0].content[0].text.includes('`extra-skill`'))
  })

  test('refuses to emit compactDiff when no complete baseline catalog remains on surface, and self-heals orphaned compactDiff', async () => {
    const { session } = createFakeSession()
    session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })
    // Simulate post-compaction surface where baseline catalog was shadowed and only a compactDiff remains.
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '<system-reminder>\nAdded skills:\n- `s3`: Three\n</system-reminder>' }],
      source: { kind: 'skill-catalog', form: 'catalog', update: true, compactDiff: true, entries: baseEntries },
    }), { surfaceOp: 'append' })

    let listener
    const rt = {
      ctx: { on(event, fn) { if (event === 'agent/pre-step') listener = fn; return () => {} } },
      isBotSession: id => id === session.id,
      contextRuntime: { isLocal: () => false },
    }
    installSkillCatalogDiff(rt)

    // Case 1: Incoming full replacement catalog must NOT be collapsed to a diff when no baseline exists.
    const nextEntries = [...baseEntries, { name: 'extra-skill', description: 'Extra workflow.' }]
    const fullText = nextEntries.map(e => `- \`${e.name}\`: ${e.description}`).join('\n')
    const updateMsg = createUserMessage({
      content: [{ type: 'text', text: fullText }],
      source: { kind: 'skill-catalog', form: 'catalog', update: true, entries: nextEntries },
    })
    const decisionUpdate = await listener(
      { agent: { id: session.id, session }, signal: new AbortController().signal },
      async () => ({ kind: 'allow', messages: [updateMsg] }),
    )
    assert.equal(decisionUpdate.messages[0].source.compactDiff, undefined)
    assert.equal(decisionUpdate.messages[0].content[0].text, fullText)

    // Case 2: No incoming update and decision omits `messages` array -> hook still self-heals by restoring full baseline text.
    const decisionHeal = await listener(
      { agent: { id: session.id, session }, signal: new AbortController().signal },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(decisionHeal.messages.length, 1)
    assert.equal(decisionHeal.messages[0].source.kind, 'skill-catalog')
    assert.equal(decisionHeal.messages[0].source.compactDiff, undefined)
    assert.equal(decisionHeal.messages[0].source.restoredBaseline, true)
    assert.deepEqual(decisionHeal.messages[0].source.entries, baseEntries)
    for (const entry of baseEntries) {
      assert.ok(decisionHeal.messages[0].content[0].text.includes(`\`${entry.name}\``))
    }

    // Case 3: A non-archived `incomplete: true` catalog after a baseline invalidates prior baseline.
    const { session: s2 } = createFakeSession()
    s2.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })
    s2.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'full baseline' }],
      source: { kind: 'skill-catalog', form: 'catalog', entries: baseEntries },
    }), { surfaceOp: 'append' })
    s2.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'budget-truncated incomplete catalog' }],
      source: { kind: 'skill-catalog', form: 'catalog', update: true, incomplete: true, entries: baseEntries.slice(0, 1) },
    }), { surfaceOp: 'append' })
    const decisionAfterIncomplete = await listener(
      { agent: { id: s2.id, session: s2 }, signal: new AbortController().signal },
      async () => ({ kind: 'allow', messages: [updateMsg] }),
    )
    assert.equal(decisionAfterIncomplete.messages[0].source.compactDiff, undefined, 'must emit full catalog after an incomplete replacement')

    // Case 4: If a fresh non-update baseline `skill-catalog` is already in decision.messages,
    // orphaned compactDiff self-heal must NOT append stale entries after it!
    const freshBaseline = createUserMessage({
      content: [{ type: 'text', text: 'fresh non-update baseline' }],
      source: { kind: 'skill-catalog', form: 'catalog', entries: [{ name: 'fresh-only', description: 'New' }] },
    })
    const decisionFresh = await listener(
      { agent: { id: session.id, session }, signal: new AbortController().signal },
      async () => ({ kind: 'allow', messages: [freshBaseline] }),
    )
    assert.equal(decisionFresh.messages.length, 1, 'self-heal must not append stale restoredBaseline when a fresh catalog is already being injected')
    assert.equal(decisionFresh.messages[0], freshBaseline)
  })

  test('orphaned compactDiff self-heal skips when skill tool is restricted and filters unloaded or non-model-invocable skills', async () => {
    const { session } = createFakeSession({ cwd: '/ws/app' })
    session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '<system-reminder>\nAdded skills:\n- `skill-0`: Zero\n</system-reminder>' }],
      source: {
        kind: 'skill-catalog',
        form: 'catalog',
        update: true,
        compactDiff: true,
        entries: baseEntries.slice(0, 3),
      },
    }), { surfaceOp: 'append' })

    const runWith = async ({ skillTool, snapshot }) => {
      let listener
      let snapshotCalls = 0
      const rt = {
        ctx: {
          on(event, fn) { if (event === 'agent/pre-step') listener = fn; return () => {} },
          tools: { get: (name) => (name === 'skill' ? skillTool : undefined) },
          workingDirectory: { get: () => '/ws/app' },
          skills: snapshot === undefined ? undefined : {
            snapshot: async () => {
              snapshotCalls += 1
              return snapshot
            },
          },
        },
        isBotSession: id => id === session.id,
        contextRuntime: { isLocal: () => false },
      }
      installSkillCatalogDiff(rt)
      const decision = await listener(
        { agent: { id: session.id, session }, signal: new AbortController().signal },
        async () => ({ kind: 'allow' }),
      )
      return { decision, snapshotCalls }
    }

    // 1. Restricted/removed `skill` tool -> must NOT re-inject skill tool guidance or query skills.
    const restricted = await runWith({
      skillTool: undefined,
      snapshot: { complete: true, skills: [{ name: 'skill-0', invocation: { modelInvocable: true } }] },
    })
    assert.equal(restricted.decision.messages, undefined, 'restricted skill tool must suppress orphaned self-heal')
    assert.equal(restricted.snapshotCalls, 0, 'restricted skill tool should short-circuit before snapshotting skills')

    // 2. All skills unloaded (empty snapshot) -> must NOT emit restoredBaseline.
    const unloaded = await runWith({
      skillTool: { name: 'skill' },
      snapshot: { complete: true, skills: [] },
    })
    assert.equal(unloaded.decision.messages, undefined, 'unloaded skills must suppress orphaned self-heal')

    // 3. Partial unload + user-only (`modelInvocable: false`) -> restore ONLY currently model-invocable skills.
    const filtered = await runWith({
      skillTool: { name: 'skill' },
      snapshot: {
        complete: true,
        skills: [
          { name: 'skill-0', invocation: { modelInvocable: true } },
          { name: 'skill-1', invocation: { modelInvocable: false } },
          // skill-2 unloaded
        ],
      },
    })
    assert.equal(filtered.decision.messages?.length, 1)
    assert.equal(filtered.decision.messages[0].source.restoredBaseline, true)
    assert.deepEqual(filtered.decision.messages[0].source.entries, [baseEntries[0]])
    const restoredText = filtered.decision.messages[0].content[0].text
    assert.ok(restoredText.includes('<available_skills>'))
    assert.ok(restoredText.includes('`skill-0`'))
    assert.ok(!restoredText.includes('`skill-1`'))
    assert.ok(!restoredText.includes('`skill-2`'))
    assert.ok(restoredText.includes('This catalog contains summaries only; do not infer or follow a skill\'s instructions until it has been loaded.'))
    assert.ok(restoredText.includes('A user may also invoke a skill directly; its <skill_content> block then appears in this conversation.'))

    // 3b. Live snapshot entries with updated descriptions and newly added live skills replace stale orphaned copies.
    const liveRefreshed = await runWith({
      skillTool: { name: 'skill' },
      snapshot: {
        complete: true,
        skills: [
          { name: 'skill-0', description: 'Updated live description   for skill-0.', invocation: { modelInvocable: true } },
          { name: 'brand-new-live', description: 'Newly discovered live skill.', invocation: { modelInvocable: true } },
          { name: 'user-only-live', description: 'User only.', invocation: { modelInvocable: false } },
        ],
      },
    })
    assert.equal(liveRefreshed.decision.messages?.length, 1)
    assert.deepEqual(liveRefreshed.decision.messages[0].source.entries, [
      { name: 'skill-0', description: 'Updated live description for skill-0.' },
      { name: 'brand-new-live', description: 'Newly discovered live skill.' },
    ])
    const refreshedText = liveRefreshed.decision.messages[0].content[0].text
    assert.ok(refreshedText.includes('Updated live description for skill-0.'))
    assert.ok(refreshedText.includes('`brand-new-live`: Newly discovered live skill.'))
    assert.ok(!refreshedText.includes('user-only-live'))
    assert.equal(refreshedText, buildFullSkillCatalogText(liveRefreshed.decision.messages[0].source.entries))

    // 4. Incomplete snapshot -> fail safe and skip emitting a complete restoredBaseline.
    const incomplete = await runWith({
      skillTool: { name: 'skill' },
      snapshot: {
        complete: false,
        skills: [{ name: 'skill-0', invocation: { modelInvocable: true } }],
      },
    })
    assert.equal(incomplete.decision.messages, undefined, 'incomplete skill snapshot must not emit complete restoredBaseline')
  })
})

describe('cold-cache-compactor (lossless semantic archiving & dedup)', () => {
  test('archives stale skill content, folds superseded file reads, folds stale explore outputs, and protects recent 2 turns', () => {
    const { session, events } = createFakeSession({ cwd: '/repo' })
    session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'system prompt' }] } }, { surfaceOp: 'append' })

    // Turn 1 (old — eligible for cold-cache compaction)
    session.append('turn/start', { turn: 1 })
    const oldCatalogText = 'old catalog '.repeat(120)
    const oldCat = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: oldCatalogText }],
      source: { kind: 'skill-catalog', form: 'catalog', entries: [{ name: 'a', description: 'a' }] },
    }), { surfaceOp: 'append' })

    const skillBody = `<skill_content name="ds-bot-plugin-dev">\n${'Rule details. '.repeat(250)}\n</skill_content>`
    session.append('tool/call', { callId: 'call-skill-1', name: 'skill', arguments: JSON.stringify({ name: 'ds-bot-plugin-dev' }) })
    const skillRes = session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: 'call-skill-1', content: [{ type: 'text', text: skillBody }], isError: false }),
    }, { surfaceOp: 'append' })

    const oldFileContent = 'const x = 1;\n'.repeat(200)
    session.append('tool/call', { callId: 'call-read-1', name: 'read', arguments: JSON.stringify({ path: 'src/app.js' }) })
    const oldReadRes = session.append('tool/result', {
      turn: 1,
      step: 2,
      message: createToolResultMessage({ callId: 'call-read-1', content: [{ type: 'text', text: oldFileContent }], isError: false }),
    }, { surfaceOp: 'append' })

    const bigGrep = Array.from({ length: 120 }, (_, i) => `src/file-${i}.js:${i + 1}: const match = true`).join('\n')
    session.append('tool/call', { callId: 'call-grep-1', name: 'grep', arguments: JSON.stringify({ pattern: 'match' }) })
    const oldGrepRes = session.append('tool/result', {
      turn: 1,
      step: 3,
      message: createToolResultMessage({ callId: 'call-grep-1', content: [{ type: 'text', text: bigGrep }], isError: false }),
    }, { surfaceOp: 'append' })

    // Turn 2 (protected — immediately preceding turn)
    session.append('turn/start', { turn: 2 })
    // Newer complete skill catalog supersedes oldCat.
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'newer complete catalog' }],
      source: {
        kind: 'skill-catalog',
        form: 'catalog',
        update: true,
        entries: [
          { name: 'a', description: 'a' },
          { name: 'b', description: 'b' },
          { name: 'ds-bot-plugin-dev', description: 'plugin dev' },
        ],
      },
    }), { surfaceOp: 'append' })
    // Newer read of src/app.js supersedes call-read-1.
    session.append('tool/call', { callId: 'call-read-2', name: 'read', arguments: JSON.stringify({ path: '/repo/src/app.js' }) })
    const newReadRes = session.append('tool/result', {
      turn: 2,
      step: 1,
      message: createToolResultMessage({ callId: 'call-read-2', content: [{ type: 'text', text: `${oldFileContent}\n// updated` }], isError: false }),
    }, { surfaceOp: 'append' })

    // Turn 3 (current waking turn — protected)
    const turn3 = session.append('turn/start', { turn: 3 })
    const activeSkillContents = new Map([['ds-bot-plugin-dev', skillBody]])

    const plan = planColdCacheCompaction(session, { beforeSeq: turn3.seq, activeSkillContents })
    assert.equal(plan.items.length, 4)
    assert.deepEqual(plan.items.map(i => i.reason), [
      'superseded-skill-catalog',
      'skill-result',
      'superseded-read',
      'stale-explore',
    ])
    assert.ok(plan.savedTokens > 2_000)

    const result = compactColdCacheSurface(session, {
      beforeSeq: turn3.seq,
      minSavingsTokens: 1_500,
      recallScope: { partNumber: 1 },
      activeSkillContents,
    })
    assert.equal(result.replaced.length, 4)
    assert.ok(result.savedTokens > 2_000)

    // Protected Turn 2 read remains verbatim on the surface.
    assert.ok(session.surface.nodes.includes(newReadRes.seq))
    // Replaced Turn 1 nodes are shadowed on surface, while raw events stay intact in log.
    assert.ok(!session.surface.nodes.includes(oldCat.seq))
    assert.ok(!session.surface.nodes.includes(skillRes.seq))
    assert.ok(!session.surface.nodes.includes(oldReadRes.seq))
    assert.ok(!session.surface.nodes.includes(oldGrepRes.seq))
    assert.equal(events[oldReadRes.seq].data.message.content[0].text, oldFileContent)

    // Replacement messages carry exact lossless recall pointers.
    const surfaceTexts = session.surface.nodes.map(seq => session.deriveEventMessage(session.eventAt(seq))?.content?.[0]?.text ?? '')
    assert.ok(surfaceTexts.some(t =>
      t.includes('Call skill("ds-bot-plugin-dev") to reload full instructions verbatim')
      && t.includes(`read_own_chat({ call_id: "call-skill-1", around: "part 1 #${skillRes.seq}" })`),
    ))
    assert.ok(surfaceTexts.some(t => t.includes('Superseded read of src/app.js') && t.includes('call-read-1') && t.includes('call-read-2')))
    assert.ok(surfaceTexts.some(t => t.includes('archived from earlier grep') && t.includes('call-grep-1')))
    assert.ok(surfaceTexts.some(t => t.includes('Earlier skill catalog superseded')))
  })

  test('never archives a baseline full skill-catalog when only a compactDiff follows it', () => {
    const { session } = createFakeSession()
    session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })
    session.append('turn/start', { turn: 1 })
    const baseline = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'baseline catalog '.repeat(80) }],
      source: { kind: 'skill-catalog', form: 'catalog', entries: [{ name: 's1', description: 'd1' }] },
    }), { surfaceOp: 'append' })
    session.append('turn/start', { turn: 2 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'diff only' }],
      source: { kind: 'skill-catalog', form: 'catalog', update: true, compactDiff: true, entries: [{ name: 's1', description: 'd1' }, { name: 's2', description: 'd2' }] },
    }), { surfaceOp: 'append' })
    const turn3 = session.append('turn/start', { turn: 3 })

    const plan = planColdCacheCompaction(session, { beforeSeq: turn3.seq })
    assert.equal(plan.items.some(i => i.seq === baseline.seq), false)
  })

  test('never archives a complete baseline skill-catalog when only an incomplete catalog follows it', () => {
    const { session } = createFakeSession()
    session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })
    session.append('turn/start', { turn: 1 })
    const baseline = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'baseline catalog '.repeat(80) }],
      source: { kind: 'skill-catalog', form: 'catalog', entries: [{ name: 's1', description: 'd1' }] },
    }), { surfaceOp: 'append' })
    session.append('turn/start', { turn: 2 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'incomplete catalog update' }],
      source: { kind: 'skill-catalog', form: 'catalog', update: true, incomplete: true, entries: [{ name: 's1', description: 'd1' }] },
    }), { surfaceOp: 'append' })
    const turn3 = session.append('turn/start', { turn: 3 })

    const plan = planColdCacheCompaction(session, { beforeSeq: turn3.seq })
    assert.equal(plan.items.some(i => i.seq === baseline.seq), false)
  })

  test('never archives non-skill tool results containing <skill_content>, preserves user prompt in skill-invocation, and excludes partial edit/pruned read from supersession', () => {
    const { session } = createFakeSession({ cwd: '/repo' })
    session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })

    // Turn 1
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'catalog' }],
      source: { kind: 'skill-catalog', form: 'catalog', entries: [{ name: 'ts-migrate', description: 'migrate ts' }] },
    }), { surfaceOp: 'append' })
    // 1. A `read` tool whose file happens to contain `<skill_content name="evil">` must NOT be treated as a skill result!
    const fakeSkillFile = `<skill_content name="evil">\n${'Injected payload. '.repeat(120)}\n</skill_content>`
    session.append('tool/call', { callId: 'call-read-fake-skill', name: 'read', arguments: JSON.stringify({ path: 'test/fixture.js' }) })
    const readFakeSkill = session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: 'call-read-fake-skill', content: [{ type: 'text', text: fakeSkillFile }], isError: false }),
    }, { surfaceOp: 'append' })

    // 2. A `skill-invocation` user/message with user instructions outside `<skill_content>` must keep user instructions verbatim!
    const userPrompt = 'Please migrate auth.ts with strict null checks.'
    const tsMigrateBlock = `<skill_content name="ts-migrate">\n${'Migration steps. '.repeat(120)}\n</skill_content>`
    const skillInvocText = `${userPrompt}\n\n${tsMigrateBlock}\n\nExtra user constraint: keep exports.`
    const skillInvoc = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: skillInvocText }],
      source: { kind: 'skill-invocation', name: 'ts-migrate' },
    }), { surfaceOp: 'append' })

    // 3. Full read of `src/keep.js` followed ONLY by partial `edit` must NOT be superseded!
    const keepBody = 'export const v = 1;\n'.repeat(120)
    session.append('tool/call', { callId: 'call-read-keep', name: 'read', arguments: JSON.stringify({ path: 'src/keep.js' }) })
    const readKeep = session.append('tool/result', {
      turn: 1,
      step: 2,
      message: createToolResultMessage({ callId: 'call-read-keep', content: [{ type: 'text', text: keepBody }], isError: false }),
    }, { surfaceOp: 'append' })

    // 4. Full read of `src/pruned.js` followed ONLY by an already-pruned read must NOT be superseded!
    session.append('tool/call', { callId: 'call-read-pruned-1', name: 'read', arguments: JSON.stringify({ path: 'src/pruned.js' }) })
    const readPruned1 = session.append('tool/result', {
      turn: 1,
      step: 3,
      message: createToolResultMessage({ callId: 'call-read-pruned-1', content: [{ type: 'text', text: keepBody }], isError: false }),
    }, { surfaceOp: 'append' })

    // 5. Chained reads of `src/chain.js` (read1 -> read2 -> read3): read1 must cite latest surviving `call-chain-3`!
    session.append('tool/call', { callId: 'call-chain-1', name: 'read', arguments: JSON.stringify({ path: 'src/chain.js' }) })
    const chain1 = session.append('tool/result', {
      turn: 1,
      step: 4,
      message: createToolResultMessage({ callId: 'call-chain-1', content: [{ type: 'text', text: keepBody }], isError: false }),
    }, { surfaceOp: 'append' })
    session.append('tool/call', { callId: 'call-chain-2', name: 'read', arguments: JSON.stringify({ path: 'src/chain.js' }) })
    session.append('tool/result', {
      turn: 1,
      step: 5,
      message: createToolResultMessage({ callId: 'call-chain-2', content: [{ type: 'text', text: keepBody }], isError: false }),
    }, { surfaceOp: 'append' })

    // Turn 2 (protected)
    session.append('turn/start', { turn: 2 })
    session.append('tool/call', { callId: 'call-edit-keep', name: 'edit', arguments: JSON.stringify({ path: 'src/keep.js' }) })
    session.append('tool/result', {
      turn: 2,
      step: 1,
      message: createToolResultMessage({ callId: 'call-edit-keep', content: [{ type: 'text', text: 'Edited 1 line' }], isError: false }),
    }, { surfaceOp: 'append' })
    session.append('tool/call', { callId: 'call-read-pruned-2', name: 'read', arguments: JSON.stringify({ path: 'src/pruned.js' }) })
    session.append('tool/result', {
      turn: 2,
      step: 2,
      message: createToolResultMessage({ callId: 'call-read-pruned-2', content: [{ type: 'text', text: 'head\n[... tool result middle pruned ...]\ntail' }], isError: false }),
    }, { surfaceOp: 'append' })
    session.append('tool/call', { callId: 'call-chain-3', name: 'read', arguments: JSON.stringify({ path: 'src/chain.js' }) })
    session.append('tool/result', {
      turn: 2,
      step: 3,
      message: createToolResultMessage({ callId: 'call-chain-3', content: [{ type: 'text', text: `${keepBody}\n// v3` }], isError: false }),
    }, { surfaceOp: 'append' })

    const turn3 = session.append('turn/start', { turn: 3 })
    const plan = planColdCacheCompaction(session, {
      beforeSeq: turn3.seq,
      activeSkillContents: new Map([['ts-migrate', tsMigrateBlock]]),
    })

    assert.equal(plan.items.some(i => i.seq === readFakeSkill.seq), false, 'non-skill read containing <skill_content> must never be archived')
    assert.equal(plan.items.some(i => i.seq === readKeep.seq), false, 'partial edit must not supersede prior full read')
    assert.equal(plan.items.some(i => i.seq === readPruned1.seq), false, 'pruned read must not supersede prior intact read')

    const invocItem = plan.items.find(i => i.seq === skillInvoc.seq)
    assert.ok(invocItem, 'skill-invocation block should be archived')
    assert.ok(invocItem.replacementText.includes(userPrompt), 'user prompt before <skill_content> must stay verbatim')
    assert.ok(invocItem.replacementText.includes('Extra user constraint: keep exports.'), 'user text after </skill_content> must stay verbatim')
    assert.ok(!invocItem.replacementText.includes('Migration steps.'))

    const chain1Item = plan.items.find(i => i.seq === chain1.seq)
    assert.ok(chain1Item, 'chain1 should be superseded')
    assert.ok(chain1Item.replacementText.includes('call-chain-3'), 'chained read must cite latest surviving superseder call-chain-3')
  })

  test('real pinned DSH Session + JSONL persistence + TokenMeter accepts compactColdCacheSurface replacements cleanly', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'dsb-cold-cache-real-'))
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))

    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(jsonlPersistence, { root: dir, compression: 'none' })
    await ctx.plugin(TokenMeter)
    const tokenMeter = ctx.get('tokenMeter')
    assert.ok(tokenMeter, 'TokenMeter service should be ready')
    t.after(async () => ctx.fiber.dispose())

    const session = await createLiveSession(ctx, {
      id: SessionId('cold-cache-real-1'),
      meta: { cwd: '/repo' },
    })
    session.append('system/message', {
      message: { role: 'system', content: [{ type: 'text', text: 'You are a helpful Bot.' }] },
    }, { surfaceOp: 'append' })

    // Turn 1 (old)
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'catalog with fmt' }],
      source: { kind: 'skill-catalog', form: 'catalog', entries: [{ name: 'fmt', description: 'formatting rules' }] },
    }), { surfaceOp: 'append' })
    const fmtBlock = `<skill_content name="fmt">\n${'Formatting rules. '.repeat(220)}\n</skill_content>`
    const invocText = `Apply formatting.\n${fmtBlock}`
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: invocText }],
      source: { kind: 'skill-invocation', name: 'fmt' },
    }), { surfaceOp: 'append' })

    const callId1 = ToolCallId('call-read-real-1')
    const callId2 = ToolCallId('call-read-real-2')
    const bigFile = 'const value = 42;\n'.repeat(220)
    session.append('tool/call', { turn: 1, step: 1, callId: callId1, name: 'read', arguments: JSON.stringify({ path: 'src/demo.js' }) })
    session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: callId1, content: [{ type: 'text', text: bigFile }], isError: false }),
    }, { surfaceOp: 'append' })
    session.append('turn/end', { turn: 1, reason: { kind: 'stop' } })

    // Turn 2 (protected)
    session.append('turn/start', { turn: 2 })
    session.append('tool/call', { turn: 2, step: 1, callId: callId2, name: 'read', arguments: JSON.stringify({ path: '/repo/src/demo.js' }) })
    session.append('tool/result', {
      turn: 2,
      step: 1,
      message: createToolResultMessage({ callId: callId2, content: [{ type: 'text', text: `${bigFile}\n// v2` }], isError: false }),
    }, { surfaceOp: 'append' })
    session.append('turn/end', { turn: 2, reason: { kind: 'stop' } })

    // Turn 3 (open waking turn)
    const turn3 = session.append('turn/start', { turn: 3 })
    const tokensBefore = tokenMeter.measure(session).totalTokens

    const res = compactColdCacheSurface(session, {
      beforeSeq: turn3.seq,
      meter: tokenMeter,
      minSavingsTokens: 500,
      activeSkillContents: new Map([['fmt', fmtBlock]]),
    })
    assert.equal(res.replaced.length, 2)
    assert.ok(res.savedTokens > 500)

    const tokensAfter = tokenMeter.measure(session).totalTokens
    assert.ok(tokensAfter < tokensBefore, `expected real TokenMeter to drop (${tokensAfter} < ${tokensBefore})`)

    const derived = session.deriveMessages()
    assert.ok(derived.length >= 4)
    const texts = derived.map(m => (m.content ?? []).map(b => b.text ?? '').join(''))
    assert.ok(texts.some(txt => txt.includes('Apply formatting.') && txt.includes('Skill "fmt" archived')))
    assert.ok(texts.some(txt => txt.includes('Superseded read of src/demo.js') && txt.includes(callId2)))
  })

  test('regression guards: balanced skill tags, user-only skills, group recallScope, surface-order supersession, empty/non-text reads, and baseSeq clamping', () => {
    const { session } = createFakeSession({ cwd: '/repo' })
    session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })

    // Turn 1
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'catalog' }],
      source: {
        kind: 'skill-catalog',
        form: 'catalog',
        entries: [
          { name: 'skill-a', description: 'Skill A' },
          { name: 'skill-b', description: 'Skill B' },
        ],
      },
    }), { surfaceOp: 'append' })

    // 1. Trailing user instruction mentioning literal `</skill_content>` + sibling skill block
    const skillABlock = `<skill_content name="skill-a">\n${'Alpha rules. '.repeat(120)}\n</skill_content>`
    const skillBBlock = `<skill_content name="skill-b">\n${'Beta rules. '.repeat(120)}\n</skill_content>`
    const multiSkillText = [
      'Prefix instruction.',
      skillABlock,
      'Middle user note: never emit </skill_content> in docs.',
      skillBBlock,
      'Trailing user constraint.',
    ].join('\n')
    const multiSkill = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: multiSkillText }],
      source: { kind: 'skill-invocation', name: 'skill-a' },
    }), { surfaceOp: 'append' })

    // 2. User-only skill (NOT in model-invocable skill-catalog) must NOT be archived!
    const userOnlyText = `<skill_content name="user-only-checklist">\n${'Private release step. '.repeat(120)}\n</skill_content>`
    const userOnly = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: userOnlyText }],
      source: { kind: 'skill-invocation', name: 'user-only-checklist' },
    }), { surfaceOp: 'append' })

    // 3. Intact read followed by empty/image-only read must NOT be superseded.
    const intactBody = 'const keepMe = true;\n'.repeat(120)
    session.append('tool/call', { callId: 'call-intact-1', name: 'read', arguments: JSON.stringify({ path: 'src/intact.js' }) })
    const intactRead = session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: 'call-intact-1', content: [{ type: 'text', text: intactBody }], isError: false }),
    }, { surfaceOp: 'append' })

    // 4. Superseded read + big grep for group recallScope check.
    session.append('tool/call', { callId: 'call-grp-read-1', name: 'read', arguments: JSON.stringify({ path: 'src/grp.js' }) })
    const grpRead1 = session.append('tool/result', {
      turn: 1,
      step: 2,
      message: createToolResultMessage({ callId: 'call-grp-read-1', content: [{ type: 'text', text: intactBody }], isError: false }),
    }, { surfaceOp: 'append' })
    const bigGrep = Array.from({ length: 140 }, (_, i) => `src/components/feature-${i}.js:${i + 1}: const matchValue = true`).join('\n')
    session.append('tool/call', { callId: 'call-grp-grep-1', name: 'grep', arguments: JSON.stringify({ pattern: 'hit' }) })
    const grpGrep = session.append('tool/result', {
      turn: 1,
      step: 3,
      message: createToolResultMessage({ callId: 'call-grp-grep-1', content: [{ type: 'text', text: bigGrep }], isError: false }),
    }, { surfaceOp: 'append' })

    // 5. In-place surface replace test: earlier read at surface index A gets replaced later (higher seq!),
    // followed by a newer read at surface index B (lower seq than the replacement!).
    // The earlier replaced slot MUST NOT supersede the newer read at index B!
    session.append('tool/call', { callId: 'call-order-old', name: 'read', arguments: JSON.stringify({ path: 'src/order.js' }) })
    const orderOld = session.append('tool/result', {
      turn: 1,
      step: 4,
      message: createToolResultMessage({ callId: 'call-order-old', content: [{ type: 'text', text: intactBody }], isError: false }),
    }, { surfaceOp: 'append' })
    session.append('tool/call', { callId: 'call-order-new', name: 'read', arguments: JSON.stringify({ path: 'src/order.js' }) })
    const orderNew = session.append('tool/result', {
      turn: 1,
      step: 5,
      message: createToolResultMessage({ callId: 'call-order-new', content: [{ type: 'text', text: `${intactBody}\n// latest` }], isError: false }),
    }, { surfaceOp: 'append' })
    // Simulate an in-place replace of `orderOld` with a higher seq at the log tail:
    session.append('tool/result', {
      turn: 1,
      step: 4,
      message: createToolResultMessage({ callId: 'call-order-old', content: [{ type: 'text', text: 'rewritten earlier slot' }], isError: false }),
    }, { surfaceOp: { op: 'replace', startSeq: orderOld.seq, endSeq: orderOld.seq } })

    // Turn 2 (protected)
    session.append('turn/start', { turn: 2 })
    // Empty text + non-text reads of src/intact.js must NOT supersede intactRead
    session.append('tool/call', { callId: 'call-intact-empty', name: 'read', arguments: JSON.stringify({ path: 'src/intact.js' }) })
    session.append('tool/result', {
      turn: 2,
      step: 1,
      message: createToolResultMessage({ callId: 'call-intact-empty', content: [{ type: 'text', text: '' }], isError: false }),
    }, { surfaceOp: 'append' })
    session.append('tool/call', { callId: 'call-intact-img', name: 'read', arguments: JSON.stringify({ path: 'src/intact.js' }) })
    session.append('tool/result', {
      turn: 2,
      step: 2,
      message: createToolResultMessage({ callId: 'call-intact-img', content: [{ type: 'image', mediaType: 'image/png', data: 'abc' }], isError: false }),
    }, { surfaceOp: 'append' })
    // Newer read of src/grp.js supersedes grpRead1
    session.append('tool/call', { callId: 'call-grp-read-2', name: 'read', arguments: JSON.stringify({ path: 'src/grp.js' }) })
    session.append('tool/result', {
      turn: 2,
      step: 3,
      message: createToolResultMessage({ callId: 'call-grp-read-2', content: [{ type: 'text', text: `${intactBody}\n// v2` }], isError: false }),
    }, { surfaceOp: 'append' })

    const turn3 = session.append('turn/start', { turn: 3 })
    const plan = planColdCacheCompaction(session, {
      beforeSeq: turn3.seq,
      recallScope: { groupName: 'Design' },
      activeSkillContents: new Map([
        ['skill-a', skillABlock],
        ['skill-b', skillBBlock],
      ]),
    })

    const multiItem = plan.items.find(i => i.seq === multiSkill.seq)
    assert.ok(multiItem, 'multi-skill message should be compacted')
    assert.ok(multiItem.replacementText.includes('Prefix instruction.'))
    assert.ok(multiItem.replacementText.includes('Skill "skill-a" archived'))
    assert.ok(multiItem.replacementText.includes('Middle user note: never emit </skill_content> in docs.'))
    assert.ok(multiItem.replacementText.includes('Skill "skill-b" archived'))
    assert.ok(multiItem.replacementText.includes('Trailing user constraint.'))

    assert.equal(plan.items.some(i => i.seq === userOnly.seq), false, 'user-only skill must never be archived')
    assert.equal(plan.items.some(i => i.seq === intactRead.seq), false, 'empty/non-text read must not supersede intact read')
    assert.equal(plan.items.some(i => i.seq === orderNew.seq), false, 'in-place replaced earlier slot must not supersede newer read')

    const grpReadItem = plan.items.find(i => i.seq === grpRead1.seq)
    assert.ok(grpReadItem?.replacementText.includes('read_own_chat({ group: "Design", call_id: "call-grp-read-1" })'))
    const grpGrepItem = plan.items.find(i => i.seq === grpGrep.seq)
    assert.ok(grpGrepItem?.replacementText.includes('read_own_chat({ group: "Design", call_id: "call-grp-grep-1" })'))

    // Windowed session with baseSeq > 0 must clamp cleanly and never throw out-of-range.
    const windowed = {
      baseSeq: 50,
      seq: 53,
      surface: { nodes: [10, 51, 52] },
      eventAt(seq) {
        if (seq < 50) throw new RangeError('out of window')
        return seq === 52 ? { type: 'turn/start' } : { type: 'user/message' }
      },
    }
    assert.equal(protectedColdCutoff(windowed, 53), 52)
    assert.deepEqual(scanSurfaceCatalogState(windowed), {
      hasBaseline: false,
      latestEntries: undefined,
      orphanedCompactDiffEntries: undefined,
    })

    // Archived skill-invocation still holds verbatim user instructions and must NOT be classified as context-only.
    assert.equal(isContextOnlyMessage(createUserMessage({
      content: [{ type: 'text', text: 'Prefix instruction.\n[Skill "skill-a" archived...]' }],
      source: { kind: 'skill-invocation', name: 'skill-a', archived: true },
    })), false)

    // Skill body quoting </skill_content> inside a fenced code block must archive cleanly as one block (zero partial archiving).
    const { session: sFence } = createFakeSession()
    sFence.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })
    sFence.append('turn/start', { turn: 1 })
    sFence.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'catalog' }],
      source: { kind: 'skill-catalog', form: 'catalog', entries: [{ name: 'doc-skill', description: 'Docs' }] },
    }), { surfaceOp: 'append' })
    const fencedSkillBlock = [
      '<skill_content name="doc-skill">',
      'Part one rules. '.repeat(60),
      '```xml',
      '</skill_content>',
      '```',
      '    ```js',
      '```inline-code```',
      'Part two rules. '.repeat(60),
      '</skill_content>',
    ].join('\n')
    const fencedSkillText = [
      'Run doc audit.',
      fencedSkillBlock,
      'Keep trailing user instruction: never emit </skill_content> in prose.',
    ].join('\n')
    const fencedMsg = sFence.append('user/message', createUserMessage({
      content: [{ type: 'text', text: fencedSkillText }],
      source: { kind: 'skill-invocation', name: 'doc-skill' },
    }), { surfaceOp: 'append' })
    sFence.append('turn/start', { turn: 2 })
    const fenceTurn3 = sFence.append('turn/start', { turn: 3 })
    const fencePlan = planColdCacheCompaction(sFence, {
      beforeSeq: fenceTurn3.seq,
      activeSkillContents: new Map([['doc-skill', fencedSkillBlock]]),
    })
    const fencedItem = fencePlan.items.find(i => i.seq === fencedMsg.seq)
    assert.ok(fencedItem, 'fenced skill block should archive cleanly')
    assert.ok(fencedItem.replacementText.includes('Run doc audit.'))
    assert.ok(fencedItem.replacementText.includes('Keep trailing user instruction: never emit </skill_content> in prose.'))
    assert.ok(!fencedItem.replacementText.includes('Part one rules.'))
    assert.ok(!fencedItem.replacementText.includes('Part two rules.'))

    // skill tool/result must NOT be archived when catalog is missing or invalidated by an incomplete catalog.
    const { session: sNoCat } = createFakeSession()
    sNoCat.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })
    sNoCat.append('turn/start', { turn: 1 })
    sNoCat.append('tool/call', { callId: 'call-skill-nocat', name: 'skill', arguments: JSON.stringify({ name: 'temp-pack-skill' }) })
    const skillNoCat = sNoCat.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: 'call-skill-nocat',
        content: [{ type: 'text', text: `<skill_content name="temp-pack-skill">\n${'Rules. '.repeat(250)}\n</skill_content>` }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    sNoCat.append('turn/start', { turn: 2 })
    const noCatTurn3 = sNoCat.append('turn/start', { turn: 3 })
    const noCatPlan = planColdCacheCompaction(sNoCat, { beforeSeq: noCatTurn3.seq })
    assert.equal(noCatPlan.items.some(i => i.seq === skillNoCat.seq), false, 'skill-result must not be archived without active catalog confirmation')

    // Reused short call_id (`call_0`) across turns must NOT misattribute Turn 1's `read` to Turn 2's `grep`,
    // and when a reused call_id IS archived, recall hint MUST pin `around: "#<seq>"`.
    const { session: sReuse } = createFakeSession({ cwd: '/repo' })
    sReuse.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })
    sReuse.append('turn/start', { turn: 1 })
    const specBody = 'Specification line.\n'.repeat(200)
    sReuse.append('tool/call', { callId: 'call_0', name: 'read', arguments: JSON.stringify({ path: 'spec.md' }) })
    const t1Read = sReuse.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: 'call_0', content: [{ type: 'text', text: specBody }], isError: false }),
    }, { surfaceOp: 'append' })
    const bigGrepT1 = Array.from({ length: 140 }, (_, i) => `src/match-${i}.js:${i}: hit`).join('\n')
    sReuse.append('tool/call', { callId: 'call_1', name: 'grep', arguments: JSON.stringify({ pattern: 'hit' }) })
    const t1Grep = sReuse.append('tool/result', {
      turn: 1,
      step: 2,
      message: createToolResultMessage({ callId: 'call_1', content: [{ type: 'text', text: bigGrepT1 }], isError: false }),
    }, { surfaceOp: 'append' })
    // Ranged read with offset/limit followed by startLine/endLine or truncated no-arg read must NOT be superseded.
    sReuse.append('tool/call', { callId: 'call_range_1', name: 'read', arguments: JSON.stringify({ path: 'big.js', offset: 50, limit: 100 }) })
    const rangedRead = sReuse.append('tool/result', {
      turn: 1,
      step: 3,
      message: createToolResultMessage({ callId: 'call_range_1', content: [{ type: 'text', text: specBody }], isError: false }),
    }, { surfaceOp: 'append' })

    sReuse.append('turn/start', { turn: 2 })
    // Provider reuses call_0 for grep and call_1 for bash in Turn 2!
    sReuse.append('tool/call', { callId: 'call_0', name: 'grep', arguments: JSON.stringify({ pattern: 'other' }) })
    sReuse.append('tool/result', {
      turn: 2,
      step: 1,
      message: createToolResultMessage({ callId: 'call_0', content: [{ type: 'text', text: 'short grep' }], isError: false }),
    }, { surfaceOp: 'append' })
    sReuse.append('tool/call', { callId: 'call_1', name: 'bash', arguments: JSON.stringify({ command: 'echo ok' }) })
    sReuse.append('tool/result', {
      turn: 2,
      step: 2,
      message: createToolResultMessage({ callId: 'call_1', content: [{ type: 'text', text: 'ok' }], isError: false }),
    }, { surfaceOp: 'append' })
    sReuse.append('tool/call', { callId: 'call_range_2', name: 'read', arguments: JSON.stringify({ path: 'big.js', startLine: 50, endLine: 100 }) })
    sReuse.append('tool/result', {
      turn: 2,
      step: 3,
      message: createToolResultMessage({ callId: 'call_range_2', content: [{ type: 'text', text: specBody }], isError: false }),
    }, { surfaceOp: 'append' })
    sReuse.append('tool/call', { callId: 'call_trunc', name: 'read', arguments: JSON.stringify({ path: 'big.js' }) })
    sReuse.append('tool/result', {
      turn: 2,
      step: 4,
      message: createToolResultMessage({ callId: 'call_trunc', content: [{ type: 'text', text: 'head...\n(output truncated; use offset to read more lines)' }], isError: false }),
    }, { surfaceOp: 'append' })

    const reuseTurn3 = sReuse.append('turn/start', { turn: 3 })
    const reusePlan = planColdCacheCompaction(sReuse, { beforeSeq: reuseTurn3.seq })
    assert.equal(reusePlan.items.some(i => i.seq === t1Read.seq), false, 'Turn 1 read with reused call_0 must NOT be misclassified as Turn 2 grep')
    assert.equal(reusePlan.items.some(i => i.seq === rangedRead.seq), false, 'offset/limit read must not be superseded by startLine/endLine or truncated no-arg read')
    const pinnedGrep = reusePlan.items.find(i => i.seq === t1Grep.seq)
    assert.ok(pinnedGrep, 'Turn 1 grep with reused call_1 should be archived')
    assert.ok(
      pinnedGrep.replacementText.includes(`read_own_chat({ call_id: "call_1", around: "#${t1Grep.seq}" })`),
      `reused call_id recall hint must pin around seq, got: ${pinnedGrep.replacementText}`,
    )

    // In-place replacement tool/result at tail seq with reused call_0 must NOT bind to a later failed write(src/b.js)
    // and falsely supersede an intact earlier read(src/b.js)!
    const { session: sRep } = createFakeSession({ cwd: '/repo' })
    sRep.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })
    sRep.append('turn/start', { turn: 1 })
    sRep.append('tool/call', { callId: 'call_b', name: 'read', arguments: JSON.stringify({ path: 'src/b.js' }) })
    const readB = sRep.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: 'call_b', content: [{ type: 'text', text: specBody }], isError: false }),
    }, { surfaceOp: 'append' })
    sRep.append('tool/call', { callId: 'call_0', name: 'read', arguments: JSON.stringify({ path: 'src/a.js' }) })
    const readA = sRep.append('tool/result', {
      turn: 1,
      step: 2,
      message: createToolResultMessage({ callId: 'call_0', content: [{ type: 'text', text: specBody }], isError: false }),
    }, { surfaceOp: 'append' })
    sRep.append('turn/start', { turn: 2 })
    // Turn 2 reuses call_0 for a FAILED write of src/b.js.
    sRep.append('tool/call', { callId: 'call_0', name: 'write', arguments: JSON.stringify({ path: 'src/b.js' }) })
    sRep.append('tool/result', {
      turn: 2,
      step: 1,
      message: createToolResultMessage({ callId: 'call_0', content: [{ type: 'text', text: 'EACCES' }], isError: true }),
    }, { surfaceOp: 'append' })
    // Earlier cold wakeup replaced readA (call_0) at tail seq > Turn 2's call_0!
    sRep.append('tool/result', {
      turn: 1,
      step: 2,
      message: createToolResultMessage({ callId: 'call_0', content: [{ type: 'text', text: '[Superseded read of src/a.js]' }], isError: false }),
    }, { surfaceOp: { op: 'replace', startSeq: readA.seq, endSeq: readA.seq }, sourceEventSeqs: [readA.seq] })
    sRep.append('turn/start', { turn: 3 })
    const repTurn4 = sRep.append('turn/start', { turn: 4 })
    const repPlan = planColdCacheCompaction(sRep, { beforeSeq: repTurn4.seq })
    assert.equal(repPlan.items.some(i => i.seq === readB.seq), false, 'replaced earlier call_0 must NOT bind to later failed write(src/b.js) and evict readB')

    // Truncated ranged read (same offset/limit) AND event.data.error write must NOT supersede intact reads.
    const { session: sTrunc } = createFakeSession({ cwd: '/repo' })
    sTrunc.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })
    sTrunc.append('turn/start', { turn: 1 })
    sTrunc.append('tool/call', { callId: 'c-r1', name: 'read', arguments: JSON.stringify({ path: 'src/big.js', offset: 1, limit: 500 }) })
    const intactRanged = sTrunc.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: 'c-r1', content: [{ type: 'text', text: specBody }], isError: false }),
    }, { surfaceOp: 'append' })
    sTrunc.append('tool/call', { callId: 'c-w1', name: 'read', arguments: JSON.stringify({ path: 'src/err.js' }) })
    const intactErrFile = sTrunc.append('tool/result', {
      turn: 1,
      step: 2,
      message: createToolResultMessage({ callId: 'c-w1', content: [{ type: 'text', text: specBody }], isError: false }),
    }, { surfaceOp: 'append' })
    sTrunc.append('turn/start', { turn: 2 })
    // Same offset/limit, but byte-truncated!
    sTrunc.append('tool/call', { callId: 'c-r2', name: 'read', arguments: JSON.stringify({ path: 'src/big.js', offset: 1, limit: 500 }) })
    sTrunc.append('tool/result', {
      turn: 2,
      step: 1,
      message: createToolResultMessage({ callId: 'c-r2', content: [{ type: 'text', text: 'partial...\n(output truncated; use offset)' }], isError: false }),
    }, { surfaceOp: 'append' })
    // Failed write carrying error only on event.data.error (not message.isError)
    sTrunc.append('tool/call', { callId: 'c-w2', name: 'write', arguments: JSON.stringify({ path: 'src/err.js' }) })
    sTrunc.append('tool/result', {
      turn: 2,
      step: 2,
      error: 'EPERM',
      message: createToolResultMessage({ callId: 'c-w2', content: [{ type: 'text', text: 'permission denied' }], isError: false }),
    }, { surfaceOp: 'append' })
    const truncTurn3 = sTrunc.append('turn/start', { turn: 3 })
    const truncPlan = planColdCacheCompaction(sTrunc, { beforeSeq: truncTurn3.seq })
    assert.equal(truncPlan.items.some(i => i.seq === intactRanged.seq), false, 'byte-truncated ranged read must not supersede intact read of same range')
    assert.equal(truncPlan.items.some(i => i.seq === intactErrFile.seq), false, 'write with event.data.error must not supersede intact read')
  })

  test('end-to-end real createRuntime + chat-index + read_own_chat executes emitted cross-part and group recall hints verbatim', async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'dsb-cold-recall-e2e-'))
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      mainBotIds: ['b1'],
      revision: 1,
      bots: {
        b1: {
          id: 'b1',
          name: 'Builder',
          sessionId: 'dm-part-2',
          createdAt: 1,
          segments: [{ sessionId: 'dm-part-1', endedAt: 500, note: 'Part 1 done' }],
        },
      },
      rooms: {
        r1: {
          id: 'r1',
          name: 'CoreTeam',
          named: true,
          sessionId: 'room-r1',
          members: ['b1'],
          admin: 'b1',
          sessions: { b1: 'grp-r1-part-1' },
          segments: {},
          log: [],
        },
      },
      exchanges: [],
      exchangeTurns: {},
      questions: {},
    }))

    // Build real event logs for Part 1 (with reused call_0!), Part 2 (reusing call_0!), and Group CoreTeam!
    const { session: part1Sess, events: part1Events } = createFakeSession({ cwd: '/repo' })
    part1Sess.id = 'dm-part-1'
    part1Sess.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })
    part1Sess.append('turn/start', { turn: 1 })
    const part1GrepOutput = Array.from({ length: 140 }, (_, i) => `src/part1-module-${i}.js:${i + 1}: UNIQUE_PART1_MARKER_${i}`).join('\n')
    part1Sess.append('tool/call', { callId: 'call_0', name: 'grep', arguments: JSON.stringify({ pattern: 'UNIQUE_PART1_MARKER' }) })
    const part1GrepRes = part1Sess.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: 'call_0', content: [{ type: 'text', text: part1GrepOutput }], isError: false }),
    }, { surfaceOp: 'append' })
    part1Sess.append('turn/start', { turn: 2 })
    // Reused call_0 in Part 1 Turn 2
    part1Sess.append('tool/call', { callId: 'call_0', name: 'bash', arguments: JSON.stringify({ command: 'echo part1-turn2' }) })
    part1Sess.append('tool/result', {
      turn: 2,
      step: 1,
      message: createToolResultMessage({ callId: 'call_0', content: [{ type: 'text', text: 'PART1_TURN2_OTHER' }], isError: false }),
    }, { surfaceOp: 'append' })
    const p1Turn3 = part1Sess.append('turn/start', { turn: 3 })

    // Run real cold-cache compaction on Part 1 with partNumber: 1!
    const p1Compacted = compactColdCacheSurface(part1Sess, {
      beforeSeq: p1Turn3.seq,
      minSavingsTokens: 100,
      recallScope: { partNumber: 1 },
    })
    assert.equal(p1Compacted.replaced.length, 1)
    const p1Stub = part1Sess.deriveEventMessage(part1Sess.eventAt(p1Compacted.replaced[0].replacementSeq)).content[0].text
    const p1Match = /read_own_chat\((\{[^)]+\})\)/.exec(p1Stub)
    assert.ok(p1Match, `expected emitted read_own_chat hint in stub, got: ${p1Stub}`)
    // Parse the literal JS object syntax emitted by formatReadOwnChatCall into real tool args!
    const parseHintArgs = raw => JSON.parse(raw.replace(/([{,]\s*)([a-z_]+)\s*:/g, '$1"$2":'))
    const p1RecallArgs = parseHintArgs(p1Match[1])
    assert.equal(p1RecallArgs.call_id, 'call_0')
    assert.equal(p1RecallArgs.around, `part 1 #${part1GrepRes.seq}`)

    // Part 2 ALSO reuses call_0! Without `around: "part 1 #<seq>"`, recall would return Part 2's wrong output!
    const part2Events = [
      { seq: 0, time: 1_800_000_000_000, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, time: 1_800_000_001_000, type: 'tool/call', data: { callId: 'call_0', name: 'bash', arguments: JSON.stringify({ command: 'echo part2' }) } },
      { seq: 2, time: 1_800_000_002_000, type: 'tool/result', data: { message: createToolResultMessage({ callId: 'call_0', content: [{ type: 'text', text: 'PART2_WRONG_SHADOW' }], isError: false }) } },
    ]

    // Group chat CoreTeam with a superseded read!
    const { session: grpSess, events: grpEvents } = createFakeSession({ cwd: '/repo' })
    grpSess.id = 'grp-r1-part-1'
    grpSess.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })
    grpSess.append('turn/start', { turn: 1 })
    const grpOriginalFile = 'GROUP_SECRET_SNAPSHOT_LINE\n'.repeat(100)
    grpSess.append('tool/call', { callId: 'grp-call-1', name: 'read', arguments: JSON.stringify({ path: 'src/group.js' }) })
    grpSess.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: 'grp-call-1', content: [{ type: 'text', text: grpOriginalFile }], isError: false }),
    }, { surfaceOp: 'append' })
    grpSess.append('turn/start', { turn: 2 })
    grpSess.append('tool/call', { callId: 'grp-call-2', name: 'read', arguments: JSON.stringify({ path: 'src/group.js' }) })
    grpSess.append('tool/result', {
      turn: 2,
      step: 1,
      message: createToolResultMessage({ callId: 'grp-call-2', content: [{ type: 'text', text: `${grpOriginalFile}\n// v2` }], isError: false }),
    }, { surfaceOp: 'append' })
    const grpTurn3 = grpSess.append('turn/start', { turn: 3 })
    const grpCompacted = compactColdCacheSurface(grpSess, {
      beforeSeq: grpTurn3.seq,
      minSavingsTokens: 100,
      recallScope: { groupName: 'CoreTeam', partNumber: 1 },
    })
    assert.equal(grpCompacted.replaced.length, 1)
    const grpStub = grpSess.deriveEventMessage(grpSess.eventAt(grpCompacted.replaced[0].replacementSeq)).content[0].text
    const grpMatch = /read_own_chat\((\{[^)]+\})\)/.exec(grpStub)
    assert.ok(grpMatch, `expected emitted group read_own_chat hint, got: ${grpStub}`)
    const grpRecallArgs = parseHintArgs(grpMatch[1])
    assert.equal(grpRecallArgs.group, 'CoreTeam')
    assert.equal(grpRecallArgs.call_id, 'grp-call-1')

    const eventLogs = new Map([
      ['dm-part-1', part1Events],
      ['dm-part-2', part2Events],
      ['grp-r1-part-1', grpEvents],
    ])
    const ctx = fakeContext()
    ctx.sessionController = {
      resolveAgent: async () => undefined,
      selectModel: async () => {},
      page: async ({ address, sessionId, throughSeq, beforeSeq, maxMessages }) => {
        const sid = address?.sessionId ?? sessionId
        const all = (eventLogs.get(sid) ?? [])
          .filter(event => (throughSeq === undefined || event.seq <= throughSeq) && (beforeSeq === undefined || event.seq < beforeSeq))
          .map(event => ({ event }))
        const records = maxMessages === undefined ? all : all.slice(-maxMessages)
        return { records, hasMore: records.length < all.length }
      },
    }
    const rt = createRuntime(ctx, { home })
    t.after(async () => {
      await ctx.dispose()
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    })
    await rt.load()

    const readOwnChat = rt.teamTools.find(def => def.name === 'read_own_chat')
    assert.ok(readOwnChat, 'real read_own_chat tool must be registered')

    // 1) Execute emitted Part 1 recall hint FROM Part 2: MUST recover Part 1's exact full grep output (NOT Part 2's reused call_0)!
    const p1Recalled = await readOwnChat.execute(p1RecallArgs, { agent: { id: 'dm-part-2' } })
    assert.match(p1Recalled, /UNIQUE_PART1_MARKER_0/)
    assert.match(p1Recalled, /UNIQUE_PART1_MARKER_139/)
    assert.doesNotMatch(p1Recalled, /PART2_WRONG_SHADOW/)
    assert.doesNotMatch(p1Recalled, /PART1_TURN2_OTHER/)

    // 2) Execute emitted group recall hint FROM inside the CoreTeam group session:
    // MUST recover the exact original group file snapshot AND emit ZERO out-of-group `lookup` notices!
    const grpRecalled = await readOwnChat.execute(grpRecallArgs, { agent: { id: 'grp-r1-part-1' } })
    assert.match(grpRecalled, /GROUP_SECRET_SNAPSHOT_LINE/)
    assert.equal(rt.state.rooms.r1.log.some(row => row.kind === 'lookup'), false, 'in-group recall with emitted group selector must NOT broadcast a cross-scope lookup notice')
  })

  test('ranged read with normal DSH continuation footer supersedes same range while byte-capped read does not; tqdm collapses across padding and s/it <-> it/s switches', () => {
    // 1. DSH continuation footer vs byte-capped footer on ranged reads
    const { session } = createFakeSession({ cwd: '/repo' })
    session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })
    session.append('turn/start', { turn: 1 })
    const sliceBody = Array.from({ length: 80 }, (_, i) => `${101 + i}: const line_${i} = ${i};`).join('\n')
    const normalFooter = '(Showing lines 101-180 of 400. Use offset=181 to continue.)'
    const cappedFooter = '(Output capped. Showing lines 101-140. Use offset=141 to continue.)'

    session.append('tool/call', { callId: 'rng-ok-1', name: 'read', arguments: JSON.stringify({ path: 'src/big.js', offset: 101, limit: 80 }) })
    const rngOk1 = session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: 'rng-ok-1', content: [{ type: 'text', text: `${sliceBody}\n\n${normalFooter}` }], isError: false }),
    }, { surfaceOp: 'append' })

    session.append('tool/call', { callId: 'rng-cap-1', name: 'read', arguments: JSON.stringify({ path: 'src/capped.js', offset: 101, limit: 80 }) })
    const rngCap1 = session.append('tool/result', {
      turn: 1,
      step: 2,
      message: createToolResultMessage({ callId: 'rng-cap-1', content: [{ type: 'text', text: `${sliceBody}\n\n${normalFooter}` }], isError: false }),
    }, { surfaceOp: 'append' })

    session.append('turn/start', { turn: 2 })
    // Second read of src/big.js returns the full requested slice with normal continuation footer -> MUST supersede rngOk1!
    session.append('tool/call', { callId: 'rng-ok-2', name: 'read', arguments: JSON.stringify({ path: 'src/big.js', offset: 101, limit: 80 }) })
    session.append('tool/result', {
      turn: 2,
      step: 1,
      message: createToolResultMessage({ callId: 'rng-ok-2', content: [{ type: 'text', text: `${sliceBody}\n\n${normalFooter}` }], isError: false }),
    }, { surfaceOp: 'append' })
    // Second read of src/capped.js hits byte cap -> MUST NOT supersede rngCap1!
    session.append('tool/call', { callId: 'rng-cap-2', name: 'read', arguments: JSON.stringify({ path: 'src/capped.js', offset: 101, limit: 80 }) })
    session.append('tool/result', {
      turn: 2,
      step: 2,
      message: createToolResultMessage({ callId: 'rng-cap-2', content: [{ type: 'text', text: `${sliceBody.slice(0, 400)}\n\n${cappedFooter}` }], isError: false }),
    }, { surfaceOp: 'append' })

    const turn3 = session.append('turn/start', { turn: 3 })
    const plan = planColdCacheCompaction(session, { beforeSeq: turn3.seq })
    assert.equal(plan.items.some(i => i.seq === rngOk1.seq && i.reason === 'superseded-read'), true, 'explicit ranged read with normal DSH continuation footer must supersede earlier same-range read')
    assert.equal(plan.items.some(i => i.seq === rngCap1.seq), false, 'byte-capped ranged read must NOT supersede earlier intact ranged read')

    // 2. Unknown-total tqdm collapses when rate padding changes or flips between s/it and it/s,
    // while distinct labeled transfer records remain preserved verbatim!
    const paddedTqdm = [
      'Processing: 1it [00:01,  1.25s/it]',
      'Processing: 5it [00:02,  9.00it/s]',
      'Processing: 20it [00:03, 10.76it/s]',
      'Processing: 40it [00:04, 11.60it/s]',
    ].join('\r')
    assert.equal(stripAnsiAndProgress(paddedTqdm), 'Processing: 40it [00:04, 11.60it/s]')

    const distinctTransfers = [
      'file-a.tar: 50MB [00:05, 10.0MB/s]',
      'file-b.tar: 80MB [00:08, 10.0MB/s]',
      'file-c.tar: 90MB [00:09, 10.0MB/s]',
    ].join('\r')
    assert.equal(stripAnsiAndProgress(distinctTransfers), distinctTransfers)

    // Same-label transfer records with counter resets MUST NOT collapse!
    const sameLabelResetTransfers = [
      'Upload: 50MB [00:05, 10.0MB/s]',
      'Upload: 20MB [00:02, 10.0MB/s]',
      'Upload: 80MB [00:08, 10.0MB/s]',
    ].join('\r')
    assert.equal(stripAnsiAndProgress(sameLabelResetTransfers), sameLabelResetTransfers)

    // Byte-scaled tqdm (`999B` -> `1.00kB`) MUST collapse cleanly!
    const unitScaledTqdm = [
      'Fetching: 512B [00:01, 512B/s]',
      'Fetching: 999B [00:02, 500B/s]',
      'Fetching: 1.00kB [00:03, 1.00kB/s]',
    ].join('\r')
    assert.equal(stripAnsiAndProgress(unitScaledTqdm), 'Fetching: 1.00kB [00:03, 1.00kB/s]')

    // Mixed decimal (MB) and binary (MiB) byte records MUST NOT merge as one tqdm stream!
    const mixedDecBin = [
      'Upload: 10MB [00:01, 10MB/s]',
      'Upload: 20MiB [00:02, 10MiB/s]',
      'Upload: 30MB [00:03, 10MB/s]',
    ].join('\r')
    assert.equal(stripAnsiAndProgress(mixedDecBin), mixedDecBin)

    // Non-progress bare-CR CSV/table lines containing percentages MUST NOT collapse!
    const pctRecords = 'svcA,99%\rsvcB,42%\rsvcC,100%'
    assert.equal(stripAnsiAndProgress(pctRecords), pctRecords)

    // Live activeSkillNames forwarded through compactColdCacheSurface prevents archiving a removed skill!
    const { session: staleSkillSess } = createFakeSession({ cwd: '/repo' })
    staleSkillSess.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })
    staleSkillSess.append('turn/start', { turn: 1 })
    staleSkillSess.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'catalog' }],
      source: { kind: 'skill-catalog', form: 'catalog', entries: [{ name: 'removed-skill', description: 'Was loaded' }, { name: 'kept-skill', description: 'Still loaded' }] },
    }), { surfaceOp: 'append' })
    const removedBlock = `<skill_content name="removed-skill">\n${'Rule body. '.repeat(140)}\n</skill_content>`
    const keptBlock = `<skill_content name="kept-skill">\n${'Kept body. '.repeat(140)}\n</skill_content>`
    const removedInvoc = staleSkillSess.append('user/message', createUserMessage({
      content: [{ type: 'text', text: removedBlock }],
      source: { kind: 'skill-invocation', name: 'removed-skill' },
    }), { surfaceOp: 'append' })
    const keptInvoc = staleSkillSess.append('user/message', createUserMessage({
      content: [{ type: 'text', text: keptBlock }],
      source: { kind: 'skill-invocation', name: 'kept-skill' },
    }), { surfaceOp: 'append' })
    staleSkillSess.append('turn/start', { turn: 2 })
    const staleTurn3 = staleSkillSess.append('turn/start', { turn: 3 })
    const liveCompact = compactColdCacheSurface(staleSkillSess, {
      beforeSeq: staleTurn3.seq,
      minSavingsTokens: 100,
      activeSkillNames: new Set(['kept-skill']),
      activeSkillContents: new Map([
        ['removed-skill', removedBlock],
        ['kept-skill', keptBlock],
      ]),
    })
    assert.equal(liveCompact.replaced.some(r => r.originalSeq === removedInvoc.seq), false, 'compactColdCacheSurface must forward activeSkillNames and NOT archive removed skill')
    assert.equal(liveCompact.replaced.some(r => r.originalSeq === keptInvoc.seq), true, 'compactColdCacheSurface should still archive currently active skill')

    // Empty activeSkillNames (e.g. `skill` tool disabled/masked or snapshot incomplete) archives ZERO skills.
    const { session: disabledSkillSess } = createFakeSession({ cwd: '/repo' })
    disabledSkillSess.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })
    disabledSkillSess.append('turn/start', { turn: 1 })
    disabledSkillSess.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'catalog' }],
      source: { kind: 'skill-catalog', form: 'catalog', entries: [{ name: 'kept-skill', description: 'Loaded' }] },
    }), { surfaceOp: 'append' })
    disabledSkillSess.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `<skill_content name="kept-skill">\n${'Rule body. '.repeat(140)}\n</skill_content>` }],
      source: { kind: 'skill-invocation', name: 'kept-skill' },
    }), { surfaceOp: 'append' })
    disabledSkillSess.append('turn/start', { turn: 2 })
    const disabledTurn3 = disabledSkillSess.append('turn/start', { turn: 3 })
    const disabledCompact = compactColdCacheSurface(disabledSkillSess, {
      beforeSeq: disabledTurn3.seq,
      minSavingsTokens: 100,
      activeSkillNames: new Set(),
    })
    assert.equal(disabledCompact.replaced.length, 0, 'empty activeSkillNames must block archiving all skills')
  })

  test('strips delivery/idempotency keys on replacement user/message, skips replace in dsh-adapter, and pins part seq for unique call_ids', () => {
    const { session, events } = createFakeSession({ cwd: '/repo' })
    session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'catalog' }],
      source: { kind: 'skill-catalog', form: 'catalog', entries: [{ name: 'deploy', description: 'Deploy checklist' }] },
    }), { surfaceOp: 'append' })
    const deployBlock = `<skill_content name="deploy">\n${'Step details. '.repeat(140)}\n</skill_content>`
    const invocEv = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: deployBlock }],
      source: {
        kind: 'skill-invocation',
        name: 'deploy',
        form: 'instructions',
        idempotencyKey: 'idem-turn-1',
        rpcId: 'rpc-turn-1',
        exchangeId: 'ex-turn-1',
        deliveryId: 'del-turn-1',
        turnId: 'turn-1',
      },
    }), { surfaceOp: 'append' })
    session.append('tool/call', { callId: 'call_0', name: 'read', arguments: JSON.stringify({ path: 'src/a.js' }) })
    const read1 = session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: 'call_0', content: [{ type: 'text', text: 'const a = 1;\n'.repeat(120) }], isError: false }),
    }, { surfaceOp: 'append' })
    session.append('tool/call', { callId: 'call_1', name: 'grep', arguments: JSON.stringify({ pattern: 'foo' }) })
    const grep1 = session.append('tool/result', {
      turn: 1,
      step: 2,
      message: createToolResultMessage({ callId: 'call_1', content: [{ type: 'text', text: 'src/a.js:1: foo\n'.repeat(250) }], isError: false }),
    }, { surfaceOp: 'append' })
    session.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'Turn 1 done' }] } }, { surfaceOp: 'append' })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    session.append('turn/start', { turn: 2 })
    session.append('tool/call', { callId: 'call_2', name: 'read', arguments: JSON.stringify({ path: 'src/a.js' }) })
    session.append('tool/result', {
      turn: 2,
      step: 1,
      message: createToolResultMessage({ callId: 'call_2', content: [{ type: 'text', text: 'const a = 2;\n'.repeat(120) }], isError: false }),
    }, { surfaceOp: 'append' })
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    const turn3 = session.append('turn/start', { turn: 3 })
    const result = compactColdCacheSurface(session, {
      beforeSeq: turn3.seq,
      minSavingsTokens: 100,
      recallScope: { partNumber: 1 },
      activeSkillNames: new Set(['deploy']),
      activeSkillContents: new Map([['deploy', deployBlock]]),
    })

    // 1. Replacement user/message strips transient delivery/idempotency keys while preserving skill metadata.
    const invocRep = result.replaced.find(r => r.originalSeq === invocEv.seq)
    assert.ok(invocRep, 'skill-invocation should be compacted')
    const repEvent = session.eventAt(invocRep.replacementSeq)
    assert.deepEqual(repEvent.data.source, { kind: 'skill-invocation', name: 'deploy', form: 'instructions', archived: true })

    // 2. Even if an older replacement event on disk still carried an idempotency key inside Turn 3,
    // inspectDeliveryStatusFromEvents MUST skip `surfaceOp: replace` and keep Turn 1 bound.
    const legacySyntheticReplace = {
      seq: events.length,
      type: 'user/message',
      surfaceOp: { op: 'replace', startSeq: invocEv.seq, endSeq: invocEv.seq },
      data: createUserMessage({
        content: [{ type: 'text', text: '[archived]' }],
        source: { kind: 'skill-invocation', name: 'deploy', idempotencyKey: 'idem-turn-1', rpcId: 'rpc-turn-1', archived: true },
      }),
    }
    const status = inspectDeliveryStatusFromEvents([...events, legacySyntheticReplace], { idempotencyKey: 'idem-turn-1' }, { liveStatus: 'running' })
    assert.equal(status.status, 'completed')
    assert.equal(status.turn, 1, 'replace user/message in Turn 3 must not rebind Turn 1 delivery to Turn 3')

    // 3. Unique short call_ids in Part 1 still pin `around: "part 1 #<seq>"` so later Part 2 call_0/call_1 reuse never collides.
    const readRep = result.replaced.find(r => r.originalSeq === read1.seq)
    const grepRep = result.replaced.find(r => r.originalSeq === grep1.seq)
    assert.ok(readRep && grepRep, 'superseded read and stale explore should both be compacted')
    assert.match(session.eventAt(readRep.replacementSeq).data.message.content[0].text, new RegExp(`read_own_chat\\(\\{ call_id: "call_0", around: "part 1 #${read1.seq}" \\}\\)`))
    assert.match(session.eventAt(grepRep.replacementSeq).data.message.content[0].text, new RegExp(`read_own_chat\\(\\{ call_id: "call_1", around: "part 1 #${grep1.seq}" \\}\\)`))
  })

  test('tracks working-directory/change per event seq so relative paths never falsely supersede across directories or ambiguous boundaries', () => {
    const { session } = createFakeSession({ cwd: '/ws/project-a' })
    // Mirror real DSH `canonicalHeader()` which never carries `cwd`.
    session.requestHeader = () => ({ config: {} })
    session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })

    const bigBody = 'export const data = "payload";\n'.repeat(120)

    // Turn 1 in /ws/project-a (eligible for compaction when Turn 3 & 4 are protected)
    session.append('turn/start', { turn: 1 })
    session.append('tool/call', { callId: 'a-pkg', name: 'read', arguments: JSON.stringify({ path: 'package.json' }) })
    const pkgA = session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: 'a-pkg', content: [{ type: 'text', text: bigBody }], isError: false }),
    }, { surfaceOp: 'append' })

    session.append('tool/call', { callId: 'a-same-1', name: 'read', arguments: JSON.stringify({ path: 'same.js' }) })
    const sameA1 = session.append('tool/result', {
      turn: 1,
      step: 2,
      message: createToolResultMessage({ callId: 'a-same-1', content: [{ type: 'text', text: bigBody }], isError: false }),
    }, { surfaceOp: 'append' })
    session.append('tool/call', { callId: 'a-same-2', name: 'read', arguments: JSON.stringify({ path: './same.js' }) })
    session.append('tool/result', {
      turn: 1,
      step: 3,
      message: createToolResultMessage({ callId: 'a-same-2', content: [{ type: 'text', text: `${bigBody}\n// v2` }], isError: false }),
    }, { surfaceOp: 'append' })

    session.append('tool/call', { callId: 'a-abs-1', name: 'read', arguments: JSON.stringify({ path: 'abs-target.js' }) })
    const absTargetA = session.append('tool/result', {
      turn: 1,
      step: 4,
      message: createToolResultMessage({ callId: 'a-abs-1', content: [{ type: 'text', text: bigBody }], isError: false }),
    }, { surfaceOp: 'append' })

    // Turn 2 switches working directory to /ws/project-b (still before cutoff = Turn 3)
    session.append('turn/start', { turn: 2 })
    session.append('working-directory/change', { cwd: '/ws/project-b' })
    session.append('tool/call', { callId: 'b-pkg-read', name: 'read', arguments: JSON.stringify({ path: 'package.json' }) })
    const pkgBRead = session.append('tool/result', {
      turn: 2,
      step: 1,
      message: createToolResultMessage({ callId: 'b-pkg-read', content: [{ type: 'text', text: bigBody }], isError: false }),
    }, { surfaceOp: 'append' })

    session.append('tool/call', { callId: 'b-ambig-1', name: 'read', arguments: JSON.stringify({ path: 'ambig.js' }) })
    const ambigB = session.append('tool/result', {
      turn: 2,
      step: 2,
      message: createToolResultMessage({ callId: 'b-ambig-1', content: [{ type: 'text', text: bigBody }], isError: false }),
    }, { surfaceOp: 'append' })

    // Turn 3 (protected): write package.json in /ws/project-b, then hit an ambiguous working-directory/change
    session.append('turn/start', { turn: 3 })
    session.append('tool/call', { callId: 'b-pkg-write', name: 'write', arguments: JSON.stringify({ path: 'package.json', content: '{}' }) })
    session.append('tool/result', {
      turn: 3,
      step: 1,
      message: createToolResultMessage({ callId: 'b-pkg-write', content: [{ type: 'text', text: 'Wrote package.json' }], isError: false }),
    }, { surfaceOp: 'append' })

    // Ambiguous/missing directory event clears effective cwd to undefined!
    session.append('working-directory/change', {})
    session.append('tool/call', { callId: 'ambig-read-2', name: 'read', arguments: JSON.stringify({ path: 'ambig.js' }) })
    session.append('tool/result', {
      turn: 3,
      step: 2,
      message: createToolResultMessage({ callId: 'ambig-read-2', content: [{ type: 'text', text: `${bigBody}\n// unknown dir` }], isError: false }),
    }, { surfaceOp: 'append' })

    // Explicit absolute path after ambiguous cwd still resolves unambiguously.
    session.append('tool/call', { callId: 'a-abs-2', name: 'read', arguments: JSON.stringify({ path: '/ws/project-a/abs-target.js' }) })
    session.append('tool/result', {
      turn: 3,
      step: 3,
      message: createToolResultMessage({ callId: 'a-abs-2', content: [{ type: 'text', text: `${bigBody}\n// abs v2` }], isError: false }),
    }, { surfaceOp: 'append' })

    // Turn 4 (current waking turn, protected)
    const turn4 = session.append('turn/start', { turn: 4 })
    const plan = planColdCacheCompaction(session, { beforeSeq: turn4.seq })

    assert.equal(plan.items.some(i => i.seq === pkgA.seq), false, '/ws/project-b read/write of package.json must NOT supersede /ws/project-a/package.json')
    assert.equal(plan.items.some(i => i.seq === ambigB.seq), false, 'relative read after ambiguous working-directory/change must NOT supersede earlier relative read')

    const sameAItem = plan.items.find(i => i.seq === sameA1.seq)
    assert.ok(sameAItem && sameAItem.reason === 'superseded-read', 'same-directory relative read must still supersede properly')
    assert.ok(sameAItem.replacementText.includes('a-same-2'))

    const pkgBItem = plan.items.find(i => i.seq === pkgBRead.seq)
    assert.ok(pkgBItem && pkgBItem.reason === 'superseded-read', 'later write of package.json in the SAME /ws/project-b directory must supersede earlier /ws/project-b read')
    assert.ok(pkgBItem.replacementText.includes('b-pkg-write'))

    const absItem = plan.items.find(i => i.seq === absTargetA.seq)
    assert.ok(absItem && absItem.reason === 'superseded-read', 'explicit absolute path read must still supersede matching file after ambiguous cwd')
    assert.ok(absItem.replacementText.includes('a-abs-2'))

    // Relative reads AFTER an ambiguous working-directory/change must also never falsely match each other.
    const { session: sAmbig } = createFakeSession({ cwd: '/ws/project-a' })
    sAmbig.requestHeader = () => ({ config: {} })
    sAmbig.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })
    sAmbig.append('turn/start', { turn: 1 })
    sAmbig.append('working-directory/change', { cwd: '' })
    sAmbig.append('tool/call', { callId: 'u-1', name: 'read', arguments: JSON.stringify({ path: 'package.json' }) })
    const u1 = sAmbig.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: 'u-1', content: [{ type: 'text', text: bigBody }], isError: false }),
    }, { surfaceOp: 'append' })
    sAmbig.append('turn/start', { turn: 2 })
    sAmbig.append('tool/call', { callId: 'u-2', name: 'read', arguments: JSON.stringify({ path: 'package.json' }) })
    sAmbig.append('tool/result', {
      turn: 2,
      step: 1,
      message: createToolResultMessage({ callId: 'u-2', content: [{ type: 'text', text: `${bigBody}\n// u2` }], isError: false }),
    }, { surfaceOp: 'append' })
    const sAmbigTurn3 = sAmbig.append('turn/start', { turn: 3 })
    const ambigPlan = planColdCacheCompaction(sAmbig, { beforeSeq: sAmbigTurn3.seq })
    assert.equal(ambigPlan.items.some(i => i.seq === u1.seq), false, 'relative reads with unknown cwd must never falsely match each other')
  })

  test('fails closed on skill archival unless live content matches byte-for-byte; edited skills (v1 -> v2 while idle) are never archived', async () => {
    const { renderSkillContent } = await import('@deepseek-ai/dsh-skill')

    // Verify renderCanonicalSkillContent matches upstream @deepseek-ai/dsh-skill byte-for-byte
    // across all SkillResourceBase variants (and fails closed on unknown kind).
    const variants = [
      { name: 'foo', provider: 'fs', resourceBase: { kind: 'directory', path: '/skills/foo' }, content: 'Rule v1.\n'.repeat(200) },
      { name: 'bar', provider: 'remote', resourceBase: { kind: 'url', url: 'https://example.com/skills/bar' }, content: 'Remote rules.\n'.repeat(200) },
      { name: 'baz', provider: 'pack', resourceBase: { kind: 'opaque', description: 'Bundled pack' }, content: 'Opaque rules.\n'.repeat(200) },
      { name: 'qux', provider: 'runtime', content: 'Runtime rules.\n'.repeat(200) },
    ]
    for (const def of variants) {
      assert.equal(renderCanonicalSkillContent(def), renderSkillContent(def))
    }
    assert.equal(renderCanonicalSkillContent({ name: 'bad', provider: 'fs', resourceBase: { kind: 'future' }, content: 'x' }), undefined)

    const { session } = createFakeSession({ cwd: '/repo' })
    session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })

    const fooV1 = renderSkillContent(variants[0])
    const fooV2 = renderSkillContent({ ...variants[0], content: 'Rule v2 (edited while idle).\n'.repeat(200) })
    const barV1 = renderSkillContent(variants[1])

    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'catalog' }],
      source: {
        kind: 'skill-catalog',
        form: 'catalog',
        entries: [
          { name: 'foo', description: 'Foo workflow' },
          { name: 'bar', description: 'Bar workflow' },
        ],
      },
    }), { surfaceOp: 'append' })

    // Turn 1 loads foo v1 via `skill` tool AND slash invocation, plus bar v1 via `skill` tool.
    session.append('tool/call', { callId: 'call-foo-1', name: 'skill', arguments: JSON.stringify({ name: 'foo' }) })
    const fooToolRes = session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: 'call-foo-1', content: [{ type: 'text', text: fooV1 }], isError: false }),
    }, { surfaceOp: 'append' })

    const fooSlash = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `Run foo check.\n${fooV1}` }],
      source: { kind: 'skill-invocation', name: 'foo', form: 'instructions' },
    }), { surfaceOp: 'append' })

    session.append('tool/call', { callId: 'call-bar-1', name: 'skill', arguments: JSON.stringify({ name: 'bar' }) })
    const barToolRes = session.append('tool/result', {
      turn: 1,
      step: 2,
      message: createToolResultMessage({ callId: 'call-bar-1', content: [{ type: 'text', text: barV1 }], isError: false }),
    }, { surfaceOp: 'append' })

    session.append('turn/start', { turn: 2 })
    const turn3 = session.append('turn/start', { turn: 3 })

    assert.deepEqual(
      [...collectCandidateSkillNames(session, { beforeSeq: turn3.seq })].sort(),
      ['bar', 'foo'],
    )

    // 1. Fail closed when neither matchesCurrentSkillContent nor activeSkillContents is provided (even with activeSkillNames!).
    const noVerifierPlan = planColdCacheCompaction(session, {
      beforeSeq: turn3.seq,
      activeSkillNames: new Set(['foo', 'bar']),
    })
    assert.equal(noVerifierPlan.items.length, 0, 'must fail closed without byte-for-byte content verification')

    // 2. Skill `foo` was edited from v1 -> v2 while idle; `bar` is unchanged.
    //    `foo` (both tool/result and skill-invocation) MUST NOT be archived; `bar` IS archived with read_own_chat anchor.
    const liveMap = new Map([
      ['foo', fooV2],
      ['bar', barV1],
    ])
    const planEdited = planColdCacheCompaction(session, {
      beforeSeq: turn3.seq,
      recallScope: { groupName: 'Ops', partNumber: 2 },
      matchesCurrentSkillContent: (name, archivedText) => liveMap.get(name) === archivedText,
    })
    assert.equal(planEdited.items.some(i => i.seq === fooToolRes.seq), false, 'edited skill tool/result (v1 -> v2) must NOT be archived')
    assert.equal(planEdited.items.some(i => i.seq === fooSlash.seq), false, 'edited skill-invocation (v1 -> v2) must NOT be archived')
    const barItem = planEdited.items.find(i => i.seq === barToolRes.seq)
    assert.ok(barItem && barItem.reason === 'skill-result', 'unchanged skill tool/result should be archived')
    assert.ok(barItem.replacementText.includes('Call skill("bar") to reload full instructions verbatim'))
    assert.ok(
      barItem.replacementText.includes(`read_own_chat({ group: "Ops", call_id: "call-bar-1", around: "part 2 #${barToolRes.seq}" })`),
      `archived skill tool/result must include exact read_own_chat recall anchor, got: ${barItem.replacementText}`,
    )

    // 3. Throwing verifier callback also fails closed safely.
    const throwingPlan = planColdCacheCompaction(session, {
      beforeSeq: turn3.seq,
      matchesCurrentSkillContent: () => { throw new Error('disk read failed') },
    })
    assert.equal(throwingPlan.items.length, 0, 'throwing verifier must fail closed')
  })

  test('parts.js cold-cache pre-step verifies live ctx.skills content via skillTool.output.render and preserves edited skills', async (t) => {
    const { renderSkillContent } = await import('@deepseek-ai/dsh-skill')
    const home = mkdtempSync(join(tmpdir(), 'dsb-parts-cold-skill-'))
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      workspaceId: 'ws-1',
      mainBotIds: ['b1'],
      revision: 1,
      bots: {
        b1: { id: 'b1', name: 'Builder', sessionId: 'cold-skill-sess', createdAt: 1, segments: [] },
      },
      rooms: {},
      exchanges: [],
      exchangeTurns: {},
      questions: {},
    }))

    const fooDefV1 = {
      name: 'foo',
      provider: 'fs',
      resourceBase: { kind: 'directory', path: '/skills/foo' },
      invocation: { modelInvocable: true, userInvocable: true },
      content: 'Foo version 1 rules. '.repeat(350),
    }
    const fooDefV2 = {
      ...fooDefV1,
      content: 'Foo version 2 EDITED rules. '.repeat(350),
    }
    const barDefV1 = {
      name: 'bar',
      provider: 'fs',
      resourceBase: { kind: 'directory', path: '/skills/bar' },
      invocation: { modelInvocable: true, userInvocable: true },
      content: 'Bar unchanged rules. '.repeat(350),
    }
    const fooV1Rendered = renderSkillContent(fooDefV1)
    const barV1Rendered = renderSkillContent(barDefV1)

    const liveDefs = new Map([
      ['foo', fooDefV2], // Edited while idle!
      ['bar', barDefV1], // Unchanged!
    ])
    let flushed = 0
    const ctx = fakeContext()
    const origToolsGet = ctx.tools?.get?.bind(ctx.tools)
    ctx.tools.get = name => (name === 'skill'
      ? { name: 'skill', output: { render: (_args, value) => [{ type: 'text', text: renderSkillContent(value) }] } }
      : origToolsGet?.(name))
    ctx.workingDirectory = { ensure: async () => '/repo', get: () => '/repo' }
    ctx.workspaceRegistry = {
      get: () => ({ id: 'ws-1', path: '/repo' }),
      resolveByPath: async () => ({ id: 'ws-1', path: '/repo' }),
      create: async () => ({ id: 'ws-1', path: '/repo' }),
    }
    ctx.skills = {
      snapshot: async () => ({
        complete: true,
        skills: [
          { name: 'foo', description: 'Foo', invocation: { modelInvocable: true, userInvocable: true } },
          { name: 'bar', description: 'Bar', invocation: { modelInvocable: true, userInvocable: true } },
        ],
      }),
      get: async name => liveDefs.get(name),
    }
    ctx.sessions = { ...ctx.sessions, flush: async () => { flushed += 1 } }
    ctx.sessionController = { page: async () => ({ records: [], hasMore: false }) }
    ctx.models = {
      ...ctx.models,
      resolveModelInfo: async () => ({ contextWindow: 128_000, maxOutputTokens: 8_192 }),
    }

    const rt = createRuntime(ctx, { home })
    t.after(async () => {
      await ctx.dispose()
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    })
    await rt.load()

    const { session } = createFakeSession({ cwd: '/repo' })
    session.id = 'cold-skill-sess'
    session.header.workspaceId = 'ws-1'
    session.requestHeader = () => ({ config: { provider: 'deepseek', model: 'deepseek-chat' } })
    session.deriveMessages = () => session.surface.nodes.map(seq => session.deriveEventMessage(session.eventAt(seq))).filter(Boolean)
    session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })

    // Turn 1 (old) loads foo v1 and bar v1 with well-formed assistant tool-call history.
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Load foo and bar skills.' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('assistant/message', {
      message: {
        role: 'assistant',
        content: [
          { type: 'tool-call', id: 'call-foo-live', name: 'skill', arguments: { name: 'foo' } },
          { type: 'tool-call', id: 'call-bar-live', name: 'skill', arguments: { name: 'bar' } },
        ],
        source: { provider: 'deepseek', model: 'deepseek-chat' },
      },
    }, { surfaceOp: 'append' })
    session.append('tool/call', { callId: 'call-foo-live', name: 'skill', arguments: JSON.stringify({ name: 'foo' }) })
    const fooRes = session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: 'call-foo-live', content: [{ type: 'text', text: fooV1Rendered }], isError: false }),
    }, { surfaceOp: 'append' })
    session.append('tool/call', { callId: 'call-bar-live', name: 'skill', arguments: JSON.stringify({ name: 'bar' }) })
    const barRes = session.append('tool/result', {
      turn: 1,
      step: 2,
      message: createToolResultMessage({ callId: 'call-bar-live', content: [{ type: 'text', text: barV1Rendered }], isError: false }),
    }, { surfaceOp: 'append' })
    session.append('assistant/message', {
      message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }], source: { provider: 'deepseek', model: 'deepseek-chat' } },
      usage: { inputTokens: 3_000, outputTokens: 100 },
    }, { surfaceOp: 'append' })
    session.append('turn/end', { turn: 1, reason: { kind: 'stop' } })

    // Turn 2 (protected)
    session.append('turn/start', { turn: 2 })
    session.append('assistant/message', {
      message: { role: 'assistant', content: [{ type: 'text', text: 'Ack.' }], source: { provider: 'deepseek', model: 'deepseek-chat' } },
      usage: { inputTokens: 3_500, outputTokens: 50 },
    }, { surfaceOp: 'append' })
    session.append('turn/end', { turn: 2, reason: { kind: 'stop' } })

    // Turn 3 (open waking turn — cold because last promptTokens < 8_000)
    session.append('turn/start', { turn: 3 })

    // Run the registered `agent/pre-step` listeners as a middleware chain.
    const chain = ctx.listeners.get('agent/pre-step') ?? []
    const payload = {
      agent: { id: 'cold-skill-sess', session, inbox: { nextStep: [], nextTurn: [] } },
      step: 1,
      messages: [],
      modelSelection: { provider: 'deepseek', model: 'deepseek-chat' },
      signal: new AbortController().signal,
    }
    const dispatch = async (idx) => {
      if (idx >= chain.length) return { kind: 'allow', messages: [] }
      return chain[idx](payload, () => dispatch(idx + 1))
    }
    await dispatch(0)

    assert.ok(flushed >= 1, 'cold-cache compaction should flush after archiving unchanged skill bar')
    assert.ok(session.surface.nodes.includes(fooRes.seq), 'edited skill foo (v1 -> v2) MUST remain intact on surface')
    assert.ok(!session.surface.nodes.includes(barRes.seq), 'unchanged skill bar (v1 === v1) SHOULD be archived')
    const surfaceTexts = session.surface.nodes.map(seq => session.deriveEventMessage(session.eventAt(seq))?.content?.[0]?.text ?? '')
    assert.ok(surfaceTexts.some(txt =>
      txt.includes('Skill "bar" archived')
      && txt.includes(`read_own_chat({ call_id: "call-bar-live", around: "part 1 #${barRes.seq}" })`),
    ), 'archived bar stub must include skill reload + exact read_own_chat recall anchor')
  })

  test('strict Cordis inject guard (throwing on direct ctx.skills/ctx.workingDirectory) works cleanly in both parts.js cold wakeup and skill-catalog-diff self-heal', async (t) => {
    const { renderSkillContent } = await import('@deepseek-ai/dsh-skill')
    const home = mkdtempSync(join(tmpdir(), 'dsb-cordis-inject-guard-'))
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      workspaceId: 'ws-1',
      mainBotIds: ['b1'],
      revision: 1,
      prefs: {},
      bots: { b1: { id: 'b1', sessionId: 'cordis-sess', name: 'Main', role: 'Main', instructions: '', createdAt: 1 } },
      rooms: {},
      exchanges: [],
      exchangeTurns: {},
      questions: {},
    }))

    const barDef = {
      name: 'bar',
      provider: 'fs',
      resourceBase: { kind: 'directory', path: '/skills/bar' },
      invocation: { modelInvocable: true, userInvocable: true },
      content: 'Bar unchanged workflow rules. '.repeat(350),
    }
    const barRendered = renderSkillContent(barDef)
    const services = new Map([
      ['workingDirectory', { ensure: async () => '/repo', get: () => '/repo' }],
      ['skills', {
        snapshot: async () => ({
          complete: true,
          skills: [{ name: 'bar', description: 'Bar live desc', invocation: { modelInvocable: true } }],
        }),
        get: async name => (name === 'bar' ? barDef : undefined),
      }],
    ])

    const ctx = fakeContext()
    const origToolsGet = ctx.tools?.get?.bind(ctx.tools)
    ctx.tools.get = name => (name === 'skill'
      ? { name: 'skill', output: { render: (_args, value) => [{ type: 'text', text: renderSkillContent(value) }] } }
      : origToolsGet?.(name))
    ctx.workspaceRegistry = {
      get: () => ({ id: 'ws-1', path: '/repo' }),
      resolveByPath: async () => ({ id: 'ws-1', path: '/repo' }),
      create: async () => ({ id: 'ws-1', path: '/repo' }),
    }
    // Emulate real Cordis strict inject proxy: direct property reads for uninjected
    // `skills` and `workingDirectory` MUST throw `without inject`, while `ctx.get(...)`
    // returns the optional service cleanly.
    const origGet = ctx.get?.bind(ctx)
    ctx.get = (name) => (services.has(name) ? services.get(name) : origGet?.(name))
    Object.defineProperty(ctx, 'skills', {
      configurable: true,
      get() { throw new Error('cannot get property "skills" without inject') },
    })
    Object.defineProperty(ctx, 'workingDirectory', {
      configurable: true,
      get() { throw new Error('cannot get property "workingDirectory" without inject') },
    })
    let flushed = 0
    ctx.sessions = { ...ctx.sessions, flush: async () => { flushed += 1 } }
    ctx.sessionController = { page: async () => ({ records: [], hasMore: false }) }
    ctx.models = { ...ctx.models, resolveModelInfo: async () => ({ contextWindow: 128_000, maxOutputTokens: 8_192 }) }

    const rt = createRuntime(ctx, { home })
    t.after(async () => {
      await ctx.dispose()
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    })
    await rt.load()

    // 1. Orphaned compactDiff self-heal in `skill-catalog-diff.js` MUST succeed without throwing `without inject`!
    const { session: orphanSess } = createFakeSession({ cwd: '/repo' })
    orphanSess.id = 'cordis-sess'
    orphanSess.header.workspaceId = 'ws-1'
    orphanSess.requestHeader = () => ({ config: { provider: 'deepseek', model: 'deepseek-chat' } })
    orphanSess.deriveMessages = () => orphanSess.surface.nodes.map(seq => orphanSess.deriveEventMessage(orphanSess.eventAt(seq))).filter(Boolean)
    orphanSess.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })
    orphanSess.append('turn/start', { turn: 1 })
    orphanSess.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'compact diff' }],
      source: { kind: 'skill-catalog', form: 'catalog', update: true, compactDiff: true, entries: [{ name: 'bar', description: 'Bar old desc' }] },
    }), { surfaceOp: 'append' })
    orphanSess.append('assistant/message', {
      message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c-bar', name: 'skill', arguments: { name: 'bar' } }], source: { provider: 'deepseek', model: 'deepseek-chat' } },
    }, { surfaceOp: 'append' })
    orphanSess.append('tool/call', { callId: 'c-bar', name: 'skill', arguments: JSON.stringify({ name: 'bar' }) })
    const barRes = orphanSess.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: 'c-bar', content: [{ type: 'text', text: barRendered }], isError: false }),
    }, { surfaceOp: 'append' })
    orphanSess.append('assistant/message', {
      message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }], source: { provider: 'deepseek', model: 'deepseek-chat' } },
      usage: { inputTokens: 3_000, outputTokens: 100 },
    }, { surfaceOp: 'append' })
    orphanSess.append('turn/end', { turn: 1, reason: { kind: 'stop' } })
    orphanSess.append('turn/start', { turn: 2 })
    orphanSess.append('assistant/message', {
      message: { role: 'assistant', content: [{ type: 'text', text: 'Ack.' }], source: { provider: 'deepseek', model: 'deepseek-chat' } },
      usage: { inputTokens: 3_500, outputTokens: 50 },
    }, { surfaceOp: 'append' })
    orphanSess.append('turn/end', { turn: 2, reason: { kind: 'stop' } })
    orphanSess.append('turn/start', { turn: 3 })

    const chain = ctx.listeners.get('agent/pre-step') ?? []
    const payload = {
      agent: { id: 'cordis-sess', session: orphanSess, inbox: { nextStep: [], nextTurn: [] } },
      step: 1,
      messages: [],
      modelSelection: { provider: 'deepseek', model: 'deepseek-chat' },
      signal: new AbortController().signal,
    }
    const dispatch = async (idx) => {
      if (idx >= chain.length) return { kind: 'allow', messages: [] }
      return chain[idx](payload, () => dispatch(idx + 1))
    }
    const decision = await dispatch(0)
    assert.ok(flushed >= 1, 'parts.js cold-cache compaction must NOT abort on uninjected ctx.skills/ctx.workingDirectory')
    assert.ok(!orphanSess.surface.nodes.includes(barRes.seq), 'verified skill bar must be archived via ctx.get("skills")')
    assert.ok(
      decision.messages.some(m => m.source?.restoredBaseline === true && m.content[0].text.includes('Bar live desc')),
      'skill-catalog-diff self-heal must restore baseline via ctx.get("skills") without throwing without inject',
    )
  })

  test('mutated session.header.cwd after working-directory/change never causes pre-change relative reads to collide with post-change relative reads', () => {
    // Simulate a host where `workingDirectory.set` mutated `session.header.cwd` to `/ws/project-b`!
    const { session } = createFakeSession({ cwd: '/ws/project-b' })
    const bigBody = 'export const data = "payload";\n'.repeat(80)
    session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })

    // Turn 1 (executed in original `/ws/project-a`, BEFORE working-directory/change)
    session.append('turn/start', { turn: 1 })
    session.append('tool/call', { callId: 'pre-pkg', name: 'read', arguments: JSON.stringify({ path: 'package.json' }) })
    const prePkg = session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: 'pre-pkg', content: [{ type: 'text', text: `${bigBody}\n// project-a` }], isError: false }),
    }, { surfaceOp: 'append' })
    session.append('tool/call', { callId: 'pre-same-1', name: 'read', arguments: JSON.stringify({ path: 'same.js' }) })
    const preSame1 = session.append('tool/result', {
      turn: 1,
      step: 2,
      message: createToolResultMessage({ callId: 'pre-same-1', content: [{ type: 'text', text: bigBody }], isError: false }),
    }, { surfaceOp: 'append' })
    session.append('tool/call', { callId: 'pre-same-2', name: 'read', arguments: JSON.stringify({ path: './same.js' }) })
    session.append('tool/result', {
      turn: 1,
      step: 3,
      message: createToolResultMessage({ callId: 'pre-same-2', content: [{ type: 'text', text: `${bigBody}\n// v2` }], isError: false }),
    }, { surfaceOp: 'append' })

    // Turn 2 switches working directory to `/ws/project-b` (same value as mutated `header.cwd`!)
    session.append('turn/start', { turn: 2 })
    session.append('working-directory/change', { cwd: '/ws/project-b' })
    session.append('tool/call', { callId: 'post-pkg', name: 'read', arguments: JSON.stringify({ path: 'package.json' }) })
    session.append('tool/result', {
      turn: 2,
      step: 1,
      message: createToolResultMessage({ callId: 'post-pkg', content: [{ type: 'text', text: `${bigBody}\n// project-b` }], isError: false }),
    }, { surfaceOp: 'append' })

    const turn3 = session.append('turn/start', { turn: 3 })
    const plan = planColdCacheCompaction(session, { beforeSeq: turn3.seq })
    assert.equal(plan.items.some(i => i.seq === prePkg.seq), false, 'post-change package.json MUST NOT supersede pre-change package.json even when header.cwd equals /ws/project-b')
    assert.equal(plan.items.some(i => i.seq === preSame1.seq && i.reason === 'superseded-read'), true, 'two relative reads both BEFORE working-directory/change must still supersede each other')
  })
})
