// Executable tests for docs hygiene, EN/ZH doc pair parity, plans index, and skill frontmatter.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import {
  checkDocs,
  checkEnZhPairs,
  checkMarkdownLinks,
  checkPlansIndex,
  checkSkillFrontmatter,
} from '../../scripts/check-docs.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..', '..')

test('repo markdown files have zero broken relative links or heading anchors', () => {
  const { checkedFiles, errors } = checkMarkdownLinks(REPO_ROOT)
  assert.ok(checkedFiles > 0, 'expected markdown files in repo')
  assert.deepEqual(errors, [])
})

test('EN/ZH doc pairs keep matching heading structure and current package version', () => {
  assert.deepEqual(checkEnZhPairs(REPO_ROOT), [])
})

test('every docs/plans/*.md document is indexed in docs/plans/README.md', () => {
  assert.deepEqual(checkPlansIndex(REPO_ROOT), [])
})

test('all present .agents/skills/*/SKILL.md files have valid frontmatter', () => {
  assert.deepEqual(checkSkillFrontmatter(REPO_ROOT), [])
})

test('checkDocs catches broken links, broken anchors, EN/ZH drift, unindexed plans, and missing skill frontmatter', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-docs-hygiene-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  mkdirSync(join(dir, 'ds-bot'), { recursive: true })
  mkdirSync(join(dir, 'docs', 'plans'), { recursive: true })
  mkdirSync(join(dir, '.agents', 'skills', 'demo'), { recursive: true })

  writeFileSync(join(dir, 'ds-bot', 'package.json'), JSON.stringify({ version: '1.2.3' }))
  writeFileSync(join(dir, 'README.md'), '# App\n\n![version](https://img.shields.io/badge/version-v1.2.3-blue)\n\n## Install\nSee [Missing](missing.md) and [Bad](#nope).\n')
  writeFileSync(join(dir, 'README.zh.md'), '# 应用\n\n![版本](https://img.shields.io/badge/版本-v1.2.3-blue)\n')
  writeFileSync(join(dir, 'CONTRIBUTING.md'), '# Contribute\n')
  writeFileSync(join(dir, 'CONTRIBUTING.zh.md'), '# 参与\n')
  writeFileSync(join(dir, 'docs', 'known-issues.md'), '# Known\n')
  writeFileSync(join(dir, 'docs', 'known-issues.zh.md'), '# 已知\n')
  writeFileSync(join(dir, 'docs', 'vision.md'), '# Vision\n')
  writeFileSync(join(dir, 'docs', 'vision.zh.md'), '# 愿景\n')
  writeFileSync(join(dir, 'docs', 'plans', 'README.md'), '# Plans\n')
  writeFileSync(join(dir, 'docs', 'plans', '2026-12-01-orphan.md'), '# Orphan\n')
  writeFileSync(join(dir, '.agents', 'skills', 'demo', 'SKILL.md'), '# No frontmatter\n')

  const { errors } = checkDocs(dir)
  assert.ok(errors.some(e => e.includes('broken relative link "missing.md"')), `expected broken link error, got: ${errors}`)
  assert.ok(errors.some(e => e.includes('broken heading anchor "#nope"')), `expected broken anchor error, got: ${errors}`)
  assert.ok(errors.some(e => e.includes('EN/ZH heading drift: README.md')), `expected EN/ZH drift error, got: ${errors}`)
  assert.ok(errors.some(e => e.includes('docs/plans/2026-12-01-orphan.md')), `expected unindexed plan error, got: ${errors}`)
  assert.ok(errors.some(e => e.includes('.agents/skills/demo/SKILL.md missing YAML frontmatter')), `expected frontmatter error, got: ${errors}`)
})

test('checkEnZhPairs allows Alpha-stamped prerelease package versions while catching EN/ZH badge drift', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-docs-alpha-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  mkdirSync(join(dir, 'ds-bot'), { recursive: true })
  mkdirSync(join(dir, 'docs'), { recursive: true })
  writeFileSync(join(dir, 'ds-bot', 'package.json'), JSON.stringify({ version: '0.4.15-alpha.1' }))
  writeFileSync(join(dir, 'README.md'), '# App\n\n![version](https://img.shields.io/badge/version-v0.4.14-blue)\n')
  writeFileSync(join(dir, 'README.zh.md'), '# 应用\n\n![版本](https://img.shields.io/badge/版本-v0.4.14-blue)\n')
  writeFileSync(join(dir, 'CONTRIBUTING.md'), '# Contribute\n')
  writeFileSync(join(dir, 'CONTRIBUTING.zh.md'), '# 参与\n')
  writeFileSync(join(dir, 'docs', 'known-issues.md'), '# Known\n')
  writeFileSync(join(dir, 'docs', 'known-issues.zh.md'), '# 已知\n')
  writeFileSync(join(dir, 'docs', 'vision.md'), '# Vision\n')
  writeFileSync(join(dir, 'docs', 'vision.zh.md'), '# 愿景\n')

  assert.deepEqual(checkEnZhPairs(dir), [])

  // EN/ZH badge drift is still caught even on Alpha-stamped builds.
  writeFileSync(join(dir, 'README.zh.md'), '# 应用\n\n![版本](https://img.shields.io/badge/版本-v0.4.13-blue)\n')
  const driftErrors = checkEnZhPairs(dir)
  assert.ok(driftErrors.some(e => e.includes('README version badge drift')), `expected badge drift error, got: ${driftErrors}`)

  // Cut-release RC builds escape hyphens as `--` in shields.io badges.
  writeFileSync(join(dir, 'ds-bot', 'package.json'), JSON.stringify({ version: '0.4.15-rc.1' }))
  writeFileSync(join(dir, 'README.md'), '# App\n\n![version](https://img.shields.io/badge/version-v0.4.15--rc.1-blue)\n')
  writeFileSync(join(dir, 'README.zh.md'), '# 应用\n\n![版本](https://img.shields.io/badge/版本-v0.4.15--rc.1-blue)\n')
  assert.deepEqual(checkEnZhPairs(dir), [])

  // GitHub slugifier preserves double-hyphens when punctuation sits between spaces (e.g. " & ").
  writeFileSync(join(dir, 'docs', 'guide.md'), '### 2.2 Three Discovery & Distribution Paths\n\nSee [self](#22-three-discovery--distribution-paths).\n')
  assert.deepEqual(checkMarkdownLinks(dir).errors, [])

  // Literal `%` in anchors must not throw URIError, and local test/pack temp dirs are ignored.
  mkdirSync(join(dir, '.dsh-test-demo'), { recursive: true })
  mkdirSync(join(dir, 'app', 'dist-pack'), { recursive: true })
  writeFileSync(join(dir, '.dsh-test-demo', 'MEMORY.md'), '# Temp\nSee [broken](missing.md)\n')
  writeFileSync(join(dir, 'app', 'dist-pack', 'README.md'), '# Pack\nSee [broken](missing2.md)\n')
  writeFileSync(join(dir, 'docs', 'pct.md'), '# 100% Ready\n\nSee [bad](#100%-ready) and [good](#100-ready).\n')
  const pct = checkMarkdownLinks(dir)
  assert.ok(pct.errors.some(e => e.includes('broken heading anchor "#100%-ready"')), `expected anchor error without URIError crash, got: ${pct.errors}`)
  assert.equal(pct.errors.some(e => e.includes('.dsh-test-demo') || e.includes('dist-pack')), false, `expected temp/pack dirs to be skipped, got: ${pct.errors}`)

  // P2-1: missing badge or stale badge (even when body text mentions new version) must fail.
  writeFileSync(join(dir, 'ds-bot', 'package.json'), JSON.stringify({ version: '0.4.15' }))
  writeFileSync(join(dir, 'README.md'), '# App\n\n![version](https://img.shields.io/badge/version-v0.4.14-blue)\nUpgraded to v0.4.15 in body text.\n')
  writeFileSync(join(dir, 'README.zh.md'), '# 应用\n\n正文提到 v0.4.15 但删掉了徽章。\n')
  const badgeErrors = checkEnZhPairs(dir)
  assert.ok(badgeErrors.some(e => e.includes('README.zh.md missing version badge')), `expected missing badge error, got: ${badgeErrors}`)
  assert.ok(badgeErrors.some(e => e.includes('README.md version badge v0.4.14 does not match ds-bot/package.json 0.4.15')), `expected stale badge error, got: ${badgeErrors}`)

  // P2-2: CommonMark <dest with spaces>, reference-style definitions, and multi-line inline code spans.
  writeFileSync(join(dir, 'docs', 'space doc.md'), '# Space Doc\n')
  writeFileSync(join(dir, 'docs', 'ref-links.md'), [
    '# Links',
    'Valid spaced link: [space](<space doc.md>)',
    'Multi-line code: ``see [fake](not-real.md)',
    'across lines``',
    'Ref link: [good][g] and [bad][b] and footnote[^1]',
    '[g]: <space doc.md>',
    '[b]: missing-ref.md',
    '[^1]: Footnote explanation text must not be treated as a broken file link.',
  ].join('\n'))
  const refRes = checkMarkdownLinks(dir)
  assert.equal(refRes.errors.some(e => e.includes('space doc.md') || e.includes('not-real.md') || e.includes('Footnote')), false, `unexpected false positive: ${refRes.errors}`)
  assert.ok(refRes.errors.some(e => e.includes('broken relative link "missing-ref.md"')), `expected broken ref link error, got: ${refRes.errors}`)
})
