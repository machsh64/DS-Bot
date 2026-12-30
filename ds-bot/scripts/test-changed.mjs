// Developer feedback helper: run only the top-level ds-bot unit tests affected by local changes.
// Usage: node scripts/test-changed.mjs [--base <ref>] [--list] [--concurrency <n>] [--timeout <ms>] [-- <extra node --test args>]
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse, tokenizer } from 'acorn'
import { discoverTopLevelTests } from './run-tests-shard.mjs'

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_CONCURRENCY = 2
const DEFAULT_TIMEOUT_MS = 120_000
const CODE_EXTENSIONS = ['.js', '.mjs', '.cjs', '.jsx']
const TRACE_EXTENSIONS = [...CODE_EXTENSIONS, '.ts', '.tsx']
const RESOLVE_EXTENSIONS = ['', ...CODE_EXTENSIONS, '.json', '.ts', '.tsx']
const CLIENT_GUARD_TESTS = [
  'test/client-bundle.test.js',
  'test/ui-architecture-guard.test.js',
  'test/composer-slot-guard.test.js',
  'test/style-debt.test.js',
  'test/ui-standard-guards.test.js',
  'test/i18n.test.js',
]
const BUNDLE_ENTRY_POINTS = new Set(['src/client/index.js', 'src/deep-view/react/rich-bundle.js', 'src/office/cli.js'])
const WORKFLOW_TEST = 'test/ci-workflows.test.js'

function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function toPosixPath(path) {
  return path.split(sep).join('/')
}

function parsePositiveInteger(raw, label) {
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Invalid ${label}: ${String(raw)}`)
  }
  return value
}

function parseBaseValue(value) {
  if (value === undefined || value === '') throw new Error('Missing value for --base')
  if (value.startsWith('-')) throw new Error(`Invalid --base: ${value}`)
  return value
}

/**
 * Parse test-changed.mjs command line arguments.
 * @param {string[]} argv
 * @returns {{ base: string | null, listOnly: boolean, concurrency: number, timeoutMs: number, extraArgs: string[] }}
 */
export function parseCliArgs(argv) {
  let base = null
  let listOnly = false
  let concurrency = DEFAULT_CONCURRENCY
  let timeoutMs = DEFAULT_TIMEOUT_MS
  const extraArgs = []

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--') {
      extraArgs.push(...argv.slice(i + 1))
      break
    }
    if (arg === '--list') {
      listOnly = true
    } else if (arg === '--base') {
      base = parseBaseValue(argv[++i])
    } else if (arg.startsWith('--base=')) {
      base = parseBaseValue(arg.slice('--base='.length))
    } else if (arg === '--concurrency') {
      concurrency = parsePositiveInteger(argv[++i], 'concurrency')
    } else if (arg.startsWith('--concurrency=')) {
      concurrency = parsePositiveInteger(arg.slice('--concurrency='.length), 'concurrency')
    } else if (arg === '--timeout') {
      timeoutMs = parsePositiveInteger(argv[++i], 'timeout')
    } else if (arg.startsWith('--timeout=')) {
      timeoutMs = parsePositiveInteger(arg.slice('--timeout='.length), 'timeout')
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }

  if (base !== null && base.trim() === '') throw new Error('Missing value for --base')
  return { base, listOnly, concurrency, timeoutMs, extraArgs }
}

function runGit(cwd, args) {
  const result = spawnSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  if (result.error) throw new Error(`git ${args.join(' ')} failed: ${result.error.message}`)
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${(result.stderr || '').trim()}`)
  }
  return result.stdout
}

/**
 * Parse `git diff --name-status -z --no-renames` output into { status, path } entries.
 * @param {string} output
 * @returns {{ status: string, path: string }[]}
 */
export function parseNameStatusZ(output) {
  const fields = output.split('\0')
  const changes = []
  for (let i = 0; i < fields.length; i += 2) {
    const status = fields[i]
    if (status === '') continue
    const path = fields[i + 1]
    if (path === undefined) throw new Error(`Malformed name-status output near field ${String(i)}`)
    changes.push({ status: status[0].toUpperCase(), path: toPosixPath(path) })
  }
  return changes
}

/**
 * Collect repository-relative changed paths from git.
 * Without `base`, staged + unstaged + untracked (not ignored) changes are merged.
 * With `base`, the diff is taken from the merge-base of base and HEAD, plus working tree changes.
 * @param {{ cwd?: string, base?: string | null }} options
 * @returns {{ status: string, path: string }[]}
 */
export function collectChangedFiles({ cwd = process.cwd(), base = null } = {}) {
  const topLevel = runGit(cwd, ['rev-parse', '--show-toplevel']).trim()
  const repoRoot = topLevel || cwd

  let diffArgs
  if (base !== null && base !== undefined) {
    let mergeBase
    try {
      mergeBase = runGit(repoRoot, ['merge-base', '--end-of-options', base, 'HEAD']).trim()
    } catch (err) {
      throw new Error(`Cannot resolve --base "${base}": ${err instanceof Error ? err.message : String(err)}`)
    }
    if (mergeBase === '') throw new Error(`Cannot resolve --base "${base}": no merge base with HEAD`)
    diffArgs = ['diff', '--name-status', '--no-renames', '-z', mergeBase, '--']
  } else {
    diffArgs = ['diff', '--name-status', '--no-renames', '-z', 'HEAD', '--']
  }

  const changed = parseNameStatusZ(runGit(repoRoot, diffArgs))
  const untracked = runGit(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z'])
    .split('\0')
    .filter((path) => path !== '')
    .map((path) => ({ status: '?', path: toPosixPath(path) }))
  return [...changed, ...untracked]
}

const QUOTED_SPEC = String.raw`(['"])([^'"\r\n]+)\1`

/**
 * Extract literal module specifiers from import/export statements, require()/import() calls,
 * and new URL(..., import.meta.url) references. Comments are removed first. Specifiers stay
 * on one line and the opening and closing quotes must match; the statement around them may
 * still span lines.
 * @param {string} source
 * @returns {string[]}
 */
export function extractImportSpecifiers(source) {
  const text = stripComments(source)
  const patterns = [
    new RegExp(String.raw`(?:^|[^\w$])import\s+(?:[^'"]*?\s+from\s+)?${QUOTED_SPEC}`, 'gs'),
    new RegExp(String.raw`(?:^|[^\w$])export\s+[^'"]*?\s+from\s+${QUOTED_SPEC}`, 'gs'),
    new RegExp(String.raw`(?:^|[^\w$])require\s*\(\s*${QUOTED_SPEC}\s*\)`, 'g'),
    new RegExp(String.raw`(?:^|[^\w$])import\s*\(\s*${QUOTED_SPEC}\s*\)`, 'g'),
    new RegExp(String.raw`new\s+URL\s*\(\s*${QUOTED_SPEC}\s*,\s*import\.meta\.url\s*\)`, 'g'),
  ]
  const specs = new Set()
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const spec = match[2]
      if (spec && spec.length <= 300) specs.add(spec)
    }
  }
  return [...specs]
}

function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * The directory a resolved file may live in. The real plugin is `<repo>/ds-bot`; fixtures
 * that are not that checkout stay bounded by the plugin root.
 * @param {string} pluginRoot
 * @returns {string}
 */
function boundaryRoot(pluginRoot) {
  const parent = dirname(pluginRoot)
  if (basename(pluginRoot) === 'ds-bot' && isFile(join(parent, 'start.ps1'))) return parent
  return pluginRoot
}

/**
 * Resolve a relative module specifier to a path relative to `pluginRoot`, or null when it is
 * not a local file (bare package, absolute path), does not exist, or escapes `boundary`.
 * Files outside the plugin root keep their leading `../` to distinguish same-named paths.
 * Handles query suffixes, missing extensions, directory index entries, and bundler strings
 * relative to the plugin root.
 * @param {string} pluginRoot
 * @param {string} fromRel plugin-relative path of the importing file
 * @param {string} spec
 * @param {string} [boundary]
 * @returns {string | null}
 */
export function resolveImportSpecifier(pluginRoot, fromRel, spec, boundary = pluginRoot) {
  const clean = spec.split(/[?#]/, 1)[0]
  if (clean === '' || (!clean.startsWith('./') && !clean.startsWith('../'))) return null

  const bases = [resolve(dirname(join(pluginRoot, fromRel)), clean), resolve(pluginRoot, clean)]
  for (const base of bases) {
    const candidates = []
    for (const ext of RESOLVE_EXTENSIONS) candidates.push(base + ext)
    for (const ext of RESOLVE_EXTENSIONS.slice(1)) candidates.push(join(base, `index${ext}`))
    for (const candidate of candidates) {
      if (!isFile(candidate)) continue
      const insidePlugin = relative(pluginRoot, candidate)
      if (!insidePlugin.startsWith('..') && !isAbsolute(insidePlugin)) return toPosixPath(insidePlugin)
      const insideBoundary = relative(boundary, candidate)
      if (insideBoundary.startsWith('..') || isAbsolute(insideBoundary) || insideBoundary === '') continue
      return toPosixPath(insidePlugin)
    }
  }
  return null
}

function listCodeFiles(pluginRoot) {
  const files = []
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name.startsWith('.dsh-test-')) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) visit(full)
      else if (entry.isFile() && CODE_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) files.push(toPosixPath(relative(pluginRoot, full)))
    }
  }
  visit(pluginRoot)
  return files
}

function addReverseEdge(graph, target, from) {
  if (!target || target === from || target.split('/').includes('node_modules')) return
  let dependents = graph.get(target)
  if (!dependents) {
    dependents = new Set()
    graph.set(target, dependents)
  }
  dependents.add(from)
}

function readImportSpecifiers(absPath) {
  try {
    const source = readFileSync(absPath, 'utf8')
    if (source.length > 4_000_000) return []
    return extractImportSpecifiers(source)
  } catch {
    return []
  }
}

function isTraceableSource(relPath) {
  return TRACE_EXTENSIONS.some((ext) => relPath.endsWith(ext))
}

/**
 * Files the plugin imports that live outside the plugin root (cloud-auth, link,
 * scripts) still import their own siblings. Follow only that reached set, so a
 * later edit under the sibling package selects the tests that import its entry.
 * @param {Map<string, Set<string>>} graph
 * @param {string} pluginRoot
 * @param {string} boundary
 */
function traceReachedBoundaryFiles(graph, pluginRoot, boundary) {
  const queue = []
  for (const target of graph.keys()) {
    if (target.startsWith('../') && isTraceableSource(target)) queue.push(target)
  }
  const visited = new Set()
  while (queue.length > 0) {
    const from = queue.pop()
    if (visited.has(from)) continue
    visited.add(from)
    if (from.split('/').includes('node_modules')) continue
    for (const spec of readImportSpecifiers(join(pluginRoot, from))) {
      const target = resolveImportSpecifier(pluginRoot, from, spec, boundary)
      addReverseEdge(graph, target, from)
      if (target?.startsWith('../') && !visited.has(target) && isTraceableSource(target)) {
        queue.push(target)
      }
    }
  }
}

/**
 * Build the reverse static dependency graph for a plugin root: target -> files that import it.
 * @param {string} pluginRoot
 * @returns {Map<string, Set<string>>}
 */
export function buildReverseDependencyGraph(pluginRoot = PLUGIN_ROOT) {
  const boundary = boundaryRoot(pluginRoot)
  const graph = new Map()
  for (const from of listCodeFiles(pluginRoot)) {
    for (const spec of readImportSpecifiers(join(pluginRoot, from))) {
      addReverseEdge(graph, resolveImportSpecifier(pluginRoot, from, spec, boundary), from)
    }
  }
  traceReachedBoundaryFiles(graph, pluginRoot, boundary)
  return graph
}

function reachableTestFiles(graph, start, pluginRoot) {
  const found = new Set()
  const queue = [start]
  const visited = new Set()
  while (queue.length > 0) {
    const current = queue.pop()
    if (visited.has(current)) continue
    visited.add(current)
    if (BUNDLE_ENTRY_POINTS.has(current)) addTestIfExists(pluginRoot, found, 'test/client-bundle.test.js')
    if (current === 'src/office/cli.js' || current === 'office.js') addTestIfExists(pluginRoot, found, 'test/office.test.js')
    for (const dependent of graph.get(current) || []) {
      if (/^test\/[^/]+\.test\.js$/u.test(dependent)) found.add(dependent)
      queue.push(dependent)
    }
  }
  return found
}

function pluginRelative(path) {
  const normalized = path.replaceAll('\\', '/').replace(/^\.\//u, '')
  if (normalized.startsWith('ds-bot/')) return normalized.slice('ds-bot/'.length)
  return null
}

function alwaysFullReason(repoPath) {
  const path = repoPath.replaceAll('\\', '/')
  if (/(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|\.npmrc)$/u.test(path)) return `package manifest or lockfile changed: ${path}`
  if (path.startsWith('ds-bot/dev/harness/')) return `test harness changed: ${path}`
  if (path === 'ds-bot/test/harness-resolve.mjs') return `test harness loader changed: ${path}`
  if (path === 'scripts/run-node-tests.mjs' || path === 'ds-bot/scripts/run-tests-shard.mjs' || path === 'ds-bot/scripts/test-changed.mjs') return `test runner changed: ${path}`
  if (path.startsWith('ds-bot/scripts/build-')) return `build infrastructure changed: ${path}`
  if (path.startsWith('ds-bot/test/') && !/^ds-bot\/test\/[^/]+\.test\.js$/u.test(path)) return `test support file changed: ${path}`
  if (path.startsWith('ds-bot/dev/') && !path.startsWith('ds-bot/dev/harness/')) return `test development tooling changed: ${path}`
  return null
}

function isRelevantSource(pluginRelPath) {
  return pluginRelPath.startsWith('src/')
    || pluginRelPath.startsWith('scripts/')
    || pluginRelPath.startsWith('bin/')
    || (!pluginRelPath.includes('/') && CODE_EXTENSIONS.some((ext) => pluginRelPath.endsWith(ext)))
}

export function stripComments(source) {
  const ranges = []
  try {
    const tokens = tokenizer(source, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      onComment: (_block, _text, start, end) => ranges.push([start, end]),
    })
    for (const token of tokens) {
      if (token.type.label === 'regexp') ranges.push([token.start, token.end])
    }
  } catch {
    return stripCommentsFallback(source)
  }
  let offset = 0
  let text = ''
  for (const [start, end] of ranges) {
    text += source.slice(offset, start) + source.slice(start, end).replace(/[^\r\n\u2028\u2029]/gu, ' ')
    offset = end
  }
  return text + source.slice(offset)
}

function stripCommentsFallback(source) {
  const out = []
  let state = 'code'
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]
    const next = source[i + 1]
    if (state === 'code') {
      if (ch === '/' && next === '/') { state = 'line'; i += 1; continue }
      if (ch === '/' && next === '*') { state = 'block'; i += 1; continue }
      if (ch === "'" || ch === '"' || ch === '`') state = ch === "'" ? 'single' : ch === '"' ? 'double' : 'template'
      out.push(ch)
    } else if (state === 'line') {
      if (ch === '\n') { out.push('\n'); state = 'code' }
    } else if (state === 'block') {
      if (ch === '*' && next === '/') { i += 1; state = 'code' }
      else if (ch === '\n') out.push('\n')
    } else {
      out.push(ch)
      if (ch === '\\') { i += 1; if (i < source.length) out.push(source[i]) }
      else if ((state === 'single' && ch === "'") || (state === 'double' && ch === '"') || (state === 'template' && ch === '`')) state = 'code'
    }
  }
  return out.join('')
}

function hasNonLiteralDynamicImport(pluginRoot, pluginRelPath) {
  try {
    const raw = readFileSync(join(pluginRoot, pluginRelPath), 'utf8')
    try {
      // Use AST parse (not lexer-only tokenizer) so JSX/TS files always throw and
      // never risk treating `</div>...</div>` as a RegExp literal that hides `import(expr)`.
      parse(raw, { ecmaVersion: 'latest', sourceType: 'module' })
      return /\bimport\s*\((?!\s*['"])/u.test(stripComments(raw))
    } catch {
      return /\bimport\s*\((?!\s*['"])/u.test(raw)
    }
  } catch {
    return false
  }
}

function addTestIfExists(pluginRoot, set, candidate) {
  if (isFile(join(pluginRoot, candidate))) set.add(candidate)
}

/**
 * Tests that are not reached through an ESM import edge. Missing files fall back to the
 * full suite at the call site so a renamed test is not a silent skip.
 * @param {string} repoPath
 * @returns {string[]}
 */
function explicitTestFiles(repoPath) {
  const tests = []
  if (
    repoPath.startsWith('.github/workflows/')
    || repoPath === 'scripts/alpha-version.mjs'
    || repoPath === 'scripts/check-docs.mjs'
    || repoPath === 'scripts/check-pr-hygiene.mjs'
    || repoPath === 'scripts/check-release-milestone.mjs'
    || repoPath === 'scripts/check-pure-base-sync.mjs'
    || repoPath === 'scripts/release-auto-fixes.mjs'
  ) {
    tests.push(WORKFLOW_TEST)
  }
  if (repoPath === 'scripts/alpha-version.mjs' || repoPath === '.github/alpha-train.json') tests.push('test/alpha-version.test.js')
  if (repoPath === 'scripts/check-pure-base-sync.mjs') tests.push('test/pure-base-sync.test.js')
  if (repoPath === 'scripts/check-release-milestone.mjs') tests.push('test/release-milestone.test.js')
  if (repoPath === 'scripts/scan.mjs') tests.push('test/scan-script.test.js')
  if (
    repoPath === 'start.ps1'
    || repoPath === 'start.cmd'
    || repoPath === 'start.sh'
    || repoPath === 'start.command'
    || repoPath === 'scripts/start.mjs'
  ) tests.push('test/start-script.test.js')
  if (repoPath === 'CHANGELOG.md') tests.push('test/release-notes.test.js')
  if (repoPath.startsWith('link/')) tests.push('test/link-bundle.test.js')
  if (repoPath.startsWith('ds-bot/assets/')) tests.push('test/reply-fonts.test.js')
  if (repoPath.startsWith('app/ui/src/') && repoPath.endsWith('.css')) tests.push('test/style-debt.test.js', 'test/ui-standard-guards.test.js')
  if (repoPath === 'ds-bot/cordis.patch.yml') tests.push('test/settings-shell.test.js')
  if (repoPath === '.agents/skills/issue-triage/scripts/snapshot.mjs') tests.push('test/repo-invariants.test.js')
  if (repoPath.startsWith('cloud-auth/') && !isTraceableSource(repoPath)) tests.push('test/cloud-auth.test.js')
  return tests
}

function literalReferenceTests(pluginRoot, pluginRelPath) {
  const found = new Set()
  const top = join(pluginRoot, 'test')
  let names = []
  try {
    names = readdirSync(top, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.test.js')).map((e) => e.name)
  } catch {
    return found
  }
  for (const name of names) {
    let source
    try {
      source = readFileSync(join(top, name), 'utf8')
    } catch {
      continue
    }
    if (source.includes(pluginRelPath) || source.includes(pluginRelPath.replace('src/client/', 'client/'))) {
      found.add(`test/${name}`)
    }
  }
  return found
}

/**
 * Choose the top-level test files affected by a set of changed paths.
 * @param {{ path: string, status?: string }[] | string[]} changedFiles
 * @param {{ pluginRoot?: string, graph?: Map<string, Set<string>> }} options
 * @returns {{ mode: 'selected' | 'full' | 'none', tests: string[], reason: string | null }}
 */
export function selectAffectedTests(changedFiles, { pluginRoot = PLUGIN_ROOT, graph = undefined } = {}) {
  const entries = changedFiles.map((entry) => (typeof entry === 'string' ? { path: entry, status: 'M' } : entry))
  if (entries.length === 0) return { mode: 'none', tests: [], reason: null }

  for (const entry of entries) {
    const repoPath = entry.path.replaceAll('\\', '/')
    if (String(entry.status || '').toUpperCase() === 'D') {
      return { mode: 'full', tests: [], reason: `deleted file: ${repoPath}` }
    }
    const fullReason = alwaysFullReason(repoPath)
    if (fullReason) return { mode: 'full', tests: [], reason: fullReason }
  }

  let reverse = graph
  if (!reverse) reverse = buildReverseDependencyGraph(pluginRoot)

  const selected = new Set()
  let unmatchedRelevant = ''

  for (const entry of entries) {
    const repoPath = entry.path.replaceAll('\\', '/')
    const pluginRel = pluginRelative(repoPath)
    let matched = false

    if (pluginRel !== null && isFile(join(pluginRoot, pluginRel)) && /^test\/[^/]+\.test\.js$/u.test(pluginRel)) {
      selected.add(pluginRel)
      continue
    }

    if (pluginRel !== null && hasNonLiteralDynamicImport(pluginRoot, pluginRel)) {
      return { mode: 'full', tests: [], reason: `non-literal dynamic import in changed source: ${repoPath}` }
    }

    const reachable = reachableTestFiles(reverse, pluginRel ?? `../${repoPath}`, pluginRoot)
    for (const testFile of reachable) selected.add(testFile)
    if (reachable.size > 0) matched = true

    if (pluginRel !== null) {
      if (pluginRel.startsWith('src/client/')) {
        for (const guard of CLIENT_GUARD_TESTS) addTestIfExists(pluginRoot, selected, guard)
        for (const testFile of literalReferenceTests(pluginRoot, pluginRel)) selected.add(testFile)
        matched = true
      }
      if (pluginRel === 'client.js' || pluginRel === 'office.js' || pluginRel === 'assets/deep-view-rich.js' || pluginRel === 'src/shared/release-notes-generated.js') {
        addTestIfExists(pluginRoot, selected, 'test/client-bundle.test.js')
        matched = true
      }
    }

    const mapped = explicitTestFiles(repoPath)
    if (mapped.length > 0) {
      let found = false
      for (const candidate of mapped) {
        if (isFile(join(pluginRoot, candidate))) {
          selected.add(candidate)
          found = true
        }
      }
      if (found) matched = true
      else if (!matched) {
        return { mode: 'full', tests: [], reason: `mapped tests are missing for changed path: ${repoPath}` }
      }
    }

    if (!matched && pluginRel !== null && isRelevantSource(pluginRel)) unmatchedRelevant = repoPath
  }

  if (unmatchedRelevant !== '') {
    return { mode: 'full', tests: [], reason: `no test depends on changed source: ${unmatchedRelevant}` }
  }
  const tests = [...selected].sort(compareAscii)
  return { mode: tests.length > 0 ? 'selected' : 'none', tests, reason: null }
}

/**
 * Build the node --test argv used for the selected files (mirrors run-tests-shard.mjs).
 */
export function buildNodeArgs(tests, { concurrency = DEFAULT_CONCURRENCY, timeoutMs = DEFAULT_TIMEOUT_MS, extraArgs = [] } = {}) {
  return [
    '--import', './test/harness-resolve.mjs',
    '--test',
    `--test-concurrency=${String(concurrency)}`,
    `--test-timeout=${String(timeoutMs)}`,
    '--test-force-exit',
    ...extraArgs,
    ...tests,
  ]
}

export function runTestProcess(tests, options = {}, spawnImpl = spawnSync) {
  const result = spawnImpl(process.execPath, buildNodeArgs(tests, options), { cwd: PLUGIN_ROOT, stdio: 'inherit' })
  if (result.error) {
    console.error(`test-changed: failed to spawn node: ${result.error.message}`)
    return 1
  }
  if (result.signal) {
    console.error(`test-changed: terminated by signal ${result.signal}`)
    return 1
  }
  return result.status ?? 1
}

function main(argv) {
  let options
  try {
    options = parseCliArgs(argv)
  } catch (err) {
    console.error(`test-changed: ${err instanceof Error ? err.message : String(err)}`)
    return 2
  }

  let changed
  try {
    changed = collectChangedFiles({ cwd: process.cwd(), base: options.base })
  } catch (err) {
    console.error(`test-changed: ${err instanceof Error ? err.message : String(err)}`)
    return 2
  }

  const allTests = discoverTopLevelTests().map((entry) => entry.file)
  const selection = selectAffectedTests(changed)
  let tests = selection.tests
  if (selection.mode === 'full') {
    tests = allTests
    console.error(`test-changed: running all ${String(tests.length)} top-level test files (${selection.reason})`)
  } else if (selection.mode === 'none') {
    console.error('test-changed: no affected top-level tests')
  } else {
    console.error(`test-changed: selected ${String(tests.length)} of ${String(allTests.length)} top-level test files`)
  }

  if (options.listOnly) {
    for (const file of tests) process.stdout.write(`${file}\n`)
    return 0
  }
  if (tests.length === 0) return 0

  return runTestProcess(tests, options)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2))
}
