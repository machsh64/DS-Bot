import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_GLOBAL_HELD_BYTES,
  ScriptWorkerPool,
} from '../src/host/code-mode/sandbox-host.js'
import {
  TAINT_SENTINEL,
  dryRunScript,
} from '../src/host/code-mode/dry-run.js'

const SAMPLE_BINDINGS = [
  { path: ['read'], toolName: 'read', dotPath: 'read' },
  { path: ['write'], toolName: 'write', dotPath: 'write' },
  { path: ['glob'], toolName: 'glob', dotPath: 'glob' },
  { path: ['grep'], toolName: 'grep', dotPath: 'grep' },
  { path: ['apply_patch'], toolName: 'apply_patch', dotPath: 'apply_patch' },
  { path: ['mcp', 'demo', 'query'], toolName: 'mcp__demo__query', dotPath: 'mcp.demo.query' },
]

const SAMPLE_SCHEMAS = new Map([
  ['read', {
    type: 'object',
    required: ['file_path'],
    additionalProperties: false,
    properties: {
      file_path: { type: 'string' },
      offset: { type: 'integer' },
      limit: { type: 'integer' },
      encoding: { type: 'string', enum: ['utf8', 'latin1'] },
    },
  }],
  ['write', {
    type: 'object',
    required: ['file_path', 'content'],
    additionalProperties: false,
    properties: {
      file_path: { type: 'string' },
      content: { type: 'string' },
      mode: { const: 'overwrite' },
      tags: { type: 'array', items: { type: 'string' } },
      meta: {
        type: 'object',
        required: ['author'],
        additionalProperties: false,
        properties: {
          author: { type: 'string' },
          retries: { type: 'number' },
        },
      },
    },
  }],
  ['glob', {
    type: 'object',
    required: ['pattern'],
    properties: {
      pattern: { type: 'string' },
      cwd: { type: 'string' },
    },
  }],
  ['grep', {
    type: 'object',
    required: ['pattern'],
    properties: {
      pattern: { type: 'string' },
      path: { type: 'string' },
    },
  }],
  ['apply_patch', {
    type: 'object',
    required: ['patch'],
    additionalProperties: false,
    properties: {
      patch: { type: 'string' },
    },
  }],
  ['mcp__demo__query', {
    type: 'object',
    required: ['sql'],
    additionalProperties: false,
    properties: {
      sql: { type: 'string' },
      limit: { type: 'integer' },
    },
  }],
])

describe('code-mode dynamic taint-tracking dry-run oracle', () => {
  const pool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 400 })
  after(() => {
    pool.dispose()
  })

  it('ranks searchTools() like the real run, so it checks the tool the script will call', async () => {
    const named = (name, namespace, description) => ({ name, path: name, namespace, description })
    const catalog = [
      named('add_reaction', 'chat', 'React to an issue or a message'),
      named('create_page', 'notes', 'Create a page'),
      named('issue_create', 'tracker', 'Open a ticket'),
    ]
    const bindings = catalog.map(({ name }) => ({ path: [name], toolName: name, dotPath: name }))
    for (const query of ['create issue', 'issue', 'page', 'open a ticket', '']) {
      const code = `const { matches } = searchTools(${JSON.stringify(query)})\nawait tools[matches[0].path]({})`
      const called = []
      const live = await pool.run({ code, bindings, catalog, onToolCall: async ({ toolName }) => { called.push(toolName); return { value: null } } }).result
      assert.equal(live.status, 'completed', JSON.stringify(live.error))
      const dry = await dryRunScript({ workerPool: pool, code, bindings, catalog, toolSchemas: new Map() })
      assert.deepEqual(dry.calls.map(call => call.toolName), called, `query "${query}"`)
    }
  })

  it('knows the saved store keys until the script changes the store itself', async () => {
    const bindings = [{ path: ['read'], toolName: 'read', dotPath: 'read' }]
    const toolSchemas = new Map([['read', { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] }]])
    const dry = (code, storeKeysMeta) => dryRunScript({ workerPool: pool, code, bindings, toolSchemas, ...(storeKeysMeta ? { storeKeysMeta } : {}) })
    const saved = [{ key: 'a', bytes: 1, desc: '' }]
    const wrongWhenEmpty = 'if (storeKeys().length === 0) await tools.read({ file_path: 1 })'
    assert.equal((await dry(wrongWhenEmpty, [])).ok, false, 'an empty store is known to be empty')
    assert.equal((await dry(wrongWhenEmpty, saved)).ok, true)
    // By the time the real run lists it the key exists, so the call must not be refused.
    const listsItsOwn = 'store("b", 1); await tools.read({ file_path: storeKeys().find(item => item.key === "b")?.key })'
    assert.equal((await dry(listsItsOwn, [])).ok, true)
    assert.equal((await dry(listsItsOwn, saved)).ok, true)
    assert.equal((await dry('await tools.read({ file_path: storeKeys()[0]?.key })')).ok, true, 'without the list nothing is claimed')
  })

  it('answers tool_search() inside a script, in the real run and the dry run alike', async () => {
    const catalog = [
      { name: 'mcp__github__get_issue', path: 'mcp.github.get_issue', namespace: 'mcp.github', description: 'Get an issue' },
      { name: 'mcp__github__list_issues', path: 'mcp.github.list_issues', namespace: 'mcp.github', description: 'List issues' },
      { name: 'read', path: 'read', namespace: 'core', description: 'Read a file' },
    ]
    const toolDocs = { mcp__github__get_issue: 'DOC get', mcp__github__list_issues: 'DOC list', read: 'DOC read' }
    const bindings = [{ path: ['echo'], toolName: 'echo', dotPath: 'echo' }]
    const ask = async (input) => {
      const code = `await tools.echo({ doc: await tool_search(${JSON.stringify(input)}) })`
      const real = []
      const live = await pool.run({ code, bindings, catalog, toolDocs, onToolCall: async ({ input: sent }) => { real.push(sent); return null } }).result
      assert.equal(live.status, 'completed', JSON.stringify(live.error))
      const dry = await dryRunScript({ workerPool: pool, code, bindings, catalog, toolDocs, toolSchemas: new Map() })
      assert.deepEqual(dry.calls.map(call => call.input.value), real)
      return real[0].doc
    }
    const both = await ask({ query: 'issue', namespace: 'mcp.github' })
    assert.match(both, /^Found 2 of 2 matching tool\(s\) \(ready to call in this script\):\n- mcp\.github\./)
    assert.ok(both.includes('DOC get') && both.includes('DOC list') && !both.includes('DOC read'))
    assert.match(await ask('list_issues'), /- mcp\.github\.list_issues \(mcp__github__list_issues\): List issues[\s\S]*DOC list/)
    assert.doesNotMatch(await ask({ query: 'issue', unlock: false }), /DOC/)
    assert.match(await ask({ query: 'issue', limit: 1 }), /^Found 1 of 2 /)
    assert.match(await ask({ query: 'issue', limit: 0 }), /^Found 1 of 2 /, 'the same bounds as at top level')
    assert.equal(await ask({ query: 'zebra' }), 'No tools matched "zebra". Available namespaces: core, mcp.github.')
  })

  it('describes tools by path, namespace and closest match like the real run', async () => {
    const catalog = [
      { name: 'mcp__github__list_issues', path: 'mcp.github.list_issues', namespace: 'mcp.github', description: 'List issues' },
      { name: 'read', path: 'read', namespace: 'core', description: 'Read a file' },
    ]
    const toolDocs = { mcp__github__list_issues: 'DOC issues', read: 'DOC read' }
    const bindings = [{ path: ['echo'], toolName: 'echo', dotPath: 'echo' }]
    for (const selector of ['mcp.github.list_issues', 'MCP__github__list_issues', 'mcp.github', 'mcp', 'issues', ['read', 'nothing']]) {
      const code = `await tools.echo({ doc: describeTool(${JSON.stringify(selector)}) })`
      const real = []
      await pool.run({ code, bindings, catalog, toolDocs, onToolCall: async ({ input }) => { real.push(input); return null } }).result
      const dry = await dryRunScript({ workerPool: pool, code, bindings, catalog, toolDocs, toolSchemas: new Map() })
      assert.equal(real.length, 1)
      assert.deepEqual(dry.calls.map(call => call.input.value), real, `selector ${selector}`)
    }
  })

  it('exports TAINT_SENTINEL and catches computed untainted schema errors before execution', async () => {
    assert.equal(TAINT_SENTINEL, '\u0000__DS_TAINT__\u0000')

    // 1. Computed variable type mismatch (impossible for literal-only AST preflight to catch)
    const badType = await dryRunScript({
      workerPool: pool,
      code: `
        const bad = 20 + 22
        await tools.read({ file_path: bad })
      `,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(badType.ok, false)
    assert.equal(badType.errors.length, 1)
    assert.match(badType.errors[0].message, /tools\.read property "file_path" expects string, got integer/)
    assert.ok(badType.message.endsWith('\nThe script did not run; no tool was called.'))

    // 2. Enum, const, integer-vs-float, additionalProperties, missing required, and nested array/object errors
    const multiBad = await dryRunScript({
      workerPool: pool,
      code: `
        const enc = 'utf' + '16'
        const lim = 3.5
        const payload = { file_path: 'a.txt', encoding: enc, limit: lim, extraField: true }
        await tools.read(payload)

        const badMode = 'append'
        const meta = { retries: 'two' }
        await tools.write({
          file_path: 'b.txt',
          content: 'hi',
          mode: badMode,
          tags: ['ok', 99],
          meta,
        })
      `,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(multiBad.ok, false)
    assert.match(multiBad.message, /encoding.*must be one of/)
    assert.match(multiBad.message, /limit.*expects integer, got number/)
    assert.match(multiBad.message, /does not accept unknown property "extraField"/)
    assert.match(multiBad.message, /mode.*must equal "overwrite"/)
    assert.match(multiBad.message, /tags\.1.*expects string, got integer/)
    assert.match(multiBad.message, /meta.*missing required property "author"/)
    assert.match(multiBad.message, /meta\.retries.*expects number, got string/)
    assert.ok(multiBad.message.endsWith('\nThe script did not run; no tool was called.'))

    // 3. apply_patch bare-string sugar is exempted, but bare number is caught
    const patchOk = await dryRunScript({
      workerPool: pool,
      code: `
        const diff = '*** Begin Patch\\n*** End Patch'
        await tools.apply_patch(diff)
      `,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(patchOk.ok, true)
    assert.equal(patchOk.errors.length, 0)

    const patchBad = await dryRunScript({
      workerPool: pool,
      code: `
        const notAString = 123
        await tools.apply_patch(notAString)
      `,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(patchBad.ok, false)
    assert.match(patchBad.message, /tools\.apply_patch expects string or object, got number/)
  })

  it('validates calls computed from real inputs.* values (passes when valid, fails when invalid)', async () => {
    const validRes = await dryRunScript({
      workerPool: pool,
      code: `
        const cfg = JSON.parse(inputs.config)
        await tools.read({ file_path: inputs.dir + '/' + cfg.name, limit: cfg.limit })
      `,
      inputs: {
        dir: 'src/host',
        config: JSON.stringify({ name: 'index.js', limit: 50 }),
      },
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(validRes.ok, true)
    assert.equal(validRes.errors.length, 0)
    assert.equal(validRes.calls.length, 1)
    assert.equal(validRes.calls[0].input.value.file_path, 'src/host/index.js')
    assert.equal(validRes.calls[0].input.value.limit, 50)

    const badTypeRes = await dryRunScript({
      workerPool: pool,
      code: `
        const cfg = JSON.parse(inputs.config)
        await tools.read({ file_path: cfg.path, limit: cfg.limit })
      `,
      inputs: {
        config: JSON.stringify({ path: 'README.md', limit: 'ten' }),
      },
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(badTypeRes.ok, false)
    assert.match(badTypeRes.message, /tools\.read property "limit" expects integer, got string/)

    const missingReqRes = await dryRunScript({
      workerPool: pool,
      code: `
        const req = JSON.parse(inputs.req)
        await tools.write(req)
      `,
      inputs: {
        req: JSON.stringify({ file_path: 'out.txt' }),
      },
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(missingReqRes.ok, false)
    assert.match(missingReqRes.message, /tools\.write is missing required property "content"/)
  })

  it('propagates taint cleanly with zero false positives while still validating untainted sibling fields', async () => {
    // 1. Tainted chains across concat, property access, for-of, .map, .filter, .split, .toLowerCase, JSON.parse, Promise.all, and whole-object root taint
    const cleanTainted = await dryRunScript({
      workerPool: pool,
      code: `
        const raw = await tools.read({ file_path: 'config.json' })
        const derivedPath = 'prefix/' + raw
        await tools.read({ file_path: derivedPath })

        const parsed = JSON.parse(raw)
        await tools.read({ file_path: parsed.target.path, offset: parsed.offset - 1 })

        const lowerLine = raw.split('\\n')[0].trim().toLowerCase()
        await tools.write({ file_path: 'out.txt', content: lowerLine })

        const files = await tools.glob({ pattern: '**/*.js' })
        for (const f of files) {
          await tools.read({ file_path: f, limit: 20 })
        }

        const filtered = files.filter(f => f.length > 0)
        const reads = await Promise.all(filtered.map(f => tools.read({ file_path: f })))
        for (let i = 0; i < reads.length; i++) {
          await tools.grep({ pattern: 'TODO', path: reads[i].path })
        }

        // Root argument itself is tainted -> whole call skipped cleanly
        await tools.write(parsed.writeArgs)
      `,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(cleanTainted.ok, true, `Expected zero false positives, got: ${cleanTainted.message}`)
    assert.equal(cleanTainted.errors.length, 0)
    assert.ok(cleanTainted.calls.length >= 6)

    // 2. Untainted sibling field in the SAME call as tainted fields IS caught!
    const siblingBad = await dryRunScript({
      workerPool: pool,
      code: `
        const files = await tools.glob({ pattern: '*.ts' })
        for (const f of files) {
          const badLimit = 'not-an-int'
          await tools.read({ file_path: f, limit: badLimit })
        }
        const doc = await tools.read({ file_path: 'a.txt' })
        await tools.write({
          file_path: 'dir/' + doc.name,
          content: doc.body,
          meta: { author: doc.author, retries: 'invalid-num' },
        })
      `,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(siblingBad.ok, false)
    assert.equal(siblingBad.errors.length, 2)
    assert.match(siblingBad.message, /tools\.read property "limit" expects integer, got string/)
    assert.match(siblingBad.message, /tools\.write property "meta\.retries" expects number, got string/)
    assert.doesNotMatch(siblingBad.message, /file_path/)
    assert.doesNotMatch(siblingBad.message, /content/)
    assert.doesNotMatch(siblingBad.message, /author/)
    assert.ok(siblingBad.message.endsWith('\nThe script did not run; no tool was called.'))
  })

  it('detects unbound, top-level, and unloaded-pack calls through computed dynamic control flow', async () => {
    const res = await dryRunScript({
      workerPool: pool,
      code: `
        const topName = 'ask' + '_user'
        await tools[topName]({ question: 'Proceed?' })

        const packTool = 'browser' + '_click'
        await tools[packTool]({ selector: '#go' })

        const mcpServer = 'git' + 'hub'
        await tools.mcp[mcpServer].list_issues({ repo: 'ds-bot' })

        const bogus = 'no_such_' + 'tool'
        await tools[bogus]({})
      `,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
      unloadedPacks: [
        { packName: 'browser', prefix: 'browser_' },
        { packName: 'github', serverName: 'github' },
      ],
    })

    assert.equal(res.ok, false)
    assert.equal(res.errors.length, 4)
    assert.match(res.message, /tools\.ask_user is a top-level tool; call ask_user directly outside run_code/)
    assert.match(res.message, /tools\.browser_click belongs to unloaded feature pack "browser"; call use_pack\(\{ name: "browser" \}\) first/)
    assert.match(res.message, /tools\.mcp\.github\.list_issues belongs to unloaded feature pack "github"; call use_pack\(\{ name: "github" \}\) first/)
    assert.match(res.message, /Unknown tool binding tools\.no_such_tool/)
    assert.ok(res.message.endsWith('\nThe script did not run; no tool was called.'))
  })

  it('times out cleanly on infinite loop, degrades gracefully on runtime errors, respects exit(), and does not leak workers', async () => {
    // 1. Infinite loop times out within timeoutMs and degrades gracefully
    const start = Date.now()
    const loopRes = await dryRunScript({
      workerPool: pool,
      code: `
        await tools.read({ file_path: 'before.txt' })
        while (true) {}
      `,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
      timeoutMs: 80,
    })
    const elapsed = Date.now() - start
    assert.equal(loopRes.ok, true)
    assert.equal(loopRes.truncated, true)
    assert.equal(loopRes.calls.length, 1)
    assert.ok(elapsed < 1000, `Expected dry-run timeout to finish quickly, took ${elapsed}ms`)

    // 2. Runtime throw in dynamic script degrades gracefully (no false positive)
    const errRes = await dryRunScript({
      workerPool: pool,
      code: `
        const x = inputs.missing_dynamic_key
        await tools.read({ file_path: x })
      `,
      inputs: {},
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(errRes.ok, true)
    assert.equal(errRes.truncated, true)

    // 3. exit() stops dry-run cleanly and ignores trailing calls
    const exitRes = await dryRunScript({
      workerPool: pool,
      code: `
        await tools.read({ file_path: 'ok.txt' })
        exit()
        await tools.read({ file_path: 999 })
      `,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(exitRes.ok, true)
    assert.equal(exitRes.errors.length, 0)
    assert.equal(exitRes.calls.length, 1)

    // 4. Pool remains completely healthy and recycles workers cleanly after dry-run timeout
    assert.equal(pool._active.size, 0)
    const warmPidBefore = pool._idle?.worker?.child?.pid
    assert.ok(Number.isInteger(warmPidBefore), 'Expected a warm idle worker in pool')

    const dryReuse = await dryRunScript({
      workerPool: pool,
      code: `await tools.read({ file_path: 'reused.txt' })`,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(dryReuse.ok, true)
    assert.equal(pool._idle?.worker?.child?.pid, warmPidBefore, 'Dry-run must reuse the warm pooled worker')

    const followUp = pool.run({ code: `return 'pool-healthy'` })
    const followUpRes = await followUp.result
    assert.equal(followUpRes.status, 'completed')
    assert.equal(followUpRes.returnValue, 'pool-healthy')
    assert.equal(pool._idle?.worker?.child?.pid, warmPidBefore, 'Real run reuses the same warm pooled worker')
  })

  it('preserves taint across object spread, Object.assign, and Object.entries, and accepts read({ lineNumbers: true })', async () => {
    // 1. Spread and Object.assign of tainted tool results must preserve TAINT_SENTINEL key so
    // required properties coming from the tainted object are not falsely flagged as missing.
    const spreadOk = await dryRunScript({
      workerPool: pool,
      code: `
        const prev = await tools.read({ file_path: 'spec.json' })
        const parsed = JSON.parse(prev)
        await tools.write({ ...parsed, mode: 'overwrite' })
        await tools.write(Object.assign({}, parsed, { mode: 'overwrite' }))
      `,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(spreadOk.ok, true, spreadOk.message)

    // 2. Untainted sibling properties next to a tainted spread are still validated strictly.
    const spreadBadSibling = await dryRunScript({
      workerPool: pool,
      code: `
        const prev = await tools.read({ file_path: 'spec.json' })
        const parsed = JSON.parse(prev)
        await tools.write({ ...parsed, mode: 'append' })
      `,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(spreadBadSibling.ok, false)
    assert.match(spreadBadSibling.message, /tools\.write property "mode" must equal "overwrite", got "append"/)

    // 3. Object.entries(tainted) yields 1 iteration so invalid calls inside the loop are caught.
    const entriesLoopBad = await dryRunScript({
      workerPool: pool,
      code: `
        const prev = await tools.read({ file_path: 'spec.json' })
        const parsed = JSON.parse(prev)
        for (const [k, v] of Object.entries(parsed)) {
          await tools.read({ file_path: 42 })
        }
      `,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(entriesLoopBad.ok, false)
    assert.match(entriesLoopBad.message, /tools\.read property "file_path" expects string, got integer/)

    // 4. tools.read({ lineNumbers: true }) passes strict additionalProperties: false, while non-boolean fails.
    const lineNumOk = await dryRunScript({
      workerPool: pool,
      code: `await tools.read({ file_path: 'notes.md', lineNumbers: true })`,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(lineNumOk.ok, true, lineNumOk.message)

    const lineNumBad = await dryRunScript({
      workerPool: pool,
      code: `
        const badFlag = 123
        await tools.read({ file_path: 'notes.md', lineNumbers: badFlag })
      `,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(lineNumBad.ok, false)
    assert.match(lineNumBad.message, /tools\.read property "lineNumbers" expects boolean, got integer/)
  })

  it('terminates cleanly on cyclic allOf tool schemas', async () => {
    const refCyclicSchema = {
      $defs: {
        Node: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            count: { type: 'integer' },
          },
          required: ['id'],
          additionalProperties: false,
          allOf: [{ $ref: '#/$defs/Node' }],
        },
      },
      $ref: '#/$defs/Node',
    }
    const directCyclicSchema = {
      type: 'object',
      properties: { label: { type: 'string' } },
      required: ['label'],
      additionalProperties: false,
      allOf: [],
    }
    directCyclicSchema.allOf.push(directCyclicSchema)

    const cyclicBindings = [
      { path: ['cyclic_ref'], toolName: 'cyclic_ref', dotPath: 'cyclic_ref' },
      { path: ['cyclic_direct'], toolName: 'cyclic_direct', dotPath: 'cyclic_direct' },
    ]
    const cyclicSchemas = new Map([
      ['cyclic_ref', refCyclicSchema],
      ['cyclic_direct', directCyclicSchema],
    ])

    const okRes = await dryRunScript({
      workerPool: pool,
      code: `
        const id = 'n' + '1'
        await tools.cyclic_ref({ id, count: 2 + 1 })
        await tools.cyclic_direct({ label: 'ok' })
      `,
      bindings: cyclicBindings,
      toolSchemas: cyclicSchemas,
    })
    assert.equal(okRes.ok, true, okRes.message)
    assert.equal(okRes.errors.length, 0)

    const badRes = await dryRunScript({
      workerPool: pool,
      code: `
        await tools.cyclic_ref({ count: 'three' })
        await tools.cyclic_direct({ extra: 1 })
      `,
      bindings: cyclicBindings,
      toolSchemas: cyclicSchemas,
    })
    assert.equal(badRes.ok, false)
    assert.match(badRes.message, /missing required property "id"/)
    assert.match(badRes.message, /property "count" expects integer, got string/)
    assert.match(badRes.message, /missing required property "label"/)
    assert.match(badRes.message, /unknown property "extra"/)
  })

  it('preserves taint across trim/split/match/find/destructuring/RegExp/Object helpers while still catching static errors', async () => {
    // 1. All common parsing chains from tainted tool output pass with zero false positives.
    const parsingChainsOk = await dryRunScript({
      workerPool: pool,
      code: `
        const txt = await tools.read({ file_path: 'release.txt' })
        const res = await tools.read({ file_path: 'cmd.out' })

        // Pattern A: split + find
        const verLine = txt.split('\\n').find(l => l.includes('ver'))
        await tools.write({ file_path: 'a.txt', content: verLine })

        // Pattern B: trim + split + index [1]
        const secondCol = res.output.trim().split(':')[1]
        await tools.write({ file_path: 'b.txt', content: secondCol })

        // Pattern C: trim + match + optional capture group [1] and named group
        const issueId = res.output.trim().match(/#(\\d+)/)?.[1]
        const namedId = res.output.trim().match(/#(?<id>\\d+)/)?.groups?.id
        await tools.write({ file_path: 'c.txt', content: issueId })
        await tools.write({ file_path: 'c2.txt', content: namedId })

        // Pattern D: multi-element array destructuring from split / match / map
        const [k, v] = txt.split('=')
        const [, major, minor, patch] = res.output.trim().match(/(\\d+)\\.(\\d+)\\.(\\d+)/)
        const [p1, p2] = txt.trimStart().trimEnd().replace(/\\r/g, '').split(',').map(s => s.trim())
        await tools.write({ file_path: k, content: v })
        await tools.write({ file_path: 'ver.txt', content: major + '.' + minor + '.' + patch })
        await tools.write({ file_path: p1, content: p2 })

        // Pattern E: string transforms + matchAll + RegExp.exec (non-global and global while-loop)
        const cleaned = txt.slice(0, 20).substring(1).substr(0, 10).toLowerCase().toUpperCase()
          .replaceAll('a', 'b').padStart(12, '0').padEnd(16, ' ').repeat(2).concat('!').normalize()
        await tools.write({ file_path: 'e.txt', content: cleaned.split(':')[2] })
        await tools.write({ file_path: 'e2.txt', content: cleaned.split(':').at(-1) })

        for (const m of txt.matchAll(/(\\w+)=(\\w+)/g)) {
          await tools.write({ file_path: m[1], content: m[2] })
        }

        const singleExec = /#(\\d+)/.exec(res.output.trim())
        await tools.write({ file_path: 'exec1.txt', content: singleExec[1] })

        const globalRe = /#(\\d+)/g
        let gm
        while ((gm = globalRe.exec(res.output)) !== null) {
          await tools.write({ file_path: 'exec2.txt', content: gm[1] })
        }

        // Pattern F: template string interpolation + split, and Object.keys/values/entries + find
        const interp = \`\${txt}\`.split(':')[1]
        await tools.write({ file_path: 'f.txt', content: interp })

        const parsed = JSON.parse(txt)
        const foundKey = Object.keys(parsed).find(key => key.startsWith('v'))
        const secondVal = Object.values(parsed)[1]
        const foundEntry = Object.entries(parsed).find(([key]) => key === 'target')?.[1]
        await tools.write({ file_path: foundKey, content: secondVal })
        await tools.write({ file_path: 'entry.txt', content: foundEntry })

        // Pattern G: nested for-of loops terminate cleanly without combinatorial blowup
        for (const line of txt.split('\\n')) {
          for (const col of line.split('\\t')) {
            await tools.read({ file_path: col })
          }
        }
      `,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(parsingChainsOk.ok, true, `Expected all tainted parsing chains to pass, got: ${parsingChainsOk.message}`)
    assert.equal(parsingChainsOk.errors.length, 0)

    // 2. Dynamic helper losing taint to undefined/null after a prior dynamic tool call does NOT false-reject,
    //    while genuine static errors in the SAME script (wrong type, unknown prop, omitted required key) ARE caught.
    const dynamicHelperOk = await dryRunScript({
      workerPool: pool,
      code: `
        const raw = await tools.read({ file_path: 'data.txt' })
        const lookup = new Map([['known', 'val']])
        const maybeUndef = lookup.get(raw.trim())
        const maybeNull = typeof raw === 'string' ? raw : null
        await tools.write({ file_path: 'out.txt', content: maybeUndef })
        await tools.write({ file_path: 'out2.txt', content: maybeNull })
      `,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(dynamicHelperOk.ok, true, `Expected dynamic undefined/null after tool call to pass, got: ${dynamicHelperOk.message}`)

    // 3. Untainted static errors AFTER a prior tool call are still rejected strictly.
    const staticErrorsAfterCall = await dryRunScript({
      workerPool: pool,
      code: `
        const raw = await tools.read({ file_path: 'data.txt' })
        for (const line of raw.split('\\n')) {
          await tools.read({ file_path: line, limit: 'not-an-int', bogus: true })
        }
        const [k, v] = raw.split('=')
        await tools.write({ file_path: k, content: v, mode: 'append' })
        await tools.write({ file_path: 'missing-content-key.txt' })
        await tools.no_such_tool({})
      `,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(staticErrorsAfterCall.ok, false)
    assert.match(staticErrorsAfterCall.message, /tools\.read property "limit" expects integer, got string/)
    assert.match(staticErrorsAfterCall.message, /tools\.read does not accept unknown property "bogus"/)
    assert.match(staticErrorsAfterCall.message, /tools\.write property "mode" must equal "overwrite"/)
    assert.match(staticErrorsAfterCall.message, /tools\.write is missing required property "content"/)
    assert.match(staticErrorsAfterCall.message, /Unknown tool binding tools\.no_such_tool/)

    // 4. Without any prior dynamic source, passing undefined or null for a required string still fails.
    const staticUndefFail = await dryRunScript({
      workerPool: pool,
      code: `
        const m = new Map([['a', '1']])
        await tools.write({ file_path: 'a.txt', content: m.get('missing') })
      `,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(staticUndefFail.ok, false)
    assert.match(staticUndefFail.message, /tools\.write is missing required property "content"/)

    const staticNullFail = await dryRunScript({
      workerPool: pool,
      code: `await tools.read({ file_path: null })`,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(staticNullFail.ok, false)
    assert.match(staticNullFail.message, /tools\.read property "file_path" expects string, got null/)
  })

  it('preserves taint across materialized String(tainted) / template-literal scalar methods while validating untainted strings strictly', async () => {
    // 1. Materialized tainted strings transformed via slice/substring/trim/replace/concat/etc.
    //    must keep taint even when slicing off sentinel boundary characters (e.g. .slice(0, -1)),
    //    so const/enum-constrained parameters do not false-reject.
    const materializedOk = await dryRunScript({
      workerPool: pool,
      code: `
        const raw = await tools.read({ file_path: 'mode.txt' })
        const modeFromStringSlice = String(raw).slice(0, -1)
        const modeFromTemplateSlice = \`\${raw}\\n\`.slice(0, -1)
        const encFromSubstring = String(raw).substring(1)
        const encFromTrim = String(raw).trim()
        const encFromLowerReplace = String(raw).toLowerCase().replace(/^x/, '').trimStart().trimEnd()
        const encFromConcat = 'utf'.concat(String(raw))
        const encFromReplaceArg = 'placeholder'.replace('placeholder', String(raw))
        const encFromCharAt = String(raw).charAt(0)
        const encFromAt = String(raw).at(-1)

        await tools.write({ file_path: 'out1.txt', content: 'ok', mode: modeFromStringSlice })
        await tools.write({ file_path: 'out2.txt', content: 'ok', mode: modeFromTemplateSlice })
        await tools.read({ file_path: 'in1.txt', encoding: encFromSubstring })
        await tools.read({ file_path: 'in2.txt', encoding: encFromTrim })
        await tools.read({ file_path: 'in3.txt', encoding: encFromLowerReplace })
        await tools.read({ file_path: 'in4.txt', encoding: encFromConcat })
        await tools.read({ file_path: 'in5.txt', encoding: encFromReplaceArg })
        await tools.read({ file_path: 'in6.txt', encoding: encFromCharAt })
        await tools.read({ file_path: 'in7.txt', encoding: encFromAt })
      `,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(materializedOk.ok, true, `Expected materialized tainted strings to pass, got: ${materializedOk.message}`)
    assert.equal(materializedOk.errors.length, 0)

    // 2. Untainted strings transformed via the exact same methods still fail const/enum validation.
    const untaintedBad = await dryRunScript({
      workerPool: pool,
      code: `
        const badMode = 'append\\n'.slice(0, -1)
        const badEnc = 'xutf16'.substring(1).trim()
        const goodMode = 'overwrite\\n'.slice(0, -1)
        const goodEnc = '  utf8  '.trim()
        await tools.write({ file_path: 'good.txt', content: 'ok', mode: goodMode })
        await tools.read({ file_path: 'good.txt', encoding: goodEnc })
        await tools.write({ file_path: 'bad.txt', content: 'ok', mode: badMode })
        await tools.read({ file_path: 'bad.txt', encoding: badEnc })
      `,
      bindings: SAMPLE_BINDINGS,
      toolSchemas: SAMPLE_SCHEMAS,
    })
    assert.equal(untaintedBad.ok, false)
    assert.equal(untaintedBad.errors.length, 2)
    assert.match(untaintedBad.message, /tools\.write property "mode" must equal "overwrite", got "append"/)
    assert.match(untaintedBad.message, /tools\.read property "encoding" must be one of "utf8", "latin1", got "utf16"/)
  })

  it('makeTaintedArray.filter() and find()/findLast() honor falsy predicates and throwing callbacks without false rejections while keeping static validation on kept items', async () => {
    const customBindings = [
      ...SAMPLE_BINDINGS,
      { path: ['list_files'], toolName: 'list_files', dotPath: 'list_files' },
      { path: ['delete_files'], toolName: 'delete_files', dotPath: 'delete_files' },
      { path: ['inspect'], toolName: 'inspect', dotPath: 'inspect' },
    ]
    const customSchemas = new Map([
      ...SAMPLE_SCHEMAS,
      ['list_files', {
        type: 'object',
        required: ['dir'],
        additionalProperties: false,
        properties: { dir: { type: 'string' } },
      }],
      ['delete_files', {
        type: 'object',
        required: ['paths'],
        additionalProperties: false,
        properties: { paths: { type: 'array', items: { type: 'string' } } },
      }],
      ['inspect', {
        type: 'object',
        required: ['target'],
        additionalProperties: false,
        properties: {
          target: {
            type: 'object',
            required: ['path'],
            additionalProperties: false,
            properties: {
              path: { type: 'string' },
              mode: { const: 'overwrite' },
            },
          },
        },
      }],
    ])

    // 1. Common .map(...).filter(Boolean), .filter(pred), .find(pred), .findLast(pred),
    //    throwing predicates, and tainted string-arg split/slice must not false-reject.
    const validRes = await dryRunScript({
      workerPool: pool,
      code: `
        const items = await tools.list_files({ dir: '.' })
        const paths = items.map(f => !f.archived && f.path).filter(Boolean)
        await tools.delete_files({ paths })

        const mappedObjs = items.map(f => f.kind === 'file' ? { path: f.path } : false).filter(Boolean)
        await tools.inspect({ target: mappedObjs[0] })

        const found = items
          .map(f => f.kind === 'target' ? { path: f.path } : 'skip')
          .find(e => typeof e === 'object')
        if (found) await tools.inspect({ target: found })

        const foundLast = items
          .map(f => f.kind === 'target' ? { path: f.path } : 'skip')
          .findLast(e => typeof e === 'object')
        if (foundLast) await tools.inspect({ target: foundLast })

        const filteredAfterThrow = items
          .map(f => false)
          .filter(x => x.nested.flag)
        await tools.delete_files({ paths: filteredAfterThrow })

        const foundAfterThrow = items
          .map(f => 'skip')
          .find(x => x.missing.prop === 1)
        if (foundAfterThrow) await tools.inspect({ target: foundAfterThrow })

        const flatFiltered = items
          .flatMap(f => ['skip', { path: f.path }])
          .filter(x => typeof x === 'object')
        await tools.inspect({ target: flatFiltered[0] })

        // Tainted arguments to split/slice preserve taint rather than producing an untainted literal.
        const raw = await tools.read({ file_path: 'cfg.txt' })
        const parts = 'a:b:c'.split(raw.delim)
        await tools.delete_files({ paths: parts })
        const slicedMode = 'append_overwrite'.slice(raw.start)
        await tools.write({ file_path: 'm.txt', content: 'ok', mode: slicedMode })
      `,
      bindings: customBindings,
      toolSchemas: customSchemas,
    })
    assert.equal(validRes.ok, true, `Expected valid filter/find/findLast patterns to pass, got: ${validRes.message}`)
    assert.equal(validRes.errors.length, 0)

    // 2. When a structured mapped element IS kept by filter/find, static invalid properties are still caught.
    const staticBadRes = await dryRunScript({
      workerPool: pool,
      code: `
        const items = await tools.list_files({ dir: '.' })
        const badList = items.map(f => ({ path: f.path, mode: 'append' })).filter(Boolean)
        await tools.inspect({ target: badList[0] })
        const badFound = items.map(f => ({ path: f.path, mode: 'append' })).find(e => typeof e === 'object')
        await tools.inspect({ target: badFound })
      `,
      bindings: customBindings,
      toolSchemas: customSchemas,
    })
    assert.equal(staticBadRes.ok, false)
    assert.equal(staticBadRes.errors.length, 2)
    assert.match(staticBadRes.message, /tools\.inspect property "target\.mode" must equal "overwrite", got "append"/)
  })
})

describe('code-mode cross-worker global memory accounting', () => {
  it('lets a long script read more than the cap as long as it does not keep it', async () => {
    const MiB = 1024 * 1024
    const pool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 400, maxGlobalHeldBytes: 24 * MiB })
    try {
      const res = await pool.run({
        code: 'let read = 0; for (let i = 0; i < 40; i++) read += (await tools.load()).length; return read',
        bindings: [{ path: ['load'], toolName: 'load' }],
        limits: { heapBytes: 16 * MiB },
        onToolCall: async () => 'A'.repeat(MiB),
      }).result
      assert.equal(res.returnValue, 40 * MiB, JSON.stringify(res.error))
    } finally {
      pool.dispose()
    }
  })

  it('exports 512 MiB default cap, rejects oversized concurrent payloads across workers, and recovers after worker finishes', async () => {
    assert.equal(DEFAULT_GLOBAL_HELD_BYTES, 512 * 1024 * 1024)

    const cap = 64 * 1024 // 64 KiB cap for deterministic fast testing
    const pool = new ScriptWorkerPool({
      idleTtlMs: 30_000,
      graceMs: 400,
      maxGlobalHeldBytes: cap,
    })

    try {
      let releaseWorker1
      const worker1Holding = new Promise(resolve => { releaseWorker1 = resolve })
      let worker1Delivered
      const worker1HasPayload = new Promise(resolve => { worker1Delivered = resolve })

      // Worker 1 receives a 45 KiB tool_result and stays alive holding it
      const run1 = pool.run({
        code: `
          const big = await tools.load({ size: 45000 })
          await tools.wait({})
          return big.length
        `,
        bindings: [
          { path: ['load'], toolName: 'load' },
          { path: ['wait'], toolName: 'wait' },
        ],
        onToolCall: async ({ toolName, input }) => {
          if (toolName === 'load') {
            return 'A'.repeat(input.size)
          }
          worker1Delivered()
          await worker1Holding
          return { done: true }
        },
      })

      await run1.started
      await worker1HasPayload
      assert.ok(pool.totalHeldBytes >= 45_000, `Expected worker 1 to hold >= 45000 bytes, got ${pool.totalHeldBytes}`)

      // Worker 2 requests 30 KiB (45 + 30 = 75 KiB > 64 KiB cap) -> rejected cleanly with memory-budget error
      const run2 = pool.run({
        code: `
          let caught = null
          try {
            await tools.load({ size: 30000 })
          } catch (e) {
            caught = e.message
          }
          // Small 2 KiB payload still succeeds while Worker 1 holds 45 KiB
          const small = await tools.load({ size: 2000 })
          return { caught, smallLen: small.length }
        `,
        bindings: [{ path: ['load'], toolName: 'load' }],
        onToolCall: async ({ input }) => 'B'.repeat(input.size),
      })

      const res2 = await run2.result
      assert.equal(res2.status, 'completed')
      assert.match(
        res2.returnValue.caught,
        /Global script memory limit exceeded \(.*\)\. Filter or slice large outputs instead of holding them across concurrent scripts\./,
      )
      assert.equal(res2.returnValue.smallLen, 2000)

      // Oversized inputs on a new concurrent worker also get rejected cleanly before running
      const runInputsTooBig = pool.run({
        code: `return inputs.blob.length`,
        inputs: { blob: 'X'.repeat(30_000) },
      })
      const inputsTooBigRes = await runInputsTooBig.result
      assert.equal(inputsTooBigRes.status, 'failed')
      assert.equal(inputsTooBigRes.error.origin, 'memory')
      assert.match(inputsTooBigRes.error.message, /Global script memory limit exceeded/)

      // Release Worker 1 -> heldBytes resets to 0
      releaseWorker1()
      const res1 = await run1.result
      assert.equal(res1.status, 'completed')
      assert.equal(res1.returnValue, 45_000)
      assert.equal(pool.totalHeldBytes, 0)

      // Now a 45 KiB tool_result succeeds cleanly on a new worker!
      const run3 = pool.run({
        code: `
          const recovered = await tools.load({ size: 45000 })
          return recovered.length
        `,
        bindings: [{ path: ['load'], toolName: 'load' }],
        onToolCall: async ({ input }) => 'C'.repeat(input.size),
      })
      const res3 = await run3.result
      assert.equal(res3.status, 'completed')
      assert.equal(res3.returnValue, 45_000)
      assert.equal(pool.totalHeldBytes, 0)
    } finally {
      pool.dispose()
    }
  })
})
