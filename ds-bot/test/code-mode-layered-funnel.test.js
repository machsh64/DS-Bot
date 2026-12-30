import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  CONTROL_PLANE_TOOLS,
  HOT_DATA_PLANE_TOOLS,
  SessionCatalogLock,
  buildSoftDirectCallNudge,
  classifyToolTier,
} from '../src/host/code-mode/catalog-lock.js'
import { capDisplayOutput, compactStructuredValue, safeJsonEncode } from '../src/host/code-mode/structured-truncate.js'
import { createLayeredCodeModeVariant } from '../dev/code-mode-bench/variant-layered.mjs'

test('structured-truncate stage 0 returns value unchanged when already within byte budget', () => {
  const payload = { ok: true, items: [1, 2, 3], url: 'https://example.com/a' }
  const res = compactStructuredValue(payload, 1024)
  assert.equal(res.stage, 0)
  assert.equal(res.compacted, false)
  assert.equal(res.value, payload)
  assert.equal(res.originalBytes, res.finalBytes)
  assert.deepEqual(JSON.parse(res.text), payload)
})

test('structured-truncate stage 1 shortens long prose strings while preserving short strings, URLs, paths, and IDs', () => {
  const longUrl = `https://example.com/api/v3/resources/${'segment/'.repeat(28)}item`
  const longAbsPath = `/workspace/projects/${'nested/'.repeat(26)}handler.js`
  const longRelPath = `ds-bot/src/host/code-mode/${'subdir/'.repeat(24)}module.js`
  const longReqId = `req_${'ab12cd34'.repeat(24)}`
  const longShaId = `sha256:${'0123456789abcdef'.repeat(6)}`
  const uuid = '550e8400-e29b-41d4-a716-446655440000'
  const shortNote = 'x'.repeat(160)
  const longProse = `HEAD_MARKER ${'verbose log output '.repeat(120)}TAIL_MARKER`

  const payload = {
    longUrl,
    longAbsPath,
    longRelPath,
    longReqId,
    longShaId,
    uuid,
    shortNote,
    longProse,
  }
  const budget = Buffer.byteLength(JSON.stringify({ ...payload, longProse: 'a'.repeat(160) }), 'utf8') + 64
  const res = compactStructuredValue(payload, budget)

  assert.equal(res.stage, 1)
  assert.equal(res.compacted, true)
  assert.ok(res.finalBytes <= budget)

  const parsed = JSON.parse(res.text)
  assert.equal(parsed.longUrl, longUrl)
  assert.equal(parsed.longAbsPath, longAbsPath)
  assert.equal(parsed.longRelPath, longRelPath)
  assert.equal(parsed.longReqId, longReqId)
  assert.equal(parsed.longShaId, longShaId)
  assert.equal(parsed.uuid, uuid)
  assert.equal(parsed.shortNote, shortNote)
  assert.ok(parsed.longProse.startsWith('HEAD_MARKER'))
  assert.ok(parsed.longProse.endsWith('TAIL_MARKER'))
  assert.match(parsed.longProse, /chars\]/)
  assert.ok(parsed.longProse.length < longProse.length)
})

test('structured-truncate stage 2 trims array middle and preserves first and last Promise.all results', () => {
  const results = Array.from({ length: 20 }, (_, i) => ({
    idx: i,
    status: 'ok',
    summary: `result-${i}-${'a'.repeat(120)}`,
  }))
  const fullBytes = Buffer.byteLength(JSON.stringify(results), 'utf8')
  const budget = Math.floor(fullBytes * 0.55)
  const res = compactStructuredValue(results, budget)

  assert.equal(res.stage, 2)
  assert.equal(res.compacted, true)
  assert.ok(res.finalBytes <= budget)

  const parsed = JSON.parse(res.text)
  assert.ok(Array.isArray(parsed))
  // First 3 and last 3 Promise.all elements must survive.
  assert.equal(parsed[0].idx, 0)
  assert.equal(parsed[1].idx, 1)
  assert.equal(parsed[2].idx, 2)
  assert.equal(parsed[parsed.length - 3].idx, 17)
  assert.equal(parsed[parsed.length - 2].idx, 18)
  assert.equal(parsed[parsed.length - 1].idx, 19)

  const marker = parsed.find(item => item && typeof item === 'object' && '__omittedItems' in item)
  assert.ok(marker, 'expected __omittedItems marker in middle of trimmed array')
  assert.ok(marker.__omittedItems > 0)
})

test('structured-truncate stage 2 uses string marker for string arrays', () => {
  const lines = Array.from({ length: 30 }, (_, i) => `row-${String(i).padStart(2, '0')}:${'z'.repeat(100)}`)
  const fullBytes = Buffer.byteLength(JSON.stringify(lines), 'utf8')
  const res = compactStructuredValue(lines, Math.floor(fullBytes * 0.45))

  assert.equal(res.stage, 2)
  const parsed = JSON.parse(res.text)
  assert.ok(parsed[0].startsWith('row-00:'))
  assert.ok(parsed[parsed.length - 1].startsWith('row-29:'))
  assert.ok(parsed.some(item => typeof item === 'string' && /omitted items/.test(item)))
})

test('structured-truncate stage 3 trims middle keys of wide objects and preserves first + last keys', () => {
  const wide = {}
  for (let i = 0; i < 40; i += 1) {
    wide[`field_${String(i).padStart(2, '0')}`] = `v${i}-${'k'.repeat(90)}`
  }
  const fullBytes = Buffer.byteLength(JSON.stringify(wide), 'utf8')
  const budget = Math.floor(fullBytes * 0.35)
  const res = compactStructuredValue(wide, budget)

  assert.equal(res.stage, 3)
  assert.equal(res.compacted, true)
  assert.ok(res.finalBytes <= budget)

  const parsed = JSON.parse(res.text)
  assert.equal(parsed.field_00, wide.field_00)
  assert.equal(parsed.field_39, wide.field_39)
  assert.ok(typeof parsed.__omittedKeys === 'number' && parsed.__omittedKeys > 0)
})

test('structured-truncate stage 4 collapses deeply nested structures and enforces strict UTF-8 byte ceiling', () => {
  const leafObj = { k1: 'alpha', k2: 'beta', k3: 'gamma', k4: 'delta', k5: 'epsilon' }
  const deep = {
    a: {
      b: {
        c: {
          d1: { ...leafObj },
          d2: { ...leafObj },
          d3: { ...leafObj },
          d4: ['x1', 'x2', 'x3', 'x4', 'x5'],
        },
        c2: {
          d1: { ...leafObj },
          d2: { ...leafObj },
        },
      },
    },
  }
  const resCollapsed = compactStructuredValue(deep, 180)
  assert.equal(resCollapsed.stage, 4)
  assert.ok(resCollapsed.finalBytes <= 180)
  assert.equal(Buffer.byteLength(resCollapsed.text, 'utf8'), resCollapsed.finalBytes)
  assert.match(resCollapsed.text, /\[(?:Object|Array) \(\d+ (?:keys|items)\)\]/)

  // Extreme budget with multi-byte UTF-8 CJK + emoji must strictly obey maxBytes >= 128 without splitting chars.
  const multibyte = { msg: '你好世界🚀'.repeat(400) }
  for (const budget of [128, 160, 200]) {
    const res = compactStructuredValue(multibyte, budget)
    assert.equal(res.stage, 4)
    assert.ok(Buffer.byteLength(res.text, 'utf8') <= budget, `exceeded budget ${budget}: ${res.finalBytes}`)
    assert.ok(!res.text.includes('\uFFFD'), 'split UTF-8 codepoint detected')
  }
})

test('structured-truncate keeps the ends of a result when the budget is nearly used up', () => {
  const items = Array.from({ length: 20 }, (_, i) => ({ id: `ID-${i}`, title: 'T'.repeat(80), url: `https://example.com/${'p'.repeat(150)}/${i}` }))
  for (const budget of [128, 200, 300, 400, 500]) {
    const { text, finalBytes } = compactStructuredValue(items, budget)
    assert.ok(finalBytes <= budget)
    assert.doesNotThrow(() => JSON.parse(text), `budget ${budget}`)
    assert.ok(text.includes('ID-0') && text.includes('/19'), `budget ${budget}: ${text}`)
  }
})

test('structured-truncate shortens other text before it breaks a long URL', () => {
  const url = `https://example.com/file?signature=${'a'.repeat(5000)}`
  const { text } = compactStructuredValue({ url, log: 'word '.repeat(20000) }, 16 * 1024)
  assert.equal(JSON.parse(text).url, url)
  // A URL that alone exceeds the budget still has to give way.
  assert.ok(compactStructuredValue({ url: `https://example.com/${'a'.repeat(50000)}` }, 4096).finalBytes <= 4096)
})

test('structured-truncate handles circular references and BigInt safely', () => {
  const obj = { id: 12345678901234567890n, pad: 'x'.repeat(300) }
  obj.self = obj
  const res = compactStructuredValue(obj, 200)
  assert.ok(res.finalBytes <= 200)
  assert.match(res.text, /Circular/)
})

test('structured-truncate keeps what toJSON() says while it shortens the rest', () => {
  const res = compactStructuredValue({ at: new Date(0), own: { toJSON: () => ({ id: 7 }) }, notes: 'word '.repeat(4000) }, 1024)
  assert.equal(res.stage, 1)
  assert.equal(res.value.at, '1970-01-01T00:00:00.000Z')
  assert.equal(res.value.own.id, 7)
})

test('structured-truncate writes an object that is used twice in full both times', () => {
  const meta = { repo: 'DS-Bot' }
  assert.equal(compactStructuredValue({ a: meta, b: meta }, 65536).text, '{"a":{"repo":"DS-Bot"},"b":{"repo":"DS-Bot"}}')

  const loop = { when: new Date(0), a: meta, b: meta }
  loop.self = loop
  assert.deepEqual(JSON.parse(safeJsonEncode(loop)), { when: '1970-01-01T00:00:00.000Z', a: meta, b: meta, self: '[Circular]' })
})

test('capDisplayOutput leaves <= 32 KiB untouched and preserves 24 KiB head + 8 KiB tail safely across UTF-8', () => {
  const small = 'hello'.repeat(100)
  assert.equal(capDisplayOutput(small), small)

  const headChunk = '前部内容😀'.repeat(2500) // > 24 KiB multi-byte
  const midChunk = '中间丢弃'.repeat(2000)
  const tailChunk = '尾部结果✅'.repeat(1000) // > 8 KiB multi-byte
  const huge = `${headChunk}${midChunk}${tailChunk}`
  const totalBytes = Buffer.byteLength(huge, 'utf8')

  const capped = capDisplayOutput(huge)
  assert.ok(!capped.includes('\uFFFD'), 'must not split multi-byte UTF-8 sequence')
  assert.ok(capped.startsWith('前部内容😀'))
  assert.ok(capped.endsWith('尾部结果✅'))

  const match = capped.match(/\[\.\.\. (\d+) bytes omitted from display \((\d+) bytes total\) \.\.\.\]/)
  assert.ok(match, `expected omission marker, got tail: ${capped.slice(-200)}`)
  const omittedBytes = Number(match[1])
  assert.equal(Number(match[2]), totalBytes)

  const sepIdx = capped.indexOf(`\n\n${match[0]}\n\n`)
  const actualHead = capped.slice(0, sepIdx)
  const actualTail = capped.slice(sepIdx + match[0].length + 4)
  assert.ok(Buffer.byteLength(actualHead, 'utf8') <= 24 * 1024)
  assert.ok(Buffer.byteLength(actualTail, 'utf8') <= 8 * 1024)
  assert.equal(
    Buffer.byteLength(actualHead, 'utf8') + omittedBytes + Buffer.byteLength(actualTail, 'utf8'),
    totalBytes,
  )
})

test('classifyToolTier maps control, hot-data, and long-tail tools accurately with disjoint sets', () => {
  for (const name of CONTROL_PLANE_TOOLS) {
    assert.equal(HOT_DATA_PLANE_TOOLS.has(name), false, `overlap on ${name}`)
    assert.equal(classifyToolTier(name), 'control')
    assert.equal(classifyToolTier({ name }), 'control')
  }
  for (const name of HOT_DATA_PLANE_TOOLS) {
    assert.equal(classifyToolTier(name), 'hot-data')
    assert.equal(classifyToolTier({ name }), 'hot-data')
  }
  const longTailSamples = [
    'mcp__github__list_prs',
    'browser_click',
    'office_render',
    'document_convert',
    'computer_click',
    'cua_act',
    'mail_read',
    'mail_search',
    'mail_list',
    'slack_post_message',
  ]
  for (const name of longTailSamples) {
    assert.equal(classifyToolTier(name), 'long-tail', `expected long-tail for ${name}`)
  }
  // Confirm key sunk real polling tools live in hot-data, not control.
  for (const sunk of ['list_bots', 'job_list', 'job_output', 'job_kill', 'wait_agent']) {
    assert.equal(classifyToolTier(sunk), 'hot-data')
  }
})

test('SessionCatalogLock keeps prefixHash frozen across late MCP arrivals and long-tail unlocks', () => {
  const lock = new SessionCatalogLock()
  let computeCalls = 0
  const first = lock.lockOrGet('s1', () => {
    computeCalls += 1
    return {
      mode: 'layered-v3',
      topLevelNames: ['run_code', 'tool_search', 'ask_user'],
      staticSdkText: 'declare const tools: { read(input: { path: string }): Promise<string> };',
    }
  })
  assert.equal(computeCalls, 1)

  // Late MCP arrival or mid-session settings change must NOT recompute or mutate locked prefix.
  const second = lock.lockOrGet('s1', () => {
    computeCalls += 1
    return {
      mode: 'hybrid',
      topLevelNames: ['run_code', 'tool_search', 'ask_user', 'mcp__late__tool'],
      staticSdkText: 'CHANGED SDK TEXT',
    }
  })
  assert.equal(computeCalls, 1)
  assert.deepEqual(second, first)
  assert.equal(second.prefixHash, first.prefixHash)
  assert.equal(lock.hasPendingChange('s1', 'hybrid'), true)
  assert.equal(lock.hasPendingChange('s1', 'layered-v3'), false)

  // Unlocking long-tail tools leaves prefixHash and topLevelNames completely unchanged.
  const added1 = lock.unlockTools('s1', ['mcp__github__get_pr', 'mcp__github__list_issues'])
  const added2 = lock.unlockTools('s1', ['mcp__github__get_pr', 'browser_click'])
  assert.deepEqual(added1, ['mcp__github__get_pr', 'mcp__github__list_issues'])
  assert.deepEqual(added2, ['browser_click'])
  assert.deepEqual(lock.unlockedTools('s1'), ['browser_click', 'mcp__github__get_pr', 'mcp__github__list_issues'])
  assert.equal(lock.get('s1').prefixHash, first.prefixHash)
  assert.deepEqual(lock.get('s1').topLevelNames, first.topLevelNames)

  // Session isolation: s2 has empty unlocked list.
  assert.deepEqual(lock.unlockedTools('s2'), [])

  // Invalidation on compaction boundary allows mode + catalog switch.
  assert.equal(lock.invalidateOnBoundary('s1', 'compaction'), true)
  assert.equal(lock.isLocked('s1'), false)
  assert.deepEqual(lock.unlockedTools('s1'), [])
  assert.equal(lock.lastInvalidation('s1').reason, 'compaction')

  const afterBoundary = lock.lockOrGet('s1', () => ({
    mode: 'hybrid',
    topLevelNames: ['run_code', 'tool_search', 'ask_user', 'mcp__late__tool'],
    staticSdkText: 'UPDATED SDK AFTER COMPACTION',
  }))
  assert.equal(afterBoundary.mode, 'hybrid')
  assert.notEqual(afterBoundary.prefixHash, first.prefixHash)
})

test('buildSoftDirectCallNudge emits exact concise 1-line reminder', () => {
  assert.equal(
    buildSoftDirectCallNudge('read', 'read'),
    '[code-mode] "read" is available inside run_code as tools.read(args). Next time batch it in run_code to save turns.',
  )
  assert.equal(
    buildSoftDirectCallNudge('mcp__github__get_pr', 'mcp.github.get_pr'),
    '[code-mode] "mcp__github__get_pr" is available inside run_code as tools.mcp.github.get_pr(args). Next time batch it in run_code to save turns.',
  )
})

test('variant-layered implements benchmark interface with prefix lock, namespace index, deltas, and soft nudges', () => {
  const variant = createLayeredCodeModeVariant()
  assert.equal(variant.id, 'layered-v3')
  assert.match(variant.label, /Variant D/)

  const baseTools = [
    { name: 'ask_user', description: 'Ask user', parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] } },
    { name: 'read', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
    { name: 'bash', description: 'Run shell', parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] } },
    { name: 'mcp__github__list_prs', description: 'List PRs', parameters: { type: 'object', properties: { repo: { type: 'string' } } } },
    { name: 'browser_click', description: 'Click element', parameters: { type: 'object', properties: { ref: { type: 'string' } } } },
  ]

  const p1 = variant.buildPromptAndSchemas(baseTools, { sessionId: 'bench-s1' })
  assert.ok(p1.topLevelNames.includes('ask_user'))
  assert.ok(p1.topLevelNames.includes('tool_search'))
  assert.ok(p1.topLevelNames.includes('run_code'))
  assert.ok(p1.topLevelNames.includes('wait_for_script'))
  assert.ok(!p1.topLevelNames.includes('read'))
  assert.ok(!p1.topLevelNames.includes('mcp__github__list_prs'))
  assert.match(p1.longTailIndex, /browser \(1 tool\)/)
  assert.match(p1.longTailIndex, /mcp\.github \(1 tool\)/)
  assert.match(p1.systemPrompt, /Promise\.all/)
  assert.match(p1.systemPrompt, /store\(key, value/)

  // Late MCP arrival does not bust session prefix hash.
  const expandedTools = [
    ...baseTools,
    { name: 'mcp__slack__send', description: 'Send slack', parameters: { type: 'object', properties: { text: { type: 'string' } } } },
  ]
  const p2 = variant.buildPromptAndSchemas(expandedTools, { sessionId: 'bench-s1', unlockLongTail: ['mcp__slack__send'] })
  assert.equal(p2.prefixHash, p1.prefixHash)
  assert.equal(p2.systemPrompt, p1.systemPrompt)
  assert.deepEqual(p2.topLevelNames, p1.topLevelNames)
  assert.deepEqual(p2.unlockedTools, ['mcp__slack__send'])

  const longTailDiff = variant.onToolCatalogChange(baseTools, expandedTools)
  assert.equal(longTailDiff.prefixInvalidated, false)
  assert.equal(longTailDiff.prefixStable, true)
  assert.equal(longTailDiff.deferredUntilBoundary, false)
  assert.equal(longTailDiff.delivery, 'tool-result-delta')
  assert.deepEqual(longTailDiff.addedLongTail, ['mcp__slack__send'])
  assert.match(longTailDiff.deltaText, /slack/)

  const hotDiff = variant.onToolCatalogChange(baseTools, [
    ...baseTools,
    { name: 'grep', description: 'Search files', parameters: { type: 'object', properties: { pattern: { type: 'string' } } } },
  ])
  assert.equal(hotDiff.prefixInvalidated, true)
  assert.equal(hotDiff.prefixStable, false)
  assert.equal(hotDiff.deferredUntilBoundary, false)
  assert.deepEqual(hotDiff.addedHotData, ['grep'])
  const describedAgain = variant.onToolCatalogChange(baseTools, baseTools.map(tool => (tool.name === 'read' ? { ...tool, description: 'Read a file.' } : tool)))
  assert.equal(describedAgain.prefixStable, true)
  assert.equal(describedAgain.deferredUntilBoundary, true)

  const prep = variant.prepareCode(`// @input: patch <<'EOF'\n+hello\nEOF\nconst [a, b] = await Promise.all([tools.read({ path: 'a' }), tools.read({ path: 'b' })])\nstore('last', { a, b })`)
  assert.equal(prep.inputs.patch, '+hello')
  assert.equal(prep.usesConcurrency, true)
  assert.equal(prep.usesStoreLoad, true)

  const controlCall = variant.describeDirectCall('ask_user')
  assert.equal(controlCall.softFallback, false)
  assert.equal(controlCall.nudge, null)

  const sunkCall = variant.describeDirectCall('mcp__github__list_prs')
  assert.equal(sunkCall.softFallback, true)
  assert.equal(sunkCall.dotPath, 'mcp.github.list_prs')
  assert.equal(
    sunkCall.nudge,
    '[code-mode] "mcp__github__list_prs" is available inside run_code as tools.mcp.github.list_prs(args). Next time batch it in run_code to save turns.',
  )
})
