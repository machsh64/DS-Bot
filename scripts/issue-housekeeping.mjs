#!/usr/bin/env node
// Conservative daily issue housekeeping for DS Bot:
//   1. `duplicate` cleanup (runs first): closes open `duplicate`-labeled issues ONLY when an
//      unambiguous canonical issue (from timeline `marked_as_duplicate` respecting unmarks, or
//      from maintainer-authored comments without negation/questions) is already `closed` with
//      `state_reason === 'completed'`, the issue is not pinned on GitHub, and the duplicate issue
//      itself has NO open PRs referencing it (including documented fix/feat branch names).
//   2. `needs-info` lifecycle: warns inactive issues after 7 days and closes as `not_planned`
//      7 days after warning. Strictly skips P0, release-blocker, maintainer, needs-decision,
//      upstream, do-not-close, pinned (label or GitHub pin), any issue referenced by an open PR,
//      missing `labeled` events, or any issue where the author replied after `needs-info` / reopen.
// Zero external dependencies (Node 24 ESM).
//
// Usage:
//   node scripts/issue-housekeeping.mjs [--repo Fei-Craft/DS-Bot] [--dry-run] [--warn-days 7] [--close-days 7] [--max-actions 20] [--json]

import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_API_BASE, DEFAULT_REPO, stripMarkdownCode } from './check-release-milestone.mjs'

export const STALE_MARKER = '<!-- dsbot-stale-needs-info:v1 -->'
export const MAX_PAGINATION_PAGES = 50
export const NEEDS_INFO_PROTECTED_LABELS = Object.freeze(new Set([
  'p0',
  'release-blocker',
  'maintainer',
  'needs-decision',
  'upstream',
  'do-not-close',
  'pinned',
]))
export const DUPLICATE_PROTECTED_LABELS = Object.freeze(new Set([
  'maintainer',
  'do-not-close',
  'pinned',
]))
export const TRUSTED_ASSOCIATIONS = Object.freeze(new Set([
  'OWNER',
  'MEMBER',
  'COLLABORATOR',
]))
export const TRUSTED_BOT_LOGINS = Object.freeze(new Set([
  'github-actions[bot]',
]))

const DUPLICATE_REF_RE = /(?:duplicate\s+of|duplicates?|dup\s+of|重复(?:单)?(?:[:：]\s*原单)?|原单(?:为|是)?)\s*(?:([A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+))?#(\d+)\b/giu
const DUPLICATE_NEG_RE = /(?:\b(?:not|nor|isn['’]t|aren['’]t|wasn['’]t|weren['’]t|no\s+longer|never|neither|no\s+(?:a\s+)?(?:duplicates?|dup)|different\s+(?:root\s+cause|issue|bug|problem))\b|不是|并非|非重复|不同根|根因不同|不同问题)/iu
const DUPLICATE_UNCERTAIN_RE = /(?:\b(?:whether|maybe|possibly|probably)\b|[?？])/iu
const DUPLICATE_TOPIC_RE = /(?:\b(?:duplicates?|dup|different\s+(?:root\s+cause|issue|bug|problem))\b|重复|原单|不同根|根因不同|不同问题)/iu
// After a negated duplicate clause, a clause opening with `or` / `nor` continues the negation
// (`Not a duplicate of #99, or of #100`), while an explicit correction marker starts a new firm
// assertion (`Not a duplicate of #99, actually duplicate of #100`).
const DUPLICATE_NEG_CONTINUATION_RE = /^(?:or|nor|neither|或|或者|也不|亦非)(?:\b|(?=\s|#|$))/iu
const DUPLICATE_CORRECTION_RE = /(?:\b(?:actually|rather|instead|in\s+fact|but|really|correction)\b|实际|其实|而是|应为|应该是|更正|改为)/iu
const ISSUE_REF_RE = /#(\d{1,6})\b/gu
// Issue reference inside a maintainer duplicate comment, keeping an explicit `owner/repo` prefix.
const CLAUSE_ISSUE_REF_RE = /(?:([A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+))?#(\d+)\b/gu
// Full cross-repository issue reference (`owner/repo#N`), extracted before clause splitting so
// dots inside repository names (e.g. `other/test.repo#789`) are never split mid-reference.
const CROSS_REPO_ISSUE_REF_RE = /[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+#\d+\b/gu
const CLAUSE_SPLIT_RE = /[.,;。，；]+/gu
// A clause right after a positive duplicate clause that only lists more targets
// (`Duplicate of #99, #100` / `…, and #100`) extends the same claim.
const DUPLICATE_TARGET_CONTINUATION_RE = /^(?:(?:and|or|plus|also|&|和|及|以及|或|或者|、)\s*)?(?:of\s+)?(?:[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+)?#\d/iu
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u
const BRANCH_ISSUE_RE = /^(?:fix|feat|feature|bug|bugfix|hotfix|docs|chore|refactor|perf|test|ci|issue|issues|wt|t3)\/(?:(?:hot|fix|feat|issue|gh|review|s\d+)[-_])?(\d{1,6})(?=[-_\/]|$)/iu
const DAY_MS = 24 * 60 * 60 * 1000

function lowerLabels(issue) {
  const labels = Array.isArray(issue?.labels) ? issue.labels : []
  return new Set(
    labels
      .map((l) => (typeof l === 'string' ? l : String(l?.name ?? '')).trim().toLowerCase())
      .filter(Boolean),
  )
}

function parseMs(iso) {
  const ms = Date.parse(String(iso ?? ''))
  return Number.isFinite(ms) ? ms : null
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function isTrustedWarningComment(comment) {
  if (!comment || typeof comment !== 'object') return false
  const body = String(comment.body || '')
  if (!body.trimStart().startsWith(STALE_MARKER)) return false
  const login = String(comment.user?.login || '').trim().toLowerCase()
  const assoc = String(comment.author_association || '').trim().toUpperCase()
  return TRUSTED_BOT_LOGINS.has(login) || TRUSTED_ASSOCIATIONS.has(assoc)
}

function isMaintainerComment(comment) {
  if (!comment || typeof comment !== 'object') return false
  const assoc = String(comment.author_association || '').trim().toUpperCase()
  return TRUSTED_ASSOCIATIONS.has(assoc)
}

function isBotLogin(login) {
  return String(login || '').trim().toLowerCase().endsWith('[bot]')
}

function assertSameOrigin(urlStr, allowedOrigin) {
  let parsed
  try {
    parsed = new URL(urlStr)
  } catch {
    throw new Error(`Invalid pagination URL: ${String(urlStr)}`)
  }
  if (parsed.origin !== allowedOrigin) {
    throw new Error(`Refusing cross-origin pagination URL (${parsed.origin} !== ${allowedOrigin})`)
  }
  return parsed.toString()
}

/**
 * Extract an issue number from documented branch-name conventions such as
 * `fix/123-timeout`, `feat/123-name`, `fix/s21-3965-name`, `fix/hot-123-name`,
 * or `chore/123-task` without matching semver (`hotfix/0.4.2-x`) or timestamps.
 */
export function extractIssueNumbersFromBranchName(branchRef) {
  const nums = new Set()
  if (typeof branchRef !== 'string' || !branchRef.trim()) return nums
  const match = BRANCH_ISSUE_RE.exec(branchRef.trim())
  if (match) {
    const n = Number(match[1])
    if (Number.isSafeInteger(n) && n > 0) nums.add(n)
  }
  return nums
}

/**
 * Determine whether an issue is currently pinned on GitHub based on its
 * `pinned` / `unpinned` timeline or issue events. Fails closed when a `pinned`
 * event has an unparseable timestamp and no subsequent valid unpin is proven.
 */
export function isIssuePinned(events = []) {
  let latestPinMs = null
  let latestUnpinMs = null
  let lastStateByOrder = false
  let sawPinEvent = false
  let hasUnparseableTimestamp = false
  for (const ev of events || []) {
    if (ev?.event !== 'pinned' && ev?.event !== 'unpinned') continue
    sawPinEvent = true
    const isPin = ev.event === 'pinned'
    lastStateByOrder = isPin
    const t = parseMs(ev?.created_at)
    if (t === null) {
      hasUnparseableTimestamp = true
      continue
    }
    if (isPin) {
      if (latestPinMs === null || t > latestPinMs) latestPinMs = t
    } else if (latestUnpinMs === null || t > latestUnpinMs) {
      latestUnpinMs = t
    }
  }
  if (!sawPinEvent) return false
  if (hasUnparseableTimestamp) {
    return lastStateByOrder || (latestPinMs !== null && (latestUnpinMs === null || latestPinMs >= latestUnpinMs))
  }
  if (latestPinMs === null) return false
  if (latestUnpinMs === null) return true
  if (latestPinMs === latestUnpinMs) return lastStateByOrder
  return latestPinMs > latestUnpinMs
}

/**
 * Collect every `#N`, same-repo issue URL, and documented branch-name issue number
 * referenced by open PRs so housekeeping never auto-closes an issue with active work in flight.
 */
export function collectOpenPrReferencedIssues(openPrs = [], repo = DEFAULT_REPO) {
  const referenced = new Set()
  const urlRe = new RegExp(`https?:\\/\\/github\\.com\\/${escapeRegExp(repo)}\\/issues\\/(\\d{1,6})\\b`, 'giu')
  for (const pr of openPrs) {
    if (!pr || typeof pr !== 'object') continue
    const branchRef = String(pr.head?.ref || '')
    for (const n of extractIssueNumbersFromBranchName(branchRef)) {
      if (n !== pr.number) referenced.add(n)
    }
    const text = `${pr.title || ''}\n${branchRef}\n${pr.body || ''}`
    for (const match of text.matchAll(ISSUE_REF_RE)) {
      const n = Number(match[1])
      if (Number.isSafeInteger(n) && n > 0 && n !== pr.number) referenced.add(n)
    }
    for (const match of text.matchAll(urlRe)) {
      const n = Number(match[1])
      if (Number.isSafeInteger(n) && n > 0 && n !== pr.number) referenced.add(n)
    }
  }
  return referenced
}

/**
 * Pure decision function for one `needs-info` open issue.
 * Returns `{ action: 'skip' | 'warn' | 'close', reason, ... }`.
 */
export function evaluateNeedsInfoIssue({
  issue,
  events = [],
  comments = [],
  openPrReferencedIssues = new Set(),
  nativeLinkedOpenPrCheck = null,
  isPinned = false,
  now = new Date(),
  warnAfterDays = 7,
  closeAfterWarnDays = 7,
} = {}) {
  if (!issue || issue.pull_request || issue.state !== 'open') {
    return { action: 'skip', reason: 'not-open-issue' }
  }
  const labels = lowerLabels(issue)
  if (!labels.has('needs-info')) {
    return { action: 'skip', reason: 'missing-needs-info-label' }
  }
  for (const protectedLabel of NEEDS_INFO_PROTECTED_LABELS) {
    if (labels.has(protectedLabel)) {
      return { action: 'skip', reason: `protected-label:${protectedLabel}` }
    }
  }
  if (isPinned || isIssuePinned(events)) {
    return { action: 'skip', reason: 'pinned-issue' }
  }
  if (openPrReferencedIssues.has(issue.number)) {
    return { action: 'skip', reason: 'has-open-pr' }
  }
  if (nativeLinkedOpenPrCheck) {
    if (nativeLinkedOpenPrCheck.hasOpenLinkedPr) {
      return { action: 'skip', reason: 'has-open-linked-pr' }
    }
    if (!nativeLinkedOpenPrCheck.complete) {
      return { action: 'skip', reason: nativeLinkedOpenPrCheck.reason || 'linked-pr-check-incomplete' }
    }
  }

  const nowMs = now instanceof Date ? now.getTime() : Number(now)

  let labeledAtMs = null
  let latestReopenedMs = null
  for (const ev of events || []) {
    const t = parseMs(ev?.created_at)
    if (ev?.event === 'labeled' && String(ev.label?.name || '').trim().toLowerCase() === 'needs-info') {
      if (t !== null && (labeledAtMs === null || t > labeledAtMs)) labeledAtMs = t
    } else if (ev?.event === 'reopened') {
      if (t === null) return { action: 'skip', reason: 'invalid-reopened-event' }
      if (latestReopenedMs === null || t > latestReopenedMs) latestReopenedMs = t
    }
  }
  // Fail closed when the `labeled(needs-info)` timestamp cannot be established.
  if (labeledAtMs === null) {
    return { action: 'skip', reason: 'missing-labeled-event' }
  }

  // Reopening an auto-closed issue resets the warning window so it gets a fresh 7d+7d cycle.
  const cycleStartMs = Math.max(labeledAtMs, latestReopenedMs ?? 0)
  const issueAuthor = String(issue.user?.login || '').trim().toLowerCase()
  let latestWarningMs = null
  let latestHumanCommentMs = null
  let authorRepliedAfterCycle = false

  for (const c of comments || []) {
    const t = parseMs(c?.created_at)
    if (t === null) continue
    if (isTrustedWarningComment(c)) {
      const afterReopen = latestReopenedMs === null || t > latestReopenedMs
      if (t >= labeledAtMs && afterReopen && (latestWarningMs === null || t > latestWarningMs)) {
        latestWarningMs = t
      }
      continue
    }
    const commenter = String(c?.user?.login || '').trim().toLowerCase()
    if (isBotLogin(commenter)) continue
    if (latestHumanCommentMs === null || t > latestHumanCommentMs) {
      latestHumanCommentMs = t
    }
    // GitHub timestamps have 1-second resolution: an author comment in the same second as the
    // label / reopen cannot be proven to precede it, so it conservatively counts as a reply.
    if (issueAuthor && commenter === issueAuthor && t >= cycleStartMs) {
      authorRepliedAfterCycle = true
    }
  }

  // Once the reporter has replied after `needs-info` (or reopen), hand back to maintainers
  // instead of warning or auto-closing while triage catches up.
  if (authorRepliedAfterCycle) {
    return { action: 'skip', reason: 'author-replied-awaiting-triage' }
  }

  // A human comment in the same second as the reminder cannot be proven to precede it, so it
  // counts as activity after the reminder (fail closed: never expire into a close).
  if (latestWarningMs !== null && (latestHumanCommentMs === null || latestHumanCommentMs < latestWarningMs)) {
    const daysSinceWarn = (nowMs - latestWarningMs) / DAY_MS
    if (daysSinceWarn >= closeAfterWarnDays) {
      return {
        action: 'close',
        reason: 'expired-after-warning',
        daysSinceWarn: Number(daysSinceWarn.toFixed(1)),
      }
    }
    return {
      action: 'skip',
      reason: 'awaiting-reply-after-warning',
      daysSinceWarn: Number(daysSinceWarn.toFixed(1)),
    }
  }

  const lastActivityMs = Math.max(cycleStartMs, latestHumanCommentMs ?? 0)
  const idleDays = (nowMs - lastActivityMs) / DAY_MS
  if (idleDays >= warnAfterDays) {
    return {
      action: 'warn',
      reason: 'inactive-needs-info',
      idleDays: Number(idleDays.toFixed(1)),
    }
  }
  return {
    action: 'skip',
    reason: 'recently-active',
    idleDays: Number(idleDays.toFixed(1)),
  }
}

// Lines that start a new Markdown block (list item, ATX heading, thematic break, setext underline)
// and therefore never continue the previous paragraph.
const MD_BLOCK_START_RE = /^ {0,3}(?:[-*+](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)|#{1,6}(?:[ \t]|$)|(?:[-*_][ \t]*){3,}$|=+[ \t]*$|-+[ \t]*$)/u
const MD_ATX_HEADING_RE = /^ {0,3}#{1,6}(?:[ \t]|$)/u
const SENTENCE_END_RE = /[.!?;。！？；][\s*_~)\]"'”’）】]*$/u

/**
 * Join soft line breaks inside each Markdown paragraph (as GitHub renders them, with a space)
 * so `This is not\na duplicate of #99` is parsed as one statement. Blank lines, stripped
 * code/quote lines (sentinel), headings, new list items, and a line ending a sentence stay hard
 * boundaries, so separate statements never share negation state.
 */
function joinMarkdownSoftBreaks(stripped, sentinel = '\x1f') {
  const logical = []
  let current = null
  let currentClosed = false
  for (const rawLine of stripped.split(/\r?\n/u)) {
    const line = rawLine.replace(/\r$/u, '')
    if (line.trim() === '' || line.trim() === sentinel) {
      if (current !== null) logical.push(current)
      current = null
      continue
    }
    if (current !== null && !currentClosed && !MD_BLOCK_START_RE.test(line)) {
      current = `${current} ${line.trim()}`
      currentClosed = SENTENCE_END_RE.test(line)
      continue
    }
    if (current !== null) logical.push(current)
    current = line
    currentClosed = MD_ATX_HEADING_RE.test(line) || SENTENCE_END_RE.test(line)
  }
  if (current !== null) logical.push(current)
  return logical
}

/**
 * Canonical issue key: a plain number for an issue in `repo`, `owner/repo#N` for another
 * repository, so a cross-repository canonical is never looked up as this repository's
 * same-numbered issue.
 */
function canonicalKey(refRepo, num, repo) {
  const normRepo = String(refRepo || '').trim().toLowerCase()
  if (!normRepo || normRepo === String(repo || '').trim().toLowerCase()) return num
  return `${normRepo}#${num}`
}

/** Split a canonical key back into `{ repo, number }` (`null` when malformed). */
export function parseCanonicalKey(key, repo = DEFAULT_REPO) {
  if (typeof key === 'number') return Number.isSafeInteger(key) && key > 0 ? { repo, number: key } : null
  const m = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/u.exec(String(key))
  return m ? { repo: m[1].toLowerCase(), number: Number(m[2]) } : null
}

function formatCanonicalRef(key) {
  return typeof key === 'number' ? `#${key}` : String(key)
}

/** Repository slug of an issue payload from a timeline event ('' when it does not say). */
function issueObjectRepo(obj) {
  if (!obj || typeof obj !== 'object') return ''
  const named = String(obj.repository?.full_name || obj.repository?.nameWithOwner || '').trim()
  if (REPO_SLUG_RE.test(named)) return named
  const api = /\/repos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)\/?$/u.exec(String(obj.repository_url || '').trim())
  if (api) return api[1]
  const html = /^https?:\/\/[^/]+\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(?:issues|pull)\/\d+/u.exec(String(obj.html_url || '').trim())
  return html ? html[1] : ''
}

function splitClausesPreservingRefs(line) {
  const protectedRanges = []
  for (const m of line.matchAll(CROSS_REPO_ISSUE_REF_RE)) {
    protectedRanges.push([m.index, m.index + m[0].length])
  }
  if (protectedRanges.length === 0) {
    return line.split(/[.,;。，；]+/u).map((c) => c.trim()).filter(Boolean)
  }
  const clauses = []
  let start = 0
  let rIdx = 0
  for (const m of line.matchAll(CLAUSE_SPLIT_RE)) {
    while (rIdx < protectedRanges.length && protectedRanges[rIdx][1] <= m.index) rIdx += 1
    if (rIdx < protectedRanges.length && m.index >= protectedRanges[rIdx][0] && m.index < protectedRanges[rIdx][1]) {
      continue
    }
    const part = line.slice(start, m.index).trim()
    if (part) clauses.push(part)
    start = m.index + m[0].length
  }
  const tail = line.slice(start).trim()
  if (tail) clauses.push(tail)
  return clauses
}

function analyzeMaintainerDuplicateComment(text, selfNum = 0, repo = DEFAULT_REPO) {
  const claims = new Set()
  const retracts = new Set()
  let retractAll = false
  if (typeof text !== 'string' || text === '') return { claims, retracts, retractAll }

  const stripped = stripMarkdownCode(text, { stripBlockquotes: true, sentinel: '\x1f' })
  for (const rawLine of joinMarkdownSoftBreaks(stripped, '\x1f')) {
    const line = rawLine.trim()
    if (!line) continue
    // Questions / speculative comments never authorize closing or count as firm assertions.
    if (DUPLICATE_UNCERTAIN_RE.test(line)) continue

    let prevClauseNegatedDup = false
    let prevClausePositiveDup = false
    const clauses = splitClausesPreservingRefs(line)
    for (const clause of clauses) {
      const refsInClause = []
      for (const m of clause.matchAll(CLAUSE_ISSUE_REF_RE)) {
        const n = Number(m[2])
        const key = canonicalKey(m[1], n, repo)
        if (Number.isSafeInteger(n) && n > 0 && key !== selfNum) refsInClause.push(key)
      }

      const hasNeg = (prevClauseNegatedDup && DUPLICATE_NEG_CONTINUATION_RE.test(clause)) || DUPLICATE_NEG_RE.test(clause)
      const hasTopic = DUPLICATE_TOPIC_RE.test(clause)
      if (hasNeg && hasTopic) {
        prevClauseNegatedDup = true
        prevClausePositiveDup = false
        if (refsInClause.length > 0) {
          for (const n of refsInClause) retracts.add(n)
        } else {
          retractAll = true
        }
        continue
      }

      // Negation referencing specific issue(s) after a duplicate context (e.g. `Duplicate of #99, not #100`
      // or continuation `Not a duplicate of #99, #100`).
      if (hasNeg && refsInClause.length > 0) {
        prevClauseNegatedDup = true
        prevClausePositiveDup = false
        for (const n of refsInClause) retracts.add(n)
        continue
      }

      const positiveMatches = []
      for (const m of clause.matchAll(DUPLICATE_REF_RE)) {
        const n = Number(m[2])
        const key = canonicalKey(m[1], n, repo)
        if (Number.isSafeInteger(n) && n > 0 && key !== selfNum) positiveMatches.push(key)
      }
      if (positiveMatches.length > 0) {
        // A positive phrase directly after a negated duplicate clause is only a firm new
        // assertion with an explicit correction marker; otherwise its scope is ambiguous
        // (`Not a duplicate of #99, a duplicate of #100`) and it is conservatively skipped.
        if (prevClauseNegatedDup && !DUPLICATE_CORRECTION_RE.test(clause)) continue
        prevClauseNegatedDup = false
        prevClausePositiveDup = true
        // Any other issue named in the same clause (`Duplicate of #99 and #100`) leaves the target
        // unclear: claim them all so the conflicting set fails closed instead of taking the first.
        for (const n of positiveMatches) claims.add(n)
        for (const n of refsInClause) claims.add(n)
        continue
      }

      if (prevClauseNegatedDup && refsInClause.length > 0) {
        for (const n of refsInClause) retracts.add(n)
        continue
      }
      if (prevClausePositiveDup && refsInClause.length > 0 && DUPLICATE_TARGET_CONTINUATION_RE.test(clause)) {
        for (const n of refsInClause) claims.add(n)
        continue
      }
      prevClauseNegatedDup = false
      prevClausePositiveDup = false
    }
  }

  // If the same comment both claims and retracts the same target, fail closed (retraction wins).
  for (const n of retracts) claims.delete(n)
  if (retractAll) claims.clear()

  return { claims, retracts, retractAll }
}

/**
 * Extract an unambiguous canonical issue number from:
 *   1. GitHub timeline `marked_as_duplicate` / `unmarked_as_duplicate` events.
 *   2. Maintainer-authored (`OWNER` / `MEMBER` / `COLLABORATOR`) comments after stripping
 *      Markdown code blocks, HTML comments, blockquotes, and questions.
 * Replays timeline events and maintainer comments chronologically so subsequent maintainer
 * retractions (`Not a duplicate of #99`, `不是重复单`) invalidate earlier marks/comments,
 * and conflicting targets fail closed (return `[]`) instead of auto-closing on ambiguity.
 * External comments and untrusted bodies are never trusted to close issues.
 */
function extractDuplicateEventTarget(ev, selfNum, repo) {
  const inRepo = (slug) => !slug || slug.toLowerCase() === String(repo || '').toLowerCase()
  const canonicalNum = Number(ev?.canonical?.number || 0)
  if (Number.isSafeInteger(canonicalNum) && canonicalNum > 0) {
    const canonicalRepo = issueObjectRepo(ev.canonical)
    // If `ev.canonical` is this very issue, this issue is the canonical target, not the
    // duplicate — never reverse the relationship onto `ev.duplicate`.
    if (inRepo(canonicalRepo) && canonicalNum === selfNum) return { target: 0, selfCanonical: true }
    // When the event names its duplicate side, it must be this issue (same number and repo).
    if (ev?.duplicate && (Number(ev.duplicate.number || 0) !== selfNum || !inRepo(issueObjectRepo(ev.duplicate)))) {
      return { target: 0, selfCanonical: false }
    }
    return { target: canonicalKey(canonicalRepo, canonicalNum, repo), selfCanonical: false }
  }
  const fallbackObj = ev?.duplicate?.number ? ev.duplicate : ev?.source?.issue
  const fallback = Number(fallbackObj?.number || 0)
  if (!Number.isSafeInteger(fallback) || fallback <= 0) return { target: 0, selfCanonical: false }
  const fallbackRepo = issueObjectRepo(fallbackObj)
  if (inRepo(fallbackRepo) && fallback === selfNum) return { target: 0, selfCanonical: false }
  return { target: canonicalKey(fallbackRepo, fallback, repo), selfCanonical: false }
}

export function extractCanonicalIssueNumbers({ issue, timelineEvents = [], comments = [], repo = DEFAULT_REPO } = {}) {
  const selfNum = Number(issue?.number || 0)
  let latestReopenedMs = null
  const stream = []
  let seq = 0

  for (const ev of timelineEvents || []) {
    const evMs = parseMs(ev?.created_at)
    if (ev?.event === 'reopened') {
      if (evMs === null) return []
      latestReopenedMs = Math.max(latestReopenedMs ?? 0, evMs)
    } else if (ev?.event === 'marked_as_duplicate') {
      const { target } = extractDuplicateEventTarget(ev, selfNum, repo)
      if (target) {
        stream.push({ kind: 'mark', target, ms: evMs, tiePriority: 0, seq: seq++ })
      }
    } else if (ev?.event === 'unmarked_as_duplicate') {
      const { target, selfCanonical } = extractDuplicateEventTarget(ev, selfNum, repo)
      if (target) {
        stream.push({ kind: 'unmark', target, ms: evMs, tiePriority: 2, seq: seq++ })
      } else if (!selfCanonical) {
        stream.push({ kind: 'unmark_all', ms: evMs, tiePriority: 2, seq: seq++ })
      }
    }
  }

  for (const comment of comments || []) {
    if (!isMaintainerComment(comment)) continue
    const commentMs = parseMs(comment.created_at)
    const parsed = analyzeMaintainerDuplicateComment(String(comment.body || ''), selfNum, repo)
    // Split each comment into independent claim and retraction operations so that, at an exact
    // same-second tie, every retraction (from any comment) runs after every claim and wins.
    if (parsed.claims.size > 0) {
      stream.push({ kind: 'claim', targets: parsed.claims, ms: commentMs, tiePriority: 1, seq: seq++ })
    }
    if (parsed.retractAll) {
      stream.push({ kind: 'unmark_all', ms: commentMs, tiePriority: 2, seq: seq++ })
    } else if (parsed.retracts.size > 0) {
      stream.push({ kind: 'retract', targets: parsed.retracts, ms: commentMs, tiePriority: 2, seq: seq++ })
    }
  }

  // Reopening an auto-closed duplicate invalidates all prior marks/comments (and any
  // dateless entries) so it can never enter an infinite re-close loop.
  const postReopen = stream.filter((item) => {
    if (latestReopenedMs === null) return true
    return item.ms !== null && item.ms > latestReopenedMs
  })
  if (postReopen.length === 0) return []

  // When both dated and dateless items exist, place dateless retractions/unmarks at the end
  // (fail-closed so an undated retraction always invalidates) and dateless claims at the start.
  const hasDated = postReopen.some((item) => item.ms !== null)
  const effectiveMs = (item) => {
    if (item.ms !== null) return item.ms
    if (!hasDated) return 0
    const isNegative = item.kind === 'unmark' || item.kind === 'unmark_all' || item.kind === 'retract'
    return isNegative ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY
  }

  postReopen.sort((a, b) => {
    const ma = effectiveMs(a)
    const mb = effectiveMs(b)
    if (ma !== mb) return ma - mb
    if (a.tiePriority !== b.tiePriority) return a.tiePriority - b.tiePriority
    return a.seq - b.seq
  })

  // Every claimed target stays active until it is explicitly retracted/unmarked (targeted) or
  // a targetless retraction clears them all. Conflicting claims are never collapsed into a
  // resettable flag: an unrelated targeted retraction (e.g. `Not a duplicate of #999`) can only
  // remove #999, so a real #99 vs #100 conflict keeps the active set ambiguous (size > 1).
  const activeTargets = new Set()

  for (const item of postReopen) {
    if (item.kind === 'unmark_all') {
      activeTargets.clear()
      continue
    }
    if (item.kind === 'unmark') {
      activeTargets.delete(item.target)
      continue
    }
    if (item.kind === 'mark') {
      activeTargets.add(item.target)
      continue
    }
    if (item.kind === 'retract') {
      for (const n of item.targets) activeTargets.delete(n)
      continue
    }
    if (item.kind === 'claim') {
      for (const n of item.targets) activeTargets.add(n)
    }
  }

  if (activeTargets.size !== 1) return []
  return [...activeTargets]
}

/**
 * Pure decision function for one `duplicate`-labeled open issue.
 * Only closes if every identified canonical issue is `closed` with `state_reason === 'completed'`.
 */
export function evaluateDuplicateIssue({
  issue,
  canonicalNumbers = [],
  canonicalIssuesByNum = new Map(),
  openPrReferencedIssues = new Set(),
  nativeLinkedOpenPrCheck = null,
  timelineEvents = [],
  isPinned = false,
} = {}) {
  if (!issue || issue.pull_request || issue.state !== 'open') {
    return { action: 'skip', reason: 'not-open-issue' }
  }
  const labels = lowerLabels(issue)
  if (!labels.has('duplicate')) {
    return { action: 'skip', reason: 'missing-duplicate-label' }
  }
  for (const protectedLabel of DUPLICATE_PROTECTED_LABELS) {
    if (labels.has(protectedLabel)) {
      return { action: 'skip', reason: `protected-label:${protectedLabel}` }
    }
  }
  if (isPinned || isIssuePinned(timelineEvents)) {
    return { action: 'skip', reason: 'pinned-issue' }
  }
  if (openPrReferencedIssues.has(issue.number)) {
    return { action: 'skip', reason: 'has-open-pr' }
  }
  if (nativeLinkedOpenPrCheck) {
    if (nativeLinkedOpenPrCheck.hasOpenLinkedPr) {
      return { action: 'skip', reason: 'has-open-linked-pr' }
    }
    if (!nativeLinkedOpenPrCheck.complete) {
      return { action: 'skip', reason: nativeLinkedOpenPrCheck.reason || 'linked-pr-check-incomplete' }
    }
  }
  if (!Array.isArray(canonicalNumbers) || canonicalNumbers.length === 0) {
    return { action: 'skip', reason: 'no-canonical-ref' }
  }

  const verifiedCompleted = []
  for (const num of canonicalNumbers) {
    const target = canonicalIssuesByNum.get(num)
    if (!target || target.pull_request) {
      return { action: 'skip', reason: `canonical-unresolved:${formatCanonicalRef(num)}` }
    }
    if (target.state !== 'closed' || target.state_reason !== 'completed') {
      return { action: 'skip', reason: `canonical-not-completed:${formatCanonicalRef(num)}(${target.state}/${target.state_reason || 'none'})` }
    }
    verifiedCompleted.push(num)
  }

  return {
    action: 'close',
    reason: 'canonical-completed',
    canonicalNumbers: verifiedCompleted,
  }
}

export function buildNeedsInfoWarnComment(closeAfterWarnDays = 7, warnAfterDays = 7) {
  return [
    STALE_MARKER,
    `本 Issue 当前标记为 \`needs-info\` 且已超过 ${warnAfterDays} 天未收到新回复。请补充复现步骤、DS Bot / DSH 版本号或诊断日志；如未来 **${closeAfterWarnDays} 天**内仍无更新，将自动关闭（后续随时可补充信息重新打开）。`,
    '',
    `This issue is labeled \`needs-info\` and has had no new activity for ${warnAfterDays}+ days. Please share reproduction steps, DS Bot / DSH versions, or diagnostic logs. It will be automatically closed after **${closeAfterWarnDays} more days** without a reply (and can be reopened anytime).`,
  ].join('\n')
}

export function buildNeedsInfoCloseComment() {
  return [
    '由于 `needs-info` 提醒后仍超期未收到补充信息，现自动关闭本 Issue。如在最新版本仍复现，欢迎附版本与诊断日志随时重新打开。',
    '',
    'Closing automatically after no follow-up to the `needs-info` reminder. Feel free to reopen with version details and logs if this still reproduces on the latest release.',
  ].join('\n')
}

export function buildDuplicateCloseComment(canonicalNumbers = []) {
  const refs = canonicalNumbers.map(formatCanonicalRef).join(' / ')
  return [
    `重复单：对应原单 ${refs} 已修复并关闭，现自动同步关闭本单。如在最新版本仍复现欢迎补充信息重新打开。`,
    '',
    `Closing automatically as a duplicate of ${refs}, which has been completed and closed. Please reopen with updated details if this still reproduces on the latest release.`,
  ].join('\n')
}

async function githubJson(url, {
  token = '',
  method = 'GET',
  body = null,
  accept = 'application/vnd.github+json',
  allowedOrigin = '',
  idempotent = method === 'GET',
  fetchImpl = fetch,
} = {}) {
  const safeUrl = allowedOrigin ? assertSameOrigin(url, allowedOrigin) : url
  const headers = {
    Accept: accept,
    'User-Agent': 'ds-bot-issue-housekeeping',
    'X-GitHub-Api-Version': '2022-11-28',
  }
  if (token) headers.Authorization = `Bearer ${token}`
  if (body !== null) headers['Content-Type'] = 'application/json'

  // Only retry read-only requests (GET / read-only GraphQL) on transient network resets or 5xx.
  // Writes are never retried: a POST comment could duplicate, and a retried close PATCH would
  // land after the final revalidation (a P0 label or a retraction added meanwhile would be missed).
  const maxAttempts = idempotent ? 2 : 1
  let lastErr = null
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const res = await fetchImpl(safeUrl, {
        method,
        headers,
        ...(body !== null ? { body: JSON.stringify(body) } : {}),
      })
      if (res.status >= 500 && attempt + 1 < maxAttempts) {
        lastErr = new Error(`GitHub API ${res.status} (${safeUrl})`)
        lastErr.status = res.status
        continue
      }
      const text = await res.text()
      let data = null
      if (text) {
        try {
          data = JSON.parse(text)
        } catch (err) {
          if (res.ok) {
            const parseErr = new Error(`Invalid JSON from GitHub API (${safeUrl})`, { cause: err })
            parseErr.status = res.status
            throw parseErr
          }
          data = null
        }
      }
      if (!res.ok) {
        const err = new Error(`GitHub API ${res.status} (${safeUrl}): ${data?.message || text.slice(0, 200) || `HTTP ${res.status}`}`)
        err.status = res.status
        throw err
      }
      return { data, link: res.headers?.get?.('link') || '' }
    } catch (err) {
      lastErr = err
      if (attempt + 1 < maxAttempts && (!err.status || err.status >= 500)) continue
      throw err
    }
  }
  throw lastErr
}

export async function paginate(url, opts = {}) {
  const allowedOrigin = opts.allowedOrigin || new URL(url).origin
  const items = []
  let nextUrl = assertSameOrigin(url, allowedOrigin)
  let pages = 0
  while (nextUrl) {
    if (pages >= MAX_PAGINATION_PAGES) {
      throw new Error(`Pagination limit (${MAX_PAGINATION_PAGES}) exceeded for ${url}`)
    }
    pages += 1
    const { data, link } = await githubJson(nextUrl, { ...opts, allowedOrigin })
    if (!Array.isArray(data)) {
      throw new Error(`Expected array from GitHub API (${nextUrl}), got ${data === null ? 'null' : typeof data}`)
    }
    items.push(...data)
    const m = /<([^>]+)>;\s*rel="next"/u.exec(link)
    nextUrl = m ? assertSameOrigin(m[1], allowedOrigin) : ''
  }
  return items
}

async function githubGraphql(apiBase, { query, variables = {}, token = '', allowedOrigin = '', fetchImpl = fetch } = {}) {
  const base = apiBase.replace(/\/+$/u, '')
  const { data } = await githubJson(`${base}/graphql`, {
    token,
    method: 'POST',
    body: { query, variables },
    allowedOrigin,
    idempotent: true,
    fetchImpl,
  })
  if (!data || typeof data !== 'object') {
    throw new Error(`Invalid GraphQL response from GitHub API (${base}/graphql)`)
  }
  return data
}

/**
 * Paginate GitHub GraphQL for native Development-sidebar PR links (`closedByPullRequestsReferences`
 * and `CONNECTED_EVENT` / `DISCONNECTED_EVENT` timeline items) on `issueNumber`.
 * Fails closed (`complete: false`) whenever the query errors, returns redacted/null nodes,
 * lacks cursors, or hits the pagination cap before exhausting pages.
 */
export async function fetchIssueNativeLinkedOpenPrs({
  apiBase = DEFAULT_API_BASE,
  repo = DEFAULT_REPO,
  issueNumber,
  token = '',
  allowedOrigin = '',
  maxPages = MAX_PAGINATION_PAGES,
  fetchImpl = fetch,
} = {}) {
  const repoParts = String(repo || '').split('/')
  if (repoParts.length !== 2 || !repoParts[0] || !repoParts[1]) {
    return { hasOpenLinkedPr: false, complete: false, reason: 'linked-pr-check-incomplete', openPrNumbers: [] }
  }
  const [owner, name] = repoParts
  const origin = allowedOrigin || new URL(apiBase).origin

  const initialQuery = `
    query($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) {
        issue(number: $number) {
          closedByPullRequestsReferences(first: 100, includeClosedPrs: false) {
            pageInfo { hasNextPage endCursor }
            nodes {
              number
              state
              repository { nameWithOwner }
            }
          }
          timelineItems(first: 100, itemTypes: [CONNECTED_EVENT, DISCONNECTED_EVENT]) {
            pageInfo { hasNextPage endCursor }
            nodes {
              __typename
              ... on ConnectedEvent {
                createdAt
                subject {
                  __typename
                  ... on PullRequest {
                    number
                    state
                    repository { nameWithOwner }
                  }
                }
              }
              ... on DisconnectedEvent {
                createdAt
                subject {
                  __typename
                  ... on PullRequest {
                    number
                    state
                    repository { nameWithOwner }
                  }
                }
              }
            }
          }
        }
      }
    }
  `

  const refsPageQuery = `
    query($owner: String!, $name: String!, $number: Int!, $after: String!) {
      repository(owner: $owner, name: $name) {
        issue(number: $number) {
          closedByPullRequestsReferences(first: 100, after: $after, includeClosedPrs: false) {
            pageInfo { hasNextPage endCursor }
            nodes {
              number
              state
              repository { nameWithOwner }
            }
          }
        }
      }
    }
  `

  const timelinePageQuery = `
    query($owner: String!, $name: String!, $number: Int!, $after: String!) {
      repository(owner: $owner, name: $name) {
        issue(number: $number) {
          timelineItems(first: 100, after: $after, itemTypes: [CONNECTED_EVENT, DISCONNECTED_EVENT]) {
            pageInfo { hasNextPage endCursor }
            nodes {
              __typename
              ... on ConnectedEvent {
                createdAt
                subject {
                  __typename
                  ... on PullRequest {
                    number
                    state
                    repository { nameWithOwner }
                  }
                }
              }
              ... on DisconnectedEvent {
                createdAt
                subject {
                  __typename
                  ... on PullRequest {
                    number
                    state
                    repository { nameWithOwner }
                  }
                }
              }
            }
          }
        }
      }
    }
  `

  try {
    const resp = await githubGraphql(apiBase, {
      query: initialQuery,
      variables: { owner, name, number: Number(issueNumber) },
      token,
      allowedOrigin: origin,
      fetchImpl,
    })
    if (Array.isArray(resp.errors) && resp.errors.length > 0) {
      return { hasOpenLinkedPr: false, complete: false, reason: 'linked-pr-check-incomplete', openPrNumbers: [] }
    }
    const issueData = resp.data?.repository?.issue
    const refsConn = issueData?.closedByPullRequestsReferences
    const tlConn = issueData?.timelineItems
    if (!refsConn || !Array.isArray(refsConn.nodes) || !tlConn || !Array.isArray(tlConn.nodes)) {
      return { hasOpenLinkedPr: false, complete: false, reason: 'linked-pr-check-incomplete', openPrNumbers: [] }
    }

    const openPrSet = new Set()
    const inspectRefNodes = (nodes) => {
      for (const node of nodes) {
        if (!node || typeof node !== 'object') return { ok: false }
        if (typeof node.state !== 'string' || !node.state) return { ok: false }
        if (node.state.toUpperCase() === 'OPEN') {
          const n = Number(node.number)
          if (Number.isSafeInteger(n) && n > 0) openPrSet.add(n)
          else return { ok: false }
        }
      }
      return { ok: true }
    }

    // 1. Inspect and paginate `closedByPullRequestsReferences`
    let refInspect = inspectRefNodes(refsConn.nodes)
    if (!refInspect.ok) {
      return { hasOpenLinkedPr: false, complete: false, reason: 'linked-pr-check-incomplete', openPrNumbers: [] }
    }
    if (openPrSet.size > 0) {
      return { hasOpenLinkedPr: true, complete: true, reason: 'has-open-linked-pr', openPrNumbers: [...openPrSet].sort((a, b) => a - b) }
    }
    let refHasNext = Boolean(refsConn.pageInfo?.hasNextPage)
    let refAfter = refsConn.pageInfo?.endCursor || null
    for (let page = 1; refHasNext; page += 1) {
      if (page >= maxPages || !refAfter) {
        return { hasOpenLinkedPr: false, complete: false, reason: 'linked-pr-check-incomplete', openPrNumbers: [] }
      }
      const nextResp = await githubGraphql(apiBase, {
        query: refsPageQuery,
        variables: { owner, name, number: Number(issueNumber), after: refAfter },
        token,
        allowedOrigin: origin,
        fetchImpl,
      })
      if (Array.isArray(nextResp.errors) && nextResp.errors.length > 0) {
        return { hasOpenLinkedPr: false, complete: false, reason: 'linked-pr-check-incomplete', openPrNumbers: [] }
      }
      const nextConn = nextResp.data?.repository?.issue?.closedByPullRequestsReferences
      if (!nextConn || !Array.isArray(nextConn.nodes)) {
        return { hasOpenLinkedPr: false, complete: false, reason: 'linked-pr-check-incomplete', openPrNumbers: [] }
      }
      refInspect = inspectRefNodes(nextConn.nodes)
      if (!refInspect.ok) {
        return { hasOpenLinkedPr: false, complete: false, reason: 'linked-pr-check-incomplete', openPrNumbers: [] }
      }
      if (openPrSet.size > 0) {
        return { hasOpenLinkedPr: true, complete: true, reason: 'has-open-linked-pr', openPrNumbers: [...openPrSet].sort((a, b) => a - b) }
      }
      refHasNext = Boolean(nextConn.pageInfo?.hasNextPage)
      refAfter = nextConn.pageInfo?.endCursor || null
    }

    // 2. Inspect and paginate `CONNECTED_EVENT` / `DISCONNECTED_EVENT` timeline items
    const connectedPrs = new Map()
    const applyTimelineNodes = (nodes) => {
      for (const node of nodes) {
        if (!node || typeof node !== 'object') return { ok: false }
        const type = node.__typename
        if (type === 'ConnectedEvent') {
          const subj = node.subject
          if (!subj || typeof subj !== 'object') return { ok: false }
          const isPr = subj.__typename === 'PullRequest' || (subj.__typename === undefined && 'state' in subj)
          if (!isPr) continue
          const num = Number(subj.number)
          if (!Number.isSafeInteger(num) || num <= 0 || typeof subj.state !== 'string' || !subj.state) {
            return { ok: false }
          }
          const key = `${String(subj.repository?.nameWithOwner || repo).toLowerCase()}#${num}`
          connectedPrs.set(key, { number: num, state: subj.state.toUpperCase() })
        } else if (type === 'DisconnectedEvent') {
          const subj = node.subject
          if (!subj || typeof subj !== 'object') continue
          const isPr = subj.__typename === 'PullRequest' || (subj.__typename === undefined && 'state' in subj)
          if (!isPr) continue
          const num = Number(subj.number)
          if (Number.isSafeInteger(num) && num > 0) {
            const key = `${String(subj.repository?.nameWithOwner || repo).toLowerCase()}#${num}`
            connectedPrs.delete(key)
          }
        }
      }
      return { ok: true }
    }

    let tlApply = applyTimelineNodes(tlConn.nodes)
    if (!tlApply.ok) {
      return { hasOpenLinkedPr: false, complete: false, reason: 'linked-pr-check-incomplete', openPrNumbers: [] }
    }
    let tlHasNext = Boolean(tlConn.pageInfo?.hasNextPage)
    let tlAfter = tlConn.pageInfo?.endCursor || null
    for (let page = 1; tlHasNext; page += 1) {
      if (page >= maxPages || !tlAfter) {
        return { hasOpenLinkedPr: false, complete: false, reason: 'linked-pr-check-incomplete', openPrNumbers: [] }
      }
      const nextResp = await githubGraphql(apiBase, {
        query: timelinePageQuery,
        variables: { owner, name, number: Number(issueNumber), after: tlAfter },
        token,
        allowedOrigin: origin,
        fetchImpl,
      })
      if (Array.isArray(nextResp.errors) && nextResp.errors.length > 0) {
        return { hasOpenLinkedPr: false, complete: false, reason: 'linked-pr-check-incomplete', openPrNumbers: [] }
      }
      const nextConn = nextResp.data?.repository?.issue?.timelineItems
      if (!nextConn || !Array.isArray(nextConn.nodes)) {
        return { hasOpenLinkedPr: false, complete: false, reason: 'linked-pr-check-incomplete', openPrNumbers: [] }
      }
      tlApply = applyTimelineNodes(nextConn.nodes)
      if (!tlApply.ok) {
        return { hasOpenLinkedPr: false, complete: false, reason: 'linked-pr-check-incomplete', openPrNumbers: [] }
      }
      tlHasNext = Boolean(nextConn.pageInfo?.hasNextPage)
      tlAfter = nextConn.pageInfo?.endCursor || null
    }

    for (const entry of connectedPrs.values()) {
      if (entry.state === 'OPEN') openPrSet.add(entry.number)
    }
    if (openPrSet.size > 0) {
      return { hasOpenLinkedPr: true, complete: true, reason: 'has-open-linked-pr', openPrNumbers: [...openPrSet].sort((a, b) => a - b) }
    }
    return { hasOpenLinkedPr: false, complete: true, reason: 'ok', openPrNumbers: [] }
  } catch {
    return { hasOpenLinkedPr: false, complete: false, reason: 'linked-pr-check-incomplete', openPrNumbers: [] }
  }
}

export async function runIssueHousekeeping({
  repo = DEFAULT_REPO,
  token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '',
  apiBase = DEFAULT_API_BASE,
  dryRun = true,
  warnAfterDays = 7,
  closeAfterWarnDays = 7,
  maxActions = 20,
  now = new Date(),
  fetchImpl = fetch,
} = {}) {
  const base = apiBase.replace(/\/+$/u, '')
  const allowedOrigin = new URL(base).origin
  const reqOpts = { token, allowedOrigin, fetchImpl }

  const openPrs = await paginate(`${base}/repos/${repo}/pulls?state=open&per_page=100`, reqOpts)
  const openPrReferencedIssues = collectOpenPrReferencedIssues(openPrs, repo)

  const duplicateIssues = await paginate(`${base}/repos/${repo}/issues?state=open&labels=duplicate&per_page=100`, reqOpts)
  const needsInfoIssues = await paginate(`${base}/repos/${repo}/issues?state=open&labels=needs-info&per_page=100`, reqOpts)

  const actions = []
  const skipped = []
  const errors = []
  const closedIssues = new Set()
  const linkedPrCache = new Map()
  let remainingBudget = Math.max(0, Number(maxActions) || 0)

  const getNativeLinkedOpenPrCheck = async (issueNumber) => {
    if (linkedPrCache.has(issueNumber)) return linkedPrCache.get(issueNumber)
    const check = await fetchIssueNativeLinkedOpenPrs({
      apiBase: base,
      repo,
      issueNumber,
      token,
      allowedOrigin,
      fetchImpl,
    })
    linkedPrCache.set(issueNumber, check)
    return check
  }

  const takeAction = async (entry, { revalidate, exec }) => {
    if (remainingBudget <= 0) {
      skipped.push({ issue: entry.issue, kind: entry.kind, reason: 'max-actions-reached' })
      return false
    }
    if (!dryRun) {
      // Earlier reads may be minutes old (GraphQL/pagination for every issue). Re-read the
      // latest issue state, labels, comments, events, and canonical issues immediately before
      // writing, and cancel the write whenever the fresh decision differs.
      let fresh
      try {
        fresh = await revalidate()
      } catch (err) {
        fresh = { action: 'skip', reason: `revalidate-failed:${err?.status || err?.message || 'error'}` }
      }
      if (fresh.action !== entry.action) {
        skipped.push({ issue: entry.issue, kind: entry.kind, reason: `revalidated:${fresh.reason}` })
        return false
      }
      let extra
      try {
        extra = await exec(fresh)
      } catch (err) {
        // A failed write is recorded and this issue skipped; it is never retried past the
        // revalidation above.
        const message = err?.message || String(err)
        process.stderr.write(`::error::Housekeeping ${entry.kind} ${entry.action} failed for #${entry.issue}: ${message}\n`)
        skipped.push({ issue: entry.issue, kind: entry.kind, reason: `write-failed:${err?.status || 'error'}` })
        errors.push({ issue: entry.issue, kind: entry.kind, action: entry.action, message })
        return false
      }
      remainingBudget -= 1
      actions.push({ ...entry, dryRun, ...(extra || {}) })
      return true
    }
    remainingBudget -= 1
    actions.push({ ...entry, dryRun })
    return true
  }

  // Close first; the explanatory comment only follows a successful close, so a failed close never
  // leaves a "closing" comment behind. A failed comment after the close is reported, not retried.
  const closeThenComment = async (issueNumber, commentBody) => {
    await githubJson(`${base}/repos/${repo}/issues/${String(issueNumber)}`, {
      ...reqOpts,
      method: 'PATCH',
      body: { state: 'closed', state_reason: 'not_planned' },
    })
    try {
      await githubJson(`${base}/repos/${repo}/issues/${String(issueNumber)}/comments`, {
        ...reqOpts,
        method: 'POST',
        body: { body: commentBody },
      })
      return null
    } catch (err) {
      const commentError = err?.message || String(err)
      process.stderr.write(`::warning::Closed #${issueNumber} but failed to post the explanation comment: ${commentError}\n`)
      return { commentError }
    }
  }

  const fetchIssueOrNull = async (num) => {
    try {
      const { data } = await githubJson(`${base}/repos/${repo}/issues/${String(num)}`, reqOpts)
      if (!data || typeof data !== 'object') {
        throw new Error(`Invalid issue response from GitHub API for #${num}`)
      }
      return data
    } catch (err) {
      if (err?.status === 404 || err?.status === 410) return null
      throw err
    }
  }

  // Canonical issues may live in another repository (`owner/repo#N`); read them from there and
  // fail closed unless the payload is unmistakably that issue.
  const fetchCanonicalIssueOrNull = async (key) => {
    const ref = parseCanonicalKey(key, repo)
    if (!ref) return null
    if (ref.repo.toLowerCase() === repo.toLowerCase()) return fetchIssueOrNull(ref.number)
    let data
    try {
      ({ data } = await githubJson(`${base}/repos/${ref.repo}/issues/${String(ref.number)}`, reqOpts))
    } catch (err) {
      if (err?.status === 404 || err?.status === 410) return null
      throw err
    }
    if (!data || typeof data !== 'object' || Number(data.number) !== ref.number) return null
    const reportedRepo = /\/repos\/([^/]+\/[^/]+?)\/?$/u.exec(String(data.repository_url || ''))?.[1]
    if (reportedRepo && reportedRepo.toLowerCase() !== ref.repo.toLowerCase()) return null
    return data
  }

  const fetchFreshIssue = async (num) => {
    const fresh = await fetchIssueOrNull(num)
    // Fail closed unless the fresh payload is unmistakably this issue.
    if (!fresh || Number(fresh.number) !== Number(num) || typeof fresh.state !== 'string') return null
    return fresh
  }

  // The startup open-PR snapshot may be minutes old: re-list open PRs right before each write and
  // recompute title/body/branch references (fail closed when the refresh fails).
  const fetchFreshOpenPrReferencedIssues = async () => {
    try {
      const freshOpenPrs = await paginate(`${base}/repos/${repo}/pulls?state=open&per_page=100`, reqOpts)
      return {
        ok: true,
        referenced: new Set([...openPrReferencedIssues, ...collectOpenPrReferencedIssues(freshOpenPrs, repo)]),
      }
    } catch (err) {
      return { ok: false, reason: `open-pr-refresh-failed:${err?.status || err?.message || 'error'}` }
    }
  }

  // Both revalidators run slow queries (GraphQL linked-PR pagination, open-PR list pagination,
  // and canonical issue lookups) first, then re-read the source issue's latest events/timeline,
  // comments, and labels/state LAST right before the write.
  const revalidateDuplicate = async (issueNumber, expectedCanonicals) => {
    const nativeLinkedOpenPrCheck = await fetchIssueNativeLinkedOpenPrs({
      apiBase: base,
      repo,
      issueNumber,
      token,
      allowedOrigin,
      fetchImpl,
    })
    const freshOpenPrRefs = await fetchFreshOpenPrReferencedIssues()
    if (!freshOpenPrRefs.ok) return { action: 'skip', reason: freshOpenPrRefs.reason }
    const freshCanonicals = new Map()
    for (const num of expectedCanonicals) freshCanonicals.set(num, await fetchCanonicalIssueOrNull(num))
    const [timelineEvents, comments] = await Promise.all([
      paginate(`${base}/repos/${repo}/issues/${String(issueNumber)}/timeline?per_page=100`, reqOpts),
      paginate(`${base}/repos/${repo}/issues/${String(issueNumber)}/comments?per_page=100`, reqOpts),
    ])
    const freshIssue = await fetchFreshIssue(issueNumber)
    if (!freshIssue) return { action: 'skip', reason: 'issue-unavailable' }
    const canonicalNumbers = extractCanonicalIssueNumbers({ issue: freshIssue, timelineEvents, comments, repo })
    if (canonicalNumbers.join(',') !== expectedCanonicals.join(',')) {
      return { action: 'skip', reason: 'canonical-changed' }
    }
    return evaluateDuplicateIssue({
      issue: freshIssue,
      canonicalNumbers,
      canonicalIssuesByNum: freshCanonicals,
      openPrReferencedIssues: freshOpenPrRefs.referenced,
      nativeLinkedOpenPrCheck,
      timelineEvents,
    })
  }

  const revalidateNeedsInfo = async (issueNumber) => {
    const nativeLinkedOpenPrCheck = await fetchIssueNativeLinkedOpenPrs({
      apiBase: base,
      repo,
      issueNumber,
      token,
      allowedOrigin,
      fetchImpl,
    })
    const freshOpenPrRefs = await fetchFreshOpenPrReferencedIssues()
    if (!freshOpenPrRefs.ok) return { action: 'skip', reason: freshOpenPrRefs.reason }
    const [events, comments] = await Promise.all([
      paginate(`${base}/repos/${repo}/issues/${String(issueNumber)}/events?per_page=100`, reqOpts),
      paginate(`${base}/repos/${repo}/issues/${String(issueNumber)}/comments?per_page=100`, reqOpts),
    ])
    const freshIssue = await fetchFreshIssue(issueNumber)
    if (!freshIssue) return { action: 'skip', reason: 'issue-unavailable' }
    return evaluateNeedsInfoIssue({
      issue: freshIssue,
      events,
      comments,
      openPrReferencedIssues: freshOpenPrRefs.referenced,
      nativeLinkedOpenPrCheck,
      now,
      warnAfterDays,
      closeAfterWarnDays,
    })
  }

  // 1. Run `duplicate` cleanup first so issues carrying both `duplicate` and `needs-info`
  //    are never double-acted upon in the same run.
  const canonicalCache = new Map()
  for (const issue of duplicateIssues) {
    if (issue.pull_request) continue
    const [timelineEvents, comments] = await Promise.all([
      paginate(`${base}/repos/${repo}/issues/${String(issue.number)}/timeline?per_page=100`, reqOpts),
      paginate(`${base}/repos/${repo}/issues/${String(issue.number)}/comments?per_page=100`, reqOpts),
    ])
    const canonicalNumbers = extractCanonicalIssueNumbers({ issue, timelineEvents, comments, repo })
    for (const num of canonicalNumbers) {
      if (canonicalCache.has(num)) continue
      canonicalCache.set(num, await fetchCanonicalIssueOrNull(num))
    }
    let verdict = evaluateDuplicateIssue({
      issue,
      canonicalNumbers,
      canonicalIssuesByNum: canonicalCache,
      openPrReferencedIssues,
      timelineEvents,
    })
    if (verdict.action === 'close') {
      const nativeLinkedOpenPrCheck = await getNativeLinkedOpenPrCheck(issue.number)
      verdict = evaluateDuplicateIssue({
        issue,
        canonicalNumbers,
        canonicalIssuesByNum: canonicalCache,
        openPrReferencedIssues,
        nativeLinkedOpenPrCheck,
        timelineEvents,
      })
    }
    if (verdict.action === 'close') {
      const expectedCanonicals = [...verdict.canonicalNumbers]
      const acted = await takeAction({ kind: 'duplicate', action: 'close', issue: issue.number, ...verdict }, {
        revalidate: () => revalidateDuplicate(issue.number, expectedCanonicals),
        exec: () => closeThenComment(issue.number, buildDuplicateCloseComment(expectedCanonicals)),
      })
      if (acted) closedIssues.add(issue.number)
    } else {
      skipped.push({ kind: 'duplicate', issue: issue.number, reason: verdict.reason })
    }
  }

  // 2. Run `needs-info` lifecycle checks, skipping any issue already closed above.
  for (const issue of needsInfoIssues) {
    if (issue.pull_request) continue
    if (closedIssues.has(issue.number)) {
      skipped.push({ kind: 'needs-info', issue: issue.number, reason: 'already-closed-as-duplicate' })
      continue
    }
    const [events, comments] = await Promise.all([
      paginate(`${base}/repos/${repo}/issues/${String(issue.number)}/events?per_page=100`, reqOpts),
      paginate(`${base}/repos/${repo}/issues/${String(issue.number)}/comments?per_page=100`, reqOpts),
    ])
    let verdict = evaluateNeedsInfoIssue({
      issue,
      events,
      comments,
      openPrReferencedIssues,
      now,
      warnAfterDays,
      closeAfterWarnDays,
    })
    if (verdict.action === 'warn' || verdict.action === 'close') {
      const nativeLinkedOpenPrCheck = await getNativeLinkedOpenPrCheck(issue.number)
      verdict = evaluateNeedsInfoIssue({
        issue,
        events,
        comments,
        openPrReferencedIssues,
        nativeLinkedOpenPrCheck,
        now,
        warnAfterDays,
        closeAfterWarnDays,
      })
    }
    if (verdict.action === 'warn') {
      await takeAction({ kind: 'needs-info', action: 'warn', issue: issue.number, ...verdict }, {
        revalidate: () => revalidateNeedsInfo(issue.number),
        exec: async () => {
          await githubJson(`${base}/repos/${repo}/issues/${String(issue.number)}/comments`, {
            ...reqOpts,
            method: 'POST',
            body: { body: buildNeedsInfoWarnComment(closeAfterWarnDays, warnAfterDays) },
          })
        },
      })
    } else if (verdict.action === 'close') {
      await takeAction({ kind: 'needs-info', action: 'close', issue: issue.number, ...verdict }, {
        revalidate: () => revalidateNeedsInfo(issue.number),
        exec: () => closeThenComment(issue.number, buildNeedsInfoCloseComment()),
      })
    } else {
      skipped.push({ kind: 'needs-info', issue: issue.number, reason: verdict.reason })
    }
  }

  return {
    dryRun,
    scanned: {
      needsInfo: needsInfoIssues.filter((i) => !i.pull_request).length,
      duplicates: duplicateIssues.filter((i) => !i.pull_request).length,
      openPrs: openPrs.length,
    },
    actions,
    skipped,
    errors,
  }
}

function parseCliArgs(argv) {
  const opts = {
    repo: DEFAULT_REPO,
    dryRun: false,
    warnAfterDays: 7,
    closeAfterWarnDays: 7,
    maxActions: 20,
    json: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`)
      i += 1
      return argv[i]
    }
    if (arg === '--repo') opts.repo = next()
    else if (arg === '--dry-run') opts.dryRun = true
    else if (arg === '--warn-days') {
      const v = Number(next())
      if (!Number.isFinite(v) || v <= 0) throw new Error('Invalid --warn-days: expected a positive number')
      opts.warnAfterDays = v
    } else if (arg === '--close-days') {
      const v = Number(next())
      if (!Number.isFinite(v) || v <= 0) throw new Error('Invalid --close-days: expected a positive number')
      opts.closeAfterWarnDays = v
    } else if (arg === '--max-actions') {
      const raw = next().trim()
      if (!/^\d+$/u.test(raw)) throw new Error('Invalid --max-actions: expected a non-negative integer')
      opts.maxActions = Number(raw)
    } else if (arg === '--json') opts.json = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return opts
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2))
  const result = await runIssueHousekeeping(opts)
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  } else {
    process.stdout.write(
      `dryRun=${result.dryRun} actions=${result.actions.length} skipped=${result.skipped.length} scanned(needs-info=${result.scanned.needsInfo},dup=${result.scanned.duplicates})\n`,
    )
  }
  // Failed writes were skipped so the remaining issues still got processed; surface them.
  if (result.errors.length > 0) process.exitCode = 1
}

function isExecutedAsCli(metaUrl) {
  if (!process.argv[1]) return false
  const entry = resolve(process.argv[1])
  const self = fileURLToPath(metaUrl)
  if (entry === self) return true
  try {
    return realpathSync(entry) === realpathSync(self)
  } catch {
    return false
  }
}

if (isExecutedAsCli(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`${err?.stack || err?.message || String(err)}\n`)
    process.exit(1)
  })
}
