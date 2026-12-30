#!/usr/bin/env node
// Executable documentation hygiene & EN/ZH parity guard.
// Replaces manual prose rules in AGENTS.md / CONTRIBUTING.md:
//   1. Zero broken relative Markdown links and heading anchors across the repo.
//   2. EN/ZH doc pairs (README, CONTRIBUTING, docs/known-issues, docs/vision) stay structurally aligned
//      and README version badges match ds-bot/package.json.
//   3. Every docs/plans/*.md file is indexed in docs/plans/README.md.
//   4. Every present .agents/skills/*/SKILL.md has valid frontmatter (name, description).
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export const EN_ZH_PAIRS = Object.freeze([
  ['README.md', 'README.zh.md'],
  ['CONTRIBUTING.md', 'CONTRIBUTING.zh.md'],
  ['docs/known-issues.md', 'docs/known-issues.zh.md'],
  ['docs/vision.md', 'docs/vision.zh.md'],
])

const SKIP_DIRS = new Set(['node_modules', '.git', '.playwright-mcp', 'dist', 'build', 'out', 'coverage'])
const SKIP_DIR_RE = /^(?:dist-|\.(?:dsh-test-|expo|cache|turbo|next|vite))/
const PLACEHOLDER_TARGET_RE = /<[^>]+>/

function safeDecode(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function stripCodeFences(markdown) {
  return markdown.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, (match) => match.replace(/[^\n]/g, ''))
}

function stripInlineCode(markdown) {
  return markdown.replace(/(`+)([\s\S]*?)\1/g, (match) => match.replace(/[^\n]/g, ''))
}

function extractLinkDestination(rawInner) {
  const trimmed = String(rawInner ?? '').trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('<')) {
    const end = trimmed.indexOf('>')
    if (end > 0) return trimmed.slice(1, end).trim()
  }
  return trimmed.split(/\s+/)[0]
}

/** GitHub-compatible heading anchor slugifier (supports Unicode / CJK + duplicate suffixes). */
export function collectHeadingSlugs(markdown) {
  const clean = stripCodeFences(markdown)
  const counts = new Map()
  const slugs = new Set()
  for (const line of clean.split(/\r?\n/)) {
    const m = /^#{1,6}\s+(.+?)\s*#*$/.exec(line)
    if (!m) continue
    const raw = m[1]
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/<[^>]+>/g, '')
      .trim()
      .toLowerCase()
    const base = raw
      .replace(/[^\p{L}\p{N}\s_-]/gu, '')
      .replace(/\s/g, '-')
    if (!base) continue
    const seen = counts.get(base) ?? 0
    counts.set(base, seen + 1)
    slugs.add(seen === 0 ? base : `${base}-${seen}`)
  }
  return slugs
}

function walkMarkdownFiles(rootDir) {
  const out = []
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name) || SKIP_DIR_RE.test(entry.name)) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) visit(full)
      else if (entry.isFile() && entry.name.endsWith('.md')) out.push(full)
    }
  }
  visit(rootDir)
  return out.sort()
}

export function checkMarkdownLinks(rootDir = DEFAULT_ROOT) {
  const files = walkMarkdownFiles(rootDir)
  const slugCache = new Map()
  const getSlugs = (absPath) => {
    if (!slugCache.has(absPath)) slugCache.set(absPath, collectHeadingSlugs(readFileSync(absPath, 'utf8')))
    return slugCache.get(absPath)
  }
  const errors = []
  const validateTarget = (abs, rel, lineNum, rawTarget) => {
    if (!rawTarget || /^(https?:|mailto:|data:|javascript:|tel:)/i.test(rawTarget)) return
    if (PLACEHOLDER_TARGET_RE.test(rawTarget)) return
    const hashIdx = rawTarget.indexOf('#')
    const pathPart = hashIdx >= 0 ? rawTarget.slice(0, hashIdx) : rawTarget
    const anchorPart = hashIdx >= 0 ? safeDecode(rawTarget.slice(hashIdx + 1)).toLowerCase() : ''

    let targetAbs = abs
    if (pathPart) {
      targetAbs = resolve(dirname(abs), safeDecode(pathPart))
      if (!existsSync(targetAbs)) {
        errors.push(`${rel}:${lineNum} broken relative link "${rawTarget}"`)
        return
      }
    }
    if (anchorPart && targetAbs.endsWith('.md') && existsSync(targetAbs) && statSync(targetAbs).isFile()) {
      // Ignore GitHub line-range anchors like #L10 or #L10-L20.
      if (/^l\d+(?:-l\d+)?$/i.test(anchorPart)) return
      const slugs = getSlugs(targetAbs)
      if (!slugs.has(anchorPart)) {
        errors.push(`${rel}:${lineNum} broken heading anchor "${rawTarget}"`)
      }
    }
  }
  for (const abs of files) {
    const rel = relative(rootDir, abs).replaceAll('\\', '/')
    const text = stripInlineCode(stripCodeFences(readFileSync(abs, 'utf8')))
    const lines = text.split(/\r?\n/)
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]
      // Inline links: [text](dest) and ![alt](dest) (including CommonMark <dest with spaces>).
      for (const m of line.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
        validateTarget(abs, rel, i + 1, extractLinkDestination(m[1]))
      }
      // Reference-style link definitions: [ref]: dest (skip Markdown footnotes `[^1]: ...`).
      const refDef = /^\s*\[(?!\^)[^\]]+\]:\s*(.+)$/.exec(line)
      if (refDef) {
        validateTarget(abs, rel, i + 1, extractLinkDestination(refDef[1]))
      }
    }
  }
  return { checkedFiles: files.length, errors }
}

export function checkEnZhPairs(rootDir = DEFAULT_ROOT) {
  const errors = []
  const countHeadings = (rel) => stripCodeFences(readFileSync(join(rootDir, rel), 'utf8'))
    .split(/\r?\n/)
    .filter(line => /^#{1,3}\s/.test(line))
    .length

  for (const [en, zh] of EN_ZH_PAIRS) {
    const hasEn = existsSync(join(rootDir, en))
    const hasZh = existsSync(join(rootDir, zh))
    if (!hasEn || !hasZh) {
      errors.push(`EN/ZH pair missing file: ${en} (${hasEn}) vs ${zh} (${hasZh})`)
      continue
    }
    const enCount = countHeadings(en)
    const zhCount = countHeadings(zh)
    if (enCount !== zhCount) {
      errors.push(`EN/ZH heading drift: ${en} has ${enCount} H1-H3 headings, ${zh} has ${zhCount}`)
    }
  }

  const readmeBadgeVersion = (rel) => {
    const p = join(rootDir, rel)
    if (!existsSync(p)) return null
    const text = readFileSync(p, 'utf8')
    const m = /img\.shields\.io\/badge\/(?:version|版本)-v([0-9A-Za-z._-]+?)-blue\b/iu.exec(text)
    return m ? m[1].replaceAll('--', '-') : null
  }
  const hasEnReadme = existsSync(join(rootDir, 'README.md'))
  const hasZhReadme = existsSync(join(rootDir, 'README.zh.md'))
  const enBadge = readmeBadgeVersion('README.md')
  const zhBadge = readmeBadgeVersion('README.zh.md')
  if (hasEnReadme && !enBadge) errors.push('README.md missing version badge (img.shields.io/badge/version-v...-blue)')
  if (hasZhReadme && !zhBadge) errors.push('README.zh.md missing version badge (img.shields.io/badge/版本-v...-blue)')
  if (enBadge && zhBadge && enBadge !== zhBadge) {
    errors.push(`README version badge drift: README.md has v${enBadge}, README.zh.md has v${zhBadge}`)
  }

  const pkgPath = join(rootDir, 'ds-bot', 'package.json')
  if (existsSync(pkgPath)) {
    const version = String(JSON.parse(readFileSync(pkgPath, 'utf8')).version ?? '')
    // Alpha builds intentionally stamp `X.Y.Z-alpha.N` onto package.json without editing README badges
    // (see scripts/alpha-version.mjs `stampAlphaVersion`). Stable and cut-release RC badges stay in sync.
    const isAlphaStamp = /-alpha\.\d+$/u.test(version)
    if (version && !isAlphaStamp) {
      if (enBadge && enBadge !== version) {
        errors.push(`README.md version badge v${enBadge} does not match ds-bot/package.json ${version}`)
      }
      if (zhBadge && zhBadge !== version) {
        errors.push(`README.zh.md version badge v${zhBadge} does not match ds-bot/package.json ${version}`)
      }
    }
  }
  return errors
}

export function checkPlansIndex(rootDir = DEFAULT_ROOT) {
  const plansDir = join(rootDir, 'docs', 'plans')
  const indexFile = join(plansDir, 'README.md')
  if (!existsSync(plansDir) || !existsSync(indexFile)) return []
  const indexText = readFileSync(indexFile, 'utf8')
  const errors = []
  for (const name of readdirSync(plansDir).filter(f => f.endsWith('.md') && f !== 'README.md').sort()) {
    if (!indexText.includes(name)) {
      errors.push(`docs/plans/${name} is not indexed in docs/plans/README.md`)
    }
  }
  return errors
}

export function checkSkillFrontmatter(rootDir = DEFAULT_ROOT) {
  const skillsDir = join(rootDir, '.agents', 'skills')
  if (!existsSync(skillsDir)) return []
  const errors = []
  for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const skillMd = join(skillsDir, entry.name, 'SKILL.md')
    if (!existsSync(skillMd)) continue
    const text = readFileSync(skillMd, 'utf8')
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
    if (!fm) {
      errors.push(`.agents/skills/${entry.name}/SKILL.md missing YAML frontmatter`)
      continue
    }
    if (!/^name:\s*\S+/m.test(fm[1])) errors.push(`.agents/skills/${entry.name}/SKILL.md missing frontmatter "name"`)
    if (!/^description:\s*\S+/m.test(fm[1])) errors.push(`.agents/skills/${entry.name}/SKILL.md missing frontmatter "description"`)
  }
  return errors
}

export function checkDocs(rootDir = DEFAULT_ROOT) {
  const links = checkMarkdownLinks(rootDir)
  const pairErrors = checkEnZhPairs(rootDir)
  const planErrors = checkPlansIndex(rootDir)
  const skillErrors = checkSkillFrontmatter(rootDir)
  const errors = [...links.errors, ...pairErrors, ...planErrors, ...skillErrors]
  return { checkedFiles: links.checkedFiles, errors }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const rootArgIdx = process.argv.indexOf('--root')
  const rootDir = rootArgIdx >= 0 && process.argv[rootArgIdx + 1] ? resolve(process.argv[rootArgIdx + 1]) : DEFAULT_ROOT
  const { checkedFiles, errors } = checkDocs(rootDir)
  if (errors.length === 0) {
    console.log(`OK: checked ${checkedFiles} markdown files, EN/ZH pairs, plans index, and skill frontmatter (0 issues).`)
  } else {
    console.error(`FAIL: found ${errors.length} doc hygiene issue(s):`)
    for (const err of errors) console.error(`  - ${err}`)
    process.exitCode = 1
  }
}
