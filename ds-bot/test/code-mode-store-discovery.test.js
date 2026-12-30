import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { ScriptSessionStore } from '../src/host/code-mode/session-store.js'
import {
  buildAllToolsList,
  buildToolCatalog,
  describeToolCatalog,
  renderNamespaceIndex,
  searchToolCatalog,
} from '../src/host/code-mode/discovery.js'
import { createPiCodeModeVariant } from '../dev/code-mode-bench/variant-pi.mjs'

const SAMPLE_TOOLS = [
  {
    name: 'read',
    description: 'Read UTF-8 text from a file. Supports optional line offset and limit for large files so callers can page safely.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative file path' },
        offset: { type: 'integer', description: '1-based start line' },
      },
      required: ['path'],
    },
  },
  {
    name: 'write',
    description: 'Write full UTF-8 content to a file.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Destination path' },
        content: { type: 'string', description: 'Content to write' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'bash',
    description: 'Execute a shell command.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command string' },
      },
      required: ['command'],
    },
  },
  {
    name: 'browser_click',
    description: 'Click an element in the active browser tab.',
    parameters: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector or ref' },
      },
      required: ['selector'],
    },
  },
  {
    name: 'office_render',
    description: 'Render an office document to preview images.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to office file' },
      },
      required: ['path'],
    },
  },
  {
    name: 'computer_screenshot',
    description: 'Capture a desktop screenshot.',
    parameters: {
      type: 'object',
      properties: {
        display: { type: 'integer', description: 'Display index' },
      },
    },
  },
  {
    name: 'cua_click',
    description: 'Click desktop coordinates.',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'number', description: 'X coordinate' },
        y: { type: 'number', description: 'Y coordinate' },
      },
      required: ['x', 'y'],
    },
  },
  {
    name: 'mail_search',
    description: 'Search mailbox messages by query.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query string' },
      },
      required: ['query'],
    },
  },
  {
    name: 'mcp__github__list_issues',
    description: 'List issues in a GitHub repository. Supports filtering by state, label, assignee, milestone, and sorting order for triage workflows.',
    parameters: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'owner/repo identifier' },
        state: { type: 'string', enum: ['open', 'closed', 'all'], description: 'Issue state filter' },
      },
      required: ['repo'],
    },
  },
  {
    name: 'mcp__github__get_issue',
    description: 'Get full details for a single GitHub issue.',
    parameters: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'owner/repo identifier' },
        number: { type: 'integer', description: 'Issue number' },
      },
      required: ['repo', 'number'],
    },
  },
  {
    name: 'mcp__slack__post_message',
    description: 'Post a message to a Slack channel.',
    parameters: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Channel ID' },
        text: { type: 'string', description: 'Message text' },
      },
      required: ['channel', 'text'],
    },
  },
  {
    name: 'list_connectors',
    description: 'List configured external connectors.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'delegate_work',
    description: 'Delegate work to another bot.',
    parameters: {
      type: 'object',
      properties: {
        bot: { type: 'string', description: 'Target bot name' },
        task: { type: 'string', description: 'Work instructions' },
      },
      required: ['bot', 'task'],
    },
  },
  {
    name: 'ask_user',
    description: 'Ask the user a question.',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string' },
      },
      required: ['question'],
    },
  },
  {
    name: 'run_code',
    description: 'Execute JavaScript in the sandbox.',
    parameters: {
      type: 'object',
      properties: {
        code: { type: 'string' },
      },
      required: ['code'],
    },
  },
]

describe('ScriptSessionStore', () => {
  test('commit persists values and returns detached JSON clones', () => {
    const store = new ScriptSessionStore()
    const tx = store.beginTransaction()

    const payload = { items: [1, 2, 3], meta: { ok: true } }
    tx.set('report', payload, 'Latest triage report')
    payload.items.push(99)

    assert.equal(store.get('report'), undefined)
    assert.deepEqual(tx.get('report'), { items: [1, 2, 3], meta: { ok: true } })

    const txRead = tx.get('report')
    txRead.meta.ok = false
    assert.equal(tx.get('report').meta.ok, true)

    tx.commit()
    assert.deepEqual(store.get('report'), { items: [1, 2, 3], meta: { ok: true } })

    const storeRead = store.get('report')
    storeRead.items.push(42)
    assert.deepEqual(store.get('report').items, [1, 2, 3])

    const keys = store.keys()
    assert.equal(keys.length, 1)
    assert.equal(keys[0].key, 'report')
    assert.equal(keys[0].desc, 'Latest triage report')
    assert.equal(typeof keys[0].bytes, 'number')
    assert.equal(typeof keys[0].updatedAt, 'number')

    const stats = store.stats()
    assert.equal(stats.keyCount, 1)
    assert.equal(stats.totalBytes, keys[0].bytes)
    assert.equal(stats.maxTotalBytes, 16 * 1024 * 1024)
  })

  test('rollback discards all writes and preserves committed state', () => {
    const store = new ScriptSessionStore()
    const tx1 = store.beginTransaction()
    tx1.set('keep', { v: 1 }, 'kept')
    tx1.set('modify', 'before')
    tx1.set('removeMe', true)
    tx1.commit()

    const tx2 = store.beginTransaction()
    tx2.set('modify', 'after')
    tx2.set('newKey', [1, 2, 3])
    tx2.delete('removeMe')
    assert.equal(tx2.get('modify'), 'after')
    assert.equal(tx2.get('removeMe'), undefined)
    assert.deepEqual(tx2.keys().map(k => k.key), ['keep', 'modify', 'newKey'])

    tx2.rollback()
    assert.deepEqual(store.get('keep'), { v: 1 })
    assert.equal(store.get('modify'), 'before')
    assert.equal(store.get('removeMe'), true)
    assert.equal(store.get('newKey'), undefined)
    assert.deepEqual(store.keys().map(k => k.key), ['keep', 'modify', 'removeMe'])
  })

  test('settled transaction rejects further mutations', () => {
    const store = new ScriptSessionStore()
    const tx1 = store.beginTransaction()
    tx1.set('a', 1)
    tx1.commit()
    assert.throws(() => tx1.set('b', 2))
    assert.throws(() => tx1.delete('a'))
    assert.throws(() => tx1.commit())
    assert.throws(() => tx1.rollback())

    const tx2 = store.beginTransaction()
    tx2.rollback()
    assert.throws(() => tx2.set('c', 3))
    assert.throws(() => tx2.commit())
  })

  test('setting undefined deletes key and respects rollback/commit', () => {
    const store = new ScriptSessionStore()
    const tx1 = store.beginTransaction()
    tx1.set('temp', 'value')
    tx1.commit()

    const txAbort = store.beginTransaction()
    txAbort.set('temp', undefined)
    assert.equal(txAbort.get('temp'), undefined)
    txAbort.rollback()
    assert.equal(store.get('temp'), 'value')

    const txCommit = store.beginTransaction()
    txCommit.set('temp', undefined)
    txCommit.commit()
    assert.equal(store.get('temp'), undefined)
    assert.equal(store.stats().keyCount, 0)
    assert.equal(store.stats().totalBytes, 0)
  })

  test('enforces maxEntryBytes, maxTotalBytes, and maxKeys including UTF-8 bytes', () => {
    const store = new ScriptSessionStore({
      maxEntryBytes: 20,
      maxTotalBytes: 30,
      maxKeys: 2,
    })
    const tx = store.beginTransaction()

    // Each Chinese character is 3 UTF-8 bytes, plus 2 quotes = 20 bytes for 6 chars.
    assert.throws(() => tx.set('big', '你好世界你好啊'), RangeError)
    assert.equal(tx.get('big'), undefined)

    tx.set('a', '你好世界你好') // 20 bytes
    assert.throws(() => tx.set('b', '1234567890'), RangeError) // +12 > 30
    tx.set('b', '12345678') // +10 == 30
    assert.throws(() => tx.set('c', '1'), RangeError) // maxKeys exceeded

    // Updating an existing key within budget succeeds.
    tx.set('a', 'hi')
    assert.equal(tx.get('a'), 'hi')
    tx.commit()
    assert.equal(store.stats().keyCount, 2)
    assert.equal(store.stats().totalBytes, Buffer.byteLength('"hi"', 'utf8') + Buffer.byteLength('"12345678"', 'utf8'))
  })

  test('re-validates budgets when committing overlapping transactions', () => {
    const store = new ScriptSessionStore({ maxTotalBytes: 20, maxKeys: 2 })
    const txA = store.beginTransaction()
    const txB = store.beginTransaction()

    txA.set('a', '1234567890') // 12 bytes
    txB.set('b', '1234567890') // 12 bytes

    txA.commit()
    assert.throws(() => txB.commit(), RangeError)
    assert.equal(store.get('a'), '1234567890')
    assert.equal(store.get('b'), undefined)
  })

  test('rejects prototype pollution keys and non-JSON values', () => {
    const store = new ScriptSessionStore()
    const tx = store.beginTransaction()

    for (const badKey of ['__proto__', 'constructor', 'prototype', '', 123, null]) {
      assert.throws(() => tx.set(badKey, 'x'), TypeError)
    }
    assert.throws(() => tx.delete('__proto__'), TypeError)
    assert.equal(store.get('__proto__'), undefined)
    assert.equal(tx.get('constructor'), undefined)

    const circular = {}
    circular.self = circular
    assert.throws(() => tx.set('circ', circular), TypeError)
    assert.throws(() => tx.set('big', 10n), TypeError)
  })

  test('applies redact function to stored values and descriptions safely', () => {
    const redact = s => s.replace(/sk-[A-Za-z0-9]+/g, '[REDACTED]')
    const store = new ScriptSessionStore({ redact })
    const tx = store.beginTransaction()
    tx.set('cfg', { key: 'sk-abc123XYZ', note: 'ok' }, 'token sk-secret999')
    tx.commit()

    assert.deepEqual(store.get('cfg'), { key: '[REDACTED]', note: 'ok' })
    assert.equal(store.keys()[0].desc, 'token [REDACTED]')

    // Even a redactor returning unescaped quotes keeps JSON valid.
    const quoteStore = new ScriptSessionStore({
      redact: s => s.replace(/SECRET/g, '"MASKED"'),
    })
    const tx2 = quoteStore.beginTransaction()
    tx2.set('k', { v: 'before SECRET after' })
    tx2.commit()
    assert.deepEqual(quoteStore.get('k'), { v: 'before "MASKED" after' })
  })

  test('snapshot, restore, and clear preserve isolation and reject bad snapshots', () => {
    const store = new ScriptSessionStore({ maxEntryBytes: 100, maxTotalBytes: 200 })
    const tx = store.beginTransaction()
    tx.set('x', { n: 1 }, 'first')
    tx.set('y', [2, 3], 'second')
    tx.commit()

    const snap = store.snapshot()
    store.clear()
    assert.equal(store.stats().keyCount, 0)
    assert.equal(store.stats().totalBytes, 0)

    store.restore(snap)
    assert.deepEqual(store.get('x'), { n: 1 })
    assert.deepEqual(store.get('y'), [2, 3])
    assert.equal(store.keys().length, 2)

    // Invalid snapshot leaves existing store intact.
    assert.throws(() => store.restore({ entries: [{ key: '__proto__', json: '{}' }] }))
    assert.throws(() => store.restore({ entries: [{ key: 'z', json: '{bad json' }] }))
    assert.deepEqual(store.get('x'), { n: 1 })
  })

  test('renderSummary is concise, returns empty when empty, and respects maxChars', () => {
    const store = new ScriptSessionStore()
    assert.equal(store.renderSummary(), '')

    const tx = store.beginTransaction()
    for (let i = 0; i < 10; i++) {
      tx.set(`key_${i}`, { data: `value_${i}` }, `Stored analysis item number ${i}`)
    }
    tx.commit()

    const full = store.renderSummary(2000)
    assert.match(full, /^Stored session keys \(10 keys,/)
    assert.match(full, /- key_0 \(/)
    assert.match(full, /Stored analysis item number 9/)

    const capped = store.renderSummary(180)
    assert.ok(capped.length <= 180)
    assert.match(capped, /\(\+\d+ more\)/)
  })
})

describe('discovery.js', () => {
  test('buildToolCatalog is deterministic and classifies namespaces accurately', () => {
    const catalogA = buildToolCatalog(SAMPLE_TOOLS, { mode: 'code-only' })
    const catalogB = buildToolCatalog(SAMPLE_TOOLS.slice().reverse(), { mode: 'code-only' })
    assert.deepEqual(catalogA, catalogB)

    const byName = new Map(catalogA.map(entry => [entry.name, entry]))
    assert.equal(byName.get('read').namespace, 'core')
    assert.equal(byName.get('bash').namespace, 'core')
    assert.equal(byName.get('mcp__github__list_issues').namespace, 'mcp.github')
    assert.equal(byName.get('mcp__github__list_issues').dotPath, 'mcp.github.list_issues')
    assert.equal(byName.get('mcp__slack__post_message').namespace, 'mcp.slack')
    assert.equal(byName.get('browser_click').namespace, 'browser')
    assert.equal(byName.get('office_render').namespace, 'office')
    assert.equal(byName.get('computer_screenshot').namespace, 'computer')
    assert.equal(byName.get('cua_click').namespace, 'computer')
    assert.equal(byName.get('mail_search').namespace, 'mail')
    assert.equal(byName.get('delegate_work').namespace, 'team')
    assert.equal(byName.get('list_connectors').namespace, 'connectors')
    assert.equal(byName.get('ask_user').namespace, 'other')

    for (const entry of catalogA) {
      assert.ok(entry.summary.length <= 120)
      assert.deepEqual(Object.keys(entry).sort(), ['dotPath', 'name', 'namespace', 'schema', 'summary'])
    }
  })

  test('buildAllToolsList emits minimal ALL_TOOLS entries capped at 120 chars', () => {
    const catalog = buildToolCatalog(SAMPLE_TOOLS, { mode: 'script' })
    const allTools = buildAllToolsList(catalog)
    assert.equal(allTools.length, catalog.length)
    for (const item of allTools) {
      assert.deepEqual(Object.keys(item).sort(), ['description', 'name', 'namespace', 'path'])
      assert.ok(item.description.length <= 120)
    }
  })

  test('searchToolCatalog ranks exact, leaf, namespace, prefix, and token matches', () => {
    const catalog = buildToolCatalog(SAMPLE_TOOLS, { mode: 'script' })

    const exact = searchToolCatalog(catalog, 'mcp.github.get_issue')
    assert.equal(exact.matches[0].name, 'mcp__github__get_issue')

    const leaf = searchToolCatalog(catalog, 'list_issues')
    assert.equal(leaf.matches[0].name, 'mcp__github__list_issues')

    const nsFiltered = searchToolCatalog(catalog, 'issue', { namespace: 'mcp.github', limit: 1 })
    assert.equal(nsFiltered.total, 2)
    assert.equal(nsFiltered.matches.length, 1)

    const empty = searchToolCatalog(catalog, '', { limit: 3 })
    assert.equal(empty.total, catalog.length)
    assert.equal(empty.matches.length, 3)

    const none = searchToolCatalog(catalog, 'zzznonexistenttool')
    assert.equal(none.total, 0)
    assert.deepEqual(none.matches, [])
  })

  test('describeToolCatalog resolves raw name, dotPath, namespace, and reports misses', () => {
    const catalog = buildToolCatalog(SAMPLE_TOOLS, { mode: 'script' })

    const byRaw = describeToolCatalog(catalog, 'mcp__github__list_issues')
    assert.match(byRaw, /list_issues\(/)
    assert.match(byRaw, /repo: string/)
    assert.match(byRaw, /state\?: "open" \| "closed" \| "all"/)
    assert.match(byRaw, /\[sha256:/)

    const byPath = describeToolCatalog(catalog, 'browser_click')
    assert.match(byPath, /browser_click\(/)
    assert.match(byPath, /selector: string/)

    const byNs = describeToolCatalog(catalog, 'mcp.github')
    assert.match(byNs, /get_issue\(/)
    assert.match(byNs, /list_issues\(/)

    const mixed = describeToolCatalog(catalog, ['mcp.slack', 'missing_tool'])
    assert.match(mixed, /post_message\(/)
    assert.match(mixed, /Not found: missing_tool/)

    assert.equal(describeToolCatalog(catalog, 'nope'), 'No tools matched: nope.')
  })

  test('renderNamespaceIndex is deterministic and ultra-lean for 60+ MCP tools', () => {
    const manyTools = [...SAMPLE_TOOLS]
    for (let i = 0; i < 60; i++) {
      const server = i < 20 ? 'github' : (i < 40 ? 'linear' : 'notion')
      manyTools.push({
        name: `mcp__${server}__action_${String(i).padStart(2, '0')}`,
        description: `Perform action ${i} on ${server} with detailed documentation about pagination and filters.`,
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Entity identifier' },
            limit: { type: 'integer', description: 'Page size' },
          },
          required: ['id'],
        },
      })
    }

    const indexA = renderNamespaceIndex(manyTools, { maxSamplesPerNamespace: 4 })
    const indexB = renderNamespaceIndex(manyTools.slice().reverse(), { maxSamplesPerNamespace: 4 })
    assert.equal(indexA, indexB)
    assert.match(indexA, /- mcp\.github \(22 tools\): /)
    assert.match(indexA, /- mcp\.linear \(20 tools\): /)
    assert.match(indexA, /- mcp\.notion \(20 tools\): /)
    assert.match(indexA, /- browser \(1 tool\): browser_click$|- browser \(1 tool\): browser_click\n/)
    assert.ok(Buffer.byteLength(indexA, 'utf8') < 700, `Expected compact index, got ${indexA.length} chars`)
  })
})

describe('variant-pi', () => {
  test('builds lean system prompt with namespace index, ALL_TOOLS, and session summary', () => {
    const variant = createPiCodeModeVariant()
    assert.equal(variant.id, 'pi-codemode')
    assert.match(variant.label, /Variant C/)

    const store = new ScriptSessionStore()
    const tx = store.beginTransaction()
    tx.set('issues', [{ id: 1 }], 'Open GitHub issues')
    tx.commit()

    const built = variant.buildPromptAndSchemas(SAMPLE_TOOLS, { sessionStore: store })
    assert.match(built.systemPrompt, /ALL_TOOLS/)
    assert.match(built.systemPrompt, /tools\.search/)
    assert.match(built.systemPrompt, /tools\.describe/)
    assert.match(built.systemPrompt, /store\(/)
    assert.match(built.systemPrompt, /- mcp\.github \(2 tools\):/)
    assert.match(built.systemPrompt, /Stored session keys \(1 key,/)
    assert.ok(built.allTools.length > 0)
    assert.ok(built.directTools.some(t => t.name === 'ask_user'))
    assert.ok(built.directTools.some(t => t.name === 'run_code'))
    assert.ok(!built.directTools.some(t => t.name === 'mcp__github__list_issues'))
    // Sent with every request, so they count even when the measured tools do not include them.
    const sent = variant.buildPromptAndSchemas(SAMPLE_TOOLS.filter(t => t.name !== 'run_code')).toolSchemas.map(t => t.name)
    assert.deepEqual(sent.filter(name => name === 'run_code' || name === 'wait_for_script'), ['run_code', 'wait_for_script'])
  })

  test('prepareCode supports // @options: and // @input: heredocs', () => {
    const variant = createPiCodeModeVariant()
    const raw = [
      '// @options: {"startInBackground": true, "timeoutMs": 5000}',
      "// @input: body <<'END'",
      'hello world',
      'END',
      'text(inputs.body)',
    ].join('\n')

    const prepared = variant.prepareCode(raw)
    assert.deepEqual(prepared.options, { startInBackground: true, timeoutMs: 5000 })
    assert.equal(prepared.control.startInBackground, true)
    assert.equal(prepared.inputs.body, 'hello world')
    assert.match(prepared.code, /text\(inputs\.body\)/)

    assert.throws(() => variant.prepareCode('// @options: not-json\ntext("x")'))
    assert.throws(() => variant.prepareCode('const x = 1\n// @options: {}\ntext(x)'))
  })

  test('onToolCatalogChange reports added/changed/removed tools and describeDirectCall works', () => {
    const variant = createPiCodeModeVariant()
    const next = SAMPLE_TOOLS
      .filter(t => t.name !== 'mcp__slack__post_message')
      .map(t => (t.name === 'browser_click' ? { ...t, description: 'Click an element (v2).' } : t))
      .concat([{
        name: 'mcp__linear__list_teams',
        description: 'List Linear teams.',
        parameters: { type: 'object', properties: {} },
      }])

    const diff = variant.onToolCatalogChange(SAMPLE_TOOLS, next)
    assert.deepEqual(diff.added, ['mcp__linear__list_teams'])
    assert.deepEqual(diff.changed, ['browser_click'])
    assert.deepEqual(diff.removed, ['mcp__slack__post_message'])
    assert.match(diff.deltaPrompt, /list_teams\(/)
    assert.match(diff.deltaPrompt, /browser_click\(/)
    assert.match(diff.deltaPrompt, /Removed tools: mcp__slack__post_message/)

    assert.match(variant.describeDirectCall('run_code').description, /ALL_TOOLS/)
    assert.match(variant.describeDirectCall('mcp__linear__list_teams').description, /mcp\.linear\.list_teams/)
    // The benchmark asks all variants alike: which tools answer at top level, and what tools.search() finds.
    assert.equal(variant.describeDirectCall('ask_user').topLevel, true)
    assert.equal(variant.describeDirectCall('mcp__linear__list_teams').topLevel, false)
    assert.deepEqual(variant.searchTools('linear teams').matches.map(tool => tool.name), ['mcp__linear__list_teams'])
    assert.match(variant.describeTools('mcp.linear'), /list_teams\(/)
  })
})
