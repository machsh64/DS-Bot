#!/usr/bin/env node
// Semantic Alpha release version planner, source marker parser, and temporary build stamper.
// Zero external dependencies (Node 24 ESM).
//
// Usage:
//   node scripts/alpha-version.mjs next --main-tag v0.4.6 [--tags-file tags.txt]
//   node scripts/alpha-version.mjs stamp 0.4.7-alpha.1 [--root <repoRoot>]

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const DEFAULT_ROOT = resolve(__dirname, '..')

const STABLE_TAG_RE = /^v?(\d+)\.(\d+)\.(\d+)$/u
const ALPHA_TAG_RE = /^v?(\d+)\.(\d+)\.(\d+)-alpha\.(\d+)$/u
const ALPHA_SOURCE_RE = /<!--\s*alpha-source:\s*([0-9a-f]{7,40})\s*-->/iu
const MAX_ANDROID_PRE = 98

/** Parse a stable tag (`vX.Y.Z` or `X.Y.Z`) into numeric parts, or return null. */
export function parseStableVersion(raw) {
  const match = STABLE_TAG_RE.exec(String(raw ?? '').trim())
  if (match === null) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  }
}

/** Parse an alpha tag (`vX.Y.Z-alpha.N` or `X.Y.Z-alpha.N`) into numeric parts, or return null. */
export function parseAlphaVersion(raw) {
  const match = ALPHA_TAG_RE.exec(String(raw ?? '').trim())
  if (match === null) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    number: Number(match[4]),
    core: `${match[1]}.${match[2]}.${match[3]}`,
    version: `${match[1]}.${match[2]}.${match[3]}-alpha.${match[4]}`,
    tag: `v${match[1]}.${match[2]}.${match[3]}-alpha.${match[4]}`,
  }
}

function compareAlpha(a, b) {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  if (a.patch !== b.patch) return a.patch - b.patch
  return a.number - b.number
}

/** Return the highest semver `vX.Y.Z-alpha.N` tag from `tags`, or null. */
export function findLatestAlphaTag(tags = []) {
  let best = null
  for (const raw of tags) {
    const parsed = parseAlphaVersion(raw)
    if (parsed === null) continue
    if (best === null || compareAlpha(parsed, best) > 0) best = parsed
  }
  return best ? best.tag : null
}

/**
 * Compute the next semantic alpha version for `dev` ahead of `latestMainTag`.
 * Target core starts at `patch + 1` of the latest stable release on `main`, and the alpha
 * counter increments monotonically across existing tags for that target core. If an unusually
 * long patch cycle ever reaches Android's versionCode prerelease ceiling (98), it rolls
 * forward to the next patch core (`-alpha.1`) so the Alpha train never halts and remains
 * strictly monotonic.
 */
export function computeNextAlphaVersion(latestMainTag, existingTags = []) {
  const stable = parseStableVersion(latestMainTag)
  if (stable === null) {
    throw new Error(`Invalid main stable tag "${String(latestMainTag)}"; expected vX.Y.Z`)
  }
  const maxByPatch = new Map()
  let targetPatch = stable.patch + 1
  for (const raw of existingTags) {
    const parsed = parseAlphaVersion(raw)
    if (parsed === null || parsed.major !== stable.major || parsed.minor !== stable.minor) continue
    if (parsed.patch < stable.patch + 1) continue
    const prev = maxByPatch.get(parsed.patch) ?? 0
    if (parsed.number > prev) maxByPatch.set(parsed.patch, parsed.number)
    if (parsed.patch > targetPatch) targetPatch = parsed.patch
  }
  let maxNumber = maxByPatch.get(targetPatch) ?? 0
  while (maxNumber >= MAX_ANDROID_PRE) {
    targetPatch += 1
    maxNumber = maxByPatch.get(targetPatch) ?? 0
  }
  const targetStable = `${stable.major}.${stable.minor}.${targetPatch}`
  const number = maxNumber + 1
  const version = `${targetStable}-alpha.${number}`
  return {
    version,
    tag: `v${version}`,
    targetStable,
    number,
    rolledOver: targetPatch > stable.patch + 1,
    baseStableTag: `v${stable.major}.${stable.minor}.${stable.patch}`,
    latestAlphaTag: findLatestAlphaTag(existingTags),
  }
}

/** Extract the source `dev` commit SHA from an Alpha release body marker. */
export function parseAlphaSourceSha(body) {
  if (typeof body !== 'string') return null
  const match = ALPHA_SOURCE_RE.exec(body)
  return match ? match[1].toLowerCase() : null
}

/** Format the canonical HTML comment marker embedded in Alpha release notes. */
export function formatAlphaSourceMarker(sha) {
  const clean = String(sha ?? '').trim().toLowerCase()
  if (!/^[0-9a-f]{7,40}$/u.test(clean)) {
    throw new Error(`Invalid commit SHA "${String(sha)}" for alpha-source marker`)
  }
  return `<!-- alpha-source: ${clean} -->`
}

function normalizeReleaseLocaleBlock(raw) {
  if (Array.isArray(raw)) {
    const items = raw.filter(item => typeof item === 'string' && item.trim() !== '').map(item => item.trim())
    return items.length > 0 ? { intro: '', items } : null
  }
  if (raw !== null && typeof raw === 'object' && Array.isArray(raw.items)) {
    const items = raw.items.filter(item => typeof item === 'string' && item.trim() !== '').map(item => item.trim())
    if (items.length === 0) return null
    const intro = typeof raw.intro === 'string' && raw.intro.trim() !== '' ? raw.intro.trim() : ''
    return { intro, items }
  }
  return null
}

function findAlphaNotesEntry(version, releaseNotes) {
  if (!Array.isArray(releaseNotes)) return null
  const parsed = parseAlphaVersion(version)
  const clean = parsed ? parsed.version : String(version ?? '').trim().replace(/^v/u, '')
  if (!clean) return null
  const exact = releaseNotes.find(entry => String(entry?.version ?? '').trim().replace(/^v/u, '') === clean)
  if (exact) return exact
  if (parsed) {
    return releaseNotes.find(entry => String(entry?.version ?? '').trim().replace(/^v/u, '') === parsed.core) ?? null
  }
  return null
}

/**
 * Format the Alpha GitHub Pre-release body (below the downloads table).
 * When `releaseNotes` (e.g. `ds-bot/src/shared/release-notes.json`) contains a matching
 * exact prerelease entry or base release entry (e.g. `0.4.10` for `0.4.10-alpha.4`),
 * human-readable bilingual highlights are rendered first so both GitHub visitors and the
 * desktop pre-update prompt see plain-language notes, with build metadata & commit hashes
 * tucked inside a collapsible `<details>` section.
 */
export function formatAlphaReleaseNotes({
  version,
  devSha,
  shortSha,
  mainTag,
  prevAlphaTag = '',
  buildAndroid = false,
  recentCommits = [],
  releaseNotes = [],
}) {
  const marker = formatAlphaSourceMarker(devSha)
  const cleanVersion = String(version ?? '').trim().replace(/^v/u, '')
  const entry = findAlphaNotesEntry(cleanVersion, releaseNotes)
  const zh = entry ? normalizeReleaseLocaleBlock(entry.notes?.zh) : null
  const en = entry ? normalizeReleaseLocaleBlock(entry.notes?.en) : null
  const hasHighlights = Boolean(zh || en)
  const baseLabel = prevAlphaTag || mainTag
  const metaLines = [
    `- **Version**: \`v${cleanVersion}\``,
    `- **Source commit**: \`${devSha}\``,
    `- **Base stable**: \`${mainTag}\`${prevAlphaTag ? ` · **Previous Alpha**: \`${prevAlphaTag}\`` : ''}`,
    `- **Android APK**: ${buildAndroid ? 'Rebuilt for this Alpha' : 'Unchanged (reusing previous signed APK)'}`,
  ]
  const commitLines = recentCommits.length > 0 ? recentCommits : ['- Forced rebuild with no new commits.']
  const lines = [
    marker,
    '',
    `> **Alpha pre-release** built from \`dev\` @ \`${shortSha}\`. Enable **Alpha** in Settings → About → Update channel to receive automatic Alpha updates; stable users are unaffected.`,
    '',
  ]

  if (hasHighlights) {
    const entryVer = String(entry.version ?? '').trim().replace(/^v/u, '')
    lines.push(`### 更新亮点 / Highlights (v${entryVer})`)
    if (zh) {
      lines.push('')
      if (zh.intro) lines.push(zh.intro, '')
      for (const item of zh.items) lines.push(`- ${item}`)
    }
    if (en) {
      lines.push('')
      if (en.intro) lines.push(en.intro, '')
      for (const item of en.items) lines.push(`- ${item}`)
    }
    lines.push(
      '',
      '<details>',
      `<summary>构建信息与提交记录 / Build details &amp; commits since ${baseLabel} (${recentCommits.length})</summary>`,
      '',
      ...metaLines,
      '',
      ...commitLines,
      '',
      '</details>',
    )
  } else {
    lines.push(
      ...metaLines,
      '',
      `### Changes since ${baseLabel}`,
      ...commitLines,
    )
  }

  return `${lines.join('\n')}\n`
}

function updateJson(filePath, mutator) {
  const data = JSON.parse(readFileSync(filePath, 'utf8'))
  mutator(data)
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
}

/**
 * Stamp an alpha version onto the temporary CI checkout without touching CHANGELOG.md
 * or README badges. `mobile/app.config.js` reads `ds-bot/package.json` automatically.
 */
export function stampAlphaVersion(rawVersion, rootDir = DEFAULT_ROOT) {
  const parsed = parseAlphaVersion(rawVersion)
  if (parsed === null) {
    throw new Error(`Invalid alpha version "${String(rawVersion)}"; expected X.Y.Z-alpha.N`)
  }
  if (parsed.number > MAX_ANDROID_PRE) {
    throw new Error(`Alpha number ${parsed.number} exceeds Android versionCode limit (${MAX_ANDROID_PRE})`)
  }
  const version = parsed.version
  const dsBotPkg = join(rootDir, 'ds-bot', 'package.json')
  const dsBotLock = join(rootDir, 'ds-bot', 'package-lock.json')
  const appPkg = join(rootDir, 'app', 'package.json')
  const appLock = join(rootDir, 'app', 'package-lock.json')

  updateJson(dsBotPkg, (pkg) => { pkg.version = version })
  if (existsSync(dsBotLock)) {
    updateJson(dsBotLock, (lock) => {
      lock.version = version
      if (lock.packages && lock.packages['']) lock.packages[''].version = version
    })
  }
  updateJson(appPkg, (pkg) => { pkg.version = version })
  if (existsSync(appLock)) {
    updateJson(appLock, (lock) => {
      lock.version = version
      if (lock.packages && lock.packages['']) lock.packages[''].version = version
      if (lock.packages && lock.packages['node_modules/ds-bot']) lock.packages['node_modules/ds-bot'].version = version
      if (lock.packages && lock.packages['../ds-bot']) lock.packages['../ds-bot'].version = version
    })
  }
  return { version, tag: parsed.tag }
}

function runCli(argv) {
  const cmd = argv[0]
  if (cmd === 'next') {
    let mainTag = ''
    let tagsFile = ''
    for (let i = 1; i < argv.length; i += 1) {
      if (argv[i] === '--main-tag') mainTag = argv[++i] ?? ''
      else if (argv[i] === '--tags-file') tagsFile = argv[++i] ?? ''
      else throw new Error(`Unknown option: ${argv[i]}`)
    }
    const rawTags = tagsFile
      ? readFileSync(tagsFile, 'utf8')
      : (process.stdin.isTTY ? '' : readFileSync(0, 'utf8'))
    const tags = rawTags.split(/\r?\n/u).map(s => s.trim()).filter(Boolean)
    const plan = computeNextAlphaVersion(mainTag, tags)
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`)
    return
  }
  if (cmd === 'stamp') {
    const version = argv[1] ?? ''
    let rootDir = DEFAULT_ROOT
    for (let i = 2; i < argv.length; i += 1) {
      if (argv[i] === '--root') rootDir = resolve(argv[++i] ?? DEFAULT_ROOT)
      else throw new Error(`Unknown option: ${argv[i]}`)
    }
    const result = stampAlphaVersion(version, rootDir)
    process.stdout.write(`Stamped alpha version ${result.version}\n`)
    return
  }
  throw new Error('Usage: node scripts/alpha-version.mjs <next --main-tag vX.Y.Z [--tags-file file] | stamp X.Y.Z-alpha.N [--root dir]>')
}

if (process.argv[1] && resolve(process.argv[1]) === __filename) {
  try {
    runCli(process.argv.slice(2))
  } catch (error) {
    console.error(`alpha-version: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}
