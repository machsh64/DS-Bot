// Executable AST-backed guards for AGENTS.md Hard Rules 1 (DSH boundary), 5 (test data isolation),
// Git/PR authorship & changelog hygiene, and issue-triage CLI invariants.
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import * as acorn from 'acorn'
import {
  evaluatePrHygiene,
  validateBranchName,
  validateChangelogGuard,
  validateCommitAuthorship,
} from '../../scripts/check-pr-hygiene.mjs'

const PLUGIN = resolve(import.meta.dirname, '..')
const REPO = resolve(PLUGIN, '..')

const FORBIDDEN_DSH_SPEC_RE = /^(?:@deepseek-ai\/[^/]+\/(?:src|dist|lib|internal)\/|.*node_modules\/@deepseek-ai\/|\.\.?\/.*deepseek-harness\/)/
const LIVE_FS_CALLS = new Set([
  'readFileSync', 'writeFileSync', 'rmSync', 'unlinkSync', 'mkdirSync',
  'openSync', 'appendFileSync', 'cpSync', 'copyFileSync', 'renameSync',
  'readFile', 'writeFile', 'rm', 'unlink', 'mkdir', 'open', 'appendFile', 'cp', 'copyFile', 'rename',
])
const LIVE_EXPLICIT_HOME_RE = /^~\/\.(?:dsh|ds-bot)(?:\/|$)|Agent[/\\]dsbot/
const LIVE_REL_DIR_RE = /(?:^|[/\\])\.(?:dsh|ds-bot)(?:[/\\]|$)/
const HOME_ENV_KEYS = new Set(['HOME', 'USERPROFILE'])

function parseModule(source) {
  return acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true })
}

function walkAst(node, visit) {
  if (!node || typeof node !== 'object') return
  visit(node)
  for (const [k, v] of Object.entries(node)) {
    if (k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue
    if (Array.isArray(v)) {
      for (const item of v) if (item && typeof item.type === 'string') walkAst(item, visit)
    } else if (v && typeof v.type === 'string') {
      walkAst(v, visit)
    }
  }
}

function staticString(node) {
  if (!node) return null
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) {
    return node.quasis[0].value.cooked ?? node.quasis[0].value.raw ?? ''
  }
  return null
}

function calleeName(node) {
  if (!node) return ''
  if (node.type === 'Identifier') return node.name
  if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier') {
    return node.property.name
  }
  return ''
}

export function findForbiddenDshImports(file, source) {
  const ast = parseModule(source)
  const hits = []
  walkAst(ast, (node) => {
    let spec = null
    if (
      (node.type === 'ImportDeclaration'
        || node.type === 'ExportNamedDeclaration'
        || node.type === 'ExportAllDeclaration')
      && node.source
    ) {
      spec = staticString(node.source)
    } else if (node.type === 'ImportExpression') {
      spec = staticString(node.source)
    } else if (node.type === 'CallExpression' && calleeName(node.callee) === 'require' && node.arguments.length >= 1) {
      spec = staticString(node.arguments[0])
    }
    if (spec && FORBIDDEN_DSH_SPEC_RE.test(spec)) {
      hits.push(`${file}: forbidden internal DSH import "${spec}"`)
    }
  })
  return hits
}

function isHomeEnvMember(node) {
  if (!node || node.type !== 'MemberExpression') return false
  const obj = node.object
  if (!obj || obj.type !== 'MemberExpression') return false
  if (obj.object?.type !== 'Identifier' || obj.object.name !== 'process') return false
  if (obj.computed || obj.property?.type !== 'Identifier' || obj.property.name !== 'env') return false
  const key = !node.computed && node.property?.type === 'Identifier'
    ? node.property.name
    : staticString(node.property)
  return Boolean(key && HOME_ENV_KEYS.has(key))
}

function exprHasTemplateRelUserDir(node) {
  if (!node || node.type !== 'TemplateLiteral') return false
  return node.quasis.some((q) => {
    const raw = q.value.cooked ?? q.value.raw ?? ''
    return /(?:^|[/\\])\.(?:dsh|ds-bot)(?:[/\\]|$)/.test(raw)
  })
}

function exprHasTemplateExplicitHome(node) {
  if (!node || node.type !== 'TemplateLiteral') return false
  return node.quasis.some((q) => {
    const raw = q.value.cooked ?? q.value.raw ?? ''
    return /^~\/\.(?:dsh|ds-bot)(?:[/\\]|$)|Agent[/\\]dsbot/.test(raw)
  })
}

const SCOPE_NODE_TYPES = new Set([
  'Program',
  'BlockStatement',
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
  'ForStatement',
  'ForInStatement',
  'ForOfStatement',
])

function lookupScope(scopes, name) {
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    if (scopes[i].has(name)) return scopes[i].get(name)
  }
  return null
}

function exprTaint(node, scopes) {
  let sawHome = false
  let sawRelUserDir = false
  let sawExplicitHome = false
  let sawLivePathVar = false
  walkAst(node, (n) => {
    const str = staticString(n)
    if (str) {
      if (LIVE_EXPLICIT_HOME_RE.test(str)) sawExplicitHome = true
      if (LIVE_REL_DIR_RE.test(str)) sawRelUserDir = true
    }
    if (exprHasTemplateExplicitHome(n)) sawExplicitHome = true
    if (exprHasTemplateRelUserDir(n)) sawRelUserDir = true
    if (n.type === 'CallExpression' && calleeName(n.callee) === 'homedir') sawHome = true
    if (isHomeEnvMember(n)) sawHome = true
    if (n.type === 'Identifier') {
      const state = lookupScope(scopes, n.name)
      if (state?.isHome) sawHome = true
      if (state?.isLivePath) sawLivePathVar = true
    }
  })
  return {
    isHome: sawHome && !sawRelUserDir && !sawExplicitHome && !sawLivePathVar,
    isLivePath: sawLivePathVar || sawExplicitHome || (sawHome && sawRelUserDir),
  }
}

export function findLiveUserDataAccess(file, source) {
  const ast = parseModule(source)
  const hits = []
  const scopes = []

  const visit = (node) => {
    if (!node || typeof node !== 'object') return
    const pushed = SCOPE_NODE_TYPES.has(node.type)
    if (pushed) scopes.push(new Map())
    const currentScope = scopes[scopes.length - 1]

    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier') {
      currentScope.set(node.id.name, node.init ? exprTaint(node.init, scopes) : { isHome: false, isLivePath: false })
    } else if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier') {
      const next = exprTaint(node.right, scopes)
      let targetScope = currentScope
      for (let i = scopes.length - 1; i >= 0; i -= 1) {
        if (scopes[i].has(node.left.name)) { targetScope = scopes[i]; break }
      }
      targetScope.set(node.left.name, next)
    } else if (node.type === 'CallExpression') {
      const fn = calleeName(node.callee)
      if (LIVE_FS_CALLS.has(fn) && node.arguments.length > 0) {
        const matched = node.arguments.some(arg => exprTaint(arg, scopes).isLivePath)
        if (matched) {
          hits.push(`${file}: ${fn}() directly targets live user DSH/DS Bot data`)
        }
      }
    }

    for (const [k, v] of Object.entries(node)) {
      if (k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue
      if (Array.isArray(v)) {
        for (const item of v) if (item && typeof item.type === 'string') visit(item)
      } else if (v && typeof v.type === 'string') {
        visit(v)
      }
    }

    if (pushed) scopes.pop()
  }

  visit(ast)
  return hits
}

test('Hard Rule 1: runtime code imports only documented @deepseek-ai/* entry points (no deep internal or deepseek-harness paths)', () => {
  const roots = [
    { prefix: 'ds-bot/src', dir: join(PLUGIN, 'src') },
    { prefix: 'app/src', dir: join(REPO, 'app', 'src') },
    { prefix: 'app/ui/src', dir: join(REPO, 'app', 'ui', 'src') },
    { prefix: 'app/engine', dir: join(REPO, 'app', 'engine') },
  ]
  const violations = []
  for (const root of roots) {
    if (!existsSync(root.dir)) continue
    for (const raw of readdirSync(root.dir, { recursive: true })) {
      const rel = String(raw).replaceAll('\\', '/')
      if (!/\.[cm]?js$/.test(rel) || rel.includes('node_modules/')) continue
      const text = readFileSync(join(root.dir, rel), 'utf8')
      violations.push(...findForbiddenDshImports(`${root.prefix}/${rel}`, text))
    }
  }
  for (const top of ['plugin.js', 'index.js', 'web-search.js', 'web-fetch.js', 'code-mode.js']) {
    violations.push(...findForbiddenDshImports(`ds-bot/${top}`, readFileSync(join(PLUGIN, top), 'utf8')))
  }
  assert.deepEqual(violations, [])

  // Negative & positive self-checks.
  assert.equal(findForbiddenDshImports('a.js', "import x from '@deepseek-ai/dsh/src/internal.js'").length, 1)
  assert.equal(findForbiddenDshImports('b.js', "import y from '../../deepseek-harness/packages/dsh/index.js'").length, 1)
  assert.equal(findForbiddenDshImports('c.js', "import z from '@deepseek-ai/dsh/profile-boot'").length, 0)
  assert.equal(findForbiddenDshImports('d.js', "const s = '@deepseek-ai/dsh/src/internal.js'").length, 0)
})

test('Hard Rule 5: tests and test helpers never perform direct filesystem operations on ~/.dsh, ~/.ds-bot, or ~/Agent/dsbot', () => {
  const testRoots = [
    { prefix: 'ds-bot/test', dir: join(PLUGIN, 'test') },
    { prefix: 'app/test', dir: join(REPO, 'app', 'test') },
  ]
  const violations = []
  for (const root of testRoots) {
    if (!existsSync(root.dir)) continue
    for (const raw of readdirSync(root.dir, { recursive: true })) {
      const rel = String(raw).replaceAll('\\', '/')
      if (!/\.[cm]?js$/.test(rel) || rel === 'repo-invariants.test.js') continue
      const text = readFileSync(join(root.dir, rel), 'utf8')
      violations.push(...findLiveUserDataAccess(`${root.prefix}/${rel}`, text))
    }
  }
  assert.deepEqual(violations, [])

  // Negative & positive self-checks (first-arg, second-arg destination, copyFileSync, hoisted homedir/HOME, + concat, hoisted path; tmpdir & quoted fixture ignored).
  assert.equal(findLiveUserDataAccess('bad1.test.js', "writeFileSync(join(homedir(), '.dsh', 'state.json'), '{}')").length, 1)
  assert.equal(findLiveUserDataAccess('bad2.test.js', "cpSync(backupDir, join(homedir(), '.ds-bot', 'state.json'))").length, 1)
  assert.equal(findLiveUserDataAccess('bad3.test.js', "const home = homedir(); copyFileSync(src, join(home, '.dsh', 'cfg.json'))").length, 1)
  assert.equal(findLiveUserDataAccess('bad4.test.js', "const target = `${process.env.HOME}/.ds-bot/state.json`; rmSync(target)").length, 1)
  assert.equal(findLiveUserDataAccess('bad5.test.js', "writeFileSync('~/.dsh/state.json', '{}')").length, 1)
  assert.equal(findLiveUserDataAccess('bad6.test.js', "const target = process.env.HOME + '/.ds-bot/state.json'; rmSync(target)").length, 1)
  assert.equal(findLiveUserDataAccess('bad7.test.js', "readFileSync(homedir() + '/.dsh/config.json')").length, 1)
  assert.equal(findLiveUserDataAccess('ok1.test.js', "mkdirSync(join(tmpDir, '.dsh', 'sessions'), { recursive: true })").length, 0)
  assert.equal(findLiveUserDataAccess('ok2.test.js', 'const fixture = "readFileSync(join(homedir(), \'.dsh\'))"').length, 0)
})

test('PR hygiene validator enforces branch naming, human-only authorship, and non-release CHANGELOG protection', () => {
  assert.deepEqual(validateBranchName('fix/123-scroll'), [])
  assert.equal(validateBranchName('dev/oops').length, 1)

  assert.deepEqual(validateCommitAuthorship([
    {
      sha: 'abc1234',
      authorName: 'Claude Shannon',
      authorEmail: '12345+cshannon@users.noreply.github.com',
      committerName: 'Devin Smith',
      committerEmail: '67890+dsmith@users.noreply.github.com',
      body: 'Fix scroll\n\nFixes #42\nReported-by: @alice\nCo-authored-by: alice <67890+alice@users.noreply.github.com>\n',
    },
    {
      sha: 'bcd2345',
      authorName: 'dependabot[bot]',
      authorEmail: '49699333+dependabot[bot]@users.noreply.github.com',
      committerName: 'GitHub',
      committerEmail: 'noreply@github.com',
      body: 'Bump dependency\n',
    },
  ]), [])

  const aiErrors = validateCommitAuthorship([
    {
      sha: 'def5678',
      authorName: 'Claude',
      authorEmail: 'noreply@anthropic.com',
      committerName: 'devin-ai-integration[bot]',
      committerEmail: 'jane@example.com',
      body: 'Fix bug\n\nCo-authored-by: GitHub Copilot <copilot@github.com>\nCo-authored-by: Claude Opus <opus@example.com>\n',
    },
  ])
  assert.ok(aiErrors.length >= 5, `expected author + email + committer + co-author rejections, got: ${aiErrors}`)

  assert.equal(validateChangelogGuard({ changedFiles: ['CHANGELOG.md'], baseBranch: 'dev', branch: 'feat/foo', isReleasePr: false }).length, 1)
  assert.equal(validateChangelogGuard({ changedFiles: ['CHANGELOG.md'], baseBranch: 'dev', branch: 'release/not-a-release', isReleasePr: false }).length, 1)
  assert.equal(validateChangelogGuard({ changedFiles: ['CHANGELOG.md'], baseBranch: 'dev', branch: 'chore/release-notes-cleanup', isReleasePr: false }).length, 1)
  assert.deepEqual(validateChangelogGuard({ changedFiles: ['CHANGELOG.md'], baseBranch: 'main', isReleasePr: true }), [])
  assert.deepEqual(validateChangelogGuard({ changedFiles: ['CHANGELOG.md'], baseBranch: 'dev', branch: 'chore/merge-main-0.4.14' }), [])
  assert.deepEqual(validateChangelogGuard({ changedFiles: ['CHANGELOG.md'], baseBranch: 'dev', branch: 'chore/release-0.4.15' }), [])
  assert.equal(evaluatePrHygiene({ branch: 'feat/1-ok', baseBranch: 'dev', changedFiles: ['ds-bot/index.js'], commits: [] }).ok, true)
})

test('issue-triage snapshot helpers enforce case-sensitive single priority and completeness audits', async () => {
  const snapPath = join(REPO, '.agents', 'skills', 'issue-triage', 'scripts', 'snapshot.mjs')
  if (!existsSync(snapPath)) return
  const { computePriorityLabelEdit, auditOpenIssues } = await import(pathToFileURL(snapPath).href)

  assert.deepEqual(computePriorityLabelEdit(['bug', 'P3'], 'P1'), { add: ['P1'], remove: ['P3'] })
  assert.deepEqual(computePriorityLabelEdit(['bug', 'P2', 'P3'], 'P2'), { add: [], remove: ['P3'] })
  assert.throws(() => computePriorityLabelEdit(['bug'], 'p1'), /Invalid priority label/)

  const now = Date.parse('2026-12-19T00:00:00Z')
  const findings = auditOpenIssues([
    { number: 1, title: 'Clean', labels: [{ name: 'bug' }, { name: 'P2' }], createdAt: '2026-12-18T00:00:00Z', author: { login: 'a' }, comments: [] },
    { number: 2, title: 'Missing both', labels: [], createdAt: '2026-12-18T00:00:00Z', author: { login: 'a' }, comments: [] },
    { number: 3, title: 'Double P', labels: [{ name: 'bug' }, { name: 'P1' }, { name: 'P2' }], createdAt: '2026-12-18T00:00:00Z', author: { login: 'a' }, comments: [] },
    { number: 4, title: 'Stale', labels: [{ name: 'bug' }, { name: 'P2' }, { name: 'needs-info' }], createdAt: '2026-11-01T00:00:00Z', author: { login: 'a' }, comments: [] },
  ], now)
  assert.deepEqual(findings.map(f => [f.number, f.problems]), [
    [2, ['no type', 'no priority']],
    [3, ['priorities P1+P2']],
    [4, ['needs-info, reporter silent 48d']],
  ])
})

test('MAIN_ONLY_TOOLS stays bound directly to BUILTIN_PACKS["team-admin"].tools (single source of truth)', () => {
  const toolsSource = readFileSync(join(PLUGIN, 'src', 'host', 'tools.js'), 'utf8')
  assert.match(
    toolsSource,
    /const\s+MAIN_ONLY_TOOLS\s*=\s*BUILTIN_PACKS\[['"]team-admin['"]\]\.tools\b/,
    'MAIN_ONLY_TOOLS must not diverge from BUILTIN_PACKS["team-admin"].tools; register new Main-Bot tools inside the team-admin pack',
  )
})
