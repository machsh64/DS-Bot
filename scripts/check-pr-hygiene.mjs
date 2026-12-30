#!/usr/bin/env node
// Executable Git & PR hygiene guard replacing prose rules in AGENTS.md / CONTRIBUTING.md:
//   - Rejects `dev/*` branch names (conflicts with `dev` ref).
//   - Rejects AI tool authorship or `Co-authored-by` trailers while permitting human GitHub noreply credits.
//   - Rejects `CHANGELOG.md` edits on non-release PRs targeting `dev`.
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const AI_UNAMBIGUOUS_RE = /\b(anthropic|copilot|github-copilot|chatgpt|openai|antigravity|codex|windsurf|aider|swe-agent|claude[\s_-](?:code|ai|opus|sonnet|haiku)|devin[\s_-](?:ai|bot)|cursor[\s_-](?:agent|ai|bot)|gemini[\s_-](?:cli|code|ai|pro|flash|neon|4))\b|\b(?:claude|devin|gemini|cursor|copilot|codex|openai|anthropic|aider|windsurf)[\w.-]*\[bot\]|@(?:anthropic\.com|openai\.com|cursor\.sh|cognition\.ai)|copilot@github\.com/i
const AI_STANDALONE_NAME_RE = /^\s*(?:claude|devin|gemini|cursor)\s*$/i
const CO_AUTHOR_LINE_RE = /^\s*Co-authored-by:\s*(.+)$/gim

function isAiIdentity(value) {
  const raw = String(value ?? '').trim()
  if (!raw) return false
  if (AI_UNAMBIGUOUS_RE.test(raw)) return true
  const nameOnly = raw.replace(/\s*<[^>]*>\s*$/, '').trim()
  return AI_STANDALONE_NAME_RE.test(nameOnly)
}

export function validateBranchName(branch) {
  const errors = []
  if (typeof branch !== 'string' || !branch.trim()) return errors
  const clean = branch.trim()
  if (clean.startsWith('dev/')) {
    errors.push(`Branch "${clean}" must not start with "dev/" (collides with refs/heads/dev)`)
  }
  return errors
}

export function validateCommitAuthorship(commits = []) {
  const errors = []
  for (const commit of commits) {
    const id = commit.sha ? String(commit.sha).slice(0, 8) : 'commit'
    for (const field of ['authorName', 'authorEmail', 'committerName', 'committerEmail']) {
      const value = String(commit[field] ?? '')
      if (value && isAiIdentity(value)) {
        errors.push(`${id}: AI tool found in ${field} ("${value}")`)
      }
    }
    const body = String(commit.body ?? '')
    CO_AUTHOR_LINE_RE.lastIndex = 0
    let m
    while ((m = CO_AUTHOR_LINE_RE.exec(body)) !== null) {
      if (isAiIdentity(m[1])) {
        errors.push(`${id}: AI tool found in Co-authored-by trailer ("${m[1].trim()}")`)
      }
    }
  }
  return errors
}

const RELEASE_OR_BACKMERGE_BRANCH_RE = /^(?:main|chore\/(?:merge-main-|release-v?\d+\.\d+\.\d+))/i

export function validateChangelogGuard({ changedFiles = [], baseBranch = 'dev', branch = '', isReleasePr = false } = {}) {
  const errors = []
  if (isReleasePr || baseBranch === 'main' || RELEASE_OR_BACKMERGE_BRANCH_RE.test(String(branch ?? '').trim())) {
    return errors
  }
  if (changedFiles.includes('CHANGELOG.md')) {
    errors.push('CHANGELOG.md must not be edited in non-release PRs targeting dev; put the user-visible one-liner in the PR Changelog field')
  }
  return errors
}

export function evaluatePrHygiene({ branch = '', baseBranch = 'dev', changedFiles = [], commits = [], isReleasePr = false } = {}) {
  const errors = [
    ...validateBranchName(branch),
    ...validateCommitAuthorship(commits),
    ...validateChangelogGuard({ changedFiles, baseBranch, branch, isReleasePr }),
  ]
  return { ok: errors.length === 0, errors }
}

function readGitState(cwd, { baseRef, headRef = 'HEAD', branchOverride = '' } = {}) {
  const git = (args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trim()
  let branch = String(branchOverride ?? '').trim()
  if (!branch) {
    branch = git(['rev-parse', '--abbrev-ref', headRef])
    if (branch === 'HEAD') branch = String(process.env.GITHUB_HEAD_REF ?? '').trim()
  }
  const changedRaw = git(['diff', '--name-only', `${baseRef}...${headRef}`])
  const changedFiles = changedRaw ? changedRaw.split(/\r?\n/).filter(Boolean) : []
  const logRaw = git(['log', `${baseRef}..${headRef}`, '--format=%H%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%B%x1e'])
  const commits = []
  for (const rec of logRaw.split('\x1e')) {
    const trimmed = rec.trim()
    if (!trimmed) continue
    const [sha, authorName, authorEmail, committerName, committerEmail, body = ''] = trimmed.split('\x1f')
    commits.push({ sha, authorName, authorEmail, committerName, committerEmail, body })
  }
  return { branch, changedFiles, commits }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2)
  const opt = (flag, fallback) => {
    const i = args.indexOf(flag)
    return i >= 0 && args[i + 1] ? args[i + 1] : fallback
  }
  const cwd = resolve(opt('--cwd', process.cwd()))
  const baseRef = opt('--base', 'origin/dev')
  const headRef = opt('--head', 'HEAD')
  const branchOverride = opt('--branch', '')
  const baseBranch = opt('--base-branch', process.env.GITHUB_BASE_REF || baseRef.replace(/^origin\//, ''))
  const isReleasePr = args.includes('--release')
  const state = readGitState(cwd, { baseRef, headRef, branchOverride })
  const result = evaluatePrHygiene({ ...state, baseBranch, isReleasePr })
  if (result.ok) {
    console.log(`OK: branch "${state.branch || headRef}" (${state.commits.length} commit(s), ${state.changedFiles.length} changed file(s)) passed PR hygiene.`)
  } else {
    console.error(`FAIL: PR hygiene found ${result.errors.length} issue(s):`)
    for (const err of result.errors) console.error(`  - ${err}`)
    process.exitCode = 1
  }
}
