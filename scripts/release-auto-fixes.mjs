#!/usr/bin/env node
// Collect every issue closed by commits and merged PR bodies in a release range (origin/main..HEAD),
// idempotently reconcile the <!-- auto-fixes --> block on release PRs to main, and provide a
// post-merge safety net on push to main for any missed closing keywords.
// Zero external dependencies (Node 24 ESM).
//
// Usage:
//   node scripts/release-auto-fixes.mjs --mode collect --base-ref origin/main --head-ref HEAD [--repo Fei-Craft/DS-Bot] [--extra-issues "1 2"] [--milestone-body-file pr.md] [--json]
//   node scripts/release-auto-fixes.mjs --mode reconcile-body --body-file in.md --out-file out.md --base-ref origin/main --head-ref HEAD [--repo ...] [--extra-issues "1 2"] [--issues "1 2"] [--milestone-issues "1 2"] [--milestone-baseline-file snapshot.md --collect-file collect.json] [--expected-head-sha <scanned> --current-head-sha <latest>] [--fail-on-abort] [--json]
//   node scripts/release-auto-fixes.mjs --mode apply-release-markers --body-file in.md --out-file out.md --release-mode daily|stable [--milestone-issues "1 2"]
//   node scripts/release-auto-fixes.mjs --mode close-on-main --base-ref <before-sha> --head-ref <after-sha> [--repo ...] [--tip-remote origin --tip-branch main] [--dry-run] [--json]

import { spawnSync } from 'node:child_process'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  collectCrossReferencedClosedPrs,
  DEFAULT_API_BASE,
  DEFAULT_REPO,
  extractEffectiveClosingIssueNumbers,
  markdownCodeLineMask,
  sanitizeClosingText,
  stripMarkdownCode,
} from './check-release-milestone.mjs'

export {
  extractEffectiveClosingIssueNumbers,
  sanitizeClosingText,
  stripMarkdownCode,
}

export const AUTO_FIXES_START = '<!-- auto-fixes -->'
export const AUTO_FIXES_END = '<!-- /auto-fixes -->'
export const MILESTONE_FIXES_START = '<!-- milestone-fixes -->'
export const MILESTONE_FIXES_END = '<!-- /milestone-fixes -->'

const AUTO_FIXES_START_LINE_RE = /^[ \t]*<!-- auto-fixes -->[ \t]*$/u
const AUTO_FIXES_END_LINE_RE = /^[ \t]*<!-- \/auto-fixes -->[ \t]*$/u
const MILESTONE_FIXES_START_LINE_RE = /^[ \t]*<!-- milestone-fixes -->[ \t]*$/u
const MILESTONE_FIXES_END_LINE_RE = /^[ \t]*<!-- \/milestone-fixes -->[ \t]*$/u
const GENERATED_FIXES_LINE_RE = /^[ \t]*Fixes[ \t]+#(\d+)[ \t]*$/u
const BLANK_LINE_RE = /^[ \t]*$/u
const MERGE_PR_SUBJECT_RE = /^Merge pull request #(\d+)\b/u
const SQUASH_PR_SUBJECT_RE = /\(#(\d+)\)\s*$/u
const PURE_REVERT_PREFIX_RE = /^Revert\s+"/u
const REVERT_OR_REAPPLY_PREFIX_RE = /^(?:Revert|Reapply)\s+"/u
const REVERT_COMMIT_LINE_RE = /^\s*(?:This\s+)?reverts?\s+commit\s+([0-9a-f]{7,40})\b/gimu
const REVERT_MERGE_PR_RE = /^Revert\s+"Merge pull request #(\d+)\b/u
const REVERT_PR_LINE_RE = /^\s*Reverts?\s+(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+))?#(\d+)\b/gimu
const SAFE_GIT_REF_RE = /^(?!-)[A-Za-z0-9._/~^@{}:\-]+$/u
const HEX_SHA_RE = /^[0-9a-f]{7,40}$/iu
const GRAPHQL_PR_BATCH_SIZE = 15
const MAX_HISTORY_PAGES = 10
const MAX_TIP_RECHECKS = 5

function parseMs(iso) {
  const ms = Date.parse(String(iso ?? ''))
  return Number.isFinite(ms) ? ms : null
}

/**
 * Remove machine-generated `<!-- auto-fixes -->` / `<!-- milestone-fixes -->` blocks from merged
 * PR bodies and commit messages before collecting closing evidence. These blocks only restate
 * evidence gathered elsewhere, so they must never authorize a closure on their own. Uses the same
 * block locator as the body writers: markers inside code / `<pre>` examples are ignored, a dangling
 * start marker owns only its generated `Fixes #N` lines, and an orphan end marker the generated
 * lines right above it. Each removed block leaves one blank line so paragraphs never merge.
 */
export function stripGeneratedFixesBlocks(text = '') {
  const body = String(text || '')
  const blocks = [...locateGeneratedBlocks(body, 'auto'), ...locateGeneratedBlocks(body, 'milestone')]
  if (blocks.length === 0) return body
  const lines = body.split('\n')
  const drop = new Array(lines.length).fill(false)
  for (const block of blocks) {
    for (let k = block.start; k <= block.end; k += 1) drop[k] = true
  }
  const out = []
  for (let i = 0; i < lines.length; i += 1) {
    if (!drop[i]) {
      out.push(lines[i])
      continue
    }
    let end = i
    while (end + 1 < lines.length && drop[end + 1]) end += 1
    const seamIsBlank = out.length === 0 || end + 1 >= lines.length
      || isBlankLine(out[out.length - 1]) || isBlankLine(lines[end + 1])
    if (!seamIsBlank) out.push('')
    i = end
  }
  return out.join('\n')
}

/**
 * Closing issues referenced by a merged PR, parsing the title and body as independent Markdown
 * documents (joining them would let the title paragraph swallow a leading body block such as an
 * ordered list item with indented code) and ignoring generated fixes blocks in the body.
 */
export function extractPrClosingIssueNumbers({ title = '', body = '' } = {}, repo = DEFAULT_REPO) {
  return new Set([
    ...extractEffectiveClosingIssueNumbers(String(title || ''), repo),
    ...extractEffectiveClosingIssueNumbers(stripGeneratedFixesBlocks(body), repo),
  ])
}

function isShaInSet(sha, shaSet) {
  if (!sha || !shaSet || shaSet.size === 0) return false
  const needle = String(sha).trim().toLowerCase()
  if (needle.length < 7) return false
  if (shaSet.has(needle)) return true
  for (const entry of shaSet) {
    if (entry.startsWith(needle) || needle.startsWith(entry)) return true
  }
  return false
}

function assertSafeGitRef(ref, label = 'ref') {
  const s = String(ref || '').trim()
  if (!s || !SAFE_GIT_REF_RE.test(s) || s.includes('..')) {
    throw new Error(`Invalid git ${label}: ${String(ref)}`)
  }
  return s
}

function isCommitAncestor(commitSha, targetRef, cwd = process.cwd()) {
  if (!commitSha || !targetRef) return false
  const left = String(commitSha).trim()
  const right = String(targetRef).trim()
  if (!SAFE_GIT_REF_RE.test(left) || !SAFE_GIT_REF_RE.test(right) || left.includes('..') || right.includes('..')) {
    return false
  }
  const exists = spawnSync('git', ['cat-file', '-e', `${left}^{commit}`], { cwd, encoding: 'utf8' })
  if (exists.status !== 0) return false
  const res = spawnSync('git', ['merge-base', '--is-ancestor', left, right], { cwd, encoding: 'utf8' })
  return res.status === 0
}

/**
 * Commits a merged PR brought in through its merge commit (`merge^1..merge`, without the merge
 * itself). Empty for squash/rebase merges and whenever the history is unavailable.
 */
function listPrIntroducedCommits(mergeSha, cwd = process.cwd()) {
  const sha = String(mergeSha || '').trim().toLowerCase()
  if (!HEX_SHA_RE.test(sha)) return []
  const res = spawnSync('git', ['rev-list', `${sha}^1..${sha}`, '--'], { cwd, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
  if (res.status !== 0 || !res.stdout) return []
  return res.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim().toLowerCase())
    .filter((s) => HEX_SHA_RE.test(s) && !s.startsWith(sha) && !sha.startsWith(s))
}

/**
 * Walk `baseRef..headRef` in topological order to compute:
 *   - `revertedShas`: commits effectively reverted later in the range (an effective-revert graph:
 *     a revert only counts while it is not itself effectively reverted, and a commit comes back
 *     only once every revert pointing at it is undone), recognizing both `This reverts commit <sha>`
 *     and `Reverts commit <sha>`, AND expanding every reverted merge commit `M`'s side-branch
 *     commits (`M^1..M`) so reverted PR commits cannot leak closing keywords.
 *   - `revertedPrNumbers`: PR numbers whose merge commit was reverted (including `Revert "Merge pull request #N"`).
 *   - `revokedMergeShas`: effective merge commits whose introduced commits were reverted from
 *     outside their own branch.
 *   - `commits`: parsed commit records in `baseRef..headRef`.
 */
export function analyzeGitReleaseRange({
  baseRef = 'origin/main',
  headRef = 'HEAD',
  repo = DEFAULT_REPO,
  cwd = process.cwd(),
} = {}) {
  const empty = { commits: [], revertedShas: new Set(), revertedPrNumbers: new Set(), revokedMergeShas: new Set() }
  if (!baseRef || !headRef) return empty
  const safeBase = assertSafeGitRef(baseRef, 'baseRef')
  const safeHead = assertSafeGitRef(headRef, 'headRef')
  const res = spawnSync(
    'git',
    ['log', '--reverse', '--topo-order', '--format=%H%x1f%P%x1f%s%x1f%B%x1e', `${safeBase}..${safeHead}`, '--'],
    { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  )
  if (res.status !== 0 || !res.stdout) return empty

  const commits = []
  const bySha = new Map()
  const byPrNumber = new Map()
  const externalReverts = new Map()
  const targetRepoLower = String(repo || '').toLowerCase()

  const findCommit = (refSha) => {
    const exact = bySha.get(refSha)
    if (exact) return exact
    let matched = null
    for (const c of commits) {
      if (c.sha.startsWith(refSha)) {
        if (matched !== null) return null
        matched = c
      }
    }
    return matched
  }

  const normalizeTargetSha = (refSha) => {
    const lower = String(refSha || '').trim().toLowerCase()
    if (!HEX_SHA_RE.test(lower)) return ''
    return findCommit(lower)?.sha || lower
  }

  for (const record of res.stdout.split('\x1e')) {
    if (!record) continue
    const parts = record.split('\x1f')
    if (parts.length < 4) continue
    const sha = parts[0].trim().toLowerCase()
    const parents = parts[1].trim() ? parts[1].trim().toLowerCase().split(/\s+/u) : []
    const subject = parts[2].trim()
    const body = parts.slice(3).join('\x1f')
    if (!HEX_SHA_RE.test(sha)) continue

    // For a 2-parent merge commit, record the side-branch commits already processed in this range:
    // they only stay effective while this merge does (reverting the merge undoes them, including
    // any revert commits on that side branch), and a merge repeating a side-branch revert trailer
    // is not counted as a second, independent revert of the same target.
    const sideRevertTargetSet = new Set()
    const sideCommits = []
    if (parents.length >= 2 && HEX_SHA_RE.test(parents[0])) {
      const side = spawnSync('git', ['rev-list', `${parents[0]}..${sha}`, '--'], {
        cwd,
        encoding: 'utf8',
        maxBuffer: 8 * 1024 * 1024,
      })
      if (side.status === 0 && side.stdout) {
        for (const line of side.stdout.split(/\r?\n/u)) {
          const s = line.trim().toLowerCase()
          if (s === sha) continue
          const sideCommit = bySha.get(s)
          if (!sideCommit) continue
          sideCommits.push(sideCommit)
          for (const t of sideCommit.revertedTargets) sideRevertTargetSet.add(t)
          for (const t of sideCommit.sideRevertTargets) sideRevertTargetSet.add(t)
        }
      }
    }

    const revertedTargetSet = new Set()
    const addTarget = (refSha) => {
      const norm = normalizeTargetSha(refSha)
      if (norm && norm !== sha && !sideRevertTargetSet.has(norm)) revertedTargetSet.add(norm)
    }

    const mergeMatch = MERGE_PR_SUBJECT_RE.exec(subject)
    const rawSquashMatch = !mergeMatch ? SQUASH_PR_SUBJECT_RE.exec(subject) : null
    const isRevertOrReapplySubject = REVERT_OR_REAPPLY_PREFIX_RE.test(subject)

    // Parse commit-level revert trailers on non-squash commits AND on Revert/Reapply squash PRs
    // (ordinary squash feature PRs skip body trailers so branch-internal WIP reverts are ignored).
    if (!rawSquashMatch || isRevertOrReapplySubject) {
      for (const m of body.matchAll(REVERT_COMMIT_LINE_RE)) {
        addTarget(m[1])
      }
      const revPrMatch = REVERT_MERGE_PR_RE.exec(subject)
      if (revPrMatch) {
        const targetCommit = byPrNumber.get(Number(revPrMatch[1]))
        if (targetCommit) addTarget(targetCommit.sha)
      }
      for (const m of body.matchAll(REVERT_PR_LINE_RE)) {
        const explicitRepo = m[1] ? m[1].toLowerCase() : ''
        if (explicitRepo && targetRepoLower && explicitRepo !== targetRepoLower) continue
        const targetCommit = byPrNumber.get(Number(m[2]))
        if (targetCommit) addTarget(targetCommit.sha)
      }
    }
    const revertedTargets = [...revertedTargetSet]
    const sideRevertTargets = [...sideRevertTargetSet]

    const bodyLines = body.split(/\r?\n/u).slice(1).map((l) => l.trim()).filter(Boolean)
    const isRevertCommit = PURE_REVERT_PREFIX_RE.test(subject)
      || (Boolean(mergeMatch) && bodyLines.length > 0 && PURE_REVERT_PREFIX_RE.test(bodyLines[0]))
      || (!mergeMatch && !rawSquashMatch && !isRevertOrReapplySubject && revertedTargets.length > 0)

    const mergePrNumber = mergeMatch ? Number(mergeMatch[1]) : null
    const prNumber = mergePrNumber || (rawSquashMatch ? Number(rawSquashMatch[1]) : null)

    const entry = {
      sha,
      parents,
      subject,
      body,
      revertedTargets,
      sideRevertTargets,
      isRevertCommit,
      mergePrNumber,
      prNumber,
      active: true,
      reverters: [],
      containers: [],
      sideCommits,
    }
    commits.push(entry)
    bySha.set(sha, entry)
    // Index all PR merge/squash commits (including merge revert PRs) so re-reverts by PR number resolve cleanly.
    if (prNumber) byPrNumber.set(prNumber, entry)

    for (const sideCommit of sideCommits) sideCommit.containers.push(entry)
    for (const targetSha of revertedTargets) {
      // Targets resolve only to commits processed earlier, so every revert edge points backwards.
      const target = bySha.get(targetSha)
      if (target) {
        target.reverters.push(entry)
      } else {
        if (!externalReverts.has(targetSha)) externalReverts.set(targetSha, [])
        externalReverts.get(targetSha).push(entry)
      }
    }
  }

  // Effective-revert graph instead of parity toggles: a commit is effective unless it is directly
  // reverted by an active revert OR introduced by a merge that is itself directly reverted. We check
  // `m.directlyReverted` (not `!m.active`) on containing merges so reverting an outer PR that
  // back-merged `dev` never falsely deactivates commits (or reverts) that were already on `dev`
  // before the outer PR (any commit genuinely introduced by the outer PR is directly in its own
  // `M^1..M` sideCommits, so the outer merge is already in `c.containers`).
  // Reverters and containing merges always come later in topological order, so one newest-to-oldest
  // pass settles every commit.
  for (let idx = commits.length - 1; idx >= 0; idx -= 1) {
    const c = commits[idx]
    c.directlyReverted = c.reverters.some((r) => r.active)
    c.active = !c.directlyReverted && !c.containers.some((m) => m.directlyReverted)
  }

  // Effective merges whose introduced commits were reverted from outside their own branch (a
  // revert on main or in another PR). The PR text no longer describes code in this range, so it
  // loses its closing authority; reverts made inside the PR branch itself are part of the PR.
  const revokedMergeShas = new Set()
  for (const c of commits) {
    if (!c.active || c.sideCommits.length === 0) continue
    const own = new Set(c.sideCommits.map((s) => s.sha))
    const revoked = c.sideCommits.some((s) => s.reverters.some((r) => r.active && r !== c && !own.has(r.sha)))
    if (revoked) revokedMergeShas.add(c.sha)
  }

  const revertedShas = new Set()
  const revertedPrNumbers = new Set()
  for (const c of commits) {
    if (!c.active) {
      revertedShas.add(c.sha)
      if (c.prNumber) revertedPrNumbers.add(c.prNumber)
      // When a merge commit is itself directly reverted, exclude all side-branch commits introduced
      // by it (do NOT expand nested back-merges that merely happened to sit inside a reverted outer
      // PR, as their `BM^1..BM` sideCommits contain unrelated commits already on `dev`).
      if (c.directlyReverted && c.parents.length >= 2 && HEX_SHA_RE.test(c.parents[0])) {
        const side = spawnSync('git', ['rev-list', `${c.parents[0]}..${c.sha}`, '--'], {
          cwd,
          encoding: 'utf8',
          maxBuffer: 8 * 1024 * 1024,
        })
        if (side.status === 0 && side.stdout) {
          for (const line of side.stdout.split(/\r?\n/u)) {
            const s = line.trim().toLowerCase()
            if (HEX_SHA_RE.test(s)) revertedShas.add(s)
          }
        }
      }
    }
  }
  for (const [sha, reverters] of externalReverts.entries()) {
    if (reverters.some((r) => r.active)) revertedShas.add(sha)
  }

  return { commits, revertedShas, revertedPrNumbers, revokedMergeShas }
}

/**
 * Collect merged PR numbers referenced by active (non-reverted, non-revert) merge/squash
 * commits in `baseRef..headRef`.
 */
export function collectMergedPrNumbersFromGit({
  baseRef = 'origin/main',
  headRef = 'HEAD',
  revertedShas = null,
  revertedPrNumbers = null,
  commits = null,
  cwd = process.cwd(),
} = {}) {
  const prNumbers = new Set()
  if (!baseRef || !headRef) return prNumbers
  const range = commits && revertedShas
    ? { commits, revertedShas, revertedPrNumbers: revertedPrNumbers || new Set() }
    : analyzeGitReleaseRange({ baseRef, headRef, cwd })

  for (const c of range.commits) {
    if (isShaInSet(c.sha, range.revertedShas)) continue
    if (c.isRevertCommit) continue

    if (c.mergePrNumber && !range.revertedPrNumbers.has(c.mergePrNumber)) {
      prNumbers.add(c.mergePrNumber)
      continue
    }
    const squashMatch = SQUASH_PR_SUBJECT_RE.exec(c.subject)
    if (squashMatch) {
      const n = Number(squashMatch[1])
      if (Number.isSafeInteger(n) && n > 0 && !range.revertedPrNumbers.has(n)) prNumbers.add(n)
    }
  }
  return prNumbers
}

async function githubJson(url, {
  token = '',
  method = 'GET',
  body = null,
  idempotent = method === 'GET',
  fetchImpl = fetch,
} = {}) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'ds-bot-release-auto-fixes',
    'X-GitHub-Api-Version': '2022-11-28',
  }
  if (token) headers.Authorization = `Bearer ${token}`
  if (body !== null) headers['Content-Type'] = 'application/json'

  // Only retry read-only requests (GET / read-only GraphQL). Writes are never retried: a POST
  // comment could duplicate, and a retried close PATCH would land after the final re-verification
  // (a revert pushed to main meanwhile would be missed).
  const maxAttempts = idempotent ? 2 : 1
  let lastErr = null
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const res = await fetchImpl(url, {
        method,
        headers,
        ...(body !== null ? { body: JSON.stringify(body) } : {}),
      })
      if (res.status >= 500 && attempt + 1 < maxAttempts) {
        lastErr = new Error(`GitHub API ${res.status} for ${url}`)
        lastErr.status = res.status
        continue
      }
      const text = await res.text()
      let data = null
      if (text) {
        try {
          data = JSON.parse(text)
        } catch (err) {
          if (res.ok) throw new Error(`Invalid JSON from GitHub API (${url})`, { cause: err })
          data = null
        }
      }
      if (!res.ok) {
        const msg = data?.message || text.slice(0, 200) || `HTTP ${res.status}`
        const err = new Error(`GitHub API ${res.status} (${url}): ${msg}`)
        err.status = res.status
        throw err
      }
      return data
    } catch (err) {
      lastErr = err
      if (attempt + 1 < maxAttempts && (!err.status || err.status >= 500)) continue
      throw err
    }
  }
  throw lastErr
}

async function githubGraphql(apiBase, { query, variables = {}, token = '', fetchImpl = fetch } = {}) {
  const base = apiBase.replace(/\/+$/u, '')
  const data = await githubJson(`${base}/graphql`, {
    token,
    method: 'POST',
    body: { query, variables },
    idempotent: true,
    fetchImpl,
  })
  if (!data || typeof data !== 'object') {
    throw new Error(`Invalid GraphQL response from GitHub API (${base}/graphql)`)
  }
  return data
}

function classifyTimelineNode(node) {
  if (!node || typeof node !== 'object') return null
  if (node.__typename === 'MergedEvent' || node.event === 'merged') return 'merged'
  if (
    node.__typename === 'RenamedTitleEvent'
    || 'previousTitle' in node
    || 'currentTitle' in node
  ) {
    return 'renamed'
  }
  return null
}

/**
 * Resolve a merged PR's title and body strictly as they existed at `mergedAt`,
 * ignoring all post-merge unreviewed edits to either the description or the title.
 * Because GitHub timestamps have 1-second resolution, edits with `editAt === mergedAt`
 * are accepted ONLY when timeline event ordering explicitly proves the edit occurred
 * strictly before `MERGED_EVENT`; otherwise the affected field fails closed.
 * Fails closed whenever edit/rename history is missing, deleted, truncated, or unparseable.
 */
export function resolvePrTextAtMerge(pr) {
  const mergedAtMs = parseMs(pr?.mergedAt ?? pr?.merged_at)
  if (mergedAtMs === null) {
    return {
      titleOk: false,
      bodyOk: false,
      title: '',
      body: '',
      titleReason: 'invalid-merged-at',
      bodyReason: 'invalid-merged-at',
    }
  }

  let titleOk = false
  let title = ''
  let titleReason = 'ok'
  const timeline = pr?.timelineItems
  if (!timeline || !Array.isArray(timeline.nodes)) {
    titleReason = 'missing-title-history'
  } else {
    let invalidRenameTs = false
    let ambiguousMergedEvent = false
    let mergedIdx = -1
    const renameEvents = []
    for (let idx = 0; idx < timeline.nodes.length; idx += 1) {
      const node = timeline.nodes[idx]
      const kind = classifyTimelineNode(node)
      if (!kind) continue
      const t = parseMs(node.createdAt)
      if (t === null) {
        invalidRenameTs = true
        break
      }
      if (kind === 'merged') {
        if (mergedIdx !== -1) {
          ambiguousMergedEvent = true
          break
        }
        mergedIdx = idx
      } else if (kind === 'renamed') {
        renameEvents.push({ idx, t, previousTitle: node.previousTitle })
      }
    }

    let ambiguousSameSecondRename = false
    const postMergeRenames = []
    if (!invalidRenameTs && !ambiguousMergedEvent) {
      for (const ev of renameEvents) {
        if (ev.t === mergedAtMs && mergedIdx === -1) {
          ambiguousSameSecondRename = true
          break
        }
        if (ev.t > mergedAtMs || (mergedIdx !== -1 && ev.idx > mergedIdx)) {
          postMergeRenames.push(ev)
        }
      }
    }

    if (invalidRenameTs) {
      titleReason = 'invalid-rename-timestamp'
    } else if (ambiguousMergedEvent) {
      titleReason = 'ambiguous-merged-event'
    } else if (ambiguousSameSecondRename) {
      titleReason = 'same-second-title-rename-ambiguous'
    } else if (postMergeRenames.length > 0) {
      postMergeRenames.sort((a, b) => a.t - b.t || a.idx - b.idx)
      if (typeof postMergeRenames[0].previousTitle === 'string') {
        title = postMergeRenames[0].previousTitle
        titleOk = true
      } else {
        titleReason = 'missing-previous-title'
      }
    } else if (timeline.pageInfo?.hasNextPage) {
      titleReason = 'title-history-truncated'
    } else {
      title = String(pr.title || '')
      titleOk = true
    }
  }

  let bodyOk = false
  let body = ''
  let bodyReason = 'ok'
  const hasLastEdited = pr?.lastEditedAt !== null && pr?.lastEditedAt !== undefined && pr?.lastEditedAt !== ''
  const lastEditedMs = hasLastEdited ? parseMs(pr.lastEditedAt) : null
  const edits = pr?.userContentEdits
  const hasEditNodes = Array.isArray(edits?.nodes)
  let editNodesInvalidTs = false
  let editNodesSameSecond = false
  let editNodesPostMerge = false
  if (hasEditNodes) {
    for (const n of edits.nodes) {
      if (!n || typeof n !== 'object') continue
      const t = parseMs(n.editedAt)
      if (t === null) {
        editNodesInvalidTs = true
        break
      }
      if (t === mergedAtMs) editNodesSameSecond = true
      else if (t > mergedAtMs) editNodesPostMerge = true
    }
  }

  if (hasLastEdited && lastEditedMs === null) {
    bodyReason = 'invalid-last-edited-at'
  } else if (editNodesInvalidTs) {
    bodyReason = 'invalid-edit-timestamp'
  } else if ((hasLastEdited && lastEditedMs === mergedAtMs) || editNodesSameSecond) {
    // GitHub body edits have 1-second timestamps and no timeline ordering relative to
    // MERGED_EVENT, so a same-second body edit cannot be proven pre-merge.
    bodyReason = 'same-second-body-edit-ambiguous'
  } else if (!hasLastEdited && !editNodesPostMerge) {
    body = String(pr?.body || '')
    bodyOk = true
  } else if (hasLastEdited && lastEditedMs < mergedAtMs && !editNodesPostMerge) {
    body = String(pr?.body || '')
    bodyOk = true
  } else if (!hasEditNodes) {
    bodyReason = 'missing-edit-history'
  } else {
    let latestPreMerge = null
    for (const node of edits.nodes) {
      if (!node || typeof node !== 'object') continue
      const t = parseMs(node.editedAt)
      if (t !== null && t < mergedAtMs && (latestPreMerge === null || t > latestPreMerge.t)) {
        latestPreMerge = { t, diff: node.diff, deletedAt: node.deletedAt }
      }
    }
    if (latestPreMerge === null) {
      bodyReason = edits.pageInfo?.hasNextPage ? 'edit-history-truncated' : 'no-pre-merge-body'
    } else if (latestPreMerge.deletedAt || typeof latestPreMerge.diff !== 'string') {
      bodyReason = 'pre-merge-body-deleted'
    } else {
      body = latestPreMerge.diff
      bodyOk = true
    }
  }

  return { titleOk, bodyOk, title, body, titleReason, bodyReason }
}

async function fetchPrUserContentEdits({ apiBase, owner, name, prNumber, mergedAtMs, token, fetchImpl }) {
  const query = `
    query($owner: String!, $name: String!, $number: Int!, $after: String) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) {
          userContentEdits(first: 100, after: $after) {
            pageInfo { hasNextPage endCursor }
            nodes { editedAt diff deletedAt }
          }
        }
      }
    }
  `
  const nodes = []
  let after = null
  let hasNextPage = false
  for (let page = 0; page < MAX_HISTORY_PAGES; page += 1) {
    const resp = await githubGraphql(apiBase, {
      query,
      variables: { owner, name, number: prNumber, after },
      token,
      fetchImpl,
    })
    if (Array.isArray(resp.errors) && resp.errors.length > 0) {
      throw new Error(`GraphQL userContentEdits error for PR #${prNumber}: ${resp.errors[0]?.message || 'unknown error'}`)
    }
    const conn = resp.data?.repository?.pullRequest?.userContentEdits
    if (!conn || !Array.isArray(conn.nodes)) {
      return { pageInfo: { hasNextPage: false }, nodes: null }
    }
    nodes.push(...conn.nodes)
    hasNextPage = Boolean(conn.pageInfo?.hasNextPage)
    after = conn.pageInfo?.endCursor || null

    let sawPreMerge = false
    let sawSameSecond = false
    let pageHasInvalidTs = false
    for (const n of conn.nodes) {
      const t = parseMs(n?.editedAt)
      if (t === null) {
        pageHasInvalidTs = true
        break
      }
      if (t === mergedAtMs) sawSameSecond = true
      else if (t < mergedAtMs) sawPreMerge = true
    }
    if (pageHasInvalidTs || sawSameSecond || sawPreMerge || !hasNextPage || !after) break
  }
  return { pageInfo: { hasNextPage }, nodes }
}

async function fetchPrTitleRenames({ apiBase, owner, name, prNumber, mergedAtMs, initialTimeline, token, fetchImpl }) {
  const nodes = Array.isArray(initialTimeline?.nodes) ? [...initialTimeline.nodes] : []
  let hasNextPage = Boolean(initialTimeline?.pageInfo?.hasNextPage)
  let after = initialTimeline?.pageInfo?.endCursor || null

  const alreadyHasPostMergeOrInvalid = () => {
    let seenMerged = false
    for (const n of nodes) {
      const kind = classifyTimelineNode(n)
      if (!kind) continue
      const t = parseMs(n.createdAt)
      if (t === null) return true
      if (kind === 'merged') {
        seenMerged = true
      } else if (kind === 'renamed') {
        if (t > mergedAtMs || seenMerged) return true
      }
    }
    return false
  }

  if (!hasNextPage || !after || alreadyHasPostMergeOrInvalid()) {
    return { pageInfo: { hasNextPage }, nodes }
  }

  const query = `
    query($owner: String!, $name: String!, $number: Int!, $after: String) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) {
          timelineItems(first: 100, after: $after, itemTypes: [RENAMED_TITLE_EVENT, MERGED_EVENT]) {
            pageInfo { hasNextPage endCursor }
            nodes {
              __typename
              ... on MergedEvent {
                createdAt
              }
              ... on RenamedTitleEvent {
                createdAt
                previousTitle
                currentTitle
              }
            }
          }
        }
      }
    }
  `
  for (let page = 1; page < MAX_HISTORY_PAGES && hasNextPage && after; page += 1) {
    const resp = await githubGraphql(apiBase, {
      query,
      variables: { owner, name, number: prNumber, after },
      token,
      fetchImpl,
    })
    if (Array.isArray(resp.errors) && resp.errors.length > 0) {
      throw new Error(`GraphQL timelineItems error for PR #${prNumber}: ${resp.errors[0]?.message || 'unknown error'}`)
    }
    const conn = resp.data?.repository?.pullRequest?.timelineItems
    if (!conn || !Array.isArray(conn.nodes)) {
      return { pageInfo: { hasNextPage: true }, nodes }
    }
    nodes.push(...conn.nodes)
    hasNextPage = Boolean(conn.pageInfo?.hasNextPage)
    after = conn.pageInfo?.endCursor || null
    if (alreadyHasPostMergeOrInvalid()) break
  }
  return { pageInfo: { hasNextPage }, nodes }
}

async function fetchMergedPrBatchViaGraphql({ apiBase, owner, name, prNumbers, token, fetchImpl }) {
  const fields = prNumbers.map((num) => `
    pr_${num}: pullRequest(number: ${num}) {
      number
      merged
      mergedAt
      baseRefName
      baseRepository { nameWithOwner }
      mergeCommit { oid }
      title
      body
      lastEditedAt
      timelineItems(first: 100, itemTypes: [RENAMED_TITLE_EVENT, MERGED_EVENT]) {
        pageInfo { hasNextPage endCursor }
        nodes {
          __typename
          ... on MergedEvent {
            createdAt
          }
          ... on RenamedTitleEvent {
            createdAt
            previousTitle
            currentTitle
          }
        }
      }
    }
  `).join('\n')
  const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`
  const resp = await githubGraphql(apiBase, {
    query,
    variables: { owner, name },
    token,
    fetchImpl,
  })
  const repoData = resp.data?.repository
  const notFoundAliases = new Set()
  const fatalErrors = []
  for (const err of resp.errors || []) {
    const alias = Array.isArray(err?.path) && err.path[0] === 'repository' && typeof err.path[1] === 'string'
      ? err.path[1]
      : null
    if (err?.type === 'NOT_FOUND' && alias) {
      notFoundAliases.add(alias)
    } else {
      fatalErrors.push(err)
    }
  }
  if (!repoData || typeof repoData !== 'object' || fatalErrors.length > 0) {
    const msg = fatalErrors[0]?.message || 'Missing repository data in GraphQL response'
    throw new Error(`GitHub GraphQL PR query failed: ${msg}`)
  }
  const results = new Map()
  for (const num of prNumbers) {
    const alias = `pr_${num}`
    if (notFoundAliases.has(alias) || repoData[alias] === null) {
      results.set(num, null)
    } else {
      results.set(num, repoData[alias])
    }
  }
  return results
}

async function runPool(items, concurrency, fn) {
  const results = new Array(items.length)
  let nextIdx = 0
  const workerCount = Math.max(1, Math.min(concurrency, items.length))
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIdx
        nextIdx += 1
        if (idx >= items.length) return
        results[idx] = await fn(items[idx], idx)
      }
    }),
  )
  return results
}

/**
 * Verify a list of candidate merged PR numbers strictly at their `mergedAt` snapshot via GraphQL,
 * enforcing repo match, merge-commit ancestry / revert exclusion, same-second edit fail-closed
 * protection, and Markdown code/negation/revert sanitization.
 * Shared by both `collectClosingIssuesForRelease` and `check-release-milestone.mjs`.
 */
export async function verifyMergedPrsAtMerge({
  prNumbers = [],
  repo = DEFAULT_REPO,
  token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '',
  apiBase = DEFAULT_API_BASE,
  baseRef = 'origin/main',
  headRef = 'HEAD',
  cwd = process.cwd(),
  revertedShas = new Set(),
  revokedMergeShas = null,
  headRefExistsLocally = null,
  requireDevBaseWhenNoLocalHead = false,
  fetchImpl = fetch,
  allowApiFailure = false,
  concurrency = 6,
} = {}) {
  const uniquePrNums = [...new Set(
    (prNumbers || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0),
  )].sort((a, b) => a - b)

  const prIssues = new Set()
  const issuesByPr = new Map()
  const scannedPrs = []
  const skippedPrs = []
  const errors = []

  const canQueryApi = Boolean(token || fetchImpl !== fetch || apiBase !== DEFAULT_API_BASE)
  if (uniquePrNums.length === 0 || !canQueryApi) {
    return { prIssues, issuesByPr, scannedPrs, skippedPrs, errors }
  }

  const repoParts = String(repo || '').split('/')
  if (repoParts.length !== 2 || !repoParts[0] || !repoParts[1]) {
    throw new Error(`Invalid repository slug: ${String(repo)}`)
  }
  const [repoOwner, repoName] = repoParts
  const base = apiBase.replace(/\/+$/u, '')

  let hasLocalHead = headRefExistsLocally
  if (hasLocalHead === null) {
    const safeHead = headRef ? assertSafeGitRef(headRef, 'headRef') : ''
    hasLocalHead = Boolean(safeHead) && spawnSync('git', ['rev-parse', '--verify', `${safeHead}^{commit}`], {
      cwd,
      encoding: 'utf8',
    }).status === 0
  }

  const batches = []
  for (let i = 0; i < uniquePrNums.length; i += GRAPHQL_PR_BATCH_SIZE) {
    batches.push(uniquePrNums.slice(i, i + GRAPHQL_PR_BATCH_SIZE))
  }

  await runPool(batches, Math.min(concurrency, 4), async (batch) => {
    let batchMap
    try {
      batchMap = await fetchMergedPrBatchViaGraphql({
        apiBase: base,
        owner: repoOwner,
        name: repoName,
        prNumbers: batch,
        token,
        fetchImpl,
      })
    } catch (err) {
      for (const prNum of batch) {
        errors.push({ pr: prNum, message: err?.message || String(err) })
      }
      if (!allowApiFailure) throw err
      return
    }

    for (const prNum of batch) {
      try {
        const pr = batchMap.get(prNum)
        if (!pr) {
          skippedPrs.push({ pr: prNum, reason: 'not-found' })
          continue
        }
        const mergedAt = pr.mergedAt ?? pr.merged_at
        if (!pr.merged || !mergedAt) {
          skippedPrs.push({ pr: prNum, reason: 'not-merged' })
          continue
        }
        const baseRepo = String(pr.baseRepository?.nameWithOwner || pr.base?.repo?.full_name || '').toLowerCase()
        if (baseRepo && baseRepo !== repo.toLowerCase()) {
          skippedPrs.push({ pr: prNum, reason: 'repo-mismatch' })
          continue
        }
        const rawMergeSha = String(pr.mergeCommit?.oid || pr.merge_commit_sha || '').trim().toLowerCase()
        const mergeSha = HEX_SHA_RE.test(rawMergeSha) ? rawMergeSha : ''
        if (mergeSha && isShaInSet(mergeSha, revertedShas)) {
          skippedPrs.push({ pr: prNum, reason: 'reverted' })
          continue
        }
        if (hasLocalHead) {
          if (mergeSha && baseRef && isCommitAncestor(mergeSha, baseRef, cwd)) {
            skippedPrs.push({ pr: prNum, reason: 'already-in-base' })
            continue
          }
          if (mergeSha && !isCommitAncestor(mergeSha, headRef, cwd)) {
            skippedPrs.push({ pr: prNum, reason: 'not-in-head' })
            continue
          }
          if (!mergeSha && requireDevBaseWhenNoLocalHead) {
            skippedPrs.push({ pr: prNum, reason: 'missing-merge-commit' })
            continue
          }
          // The merge commit can stay in history while the fix commits it introduced were
          // reverted afterwards (e.g. `git revert <fix>` on main); the PR text then no longer
          // describes code in this range, so it loses its closing authority. With the range's
          // revert graph, reverts made inside the PR branch itself do not count.
          const prCommitsReverted = revokedMergeShas
            ? isShaInSet(mergeSha, revokedMergeShas)
            : revertedShas?.size > 0 && listPrIntroducedCommits(mergeSha, cwd).some((s) => isShaInSet(s, revertedShas))
          if (mergeSha && prCommitsReverted) {
            skippedPrs.push({ pr: prNum, reason: 'pr-commits-reverted' })
            continue
          }
        } else if (requireDevBaseWhenNoLocalHead) {
          const baseRefName = String(pr.baseRefName || pr.base?.ref || '')
          if (baseRefName !== 'dev') {
            skippedPrs.push({ pr: prNum, reason: 'base-not-dev' })
            continue
          }
        }

        const mergedAtMs = parseMs(mergedAt)
        if (mergedAtMs === null) {
          skippedPrs.push({ pr: prNum, reason: 'invalid-merged-at' })
          continue
        }

        let hydratedPr = pr
        if (pr.timelineItems?.pageInfo?.hasNextPage) {
          const fullTimeline = await fetchPrTitleRenames({
            apiBase: base,
            owner: repoOwner,
            name: repoName,
            prNumber: prNum,
            mergedAtMs,
            initialTimeline: pr.timelineItems,
            token,
            fetchImpl,
          })
          hydratedPr = { ...hydratedPr, timelineItems: fullTimeline }
        }

        const lastEditedMs = pr.lastEditedAt ? parseMs(pr.lastEditedAt) : null
        const needsEditHistory = pr.lastEditedAt !== null && pr.lastEditedAt !== undefined && pr.lastEditedAt !== ''
          && (lastEditedMs === null || lastEditedMs > mergedAtMs)
          && !Array.isArray(pr.userContentEdits?.nodes)
        if (needsEditHistory && lastEditedMs !== null) {
          const edits = await fetchPrUserContentEdits({
            apiBase: base,
            owner: repoOwner,
            name: repoName,
            prNumber: prNum,
            mergedAtMs,
            token,
            fetchImpl,
          })
          hydratedPr = { ...hydratedPr, userContentEdits: edits }
        }

        const resolved = resolvePrTextAtMerge(hydratedPr)
        if (!resolved.titleOk) {
          skippedPrs.push({ pr: prNum, reason: resolved.titleReason })
          continue
        }
        if (PURE_REVERT_PREFIX_RE.test(resolved.title.trim())) {
          skippedPrs.push({ pr: prNum, reason: 'revert-pr' })
          continue
        }
        if (!resolved.bodyOk) {
          skippedPrs.push({ pr: prNum, reason: resolved.bodyReason })
          continue
        }

        scannedPrs.push(prNum)
        const extracted = extractPrClosingIssueNumbers(resolved, repo)
        const closedForPr = new Set()
        for (const num of extracted) {
          if (num === prNum) continue
          prIssues.add(num)
          closedForPr.add(num)
        }
        issuesByPr.set(prNum, closedForPr)
      } catch (err) {
        errors.push({ pr: prNum, message: err?.message || String(err) })
        if (!allowApiFailure) throw err
      }
    }
  })

  return {
    prIssues,
    issuesByPr,
    scannedPrs: scannedPrs.sort((a, b) => a - b),
    skippedPrs,
    errors,
  }
}

/**
 * Collect all effective closing issue numbers for `baseRef..headRef` from:
 *   1. Active (non-reverted) commit messages (including side-branch revert exclusion)
 *   2. Merged PR titles & bodies referenced by active merge/squash commits in the range
 *   3. Optional `extraIssues` (e.g. from `check-release-milestone.mjs` resolvedPendingMain)
 */
export async function collectClosingIssuesForRelease({
  baseRef = 'origin/main',
  headRef = 'HEAD',
  repo = DEFAULT_REPO,
  token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '',
  apiBase = DEFAULT_API_BASE,
  cwd = process.cwd(),
  extraIssues = [],
  fetchImpl = fetch,
  allowApiFailure = false,
  concurrency = 6,
  range = null,
} = {}) {
  const { commits, revertedShas, revertedPrNumbers, revokedMergeShas = null } = range || analyzeGitReleaseRange({
    baseRef,
    headRef,
    repo,
    cwd,
  })
  const mergedPrNums = [
    ...collectMergedPrNumbersFromGit({ baseRef, headRef, revertedShas, revertedPrNumbers, commits, cwd }),
  ].sort((a, b) => a - b)

  const safeHead = assertSafeGitRef(headRef, 'headRef')
  const headRefExistsLocally = spawnSync('git', ['rev-parse', '--verify', `${safeHead}^{commit}`], {
    cwd,
    encoding: 'utf8',
  }).status === 0

  const issueSources = new Map()
  const addSource = (issueNum, label) => {
    if (!issueSources.has(issueNum)) issueSources.set(issueNum, new Set())
    issueSources.get(issueNum).add(label)
  }

  const verified = await verifyMergedPrsAtMerge({
    prNumbers: mergedPrNums,
    repo,
    token,
    apiBase,
    baseRef,
    headRef,
    cwd,
    revertedShas,
    revokedMergeShas,
    headRefExistsLocally,
    fetchImpl,
    allowApiFailure,
    concurrency,
  })
  const { prIssues, issuesByPr, scannedPrs, skippedPrs, errors } = verified

  // A PR whose introduced fix commits were reverted loses its closing authority; GitHub copies
  // that PR's title/body into its merge commit message, so the merge commit must not re-authorize
  // the same closure. Independent commits (including the PR's own unreverted commits) still count.
  const revokedPrNumbers = new Set(
    skippedPrs.filter((s) => s.reason === 'pr-commits-reverted').map((s) => s.pr),
  )
  const isRevokedPrMergeCommit = (c) => {
    if (!c.mergePrNumber || (c.parents || []).length < 2) return false
    if (revokedPrNumbers.has(c.mergePrNumber)) return true
    if (revokedMergeShas) return revokedMergeShas.has(c.sha)
    return revertedShas.size > 0 && listPrIntroducedCommits(c.sha, cwd).some((s) => isShaInSet(s, revertedShas))
  }

  const commitIssues = new Set()
  for (const c of commits) {
    if (isShaInSet(c.sha, revertedShas)) continue
    if (isRevokedPrMergeCommit(c)) continue
    for (const n of extractEffectiveClosingIssueNumbers(stripGeneratedFixesBlocks(c.body), repo)) {
      commitIssues.add(n)
    }
  }
  for (const n of commitIssues) addSource(n, 'commit')

  for (const [prNum, closedSet] of issuesByPr.entries()) {
    for (const num of closedSet) {
      addSource(num, `PR #${prNum}`)
    }
  }

  const confirmedMergedPrSet = new Set(scannedPrs)
  const combined = new Set()
  for (const n of commitIssues) {
    if (!confirmedMergedPrSet.has(n)) combined.add(n)
  }
  for (const n of prIssues) {
    if (!confirmedMergedPrSet.has(n)) combined.add(n)
  }
  for (const raw of extraIssues || []) {
    const n = Number(raw)
    if (Number.isSafeInteger(n) && n > 0 && !confirmedMergedPrSet.has(n)) {
      combined.add(n)
      addSource(n, 'extra')
    }
  }

  const issues = [...combined].sort((a, b) => a - b)
  const sourcesByIssue = {}
  for (const n of issues) {
    sourcesByIssue[String(n)] = [...(issueSources.get(n) || [])].sort()
  }

  return {
    issues,
    bySource: {
      commits: [...commitIssues].sort((a, b) => a - b),
      mergedPrs: [...prIssues].sort((a, b) => a - b),
    },
    sourcesByIssue,
    scannedPrs,
    skippedPrs,
    revertedCount: revertedShas.size,
    errors,
  }
}

/**
 * Verify which candidate issues are still closed by the current `baseRef..headRef` release
 * range: issues already in `collected.issues`, plus issues whose timeline cross-referenced
 * closed PRs (not already scanned) pass the same GraphQL merge-time snapshot verification.
 * Shared by the Milestone gate and the release PR `<!-- milestone-fixes -->` reconciler.
 */
export async function verifyCandidateIssuesInRange({
  issueNumbers = [],
  collected,
  range = null,
  baseRef = 'origin/main',
  headRef = 'HEAD',
  repo = DEFAULT_REPO,
  token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '',
  apiBase = DEFAULT_API_BASE,
  cwd = process.cwd(),
  fetchImpl = fetch,
} = {}) {
  const candidates = [...new Set(
    (issueNumbers || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0),
  )].sort((a, b) => a - b)
  const collectedSet = new Set(collected?.issues || [])
  const verified = new Set()
  const pending = []
  for (const num of candidates) {
    if (collectedSet.has(num)) verified.add(num)
    else pending.push(num)
  }
  if (pending.length === 0) return verified

  const alreadyCheckedPrs = new Set([
    ...(collected?.scannedPrs || []),
    ...(collected?.skippedPrs || []).map((s) => s.pr),
  ])
  const base = apiBase.replace(/\/+$/u, '')
  const timelinePrCandidates = new Set()
  for (const num of pending) {
    const prNums = await collectCrossReferencedClosedPrs({
      issueNumber: num,
      repo,
      apiBase: base,
      token,
      fetchImpl,
    })
    for (const prNum of prNums) {
      if (!alreadyCheckedPrs.has(prNum)) timelinePrCandidates.add(prNum)
    }
  }
  if (timelinePrCandidates.size === 0) return verified

  const { revertedShas, revokedMergeShas = null } = range || analyzeGitReleaseRange({ baseRef, headRef, repo, cwd })
  const hasLocalHead = spawnSync('git', ['rev-parse', '--verify', `${assertSafeGitRef(headRef, 'headRef')}^{commit}`], {
    cwd,
    encoding: 'utf8',
  }).status === 0
  const timelineVerified = await verifyMergedPrsAtMerge({
    prNumbers: [...timelinePrCandidates],
    repo,
    token,
    apiBase: base,
    baseRef,
    headRef,
    cwd,
    revertedShas,
    revokedMergeShas,
    headRefExistsLocally: hasLocalHead,
    requireDevBaseWhenNoLocalHead: true,
    fetchImpl,
  })
  const pendingSet = new Set(pending)
  for (const num of timelineVerified.prIssues) {
    if (pendingSet.has(num)) verified.add(num)
  }
  return verified
}

/** Issue numbers listed by `Fixes #N` lines inside every `<!-- milestone-fixes -->` block. */
export function extractMilestoneFixesIssues(body = '') {
  const text = typeof body === 'string' ? body : ''
  const nums = new Set()
  for (const block of locateGeneratedBlocks(text, 'milestone')) {
    for (const n of block.issues) nums.add(n)
  }
  return [...nums].sort((a, b) => a - b)
}

const GENERATED_BLOCK_SPECS = Object.freeze({
  auto: { start: AUTO_FIXES_START_LINE_RE, end: AUTO_FIXES_END_LINE_RE },
  milestone: { start: MILESTONE_FIXES_START_LINE_RE, end: MILESTONE_FIXES_END_LINE_RE },
})

function isBlankLine(line) {
  return BLANK_LINE_RE.test(String(line).replace(/\r$/u, ''))
}

/**
 * Locate generated `<!-- auto-fixes -->` / `<!-- milestone-fixes -->` blocks on visible top-level
 * Markdown lines only (markers inside fenced/indented code or blockquotes are user examples).
 * A complete block holds only `Fixes #N` / blank lines between its markers. A start marker whose
 * end marker was deleted owns the contiguous `Fixes #N` lines after it (blank lines directly after
 * the marker allowed), and an orphan end marker the contiguous lines right before it, so user
 * text is never swallowed. When other text is glued to such a partial block its ownership is
 * unclear and the block is flagged `ambiguous` so writers abort instead of guessing.
 */
function locateGeneratedBlocks(body, kind) {
  const spec = GENERATED_BLOCK_SPECS[kind]
  const lines = body.split('\n')
  const mask = markdownCodeLineMask(body)
  const text = (i) => lines[i].replace(/\r$/u, '')
  const visible = (i) => i >= 0 && i < lines.length && !mask[i]
  const isFixesLine = (i) => visible(i) && GENERATED_FIXES_LINE_RE.test(text(i))
  const isBlankAt = (i) => i >= 0 && i < lines.length && BLANK_LINE_RE.test(text(i))
  const issuesIn = (from, to) => {
    const nums = []
    for (let k = from; k <= to; k += 1) {
      const m = GENERATED_FIXES_LINE_RE.exec(text(k))
      const n = m ? Number(m[1]) : 0
      if (Number.isSafeInteger(n) && n > 0) nums.push(n)
    }
    return nums
  }
  const blocks = []
  for (let i = 0; i < lines.length; i += 1) {
    if (!visible(i)) continue
    const line = text(i)
    if (spec.start.test(line)) {
      let end = -1
      for (let j = i + 1; j < lines.length; j += 1) {
        if (!visible(j)) break
        const tj = text(j)
        if (spec.end.test(tj)) {
          end = j
          break
        }
        if (!GENERATED_FIXES_LINE_RE.test(tj) && !BLANK_LINE_RE.test(tj)) break
      }
      if (end !== -1) {
        blocks.push({ start: i, end, complete: true, ambiguous: false, issues: issuesIn(i + 1, end - 1) })
        i = end
        continue
      }
      let first = i + 1
      while (visible(first) && isBlankAt(first)) first += 1
      let last = i
      if (isFixesLine(first)) {
        last = first
        while (isFixesLine(last + 1)) last += 1
      }
      const ambiguous = last + 1 < lines.length && !isBlankAt(last + 1)
      blocks.push({ start: i, end: last, complete: false, ambiguous, issues: issuesIn(i + 1, last) })
      i = last
      continue
    }
    if (spec.end.test(line)) {
      const floor = blocks.length > 0 ? blocks[blocks.length - 1].end + 1 : 0
      let first = i
      while (first - 1 >= floor && isFixesLine(first - 1)) first -= 1
      const ambiguous = first - 1 >= floor && !isBlankAt(first - 1)
      blocks.push({ start: first, end: i, complete: false, ambiguous, issues: issuesIn(first, i - 1) })
    }
  }
  return blocks
}

function ambiguousGeneratedBlockError(kind, block) {
  const err = new Error(
    `Ambiguous <!-- ${kind}-fixes --> block at line ${block.start + 1}: a partial generated block is glued to other text, refusing to rewrite the body.`,
  )
  err.code = 'AMBIGUOUS_GENERATED_BLOCK'
  return err
}

/**
 * Replace the first located generated block of `kind` (preferring a complete one) with
 * `replacementLines` and remove every other one; with `replacementLines === null` remove them
 * all. Only the removed lines and the blank-line seam they leave are touched. Throws
 * `AMBIGUOUS_GENERATED_BLOCK` when a partial block's ownership is unclear (fail closed).
 */
function rewriteGeneratedBlocks(body, kind, replacementLines = null) {
  const blocks = locateGeneratedBlocks(body, kind)
  if (blocks.length === 0) return { body, found: false }
  const ambiguous = blocks.find((b) => b.ambiguous)
  if (ambiguous) throw ambiguousGeneratedBlockError(kind, ambiguous)
  const target = replacementLines ? (blocks.find((b) => b.complete) || blocks[0]) : null
  const out = body.split('\n')
  let trailing = false
  for (const block of [...blocks].sort((a, b) => b.start - a.start)) {
    if (block === target) {
      out.splice(block.start, block.end - block.start + 1, ...replacementLines)
      continue
    }
    out.splice(block.start, block.end - block.start + 1)
    const seam = block.start
    if (seam === 0) {
      while (out.length > 0 && isBlankLine(out[0])) out.shift()
    }
    while (seam > 0 && seam < out.length && isBlankLine(out[seam - 1]) && isBlankLine(out[seam])) {
      out.splice(seam, 1)
    }
    if (out.slice(seam).every(isBlankLine)) trailing = true
  }
  let next = out.join('\n')
  if (trailing) {
    next = next.trimEnd()
    next = next ? `${next}\n` : ''
  }
  return { body: next, found: true }
}

/**
 * Guard the reconcile-pr read-modify-write window: `verifiedMilestoneIssues` was computed from an
 * earlier body snapshot, so any `<!-- milestone-fixes -->` entry that appeared in the latest body
 * after that snapshot (e.g. written concurrently by cut-release) has never been verified. Verify
 * those additions against the same collected range evidence; unless every addition is verified
 * (no collected evidence, an API failure, or an unconfirmed entry) report `ok: false` so the caller
 * abandons this overwrite instead of deleting entries using the stale snapshot.
 */
export async function verifyMilestoneFixesAdditions({
  body = '',
  baselineBody = '',
  collected = null,
  range = null,
  baseRef = 'origin/main',
  headRef = 'HEAD',
  repo = DEFAULT_REPO,
  token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '',
  apiBase = DEFAULT_API_BASE,
  cwd = process.cwd(),
  fetchImpl = fetch,
} = {}) {
  const baseline = new Set(extractMilestoneFixesIssues(baselineBody))
  const added = extractMilestoneFixesIssues(body).filter((n) => !baseline.has(n))
  if (added.length === 0) return { ok: true, added, verified: [] }
  if (!collected || !Array.isArray(collected.issues)) {
    return { ok: false, added, verified: [], reason: 'milestone-fixes-added-without-collected-evidence' }
  }
  try {
    const verified = await verifyCandidateIssuesInRange({
      issueNumbers: added,
      collected,
      range,
      baseRef,
      headRef,
      repo,
      token,
      apiBase,
      cwd,
      fetchImpl,
    })
    const verifiedList = [...verified].sort((a, b) => a - b)
    const unverified = added.filter((n) => !verified.has(n))
    if (unverified.length > 0) {
      // A concurrent writer (e.g. cut-release on a newer head) listed issues this scan cannot
      // confirm; deleting them from a stale snapshot could drop a valid closure, so abandon.
      return {
        ok: false,
        added,
        verified: verifiedList,
        reason: `milestone-fixes-added-unverified: ${unverified.map((n) => `#${n}`).join(', ')}`,
      }
    }
    return { ok: true, added, verified: verifiedList }
  } catch (err) {
    return { ok: false, added, verified: [], reason: `milestone-fixes-added-verification-failed: ${err?.message || String(err)}` }
  }
}

/**
 * Rebuild the cut-release `<!-- milestone-fixes -->` block so it only lists Milestone issues
 * still in `keepIssueNumbers` (the verified closing set for the current head); remove the block
 * when nothing remains. Human/agent-authored text outside the block is never touched.
 */
export function reconcileMilestoneFixesBlock(body = '', keepIssueNumbers = []) {
  const prev = typeof body === 'string' ? body : ''
  const listed = extractMilestoneFixesIssues(prev)
  if (locateGeneratedBlocks(prev, 'milestone').length === 0) return prev
  const keep = new Set((keepIssueNumbers || []).map(Number))
  const kept = listed.filter((n) => keep.has(n))
  const replacement = kept.length === 0
    ? null
    : [MILESTONE_FIXES_START, ...kept.map((n) => `Fixes #${n}`), MILESTONE_FIXES_END]
  const next = rewriteGeneratedBlocks(prev, 'milestone', replacement).body
  return next === prev ? prev : next
}

/**
 * Idempotently insert, update, or remove the standalone `<!-- auto-fixes -->` block in a PR body
 * without disturbing human/agent-authored text, inline code mentions, or marker examples inside
 * code blocks / blockquotes. The cut-release `<!-- milestone-fixes -->` block is first pruned to
 * issues still verified for the current head (`issueNumbers` plus optional `milestoneIssues`), so
 * a revert pushed onto the release branch can never leave a stale `Fixes #N` behind for GitHub's
 * native auto-close. Generated blocks missing their end marker are cleared the same way.
 */
export function reconcileAutoFixesBlock(body = '', issueNumbers = [], repo = DEFAULT_REPO, { milestoneIssues = [] } = {}) {
  const prev = reconcileMilestoneFixesBlock(
    typeof body === 'string' ? body : '',
    [...(issueNumbers || []), ...(milestoneIssues || [])],
  )
  const { body: withoutBlock, found: hasBlock } = rewriteGeneratedBlocks(prev, 'auto', null)
  const explicitOutside = extractEffectiveClosingIssueNumbers(withoutBlock, repo)

  const uniqueNums = [...new Set(
    (issueNumbers || [])
      .map(Number)
      .filter((n) => Number.isSafeInteger(n) && n > 0 && !explicitOutside.has(n)),
  )].sort((a, b) => a - b)

  if (uniqueNums.length === 0) {
    return hasBlock ? withoutBlock : prev
  }

  const blockLines = [
    AUTO_FIXES_START,
    ...uniqueNums.map((n) => `Fixes #${n}`),
    AUTO_FIXES_END,
  ]

  if (hasBlock) {
    return rewriteGeneratedBlocks(prev, 'auto', blockLines).body
  }
  const block = blockLines.join('\n')
  const trimmed = prev.trimEnd()
  return trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`
}

export const DAILY_TRAIN_MARKER = '<!-- daily-train -->'

/**
 * Set the cut-release `<!-- milestone-fixes -->` block to exactly `issueNumbers` through the same
 * locator reconcile-pr uses (marker examples in code stay untouched); remove it when empty.
 */
export function setMilestoneFixesBlock(body = '', issueNumbers = []) {
  const prev = typeof body === 'string' ? body : ''
  const nums = [...new Set(
    (issueNumbers || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0),
  )].sort((a, b) => a - b)
  const replacement = nums.length > 0
    ? [MILESTONE_FIXES_START, ...nums.map((n) => `Fixes #${n}`), MILESTONE_FIXES_END]
    : null
  const { body: next, found } = rewriteGeneratedBlocks(prev, 'milestone', replacement)
  if (found || !replacement) return next
  const trimmed = prev.trimEnd()
  const block = replacement.join('\n')
  return trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`
}

/**
 * cut-release's update of an existing release PR body: toggle the `<!-- daily-train -->` marker
 * for the release mode and set the `<!-- milestone-fixes -->` block to the Milestone issues.
 */
export function applyReleaseBodyMarkers(body = '', { mode = 'stable', milestoneIssues = [] } = {}) {
  let next = typeof body === 'string' ? body : ''
  if (mode === 'daily') {
    if (!next.includes(DAILY_TRAIN_MARKER)) next = `${next.trimEnd()}\n\n${DAILY_TRAIN_MARKER}\n`
  } else if (next.includes(DAILY_TRAIN_MARKER)) {
    next = next.replace(/\n*<!-- daily-train -->\n*/gu, '\n\n').replace(/^\n+/u, '')
    if (next.endsWith('\n\n')) next = `${next.trimEnd()}\n`
  }
  return setMilestoneFixesBlock(next, milestoneIssues)
}

/**
 * Fetch `refs/heads/<branch>` from `remote` and return its current tip SHA ('' on any failure),
 * so close-on-main can re-verify against the latest main right before writing.
 */
export function resolveRemoteBranchTip({ remote = 'origin', branch = 'main', cwd = process.cwd() } = {}) {
  const safeRemote = String(remote || '').trim()
  const safeBranch = String(branch || '').trim()
  if (!/^[A-Za-z0-9._-]+$/u.test(safeRemote) || !SAFE_GIT_REF_RE.test(safeBranch) || safeBranch.includes('..')) return ''
  const trackingRef = `refs/remotes/${safeRemote}/${safeBranch}`
  const fetched = spawnSync('git', ['fetch', '--no-tags', '--quiet', safeRemote, `+refs/heads/${safeBranch}:${trackingRef}`], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
  if (fetched.status !== 0) return ''
  const rev = spawnSync('git', ['rev-parse', '--verify', `${trackingRef}^{commit}`], { cwd, encoding: 'utf8' })
  const sha = rev.status === 0 ? String(rev.stdout || '').trim().toLowerCase() : ''
  return /^[0-9a-f]{40}$/u.test(sha) ? sha : ''
}

/**
 * Post-merge safety net for `push` to `main`: closes any still-open non-PR issue
 * referenced by Fixes/Closes/Resolves in `baseRef..headRef` commits or merged PR bodies.
 * Fails closed when `baseRef` is invalid or not an ancestor of `headRef` (e.g. force-push).
 * With `resolveCurrentTip`, every write is preceded by a lookup of the latest main tip: when main
 * moved on, the issue must still be fixed in `baseRef..<latest tip>` (a later revert cancels the
 * closure), and an unresolvable or rewritten tip skips the write.
 */
export async function closeMissedIssuesOnMain({
  baseRef,
  headRef = 'HEAD',
  repo = DEFAULT_REPO,
  token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '',
  apiBase = DEFAULT_API_BASE,
  cwd = process.cwd(),
  dryRun = false,
  fetchImpl = fetch,
  resolveCurrentTip = null,
} = {}) {
  if (!baseRef || /^0+$/u.test(String(baseRef).trim())) {
    return {
      issues: [],
      bySource: { commits: [], mergedPrs: [] },
      sourcesByIssue: {},
      scannedPrs: [],
      skippedPrs: [],
      revertedCount: 0,
      errors: [],
      closed: [],
      alreadyClosed: [],
      skipped: [{ reason: 'invalid-base-ref' }],
    }
  }
  if (!isCommitAncestor(baseRef, headRef, cwd)) {
    return {
      issues: [],
      bySource: { commits: [], mergedPrs: [] },
      sourcesByIssue: {},
      scannedPrs: [],
      skippedPrs: [],
      revertedCount: 0,
      errors: [],
      closed: [],
      alreadyClosed: [],
      skipped: [{ reason: 'non-ancestor-base-ref' }],
    }
  }

  const collected = await collectClosingIssuesForRelease({
    baseRef,
    headRef,
    repo,
    token,
    apiBase,
    cwd,
    fetchImpl,
  })
  const base = apiBase.replace(/\/+$/u, '')
  const shortHead = spawnSync('git', ['rev-parse', '--short', headRef], { cwd, encoding: 'utf8' }).stdout?.trim() || headRef
  const headSha = String(spawnSync('git', ['rev-parse', '--verify', `${assertSafeGitRef(headRef, 'headRef')}^{commit}`], {
    cwd,
    encoding: 'utf8',
  }).stdout || '').trim().toLowerCase()
  const closed = []
  const alreadyClosed = []
  const skipped = []

  let verifiedTip = headSha
  let verifiedTipIssues = new Set(collected.issues)
  // Re-verify against the latest main tip until two consecutive reads agree, so the evidence used
  // for a close always matches the tip read right before the PATCH (a revert pushed while the
  // re-verification ran is never missed). An unresolvable, rewritten, or constantly moving tip
  // skips the write.
  const recheckAtCurrentTip = async (issueNum) => {
    if (typeof resolveCurrentTip !== 'function') return null
    const readTip = async () => {
      try {
        return String(await resolveCurrentTip() || '').trim().toLowerCase()
      } catch {
        return ''
      }
    }
    for (let attempt = 0; attempt < MAX_TIP_RECHECKS; attempt += 1) {
      const tip = await readTip()
      if (!HEX_SHA_RE.test(tip)) return 'main-tip-unresolved'
      if (tip === verifiedTip) return verifiedTipIssues.has(issueNum) ? null : 'not-fixed-at-main-tip'
      if (!headSha || !isCommitAncestor(headSha, tip, cwd)) return 'main-tip-diverged'
      try {
        const atTip = await collectClosingIssuesForRelease({
          baseRef,
          headRef: tip,
          repo,
          token,
          apiBase,
          cwd,
          fetchImpl,
        })
        verifiedTip = tip
        verifiedTipIssues = new Set(atTip.issues)
      } catch {
        return 'main-tip-recheck-failed'
      }
    }
    return 'main-tip-unstable'
  }

  for (const issueNum of collected.issues) {
    let issue
    try {
      issue = await githubJson(`${base}/repos/${repo}/issues/${String(issueNum)}`, { token, fetchImpl })
    } catch (err) {
      if (err?.status === 404 || err?.status === 410) {
        skipped.push({ issue: issueNum, reason: err.status === 410 ? 'gone' : 'not-found' })
        continue
      }
      throw err
    }
    if (!issue || typeof issue !== 'object') {
      throw new Error(`Invalid issue response from GitHub API for #${issueNum}`)
    }
    if (issue.pull_request) {
      skipped.push({ issue: issueNum, reason: 'is-pull-request' })
      continue
    }
    if (issue?.state !== 'open') {
      alreadyClosed.push(issueNum)
      continue
    }
    const tipSkipReason = await recheckAtCurrentTip(issueNum)
    if (tipSkipReason) {
      skipped.push({ issue: issueNum, reason: tipSkipReason })
      continue
    }
    const prRefs = (collected.sourcesByIssue[String(issueNum)] || []).filter((s) => s.startsWith('PR #'))
    const refText = prRefs.length > 0 ? `${prRefs.join(', ')} / \`${shortHead}\`` : `\`${shortHead}\``
    const comment = `已随 \`main\`（${refText}）合入修复，自动关闭。如在最新版本仍复现欢迎补充信息重新打开。`
    let commentError = null
    if (!dryRun) {
      // Close first: the explanatory comment only follows a successful close, so a failed or
      // skipped close never leaves a misleading "closed" comment behind. A failed close is
      // recorded and this issue skipped (never retried past the final re-verification).
      try {
        await githubJson(`${base}/repos/${repo}/issues/${String(issueNum)}`, {
          token,
          method: 'PATCH',
          body: { state: 'closed', state_reason: 'completed' },
          fetchImpl,
        })
      } catch (err) {
        const closeError = err?.message || String(err)
        process.stderr.write(`::error::Failed to close #${issueNum}: ${closeError}\n`)
        skipped.push({ issue: issueNum, reason: 'close-failed', error: closeError })
        continue
      }
      try {
        await githubJson(`${base}/repos/${repo}/issues/${String(issueNum)}/comments`, {
          token,
          method: 'POST',
          body: { body: comment },
          fetchImpl,
        })
      } catch (err) {
        commentError = err?.message || String(err)
        process.stderr.write(`::warning::Closed #${issueNum} but failed to post the explanation comment: ${commentError}\n`)
      }
    }
    closed.push({ issue: issueNum, sources: prRefs, dryRun, ...(commentError ? { commentError } : {}) })
  }

  return {
    ...collected,
    closed,
    alreadyClosed,
    skipped,
  }
}

function parseCliArgs(argv) {
  const opts = {
    mode: 'collect',
    baseRef: 'origin/main',
    headRef: 'HEAD',
    repo: DEFAULT_REPO,
    bodyFile: '',
    outFile: '',
    extraIssues: [],
    precomputedIssues: null,
    milestoneIssues: null,
    milestoneBodyFile: '',
    milestoneBaselineFile: '',
    collectFile: '',
    expectedHeadSha: null,
    currentHeadSha: null,
    tipRemote: 'origin',
    tipBranch: 'main',
    releaseMode: '',
    dryRun: false,
    failOnAbort: false,
    allowApiFailure: false,
    json: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`)
      i += 1
      return argv[i]
    }
    if (arg === '--mode') opts.mode = next()
    else if (arg === '--base-ref') opts.baseRef = assertSafeGitRef(next(), 'base-ref')
    else if (arg === '--head-ref') opts.headRef = assertSafeGitRef(next(), 'head-ref')
    else if (arg === '--repo') opts.repo = next()
    else if (arg === '--body-file') opts.bodyFile = next()
    else if (arg === '--out-file') opts.outFile = next()
    else if (arg === '--extra-issues') {
      opts.extraIssues.push(...next().split(/[\s,]+/u).filter(Boolean))
    } else if (arg === '--issues') {
      opts.precomputedIssues = next().split(/[\s,]+/u).filter(Boolean)
    } else if (arg === '--milestone-issues') {
      opts.milestoneIssues = next().split(/[\s,]+/u).filter(Boolean)
    } else if (arg === '--milestone-body-file') opts.milestoneBodyFile = next()
    else if (arg === '--milestone-baseline-file') opts.milestoneBaselineFile = next()
    else if (arg === '--collect-file') opts.collectFile = next()
    else if (arg === '--expected-head-sha') opts.expectedHeadSha = next().trim().toLowerCase()
    else if (arg === '--current-head-sha') opts.currentHeadSha = next().trim().toLowerCase()
    else if (arg === '--tip-remote') opts.tipRemote = next()
    else if (arg === '--tip-branch') opts.tipBranch = next()
    else if (arg === '--release-mode') opts.releaseMode = next()
    else if (arg === '--dry-run') opts.dryRun = true
    else if (arg === '--fail-on-abort') opts.failOnAbort = true
    else if (arg === '--allow-api-failure') opts.allowApiFailure = true
    else if (arg === '--json') opts.json = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return opts
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2))
  if (opts.mode === 'collect') {
    const range = analyzeGitReleaseRange({ baseRef: opts.baseRef, headRef: opts.headRef, repo: opts.repo })
    const result = await collectClosingIssuesForRelease({
      baseRef: opts.baseRef,
      headRef: opts.headRef,
      repo: opts.repo,
      extraIssues: opts.extraIssues,
      allowApiFailure: opts.allowApiFailure,
      range,
    })
    if (opts.milestoneBodyFile) {
      const verifiedMilestone = await verifyCandidateIssuesInRange({
        issueNumbers: extractMilestoneFixesIssues(readFileSync(opts.milestoneBodyFile, 'utf8')),
        collected: result,
        range,
        baseRef: opts.baseRef,
        headRef: opts.headRef,
        repo: opts.repo,
      })
      result.verifiedMilestoneIssues = [...verifiedMilestone].sort((a, b) => a - b)
    }
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    } else {
      process.stdout.write(`${result.issues.join(' ')}\n`)
    }
    return
  }

  if (opts.mode === 'reconcile-body') {
    if (!opts.bodyFile || !opts.outFile) {
      throw new Error('--mode reconcile-body requires --body-file and --out-file')
    }
    const prev = readFileSync(opts.bodyFile, 'utf8')
    const abortRewrite = (reason, warning, extra = {}) => {
      writeFileSync(opts.outFile, prev, 'utf8')
      const summary = { changed: false, aborted: true, reason, ...extra }
      if (opts.failOnAbort) {
        // cut-release must never publish (or auto-merge) a body it could not reconcile.
        process.stderr.write(`::error::Refusing to rewrite the PR body: ${warning}\n`)
        process.exitCode = 1
      } else {
        process.stderr.write(`::warning::Skipping PR body rewrite: ${warning}\n`)
      }
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
      } else {
        process.stdout.write(`changed=false aborted=true reason=${summary.reason}\n`)
      }
    }
    if (opts.expectedHeadSha !== null) {
      // The scan ran against a fixed head SHA; once the PR head moves on, this run's evidence is
      // stale and the newer head's run owns the rewrite.
      const expected = opts.expectedHeadSha
      const current = opts.currentHeadSha || ''
      if (!HEX_SHA_RE.test(expected) || current !== expected) {
        abortRewrite(
          'head-moved',
          `release PR head moved (scanned ${expected || '<missing>'}, latest ${current || '<unknown>'}); leaving it to the run for the newer head.`,
          { expectedHeadSha: expected, currentHeadSha: current },
        )
        return
      }
    }
    let issues
    let milestoneIssues = (opts.milestoneIssues || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0)
    let scannedPrs = 0
    let milestoneAdditions = null
    if (opts.milestoneBaselineFile) {
      milestoneAdditions = await verifyMilestoneFixesAdditions({
        body: prev,
        baselineBody: readFileSync(opts.milestoneBaselineFile, 'utf8'),
        collected: opts.collectFile ? JSON.parse(readFileSync(opts.collectFile, 'utf8')) : null,
        baseRef: opts.baseRef,
        headRef: opts.headRef,
        repo: opts.repo,
      })
      if (!milestoneAdditions.ok) {
        abortRewrite(
          milestoneAdditions.reason,
          `<!-- milestone-fixes --> gained unverified entries (${milestoneAdditions.added.map((n) => `#${n}`).join(', ')}) after the snapshot (${milestoneAdditions.reason}).`,
          { addedMilestoneIssues: milestoneAdditions.added },
        )
        return
      }
      milestoneIssues = [...new Set([...milestoneIssues, ...milestoneAdditions.verified])]
    }
    if (opts.precomputedIssues !== null) {
      issues = opts.precomputedIssues.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0)
    } else {
      const range = analyzeGitReleaseRange({ baseRef: opts.baseRef, headRef: opts.headRef, repo: opts.repo })
      const result = await collectClosingIssuesForRelease({
        baseRef: opts.baseRef,
        headRef: opts.headRef,
        repo: opts.repo,
        extraIssues: opts.extraIssues,
        allowApiFailure: opts.allowApiFailure,
        range,
      })
      issues = result.issues
      scannedPrs = result.scannedPrs.length
      if (opts.milestoneIssues === null) {
        milestoneIssues = [...await verifyCandidateIssuesInRange({
          issueNumbers: extractMilestoneFixesIssues(prev),
          collected: result,
          range,
          baseRef: opts.baseRef,
          headRef: opts.headRef,
          repo: opts.repo,
        })]
      }
    }
    let next
    try {
      next = reconcileAutoFixesBlock(prev, issues, opts.repo, { milestoneIssues })
    } catch (err) {
      if (err?.code !== 'AMBIGUOUS_GENERATED_BLOCK') throw err
      abortRewrite('ambiguous-generated-block', err.message)
      return
    }
    writeFileSync(opts.outFile, next, 'utf8')
    const summary = {
      changed: next !== prev,
      issues,
      milestoneIssues: extractMilestoneFixesIssues(next),
      scannedPrs,
      ...(milestoneAdditions ? { addedMilestoneIssues: milestoneAdditions.added, addedMilestoneVerified: milestoneAdditions.verified } : {}),
    }
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
    } else {
      process.stdout.write(`changed=${summary.changed} issues=${summary.issues.length} scannedPrs=${summary.scannedPrs}\n`)
    }
    return
  }

  if (opts.mode === 'apply-release-markers') {
    if (!opts.bodyFile || !opts.outFile || !['daily', 'stable'].includes(opts.releaseMode)) {
      throw new Error('--mode apply-release-markers requires --body-file, --out-file and --release-mode daily|stable')
    }
    const prev = readFileSync(opts.bodyFile, 'utf8')
    let next
    try {
      next = applyReleaseBodyMarkers(prev, { mode: opts.releaseMode, milestoneIssues: opts.milestoneIssues || [] })
    } catch (err) {
      if (err?.code !== 'AMBIGUOUS_GENERATED_BLOCK') throw err
      process.stderr.write(`::error::Refusing to rewrite the release PR body: ${err.message}\n`)
      process.exitCode = 1
      return
    }
    writeFileSync(opts.outFile, next, 'utf8')
    process.stdout.write(`changed=${next !== prev}\n`)
    return
  }

  if (opts.mode === 'close-on-main') {
    const result = await closeMissedIssuesOnMain({
      baseRef: opts.baseRef,
      headRef: opts.headRef,
      repo: opts.repo,
      dryRun: opts.dryRun,
      resolveCurrentTip: () => resolveRemoteBranchTip({ remote: opts.tipRemote, branch: opts.tipBranch }),
    })
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    } else {
      process.stdout.write(`closed=${result.closed.length} alreadyClosed=${result.alreadyClosed.length} skipped=${result.skipped.length}\n`)
    }
    // Close failures were skipped so the remaining issues still got processed; surface them.
    if (result.skipped.some((s) => s.reason === 'close-failed')) process.exitCode = 1
    return
  }

  throw new Error(`Unsupported --mode: ${opts.mode}`)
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
