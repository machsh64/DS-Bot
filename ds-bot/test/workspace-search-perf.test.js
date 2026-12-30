import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { test } from 'node:test'
import { createWorkspaceSearcher, isGitignored, parseGitignore } from '../src/host/workspace-search.js'

const withinRoot = (inner, outer) => inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep)

const makeWorkspace = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-ws-perf-'))
  t.after(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) })
  return realpathSync.native(dir)
}

const searchAll = async (searcher, opts) => {
  const entries = []
  let searchId = ''
  let result
  for (let guard = 0; guard < 500; guard += 1) {
    result = await searcher.search({ ...opts, searchId })
    entries.push(...result.entries)
    if (result.done) return { entries, result }
    searchId = result.searchId
  }
  assert.fail('search must terminate')
}

test('workspace-search skips .gitignore realpath probes in directories without a .gitignore file', async (t) => {
  const root = makeWorkspace(t)
  writeFileSync(join(root, '.gitignore'), '*.ignored\n')
  mkdirSync(join(root, 'a', 'b', 'c'), { recursive: true })
  mkdirSync(join(root, 'with-nested'))
  writeFileSync(join(root, 'with-nested', '.gitignore'), 'secret.txt\n')
  writeFileSync(join(root, 'with-nested', 'secret.txt'), 'x')
  writeFileSync(join(root, 'with-nested', 'visible.txt'), 'x')
  writeFileSync(join(root, 'a', 'b', 'c', 'visible.txt'), 'x')
  writeFileSync(join(root, 'a', 'b', 'c', 'skip.ignored'), 'x')
  // A directory literally named `.gitignore` should be skipped without probing readIgnoreFile.
  mkdirSync(join(root, 'dir-named-ignore', '.gitignore'), { recursive: true })
  writeFileSync(join(root, 'dir-named-ignore', 'visible.txt'), 'x')

  const probedGitignores = []
  const origRealpath = fsp.realpath
  fsp.realpath = async (target, options) => {
    const s = String(target)
    if (s.endsWith(`${sep}.gitignore`) || s.endsWith('/.gitignore')) {
      probedGitignores.push(s)
    }
    return origRealpath(target, options)
  }
  syncBuiltinESMExports()
  t.after(() => {
    fsp.realpath = origRealpath
    syncBuiltinESMExports()
  })

  const searcher = createWorkspaceSearcher({
    withinRoot,
    isProtectedData: async () => false,
  })
  const { entries, result } = await searchAll(searcher, { realRoot: root, query: 'visible', batchMs: 500 })
  assert.deepEqual(
    entries.map(e => e.path).sort(),
    ['a/b/c/visible.txt', 'dir-named-ignore/visible.txt', 'with-nested/visible.txt'],
  )
  assert.equal(result.scannedDirs, 6)
  assert.deepEqual(
    probedGitignores.sort(),
    [join(root, '.gitignore'), join(root, 'with-nested', '.gitignore')].sort(),
    'only directories containing a non-directory .gitignore entry should be probed via realpath',
  )

  const ignored = await searchAll(searcher, { realRoot: root, query: 'secret', batchMs: 500 })
  assert.equal(ignored.entries.length, 0)
  const extIgnored = await searchAll(searcher, { realRoot: root, query: 'skip.ignored', batchMs: 500 })
  assert.equal(extIgnored.entries.length, 0)
  searcher.dispose()
})

test('workspace-search still honors symlinked .gitignore inside root and refuses escaping symlinks', async (t) => {
  const root = makeWorkspace(t)
  const outside = makeWorkspace(t)
  writeFileSync(join(root, 'shared-rules.txt'), 'hidden.txt\n')
  writeFileSync(join(outside, 'escape-rules.txt'), 'kept.txt\n')
  mkdirSync(join(root, 'inner'))
  mkdirSync(join(root, 'escape'))
  writeFileSync(join(root, 'inner', 'hidden.txt'), 'x')
  writeFileSync(join(root, 'inner', 'shown.txt'), 'x')
  writeFileSync(join(root, 'escape', 'kept.txt'), 'x')
  try {
    symlinkSync(join(root, 'shared-rules.txt'), join(root, 'inner', '.gitignore'))
    symlinkSync(join(outside, 'escape-rules.txt'), join(root, 'escape', '.gitignore'))
  } catch {
    t.skip('symlinks unavailable on this platform')
    return
  }

  const searcher = createWorkspaceSearcher({
    withinRoot,
    isProtectedData: async () => false,
  })
  assert.equal((await searchAll(searcher, { realRoot: root, query: 'hidden', batchMs: 500 })).entries.length, 0)
  assert.deepEqual((await searchAll(searcher, { realRoot: root, query: 'shown', batchMs: 500 })).entries.map(e => e.path), ['inner/shown.txt'])
  assert.deepEqual((await searchAll(searcher, { realRoot: root, query: 'kept', batchMs: 500 })).entries.map(e => e.path), ['escape/kept.txt'])
  searcher.dispose()
})

test('backwards gitignore rule evaluation preserves last-rule-wins precedence', () => {
  const rules = [
    ...parseGitignore('*.log\n!important.log\nimportant.log\n/top-only.txt\ndist/\n'),
    ...parseGitignore('!important.log\n*.bak\n', 'sub'),
  ]
  assert.equal(isGitignored(rules, 'app.log', false), true)
  assert.equal(isGitignored(rules, 'important.log', false), true, 're-ignored after negation at root')
  assert.equal(isGitignored(rules, 'sub/important.log', false), false, 'nested negation overrides root re-ignore')
  assert.equal(isGitignored(rules, 'sub/notes.bak', false), true)
  assert.equal(isGitignored(rules, 'notes.bak', false), false)
  assert.equal(isGitignored(rules, 'top-only.txt', false), true)
  assert.equal(isGitignored(rules, 'sub/top-only.txt', false), false)
  assert.equal(isGitignored(rules, 'dist', true), true)
  assert.equal(isGitignored(rules, 'dist', false), false)
})

test('per-directory query token pre-filtering matches plain, multi-token, slash, and mixed queries', async (t) => {
  const root = makeWorkspace(t)
  mkdirSync(join(root, 'AlphaPkg', 'SubDir'), { recursive: true })
  mkdirSync(join(root, 'BetaPkg', 'SubDir'), { recursive: true })
  writeFileSync(join(root, 'AlphaPkg', 'SubDir', 'TargetFile.js'), 'x')
  writeFileSync(join(root, 'AlphaPkg', 'SubDir', 'Other.js'), 'x')
  writeFileSync(join(root, 'BetaPkg', 'SubDir', 'TargetFile.js'), 'x')

  const searcher = createWorkspaceSearcher({
    withinRoot,
    isProtectedData: async () => false,
  })
  const pathsFor = async (query) => (await searchAll(searcher, { realRoot: root, query, batchMs: 500 })).entries.map(e => e.path).sort()

  assert.deepEqual(await pathsFor('alphapkg'), [
    'AlphaPkg',
    'AlphaPkg/SubDir',
    'AlphaPkg/SubDir/Other.js',
    'AlphaPkg/SubDir/TargetFile.js',
  ])
  assert.deepEqual(await pathsFor('alphapkg targetfile'), ['AlphaPkg/SubDir/TargetFile.js'])
  assert.deepEqual(await pathsFor('subdir/targetfile'), [
    'AlphaPkg/SubDir/TargetFile.js',
    'BetaPkg/SubDir/TargetFile.js',
  ])
  assert.deepEqual(await pathsFor('ALPHAPKG SUBDIR/TARGETFILE'), ['AlphaPkg/SubDir/TargetFile.js'])
  assert.deepEqual(await pathsFor('betapkg/subdir'), [
    'BetaPkg/SubDir',
    'BetaPkg/SubDir/TargetFile.js',
  ])
  searcher.dispose()
})

test('BFS queue head compaction scans >300 directories cleanly across batches without duplicates or skips', async (t) => {
  const root = makeWorkspace(t)
  const dirCount = 310
  for (let i = 0; i < dirCount; i += 1) {
    const dir = join(root, `d_${String(i).padStart(3, '0')}`)
    mkdirSync(dir)
    if (i % 10 === 0) writeFileSync(join(dir, 'needle.txt'), 'x')
  }

  const searcher = createWorkspaceSearcher({
    withinRoot,
    isProtectedData: async () => false,
  })
  const { entries, result } = await searchAll(searcher, { realRoot: root, query: 'needle.txt', batchMs: 10 })
  const paths = entries.map(e => e.path)
  assert.equal(result.scannedDirs, dirCount + 1)
  assert.equal(paths.length, 31)
  assert.equal(new Set(paths).size, 31, 'no duplicate entries across queue compaction and batches')
  searcher.dispose()
})

test('mixed-case .GitIgnore still probes literal .gitignore for case-insensitive filesystems and coexisting dirs', async (t) => {
  const root = makeWorkspace(t)
  const sub = join(root, 'case-insensitive-sim')
  mkdirSync(sub)
  const mixedFile = join(sub, '.GitIgnore')
  writeFileSync(mixedFile, '*.log\n')
  writeFileSync(join(sub, 'noise.log'), 'x')
  writeFileSync(join(sub, 'keep.txt'), 'x')

  // Simulate a case-insensitive filesystem where literal `.gitignore` resolves to `.GitIgnore`.
  const literalTarget = join(sub, '.gitignore')
  const probed = []
  const origRealpath = fsp.realpath
  fsp.realpath = async (target, options) => {
    const s = String(target)
    if (s === literalTarget) {
      probed.push(s)
      return origRealpath.call(fsp, mixedFile, options)
    }
    return origRealpath.call(fsp, target, options)
  }
  syncBuiltinESMExports()
  t.after(() => {
    fsp.realpath = origRealpath
    syncBuiltinESMExports()
  })

  const searcher = createWorkspaceSearcher({
    withinRoot,
    isProtectedData: async () => false,
  })
  const { entries } = await searchAll(searcher, { realRoot: root, query: 'case-insensitive-sim', batchMs: 500 })
  const paths = entries.map(e => e.path)
  assert.deepEqual(probed, [literalTarget], 'must probe literal .gitignore when .GitIgnore is present')
  assert.ok(paths.includes('case-insensitive-sim/keep.txt'))
  assert.ok(!paths.includes('case-insensitive-sim/noise.log'), 'rules from .GitIgnore must apply when FS resolves .gitignore')

  // On case-sensitive filesystems, a `.GITIGNORE/` directory must not shadow a sibling `.gitignore` file.
  const coexist = join(root, 'coexist')
  mkdirSync(coexist)
  let caseSensitive = true
  try {
    mkdirSync(join(coexist, '.GITIGNORE'))
    writeFileSync(join(coexist, '.gitignore'), 'drop.txt\n')
  } catch {
    caseSensitive = false
  }
  if (caseSensitive) {
    writeFileSync(join(coexist, 'drop.txt'), 'x')
    writeFileSync(join(coexist, 'stay.txt'), 'x')
    const res = await searchAll(searcher, { realRoot: root, query: 'coexist', batchMs: 500 })
    const coexistPaths = res.entries.map(e => e.path)
    assert.ok(coexistPaths.includes('coexist/stay.txt'))
    assert.ok(!coexistPaths.includes('coexist/drop.txt'))
  }
  searcher.dispose()
})
