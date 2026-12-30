import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  buildNodeArgs,
  buildReverseDependencyGraph,
  collectChangedFiles,
  extractImportSpecifiers,
  parseCliArgs,
  parseNameStatusZ,
  resolveImportSpecifier,
  runTestProcess,
  selectAffectedTests,
  stripComments,
} from '../scripts/test-changed.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = resolve(__dirname, '..')
const SCRIPT = join(PLUGIN_ROOT, 'scripts', 'test-changed.mjs')
const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }

function git(cwd, args) {
  const result = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', env: GIT_ENV })
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout.trim()
}

function writeRepoFile(dir, rel, content = 'x\n') {
  const full = join(dir, rel)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content)
}

function makeRepo(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-test-changed-'))
  git(dir, ['init', '-b', 'main'])
  git(dir, ['config', 'user.email', 'test@example.com'])
  git(dir, ['config', 'user.name', 'Test'])
  for (const [rel, content] of Object.entries(files)) writeRepoFile(dir, rel, content)
  git(dir, ['add', '-A'])
  git(dir, ['commit', '--allow-empty', '-m', 'base'])
  return dir
}

function makePluginFixture(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-test-changed-plugin-'))
  for (const [rel, content] of Object.entries(files)) writeRepoFile(dir, rel, content)
  return dir
}

describe('test-changed argument parsing', () => {
  it('parses defaults and every supported option including -- passthrough', () => {
    assert.deepEqual(parseCliArgs([]), { base: null, listOnly: false, concurrency: 2, timeoutMs: 120000, extraArgs: [] })
    assert.deepEqual(parseCliArgs(['--base', 'origin/dev', '--list', '--concurrency', '4', '--timeout=5000', '--', '--test-name-pattern', 'foo']), {
      base: 'origin/dev',
      listOnly: true,
      concurrency: 4,
      timeoutMs: 5000,
      extraArgs: ['--test-name-pattern', 'foo'],
    })
    assert.equal(parseCliArgs(['--base=main', '--concurrency=8']).base, 'main')
  })

  it('rejects unknown options and invalid numbers with clear errors', () => {
    for (const argv of [['--bogus'], ['--base'], ['--base='], ['--concurrency', '0'], ['--concurrency', 'abc'], ['--timeout', '1.5'], ['--timeout', '-1']]) {
      assert.throws(() => parseCliArgs(argv), /Unknown option|Missing value|Invalid concurrency|Invalid timeout/u)
    }
  })

  it('rejects --base values that start with a dash', () => {
    for (const argv of [['--base', '--help'], ['--base=--help'], ['--base', '-foo'], ['--base=-bar']]) {
      assert.throws(() => parseCliArgs(argv), /Invalid --base/u)
    }
  })
})

describe('test-changed name-status parsing and import scanning', () => {
  it('parses NUL separated name-status records including spaces and Chinese paths', () => {
    assert.deepEqual(parseNameStatusZ('M\0ds-bot/src/a.js\0D\0ds-bot/中文 文件.js\0A\0ds-bot/new file.js\0'), [
      { status: 'M', path: 'ds-bot/src/a.js' },
      { status: 'D', path: 'ds-bot/中文 文件.js' },
      { status: 'A', path: 'ds-bot/new file.js' },
    ])
  })

  it('extracts multi-line imports, side-effect imports, re-exports, require(), import() and new URL references', () => {
    const source = [
      "import { a, b } from '../src/one.js'",
      `import {
        c
      } from '../src/multi.js'`,
      "import '../src/side.js'",
      "export { x } from '../src/reexport.js'",
      "export * from '../src/star.js'",
      "const one = await import('../src/dynamic.js')",
      "const two = require('../src/required.js')",
      "const url = new URL('../src/data.json', import.meta.url)",
    ].join('\n')
    const specs = extractImportSpecifiers(source)
    for (const expected of ['../src/one.js', '../src/multi.js', '../src/side.js', '../src/reexport.js', '../src/star.js', '../src/dynamic.js', '../src/required.js', '../src/data.json']) {
      assert.ok(specs.includes(expected), `missing ${expected}`)
    }
  })

  it('ignores comments and does not let a quoted import fragment swallow the next specifier', () => {
    const source = [
      "import { a, // don't drop the real module",
      "b } from './mod.js'",
      "const msg = 'failed to import ' + name",
      "import { x } from './real.js'",
      "import { y } from \"./also.js\"",
    ].join('\n')
    const specs = extractImportSpecifiers(source)
    assert.ok(specs.includes('./mod.js'), specs.join(','))
    assert.ok(specs.includes('./real.js'), specs.join(','))
    assert.ok(specs.includes('./also.js'), specs.join(','))
    assert.equal(specs.some((spec) => spec.includes('\n') || spec.includes('\r')), false)
    const mismatched = "import { z } from './left.js\""
    assert.equal(extractImportSpecifiers(mismatched).includes('./left.js'), false)
    const split = "import { z } from './line\nbreak.js'"
    assert.equal(extractImportSpecifiers(split).some((spec) => spec.includes('break.js')), false)
  })

  it('ignores regex contents without losing subsequent dependency references', () => {
    const source = [
      String.raw`const comment = /\/\*[\s\S]*?\*\//; const slash = /a\/*/`,
      "const quote = /'/; const fake = /import('not-a-module')/",
      '// import(variable)',
      "const imported = import('./dynamic.js')",
      "const required = require('./required.cjs')",
      "const data = new URL('./data.json', import.meta.url)",
    ].join('\n')
    assert.deepEqual(extractImportSpecifiers(source).sort(), ['./data.json', './dynamic.js', './required.cjs'])
    assert.doesNotMatch(stripComments(source), /import\(variable\)|not-a-module/u)
  })

  it('resolves extensionless, directory-index and query-suffixed relative specifiers only', () => {
    const dir = makePluginFixture({
      'src/one.js': 'export const one = 1\n',
      'src/dir/index.js': 'export const dir = 1\n',
    })
    try {
      assert.equal(resolveImportSpecifier(dir, 'test/x.test.js', '../src/one'), 'src/one.js')
      assert.equal(resolveImportSpecifier(dir, 'test/x.test.js', '../src/dir'), 'src/dir/index.js')
      assert.equal(resolveImportSpecifier(dir, 'test/x.test.js', '../src/one.js?raw=1'), 'src/one.js')
      assert.equal(resolveImportSpecifier(dir, 'test/x.test.js', '../src/one.js#frag'), 'src/one.js')
      assert.equal(resolveImportSpecifier(dir, 'test/x.test.js', 'node:path'), null)
      assert.equal(resolveImportSpecifier(dir, 'test/x.test.js', '../src/missing.js'), null)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('test-changed git change collection', () => {
  it('merges staged, unstaged and untracked changes and skips ignored files', () => {
    const repo = makeRepo({
      'staged.js': 'a\n',
      'unstaged.js': 'a\n',
      'deleted.js': 'a\n',
      '.gitignore': 'ignored.js\n',
    })
    try {
      writeFileSync(join(repo, 'staged.js'), 'b\n')
      git(repo, ['add', 'staged.js'])
      writeFileSync(join(repo, 'unstaged.js'), 'b\n')
      writeFileSync(join(repo, 'deleted.js'), 'b\n')
      rmSync(join(repo, 'deleted.js'))
      writeFileSync(join(repo, 'new file.js'), 'new\n')
      writeFileSync(join(repo, '中文 文件.js'), 'new\n')
      writeFileSync(join(repo, 'ignored.js'), 'ignored\n')

      const byPath = new Map(collectChangedFiles({ cwd: repo }).map((entry) => [entry.path, entry.status]))
      assert.equal(byPath.get('staged.js'), 'M')
      assert.equal(byPath.get('unstaged.js'), 'M')
      assert.equal(byPath.get('deleted.js'), 'D')
      assert.equal(byPath.get('new file.js'), '?')
      assert.equal(byPath.get('中文 文件.js'), '?')
      assert.equal(byPath.has('ignored.js'), false)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('--base diffs from the merge base and includes working tree changes, but not main-only commits', () => {
    const repo = makeRepo({ 'base.txt': 'base\n' })
    try {
      git(repo, ['checkout', '-b', 'feature'])
      writeRepoFile(repo, 'feature.js', 'feature\n')
      git(repo, ['add', '-A'])
      git(repo, ['commit', '-m', 'feature'])
      writeRepoFile(repo, 'worktree.js', 'worktree\n')

      git(repo, ['checkout', 'main'])
      writeRepoFile(repo, 'main-only.js', 'main\n')
      git(repo, ['add', 'main-only.js'])
      git(repo, ['commit', '-m', 'main only'])
      git(repo, ['checkout', 'feature'])

      const paths = collectChangedFiles({ cwd: repo, base: 'main' }).map((entry) => entry.path)
      assert.ok(paths.includes('feature.js'))
      assert.ok(paths.includes('worktree.js'))
      assert.equal(paths.includes('main-only.js'), false)
      assert.throws(() => collectChangedFiles({ cwd: repo, base: 'no-such-ref' }), /Cannot resolve --base/u)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })
})

describe('test-changed dependency graph and selection', () => {
  function fixture() {
    return makePluginFixture({
      'test/alpha.test.js': "import { value } from '../src/one.js'\n",
      'test/beta.test.js': "import '../src/two.js'\n",
      'test/gamma.test.js': "import '../src/gamma.js'\n",
      'test/cycle.test.js': "import '../src/cycle-a.js'\n",
      'src/one.js': "import { two } from './two.js'\nexport const value = two\n",
      'src/two.js': "import './three.js'\nexport const two = 2\n",
      'src/three.js': 'export const three = 3\n',
      'src/gamma.js': 'export const gamma = 1\n',
      'src/cycle-a.js': "import './cycle-b.js'\nexport const a = 1\n",
      'src/cycle-b.js': "import './cycle-a.js'\nexport const b = 1\n",
      'src/never-imported.js': 'export const nobody = 1\n',
      'src/dynamic-var.js': 'const name = "./x.js"; const wait = import(name)\n',
    })
  }

  it('finds direct, transitive and cyclic dependents without duplicates', () => {
    const root = fixture()
    try {
      const graph = buildReverseDependencyGraph(root)
      const direct = selectAffectedTests([{ path: 'ds-bot/src/two.js', status: 'M' }], { pluginRoot: root, graph })
      assert.deepEqual(direct.tests, ['test/alpha.test.js', 'test/beta.test.js'])
      const cycle = selectAffectedTests([{ path: 'ds-bot/src/cycle-b.js', status: 'M' }], { pluginRoot: root, graph })
      assert.ok(cycle.tests.includes('test/cycle.test.js'))
      const both = selectAffectedTests([{ path: 'ds-bot/src/two.js' }, { path: 'ds-bot/src/gamma.js' }], { pluginRoot: root, graph })
      assert.deepEqual(both.tests, ['test/alpha.test.js', 'test/beta.test.js', 'test/gamma.test.js'])
      assert.equal(new Set(both.tests).size, both.tests.length)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('always includes a directly changed top-level test file and maps client and workflow changes', () => {
    const root = makePluginFixture({
      'test/client-bundle.test.js': '',
      'test/ui-architecture-guard.test.js': '',
      'test/composer-slot-guard.test.js': '',
      'test/style-debt.test.js': '',
      'test/ci-workflows.test.js': '',
      'test/release-milestone.test.js': '',
      'test/read-theme.test.js': "readFileSync(new URL('../src/client/theme.js', import.meta.url))\n",
      'src/client/theme.js': 'export const theme = 1\n',
    })
    try {
      const directTest = selectAffectedTests([{ path: 'ds-bot/test/read-theme.test.js' }], { pluginRoot: root })
      assert.ok(directTest.tests.includes('test/read-theme.test.js'))
      const client = selectAffectedTests([{ path: 'ds-bot/src/client/theme.js' }], { pluginRoot: root })
      for (const guard of ['test/client-bundle.test.js', 'test/ui-architecture-guard.test.js', 'test/composer-slot-guard.test.js', 'test/style-debt.test.js']) {
        assert.ok(client.tests.includes(guard), `client change must include ${guard}`)
      }
      assert.ok(client.tests.includes('test/read-theme.test.js'))
      const workflow = selectAffectedTests([{ path: '.github/workflows/test.yml' }], { pluginRoot: root })
      assert.deepEqual(workflow.tests, ['test/ci-workflows.test.js'])
      const releaseMilestone = selectAffectedTests([{ path: 'scripts/check-release-milestone.mjs' }], { pluginRoot: root })
      assert.deepEqual(releaseMilestone.tests, ['test/ci-workflows.test.js', 'test/release-milestone.test.js'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('does not fall back to all tests for a changed top-level test file whose text contains non-literal import syntax', () => {
    const root = makePluginFixture({ 'test/dynamic-text.test.js': "const text = 'import(x)'\n" })
    try {
      const result = selectAffectedTests([{ path: 'ds-bot/test/dynamic-text.test.js' }], { pluginRoot: root })
      assert.equal(result.mode, 'selected')
      assert.deepEqual(result.tests, ['test/dynamic-text.test.js'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('strips comments before treating non-literal dynamic imports as unparseable source', () => {
    const root = makePluginFixture({
      'test/comment.test.js': "import '../src/comment-only.js'\n",
      'src/comment-only.js': '// import(foo)\n/* import(bar) */\nexport const comment = 1\n',
    })
    try {
      const result = selectAffectedTests([{ path: 'ds-bot/src/comment-only.js' }], { pluginRoot: root })
      assert.equal(result.mode, 'selected')
      assert.deepEqual(result.tests, ['test/comment.test.js'])
      assert.doesNotMatch(stripComments('// import(foo)\nconst a = "x // y"\n/* import(bar) */\n'), /import\(/u)
      assert.match(stripComments('const a = "x // y"\n'), /x \/\/ y/u)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('falls back to all tests for a computed import after a regex containing a comment opener', () => {
    const root = makePluginFixture({
      'test/loader.test.js': "import '../src/loader.js'\n",
      'src/loader.js': String.raw`const re = /a\/*/; export const load = (name) => import(name)`,
    })
    try {
      const result = selectAffectedTests(['ds-bot/src/loader.js'], { pluginRoot: root })
      assert.equal(result.mode, 'full')
      assert.match(result.reason, /non-literal dynamic import/u)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('treats bin/* and root *.mjs/*.cjs as relevant sources and stays conservative for JSX/TS dynamic imports', () => {
    const root = makePluginFixture({
      'test/alpha.test.js': "import '../src/alpha.js'\n",
      'src/alpha.js': 'export const a = 1\n',
      'bin/tool-cli.mjs': 'export const run = () => 1\n',
      'root-helper.mjs': 'export const h = 1\n',
      'src/view.jsx': "export const View = () => <p>don't break</p>\nconst url = /https?:\\/\\//\nexport const load = (m) => import(m)\n",
      'src/tags.jsx': 'export const Tags = () => (<div>a</div>, import(m), <div>b</div>)\n',
    })
    try {
      assert.equal(selectAffectedTests([{ path: 'ds-bot/bin/tool-cli.mjs' }], { pluginRoot: root }).mode, 'full')
      assert.equal(selectAffectedTests([{ path: 'ds-bot/root-helper.mjs' }], { pluginRoot: root }).mode, 'full')
      const jsx = selectAffectedTests([{ path: 'ds-bot/src/view.jsx' }], { pluginRoot: root })
      assert.equal(jsx.mode, 'full')
      assert.match(jsx.reason, /non-literal dynamic import/u)
      const tags = selectAffectedTests([{ path: 'ds-bot/src/tags.jsx' }], { pluginRoot: root })
      assert.equal(tags.mode, 'full')
      assert.match(tags.reason, /non-literal dynamic import/u)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('falls back to all top-level tests for infrastructure changes, deletions and source with zero hits, and stays quiet for unrelated files', () => {
    const root = fixture()
    try {
      for (const path of ['ds-bot/package.json', 'ds-bot/package-lock.json', 'ds-bot/test/harness-resolve.mjs', 'scripts/run-node-tests.mjs', 'ds-bot/scripts/run-tests-shard.mjs', 'ds-bot/scripts/test-changed.mjs', 'ds-bot/scripts/build-client.mjs', 'ds-bot/dev/harness/package.json']) {
        const result = selectAffectedTests([{ path }], { pluginRoot: root })
        assert.equal(result.mode, 'full', `${path} must fall back to all tests`)
        assert.ok(result.reason)
      }
      const launcherFallback = selectAffectedTests([{ path: 'scripts/run-node-tests.mjs' }], { pluginRoot: PLUGIN_ROOT })
      assert.equal(launcherFallback.mode, 'full')
      assert.match(launcherFallback.reason, /test runner changed: scripts\/run-node-tests\.mjs/u)
      assert.equal(selectAffectedTests([{ path: 'ds-bot/src/two.js', status: 'D' }], { pluginRoot: root }).mode, 'full')
      assert.equal(selectAffectedTests([{ path: 'ds-bot/src/never-imported.js' }], { pluginRoot: root }).mode, 'full')
      assert.equal(selectAffectedTests([{ path: 'ds-bot/src/dynamic-var.js' }], { pluginRoot: root }).mode, 'full')
      assert.equal(selectAffectedTests([{ path: 'ds-bot/src/two.js' }, { path: 'ds-bot/src/never-imported.js' }], { pluginRoot: root }).mode, 'full')
      assert.equal(selectAffectedTests([{ path: 'README.md' }], { pluginRoot: root }).mode, 'none')
      assert.equal(selectAffectedTests([], { pluginRoot: root }).mode, 'none')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('follows imports that leave ds-bot/ and maps paths that are not imported', () => {
    const repo = mkdtempSync(join(tmpdir(), 'dsb-test-changed-repo-'))
    const plugin = join(repo, 'ds-bot')
    try {
      writeRepoFile(repo, 'start.ps1', 'param()\n')
      writeRepoFile(repo, 'start.cmd', '@echo off\n')
      writeRepoFile(repo, 'start.sh', '#!/bin/sh\n')
      writeRepoFile(repo, 'start.command', '#!/bin/sh\n')
      writeRepoFile(repo, 'scripts/start.mjs', 'export const start = 1\n')
      writeRepoFile(repo, 'CHANGELOG.md', '# log\n')
      writeRepoFile(repo, 'scripts/alpha-version.mjs', 'export const alpha = 1\n')
      writeRepoFile(repo, 'scripts/check-pure-base-sync.mjs', 'export const sync = 1\n')
      writeRepoFile(repo, 'scripts/scan.mjs', 'export const scan = 1\n')
      writeRepoFile(repo, 'link/index.js', 'export const link = 1\n')
      writeRepoFile(repo, 'ds-bot/assets/fonts/a.woff2', 'wOF2')
      writeRepoFile(repo, 'ds-bot/test/alpha-version.test.js', "import { alpha } from '../../scripts/alpha-version.mjs'\n")
      writeRepoFile(repo, 'ds-bot/test/pure-base-sync.test.js', "import { sync } from '../../scripts/check-pure-base-sync.mjs'\n")
      writeRepoFile(repo, 'ds-bot/test/ci-workflows.test.js', 'export const workflows = 1\n')
      writeRepoFile(repo, 'ds-bot/test/scan-script.test.js', 'export const scanTest = 1\n')
      writeRepoFile(repo, 'ds-bot/test/start-script.test.js', "const script = new URL('../../start.ps1', import.meta.url)\n")
      writeRepoFile(repo, 'ds-bot/test/release-notes.test.js', 'export const notes = 1\n')
      writeRepoFile(repo, 'ds-bot/test/link-bundle.test.js', 'export const bundle = 1\n')
      writeRepoFile(repo, 'ds-bot/test/reply-fonts.test.js', 'export const fonts = 1\n')
      writeRepoFile(repo, 'ds-bot/src/quoted.js', 'export const quoted = 1\n')
      writeRepoFile(repo, 'ds-bot/test/quoted-comment.test.js', "import { a, // don't\nb } from '../src/quoted.js'\n")

      const graph = buildReverseDependencyGraph(plugin)
      assert.ok(graph.get('../scripts/alpha-version.mjs')?.has('test/alpha-version.test.js'))
      assert.ok(graph.get('../scripts/check-pure-base-sync.mjs')?.has('test/pure-base-sync.test.js'))
      assert.ok(graph.get('../start.ps1')?.has('test/start-script.test.js'))
      assert.ok(graph.get('src/quoted.js')?.has('test/quoted-comment.test.js'))

      const alpha = selectAffectedTests([{ path: 'scripts/alpha-version.mjs' }], { pluginRoot: plugin, graph })
      assert.equal(alpha.mode, 'selected')
      assert.ok(alpha.tests.includes('test/alpha-version.test.js'))
      assert.ok(alpha.tests.includes('test/ci-workflows.test.js'))

      const sync = selectAffectedTests([{ path: 'scripts/check-pure-base-sync.mjs' }], { pluginRoot: plugin, graph })
      assert.ok(sync.tests.includes('test/pure-base-sync.test.js'))
      assert.ok(sync.tests.includes('test/ci-workflows.test.js'))
      assert.equal(sync.mode, 'selected')

      for (const [path, testFile] of [
        ['scripts/check-docs.mjs', 'test/docs-hygiene.test.js'],
        ['scripts/check-pr-hygiene.mjs', 'test/repo-invariants.test.js'],
      ]) {
        writeRepoFile(repo, path, 'export const check = 1\n')
        writeRepoFile(repo, `ds-bot/${testFile}`, `import { check } from '../../${path}'\n`)
        const result = selectAffectedTests([{ path }], { pluginRoot: plugin })
        assert.equal(result.mode, 'selected')
        assert.deepEqual(result.tests, ['test/ci-workflows.test.js', testFile])
      }

      for (const [path, testFile] of [
        ['scripts/scan.mjs', 'test/scan-script.test.js'],
        ['start.ps1', 'test/start-script.test.js'],
        ['start.cmd', 'test/start-script.test.js'],
        ['start.sh', 'test/start-script.test.js'],
        ['start.command', 'test/start-script.test.js'],
        ['scripts/start.mjs', 'test/start-script.test.js'],
        ['CHANGELOG.md', 'test/release-notes.test.js'],
        ['link/index.js', 'test/link-bundle.test.js'],
        ['ds-bot/assets/fonts/a.woff2', 'test/reply-fonts.test.js'],
      ]) {
        const result = selectAffectedTests([{ path }], { pluginRoot: plugin, graph })
        assert.equal(result.mode, 'selected', path)
        assert.ok(result.tests.includes(testFile), `${path} -> ${result.tests.join(',')}`)
      }

      const quoted = selectAffectedTests([{ path: 'ds-bot/src/quoted.js' }], { pluginRoot: plugin, graph })
      assert.ok(quoted.tests.includes('test/quoted-comment.test.js'))

      const missing = selectAffectedTests([{ path: 'link/gone.js' }], { pluginRoot: join(repo, 'missing-plugin'), graph: new Map() })
      assert.equal(missing.mode, 'full')
      assert.match(missing.reason, /mapped tests are missing/u)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('follows sibling-package imports and maps desktop css plus cloud-auth resources', () => {
    const repo = mkdtempSync(join(tmpdir(), 'dsb-test-changed-siblings-'))
    const plugin = join(repo, 'ds-bot')
    try {
      writeRepoFile(repo, 'start.ps1', 'param()\n')
      writeRepoFile(repo, 'cloud-auth/src/index.js', "export { device } from './device-auth.js'\n")
      writeRepoFile(repo, 'cloud-auth/src/device-auth.js', "export { provider } from './providers.js'\nexport const device = 1\n")
      writeRepoFile(repo, 'cloud-auth/src/providers.js', 'export const provider = 1\n')
      writeRepoFile(repo, 'cloud-auth/src/orphan.js', 'export const orphan = 1\n')
      writeRepoFile(repo, 'cloud-auth/schema.sql', 'create table t(id int);\n')
      writeRepoFile(repo, 'cloud-auth/README.md', '# auth\n')
      writeRepoFile(repo, 'link/server/server.ts', "import { auth } from './auth.ts'\nimport { store } from './store'\nimport { web } from './web.ts'\nexport const server = auth + store + web\n")
      writeRepoFile(repo, 'link/server/auth.ts', 'export const auth = 1\n')
      writeRepoFile(repo, 'link/server/store.ts', 'export const store = 1\n')
      writeRepoFile(repo, 'link/server/panel.tsx', 'export const panel = 1\n')
      writeRepoFile(repo, 'link/server/web.ts', "import { panel } from './panel'\nexport const web = panel\n")
      writeRepoFile(repo, 'app/ui/src/theme/app.css', '.a{color:red}\n')
      writeRepoFile(repo, 'app/ui/src/html-preview.js', 'export const preview = 1\n')
      writeRepoFile(repo, 'ds-bot/test/cloud-auth.test.js', "import { device } from '../../cloud-auth/src/index.js'\nimport schema from '../../cloud-auth/schema.sql'\nexport const cloud = device + schema\n")
      writeRepoFile(repo, 'ds-bot/test/phone.test.js', "import { server } from '../../link/server/server.ts'\nexport const phone = server\n")
      writeRepoFile(repo, 'ds-bot/test/link-bundle.test.js', 'export const bundle = 1\n')
      writeRepoFile(repo, 'ds-bot/test/style-debt.test.js', 'export const debt = 1\n')
      writeRepoFile(repo, 'ds-bot/test/ui-standard-guards.test.js', '')

      const graph = buildReverseDependencyGraph(plugin)
      assert.ok(graph.get('../cloud-auth/src/device-auth.js')?.has('../cloud-auth/src/index.js'))
      assert.ok(graph.get('../cloud-auth/src/providers.js')?.has('../cloud-auth/src/device-auth.js'))
      assert.ok(graph.get('../link/server/auth.ts')?.has('../link/server/server.ts'))
      assert.ok(graph.get('../link/server/store.ts')?.has('../link/server/server.ts'))
      assert.ok(graph.get('../link/server/panel.tsx')?.has('../link/server/web.ts'))
      assert.equal(graph.has('../cloud-auth/src/orphan.js'), false)

      const device = selectAffectedTests([{ path: 'cloud-auth/src/device-auth.js' }], { pluginRoot: plugin, graph })
      assert.equal(device.mode, 'selected')
      assert.deepEqual(device.tests, ['test/cloud-auth.test.js'])
      const providers = selectAffectedTests([{ path: 'cloud-auth/src/providers.js' }], { pluginRoot: plugin, graph })
      assert.deepEqual(providers.tests, ['test/cloud-auth.test.js'])
      const orphan = selectAffectedTests([{ path: 'cloud-auth/src/orphan.js' }], { pluginRoot: plugin, graph })
      assert.equal(orphan.mode, 'none')

      const auth = selectAffectedTests([{ path: 'link/server/auth.ts' }], { pluginRoot: plugin, graph })
      assert.equal(auth.mode, 'selected')
      assert.deepEqual(auth.tests, ['test/link-bundle.test.js', 'test/phone.test.js'])
      const panel = selectAffectedTests([{ path: 'link/server/panel.tsx' }], { pluginRoot: plugin, graph })
      assert.equal(panel.mode, 'selected')
      assert.deepEqual(panel.tests, ['test/link-bundle.test.js', 'test/phone.test.js'])
      const store = selectAffectedTests([{ path: 'link/server/store.ts' }], { pluginRoot: plugin, graph })
      assert.deepEqual(store.tests, ['test/link-bundle.test.js', 'test/phone.test.js'])

      const css = selectAffectedTests([{ path: 'app/ui/src/theme/app.css' }], { pluginRoot: plugin, graph })
      assert.equal(css.mode, 'selected')
      assert.deepEqual(css.tests, ['test/style-debt.test.js', 'test/ui-standard-guards.test.js'])
      const preview = selectAffectedTests([{ path: 'app/ui/src/html-preview.js' }], { pluginRoot: plugin, graph })
      assert.equal(preview.mode, 'none')

      for (const path of ['cloud-auth/schema.sql', 'cloud-auth/README.md']) {
        const result = selectAffectedTests([{ path }], { pluginRoot: plugin, graph })
        assert.equal(result.mode, 'selected', path)
        assert.ok(result.tests.includes('test/cloud-auth.test.js'), path)
      }
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('keeps same-named plugin and repo-root dependencies separate', () => {
    const repo = mkdtempSync(join(tmpdir(), 'dsb-test-changed-collision-'))
    const plugin = join(repo, 'ds-bot')
    try {
      writeRepoFile(repo, 'start.ps1', 'param()\n')
      writeRepoFile(repo, 'scripts/shared.mjs', "export * from './leaf.mjs'\n")
      writeRepoFile(repo, 'scripts/leaf.mjs', 'export const leaf = 1\n')
      writeRepoFile(repo, 'ds-bot/scripts/shared.mjs', 'export const leaf = 2\n')
      writeRepoFile(repo, 'ds-bot/test/plugin.test.js', "import '../scripts/shared.mjs'\n")
      writeRepoFile(repo, 'ds-bot/test/root.test.js', "import '../../scripts/shared.mjs'\n")
      const graph = buildReverseDependencyGraph(plugin)
      for (const [path, testFile] of [
        ['scripts/shared.mjs', 'test/root.test.js'],
        ['scripts/leaf.mjs', 'test/root.test.js'],
        ['ds-bot/scripts/shared.mjs', 'test/plugin.test.js'],
      ]) {
        const result = selectAffectedTests([path], { pluginRoot: plugin, graph })
        assert.equal(result.mode, 'selected', path)
        assert.deepEqual(result.tests, [testFile], path)
      }
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('selects the real relay and cloud-auth tests for sibling sources and desktop css', () => {
    const graph = buildReverseDependencyGraph(PLUGIN_ROOT)
    for (const file of ['device-auth.js', 'oauth-provider.js', 'oauth-pages.js', 'oauth-clients.js', 'providers.js']) {
      const result = selectAffectedTests([{ path: `cloud-auth/src/${file}` }], { pluginRoot: PLUGIN_ROOT, graph })
      assert.equal(result.mode, 'selected', file)
      assert.ok(result.tests.includes('test/cloud-auth.test.js'), `${file} -> ${result.tests.join(',')}`)
    }
    const relayTests = [
      'test/phone.test.js',
      'test/phone-push.test.js',
      'test/cloud-auth.test.js',
      'test/external-api.test.js',
      'test/core-state-durability.test.js',
    ]
    for (const file of ['auth.ts', 'gateway.ts', 'store.ts', 'web.ts']) {
      const result = selectAffectedTests([{ path: `link/server/${file}` }], { pluginRoot: PLUGIN_ROOT, graph })
      assert.equal(result.mode, 'selected', file)
      for (const testFile of relayTests) {
        assert.ok(result.tests.includes(testFile), `${file} -> ${testFile}; got ${result.tests.join(',')}`)
      }
      assert.ok(result.tests.includes('test/link-bundle.test.js'), file)
    }
    const css = selectAffectedTests([{ path: 'app/ui/src/app.css' }], { pluginRoot: PLUGIN_ROOT, graph })
    assert.equal(css.mode, 'selected')
    for (const testFile of ['test/style-debt.test.js', 'test/transcript-polish.test.js', 'test/ui-standard-guards.test.js']) {
      assert.ok(css.tests.includes(testFile), testFile)
    }
    for (const [path, testFile] of [
      ['ds-bot/src/deep-view/option-keys.js', 'test/deep-view-sync.test.js'],
      ['ds-bot/src/deep-view/react/draft-fill.jsx', 'test/client-bundle.test.js'],
      ['ds-bot/src/office/cli.js', 'test/office.test.js'],
      ['ds-bot/office.js', 'test/office.test.js'],
      ['ds-bot/src/client/themes.js', 'test/ui-standard-guards.test.js'],
      ['ds-bot/src/client/themes.js', 'test/i18n.test.js'],
      ['ds-bot/cordis.patch.yml', 'test/settings-shell.test.js'],
      ['scripts/release-auto-fixes.mjs', 'test/ci-workflows.test.js'],
      ['.agents/skills/issue-triage/scripts/snapshot.mjs', 'test/repo-invariants.test.js'],
    ]) {
      const result = selectAffectedTests([path], { pluginRoot: PLUGIN_ROOT, graph })
      assert.equal(result.mode, 'selected', path)
      assert.ok(result.tests.includes(testFile), `${path} -> ${result.tests.join(',')}`)
    }
    for (const path of ['cloud-auth/schema.sql', 'cloud-auth/wrangler.example.jsonc', 'cloud-auth/README.md']) {
      const result = selectAffectedTests([{ path }], { pluginRoot: PLUGIN_ROOT, graph })
      assert.equal(result.mode, 'selected', path)
      assert.ok(result.tests.includes('test/cloud-auth.test.js'), `${path} -> ${result.tests.join(',')}`)
    }
  })
})

describe('test-changed runner arguments', () => {
  it('builds node --test args like run-tests-shard and passes through the child status', () => {
    assert.deepEqual(buildNodeArgs(['test/a.test.js'], { concurrency: 3, timeoutMs: 42, extraArgs: ['--test-name-pattern', 'x'] }), [
      '--import', './test/harness-resolve.mjs',
      '--test',
      '--test-concurrency=3',
      '--test-timeout=42',
      '--test-force-exit',
      '--test-name-pattern', 'x',
      'test/a.test.js',
    ])

    let seen
    const fake = (command, args, options) => {
      seen = { command, args, options }
      return { status: 7 }
    }
    assert.equal(runTestProcess(['test/a.test.js'], { concurrency: 1, timeoutMs: 10 }, fake), 7)
    assert.equal(seen.command, process.execPath)
    assert.equal(seen.options.cwd, PLUGIN_ROOT)
    assert.equal(seen.options.stdio, 'inherit')
    assert.equal(runTestProcess(['test/a.test.js'], {}, () => ({ status: null, signal: 'SIGTERM' })), 1)
    assert.equal(runTestProcess(['test/a.test.js'], {}, () => ({ status: null, error: new Error('boom') })), 1)
  })
})

describe('test-changed CLI list mode', () => {
  it('prints only sorted test paths on stdout and statistics on stderr', () => {
    const repo = makeRepo({ 'ds-bot/src/client/themes.js': 'export const theme = 1\n' })
    try {
      writeFileSync(join(repo, 'ds-bot/src/client/themes.js'), 'export const theme = 2\n')
      const result = spawnSync(process.execPath, [SCRIPT, '--list'], { cwd: repo, encoding: 'utf8', env: GIT_ENV })
      assert.equal(result.status, 0, result.stderr)
      const lines = result.stdout.split(/\r?\n/u).filter(Boolean)
      assert.ok(lines.length > 0)
      assert.ok(lines.every((line) => line.endsWith('.test.js')))
      assert.ok(lines.includes('test/client-bundle.test.js'))
      assert.equal(result.stdout.includes('test-changed:'), false)
      assert.match(result.stderr, /test-changed: selected \d+ of \d+ top-level test files/u)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('exits quietly with no output for no changes, and exits 2 for invalid options or bases', () => {
    const repo = makeRepo({ 'README.md': 'x\n' })
    try {
      const quiet = spawnSync(process.execPath, [SCRIPT, '--list'], { cwd: repo, encoding: 'utf8', env: GIT_ENV })
      assert.equal(quiet.status, 0)
      assert.equal(quiet.stdout, '')
      assert.match(quiet.stderr, /no affected top-level tests/u)

      const badOption = spawnSync(process.execPath, [SCRIPT, '--bogus'], { cwd: repo, encoding: 'utf8', env: GIT_ENV })
      assert.equal(badOption.status, 2)
      const badBase = spawnSync(process.execPath, [SCRIPT, '--list', '--base', 'no-such-ref'], { cwd: repo, encoding: 'utf8', env: GIT_ENV })
      assert.equal(badBase.status, 2)
      assert.match(badBase.stderr, /Cannot resolve --base/u)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })
})
