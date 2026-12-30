import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import * as acorn from 'acorn'
import { preflightScript } from '../src/host/code-mode/preflight.js'
import { stripTypeScriptSyntax, unwrapCodeFences } from '../src/host/code-mode/ts-strip.js'
import { createDshPtcVariant } from '../dev/code-mode-bench/variant-dsh-ptc.mjs'

function parseOk(code) {
  return acorn.parse(code, {
    ecmaVersion: 'latest',
    sourceType: 'script',
    allowAwaitOutsideFunction: true,
    allowReturnOutsideFunction: true,
  })
}

function assertLineCountSame(before, after) {
  assert.equal(after.split('\n').length, before.split('\n').length)
}

describe('unwrapCodeFences', () => {
  test('unwraps ```ts / ```js / ```javascript / ```typescript / bare ``` fences preserving lines', () => {
    for (const lang of ['', 'js', 'ts', 'javascript', 'typescript']) {
      const raw = `\`\`\`${lang}\nconst a = 1\nconst b = 2\n\`\`\``
      const res = unwrapCodeFences(raw)
      assert.equal(res.unwrapped, true)
      assertLineCountSame(raw, res.code)
      const lines = res.code.split('\n')
      assert.equal(lines[0], '')
      assert.equal(lines[1], 'const a = 1')
      assert.equal(lines[2], 'const b = 2')
      assert.equal(lines[3], '')
    }
  })

  test('ignores leading and trailing blank lines around a single fence', () => {
    const raw = `\n  \n\`\`\`ts\ntext('ok')\n\`\`\`\n\n`
    const res = unwrapCodeFences(raw)
    assert.equal(res.unwrapped, true)
    assertLineCountSame(raw, res.code)
    assert.equal(res.code.split('\n')[3], "text('ok')")
  })

  test('does not unwrap two separate fenced blocks with prose between them', () => {
    const raw = '```js\na()\n```\nmiddle\n```js\nb()\n```'
    const res = unwrapCodeFences(raw)
    assert.equal(res.unwrapped, false)
    assert.equal(res.code, raw)
  })

  test('does not unwrap an unclosed fence', () => {
    const raw = '```ts\nconst x = 1\n'
    const res = unwrapCodeFences(raw)
    assert.equal(res.unwrapped, false)
    assert.equal(res.code, raw)
  })

  test('does not corrupt unfenced code containing triple backticks in strings or template literals', () => {
    const raw = 'const a = "```"\nconst b = `\n```\n`'
    const res = unwrapCodeFences(raw)
    assert.equal(res.unwrapped, false)
    assert.equal(res.code, raw)
  })

  test('unwraps outer fence cleanly when a template literal inside contains escaped ``` lines', () => {
    const raw = '```js\nconst doc = `\n\\`\\`\\`\nhello\n\\`\\`\\`\n`\ntext(doc)\n```'
    const res = unwrapCodeFences(raw)
    assert.equal(res.unwrapped, true)
    assertLineCountSame(raw, res.code)
    assert.doesNotThrow(() => parseOk(res.code))
  })

  test('unwraps outer fence cleanly when an @input heredoc contains ``` lines', () => {
    const raw = [
      '```ts',
      "// @input: md <<'END'",
      '```js',
      'const inner = 1',
      '```',
      'END',
      'text(inputs.md)',
      '```',
    ].join('\n')
    const res = unwrapCodeFences(raw)
    assert.equal(res.unwrapped, true)
    assertLineCountSame(raw, res.code)
    assert.equal(res.code.split('\n')[1], "// @input: md <<'END'")
    assert.equal(res.code.split('\n')[6], 'text(inputs.md)')
  })

  test('does not corrupt unfenced script with // @input heredoc containing ```', () => {
    const raw = [
      "// @input: md <<'END'",
      '```',
      'hello',
      '```',
      'END',
      'text(inputs.md)',
    ].join('\n')
    const res = unwrapCodeFences(raw)
    assert.equal(res.unwrapped, false)
    assert.equal(res.code, raw)
  })
})

describe('stripTypeScriptSyntax', () => {
  test('short-circuits valid ES2022 JS without modifying it', () => {
    const js = 'const x = await Promise.all([1, 2]);\nif (x[0] < x[1] && x[0] !== 3) text(x.join(","))'
    const res = stripTypeScriptSyntax(js)
    assert.equal(res.stripped, false)
    assert.equal(res.code, js)
  })

  test('erases interface declarations (single-line, multi-line, generic, extends)', () => {
    const ts = [
      'interface Base { id: string }',
      'interface Item<T extends Base> extends Base {',
      '  value: T;',
      '  meta?: { ok: boolean };',
      '}',
      'const ok = true',
      'text(String(ok))',
    ].join('\n')
    const res = stripTypeScriptSyntax(ts)
    assert.equal(res.stripped, true)
    assertLineCountSame(ts, res.code)
    assert.equal(res.code.split('\n')[5], 'const ok = true')
    assert.equal(res.code.split('\n')[6], 'text(String(ok))')
    assert.doesNotThrow(() => parseOk(res.code))
  })

  test('erases type alias declarations including multiline unions and ASI', () => {
    const ts = [
      'type Id = string;',
      'type Status =',
      "  | 'idle'",
      "  | 'running'",
      "  | 'done'",
      "const s: Status = 'idle'",
      'text(s)',
    ].join('\n')
    const res = stripTypeScriptSyntax(ts)
    assert.equal(res.stripped, true)
    assertLineCountSame(ts, res.code)
    assert.equal(res.code.split('\n')[6], 'text(s)')
    assert.doesNotThrow(() => parseOk(res.code))
  })

  test('erases const/let/var type annotations, destructuring, uninitialized, and multi-declarators', () => {
    const ts = [
      'const names: string[] = []',
      'let counts: Record<string, number> = {}',
      'let maybe: string | undefined',
      'const { id, label }: { id: number; label: string } = { id: 1, label: "a" }',
      'const [first, second]: [string, number] = ["x", 2]',
      "let a: number = 1, b: string = 'ok'",
      'let def!: string',
      'text(`${id}:${first}:${a}:${b}:${names.length}:${Object.keys(counts).length}:${maybe ?? def ?? label}:${second}`)',
    ].join('\n')
    const res = stripTypeScriptSyntax(ts)
    assert.equal(res.stripped, true)
    assertLineCountSame(ts, res.code)
    assert.doesNotThrow(() => parseOk(res.code))
  })

  test('erases function and async function parameter types, optional ?, defaults, and return types', () => {
    const ts = [
      'async function run<T extends string>(a: T, b?: number, c: boolean = true, ...rest: string[]): Promise<void> {',
      '  text(`${a}:${b ?? 0}:${c}:${rest.length}`)',
      '}',
      "await run<string>('hi')",
    ].join('\n')
    const res = stripTypeScriptSyntax(ts)
    assert.equal(res.stripped, true)
    assertLineCountSame(ts, res.code)
    assert.doesNotThrow(() => parseOk(res.code))
  })

  test('erases arrow function parameter types, return types, and generic arrow heads', () => {
    const ts = [
      'const fmt = (x: { id: number }, tag?: string): string => `${tag ?? "id"}:${x.id}`',
      'const id = async <T>(v: T): Promise<T> => v',
      'const list = [{ id: 1 }].map((item: { id: number }): string => fmt(item))',
      'text(await id<string>(list[0]))',
    ].join('\n')
    const res = stripTypeScriptSyntax(ts)
    assert.equal(res.stripped, true)
    assertLineCountSame(ts, res.code)
    assert.doesNotThrow(() => parseOk(res.code))
  })

  test('erases as Type, as const, chained casts, and satisfies Type', () => {
    const ts = [
      'const cfg = { retries: 3, mode: "fast" } as const',
      'const raw: unknown = "42"',
      'const num = raw as unknown as number',
      'const obj = { ok: true } satisfies { ok: boolean }',
      'text(String(cfg.retries + num) + obj.ok)',
    ].join('\n')
    const res = stripTypeScriptSyntax(ts)
    assert.equal(res.stripped, true)
    assertLineCountSame(ts, res.code)
    assert.doesNotThrow(() => parseOk(res.code))
  })

  test('erases postfix non-null assertions without breaking !=, !==, or prefix !', () => {
    const ts = [
      'const user: { name?: string; tags?: string[] } | null = { name: "Ada", tags: ["a"] }',
      'const name = user!.name!.toUpperCase()',
      'const first = user!.tags![0]!',
      'const fn: (() => string) | null = () => "ok"',
      'const res = fn!()',
      'if (name != null && first !== undefined && !false) text(name + first + res)',
    ].join('\n')
    const res = stripTypeScriptSyntax(ts)
    assert.equal(res.stripped, true)
    assertLineCountSame(ts, res.code)
    assert.match(res.code, /name != null && first !== undefined && !false/)
    assert.doesNotThrow(() => parseOk(res.code))
  })

  test('erases generic call and constructor type args including nested >> and no-space >=', () => {
    const ts = [
      'const m = new Map<string, Set<number>>()',
      'const s = new Set<string>()',
      'const arr: Array<string>= ["a", "b"]',
      'const all = await Promise.all<string>(arr.map(async (x: string): Promise<string> => x))',
      'text(`${m.size}:${s.size}:${all.join(",")}`)',
    ].join('\n')
    const res = stripTypeScriptSyntax(ts)
    assert.equal(res.stripped, true)
    assertLineCountSame(ts, res.code)
    assert.doesNotThrow(() => parseOk(res.code))
  })

  test('preserves < and > comparisons alongside real TypeScript syntax', () => {
    const ts = [
      'const limit: number = 10',
      'function check(a: number, b: number, c: number, d: number): boolean {',
      '  return a < b && c > d && a < limit && b > 0',
      '}',
      'const z = Math.max(1 < 2 ? 1 : 0, 3 > (2) ? 3 : 0)',
      'text(String(check(1, 2, 5, 3) && z === 3))',
    ].join('\n')
    const res = stripTypeScriptSyntax(ts)
    assert.equal(res.stripped, true)
    assert.match(res.code, /a < b && c > d && a < limit && b > 0/)
    assert.match(res.code, /1 < 2 \? 1 : 0, 3 > \(2\) \? 3 : 0/)
    assert.doesNotThrow(() => parseOk(res.code))
  })

  test('preserves ternaries, object literals, and paren ternary branches', () => {
    const ts = [
      'const flag: boolean = true',
      'const obj: { a: number; b: (x: number) => string } = {',
      '  a: 1,',
      '  b: (x: number): string => (x > 0 ? String(x) : "0"),',
      '}',
      'const pick = flag ? (obj.a) : (2)',
      'const branch = flag ? (a) => a : (b) => b',
      'text(obj.b(pick) + branch("ok"))',
    ].join('\n')
    const res = stripTypeScriptSyntax(ts)
    assert.equal(res.stripped, true)
    assertLineCountSame(ts, res.code)
    assert.match(res.code, /a: 1,/)
    assert.match(res.code, /flag \? \(obj\.a\) : \(2\)/)
    assert.doesNotThrow(() => parseOk(res.code))
  })

  test('does not corrupt strings, template literals, comments, or regex literals', () => {
    const ts = [
      'const msg: string = "const x: number = 1; a!.b as const"',
      'const tpl = `interface Fake { x: number } ${msg as string} ${(42 as number)}`',
      '// const fake: string = 123',
      '/* type Ignored = { a: number } */',
      'const re1 = /a: b/',
      'const re2 = /a < b && c > d/g',
      'const re3 = /foo!/',
      'if (re1.test(tpl) || re2.test(msg) || re3.test(msg)) text(tpl)',
    ].join('\n')
    const res = stripTypeScriptSyntax(ts)
    assert.equal(res.stripped, true)
    assertLineCountSame(ts, res.code)
    assert.ok(res.code.includes('"const x: number = 1; a!.b as const"'))
    assert.ok(res.code.includes('interface Fake { x: number }'))
    assert.ok(res.code.includes('/a: b/'))
    assert.ok(res.code.includes('/a < b && c > d/g'))
    assert.ok(res.code.includes('/foo!/'))
    assert.doesNotThrow(() => parseOk(res.code))
  })

  test('fails safe and returns original code on unparseable JS/TS garbage', () => {
    const bad = 'const x: number = {{{ broken ((( ;;;'
    const res = stripTypeScriptSyntax(bad)
    assert.equal(res.stripped, false)
    assert.equal(res.code, bad)
  })

  test('preserves exact line numbers for preflightScript diagnostics', () => {
    const ts = [
      'interface Input {',
      '  path: string',
      '}',
      'const req: Input = { path: "a.txt" }',
      'await tools.unknown_tool(req)',
    ].join('\n')
    const res = stripTypeScriptSyntax(ts)
    assert.equal(res.stripped, true)
    assertLineCountSame(ts, res.code)
    const pre = preflightScript({ code: res.code, bindings: [] })
    assert.equal(pre.ok, false)
    assert.equal(pre.diagnostics[0].line, 5)
  })

  test('handles TS expressions inside template interpolations and type as a variable name', () => {
    const ts = [
      "const type: string = 'info'",
      'const items: string[] = ["a"]',
      'const summary = `${type as string}:${items[0]!}:${new Map<string, number>().size}`',
      'const cmp = (a: number, b: number, c: number, d: number) => Math.max(a < b ? 1 : 0, c > (d) ? 2 : 0)',
      'text(summary + cmp(1, 2, 4, 3))',
    ].join('\n')
    const res = stripTypeScriptSyntax(ts)
    assert.equal(res.stripped, true)
    assertLineCountSame(ts, res.code)
    assert.doesNotThrow(() => parseOk(res.code))
  })

  test('handles foo(a < b, c > (d)) without misparsing comparisons as generic call args', () => {
    const ts = [
      'const n: number = 1',
      'const f = (x: boolean, y: boolean) => x && y',
      'const ok = f(1 < 2, 4 > (3)) && n === 1',
      'text(String(ok))',
    ].join('\n')
    const res = stripTypeScriptSyntax(ts)
    assert.equal(res.stripped, true)
    assertLineCountSame(ts, res.code)
    assert.match(res.code, /f\(1 < 2, 4 > \(3\)\)/)
    assert.doesNotThrow(() => parseOk(res.code))
  })
})

// Every case runs: a wrong erasure usually still parses and only shows in the result.
describe('erased scripts compute what TypeScript would', () => {
  const run = async (code, globals = {}) => {
    const { code: js, error } = stripTypeScriptSyntax(code)
    assert.equal(error, undefined, error?.message)
    return new Function(...Object.keys(globals), `return (async () => {${js}\n})()`)(...Object.values(globals))
  }
  const cases = [
    ['cast before arithmetic', 'const count = 5; return count as number - 1', 4],
    ['cast before a comparison', 'const n = 3; return n as number > 2', true],
    ['cast to a qualified type', "const v = { Item: 'WRONG', ok: true }; const w = v as API.Item; return w.ok", true],
    ['cast to an indexed type', "const v = { id: 7 }; const w = v as Rows[number]['item']; return w.id", 7],
    ['cast to a function type', 'const f = (() => 2) as () => number; return f() + 1', 3],
    ['cast at a line end before a bracket', 'const a = [1, 2] as number[]\n;[3].forEach(n => a.push(n)); return a.length', 3],
    ['generic call as the only type', "return (await Promise.all<string>(['a', 'b'])).join('')", 'ab'],
    ['generic constructor as the only type', 'return new Set<string>(["a", "a"]).size', 1],
    ['generic method as the only type', 'return [1, 2, 3].reduce<number>((a, b) => a + b, 0)', 6],
    ['two type arguments inside a call', 'return Array.from(new Map<string, number>([["a", 1]]))[0][1]', 1],
    ['two type arguments that also name values', 'return [new Map<Number, undefined>([[1, undefined]])][0].size', 1],
    ['type arguments that share a name with a parameter', 'type K = string; const same = (K: string) => K; const make = <A, B>(x: number) => x; return [make<K, K>(3), same("a")].join()', '3,a'],
    ['a comparison with a member of Number', 'const a = 1; const f = (x, y) => [x, y]; return f(a < 2, Number.MAX_VALUE > (3)).join()', 'true,true'],
    ['type predicate', "const isS = (x: unknown): x is string => typeof x === 'string'; return ['a', 1].filter(isS).length", 1],
    ['ternary with arrow branches', 'const f = (on: boolean) => on ? (a: number) => a : (b: number) => -b; return f(false)(4)', -4],
    ['non-ASCII names and types', 'const 数量: 类型 = 3 as 类型; return 数量 + 1', 4],
    ['a comparison with a function', 'const a = 1, b = 3; function top() {} top.valueOf = () => 2; const f = (x, y) => [x, y]; return f(a < top, b > (2)).join()', 'true,true'],
    ['comparisons that look like type arguments', 'const [a, b, c, d] = [1, 2, 4, 3]; const f = (x, y) => [x, y]; return f(a < b, c > (d)).join()', 'true,true'],
    ['the same beside real types', 'const n: number = 1; const f = (x, y) => x && y; return f(n < 2, 4 > (3))', true],
  ]
  for (const [name, code, expected] of cases) {
    test(name, async () => assert.deepEqual(await run(code), expected))
  }

  test('a call before a generic call does not run twice or fail after its effect', async () => {
    const written = []
    const result = await run("await write('a'); return Promise.all<string>([Promise.resolve('b')])", { write: async x => { written.push(x) } })
    assert.deepEqual([written, result], [['a'], ['b']])
  })

  test('valid JavaScript stays untouched, including what TypeScript refuses', () => {
    for (const js of ['let a = 010; return a', 'with (inputs) { text(x) }', 'const as = 1; return as', 'label: for (;;) { break label }', 'if (i < n) x > (y)']) {
      assert.deepEqual(stripTypeScriptSyntax(js), { code: js, stripped: false })
    }
  })
})

test('preflight names the real error and line in a script with types', () => {
  const at = code => preflightScript({ code }).diagnostics?.[0]
  const unsupported = at('const a: number = 1\nenum Color { Red }')
  assert.match(unsupported.message, /enum is not supported in run_code/)
  assert.deepEqual([unsupported.line, unsupported.lineText], [2, 'enum Color { Red }'])
  // acorn alone would blame the annotation on line 1.
  assert.equal(at('const a: number = 1\nconst b = [1,,}').line, 2)
  assert.equal(at('const a: number = 1\nfoo(').line, 2)
  assert.match(at("const a: number = 1\nimport x from 'y'").message, /import\/export syntax is not available/)
  assert.equal(preflightScript({ code: '} function escape() {' }).ok, false)
})

describe('createDshPtcVariant', () => {
  test('exposes DSH-style PTC interface with fence unwrap, TS strip, dual MCP proxy, catalog diff, and retained vars', async () => {
    const variant = createDshPtcVariant()
    assert.equal(variant.id, 'dsh-ptc')
    assert.equal(variant.label, 'Variant B: DSH-style PTC (single entry + full TS SDK + TS strip)')

    const tools = [
      {
        name: 'read',
        description: 'Read a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
      {
        name: 'mcp__github__list_issues',
        description: 'List repo issues',
        parameters: { type: 'object', properties: { repo: { type: 'string' } }, required: ['repo'] },
      },
    ]

    const built = variant.buildPromptAndSchemas(tools)
    assert.equal(built.schemas.length, 1)
    assert.equal(built.schemas[0].name, 'run_code')
    assert.equal(built.toolCount, 2)
    assert.equal(typeof built.prefixHash, 'string')
    assert.ok(built.sdkText.includes('declare const tools:'))

    const prepared = variant.prepareCode(
      '```ts\nconst p: string = inputs.target\nconst data = await tools["mcp__github__list_issues"]({ repo: p })\ntext(String(data))\n```',
      { target: 'owner/repo' },
    )
    assert.equal(prepared.ok, true)
    assert.equal(prepared.unwrapped, true)
    assert.equal(prepared.stripped, true)
    assert.equal(prepared.inputs.target, 'owner/repo')
    assert.doesNotThrow(() => parseOk(prepared.code))

    const proxy = variant.createToolsProxy(
      { mcp__github__list_issues: async args => ({ ok: true, repo: args.repo }) },
      built.bindings,
    )
    const flatRes = await proxy['mcp__github__list_issues']({ repo: 'a/b' })
    const nestedRes = await proxy.mcp.github.list_issues({ repo: 'a/b' })
    assert.deepEqual(flatRes, nestedRes)

    const diff = variant.onToolCatalogChange(tools, [tools[0]])
    assert.equal(diff.prefixStable, false)
    assert.equal(diff.removed.length, 1)
    assert.equal(diff.cacheInvalidated, true)

    const desc = variant.describeDirectCall('mcp__github__list_issues')
    assert.equal(desc.allowed, false)
    assert.equal(desc.directAllowed, false)
    assert.equal(desc.entryTool, 'run_code')
    assert.ok(desc.snippet.includes('tools.mcp.github.list_issues'))
    assert.ok(desc.snippet.includes('tools["mcp__github__list_issues"]'))

    assert.equal(variant.recordRetainedVar('lastRepo', 'owner/repo'), 1)
    assert.equal(variant.retainedVars.get('lastRepo'), 'owner/repo')
    variant.resetSession()
    assert.equal(variant.retainedVars.size, 0)
  })
})
