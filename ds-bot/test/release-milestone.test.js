import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import * as milestoneGuard from '../../scripts/check-release-milestone.mjs'
import {
  RT_CONTRACT_BASELINE_FILE,
  STYLE_DEBT_FILE,
  UI_GUARD_ENFORCEMENT_FILES,
  compareSemver,
  evaluatePrMergeGuard,
  evaluateReleaseMilestone,
  extractClosingIssueNumbers,
  extractEffectiveClosingIssueNumbers,
  findMilestoneForVersion,
  markdownCodeLineMask,
  parseSemver,
  resolveActiveDevMilestone,
  runPrMergeGuard,
  runReleaseMilestoneCheck,
} from '../../scripts/check-release-milestone.mjs'
import {
  discoverTopLevelTests,
  parseCliArgs,
  parseShardSpec,
  partitionTestFiles,
  runShardFiles,
  selectShardFiles,
} from '../scripts/run-tests-shard.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = join(__dirname, '..')
const REPO_ROOT = join(PLUGIN_ROOT, '..')
const MILESTONE_SCRIPT = join(REPO_ROOT, 'scripts', 'check-release-milestone.mjs')
const SHARD_SCRIPT = join(PLUGIN_ROOT, 'scripts', 'run-tests-shard.mjs')

function makeMockGraphqlPr({
  number,
  repo = 'acme/ds-bot',
  merged = true,
  mergedAt = '2026-11-27T10:00:00Z',
  baseRefName = 'dev',
  mergeCommitSha = null,
  title = 'fix: sample',
  body = '',
  lastEditedAt = null,
  timelineNodes = [],
  editPages = null,
}) {
  return {
    number,
    merged,
    mergedAt,
    baseRefName,
    baseRepository: { nameWithOwner: repo },
    mergeCommit: mergeCommitSha ? { oid: mergeCommitSha } : null,
    title,
    body,
    lastEditedAt,
    timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: timelineNodes },
    _editPages: editPages,
  }
}

function respondGraphqlPrs(rawBody, prsByRepo) {
  const { query, variables } = JSON.parse(rawBody)
  const slug = `${variables.owner}/${variables.name}`.toLowerCase()
  const prMap = prsByRepo[slug] || {}
  if (query.includes('userContentEdits')) {
    const pr = prMap[variables.number]
    const pages = pr?._editPages || [{ pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }]
    const pageIdx = variables.after ? Number(String(variables.after).replace('e-cursor-', '')) : 0
    const page = pages[pageIdx] || { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }
    return { data: { repository: { pullRequest: { userContentEdits: page } } } }
  }
  const repository = {}
  const errors = []
  for (const m of query.matchAll(/pr_(\d+):\s*pullRequest\(number:\s*(\d+)\)/gu)) {
    const num = Number(m[2])
    const alias = `pr_${m[1]}`
    const fixture = prMap[num]
    if (!fixture) {
      repository[alias] = null
      errors.push({ type: 'NOT_FOUND', path: ['repository', alias], message: `PR #${num} not found` })
    } else {
      const { _editPages, ...node } = fixture
      repository[alias] = node
    }
  }
  return errors.length > 0 ? { data: { repository }, errors } : { data: { repository } }
}

function readReqBody(req) {
  return new Promise((resolve) => {
    let data = ''
    req.on('data', (chunk) => { data += chunk.toString('utf8') })
    req.on('end', () => resolve(data))
  })
}

describe('release milestone gate', () => {
  it('parses and compares semver versions numerically including v0.4.2 vs v0.4.10 and prereleases', () => {
    assert.equal(parseSemver('v0.4.2').version, '0.4.2')
    assert.equal(parseSemver('0.4.2').tag, 'v0.4.2')
    assert.equal(parseSemver('0.4.2-rc.1').prerelease, true)
    assert.equal(parseSemver('not-a-version'), null)
    assert.equal(parseSemver('0.4.'), null)

    assert.equal(compareSemver('v0.4.1', 'v0.4.2'), -1)
    assert.equal(compareSemver('v0.4.2', 'v0.4.10'), -1)
    assert.equal(compareSemver('v0.4.10', 'v0.4.2'), 1)
    assert.equal(compareSemver('0.4.2', 'v0.4.2'), 0)
    assert.equal(compareSemver('0.4.2-rc.1', '0.4.2'), -1)
    assert.equal(compareSemver('0.4.2-rc.2', '0.4.2-rc.10'), -1)
    assert.equal(compareSemver('0.5.0', '0.4.99'), 1)

    const active = resolveActiveDevMilestone('0.4.1', [
      { number: 10, title: 'v0.4.10', state: 'open', open_issues: 1 },
      { number: 4, title: 'v0.4.2', state: 'open', open_issues: 2 },
    ])
    assert.equal(active?.parsed.tag, 'v0.4.2')
  })

  it('extracts GitHub closing keywords accurately while ignoring cross-repo issues', () => {
    const text = 'Fixes #123, closes: #456, Resolves Fei-Craft/DS-Bot#789, fix other/repo#999, mentions #111'
    assert.deepEqual([...extractClosingIssueNumbers(text, 'Fei-Craft/DS-Bot')].sort((a, b) => a - b), [123, 456, 789])
  })

  it('finds milestones matching vX.Y.Z or bare X.Y.Z', () => {
    const milestones = [
      { number: 1, title: 'v0.4.1', state: 'open', open_issues: 0 },
      { number: 2, title: '0.4.2', state: 'open', open_issues: 0 },
    ]
    assert.equal(findMilestoneForVersion(milestones, '0.4.1')?.number, 1)
    assert.equal(findMilestoneForVersion(milestones, 'v0.4.2')?.number, 2)
    assert.equal(findMilestoneForVersion(milestones, 'v0.4.3'), null)
  })

  it('fails when the target Milestone does not exist or has open issues/PRs', () => {
    const missing = evaluateReleaseMilestone({
      targetVersion: 'v0.4.2',
      milestones: [{ number: 1, title: 'v0.4.1', state: 'open', open_issues: 0 }],
    })
    assert.equal(missing.ok, false)
    assert.equal(missing.reason, 'milestone-not-found')

    const withOpen = evaluateReleaseMilestone({
      targetVersion: 'v0.4.2',
      milestones: [{ number: 4, title: 'v0.4.2', state: 'open', open_issues: 2, closed_issues: 3 }],
      openItems: [
        { number: 2401, title: 'Fix installer check', state: 'open', html_url: 'https://github.com/Fei-Craft/DS-Bot/issues/2401' },
        { number: 2405, title: 'Implement feature X', state: 'open', pull_request: {}, html_url: 'https://github.com/Fei-Craft/DS-Bot/pull/2405' },
      ],
    })
    assert.equal(withOpen.ok, false)
    assert.equal(withOpen.reason, 'open-items-remaining')
    assert.equal(withOpen.blockingItems.length, 2)
    assert.match(withOpen.message, /\[Issue\] #2401 Fix installer check/u)
    assert.match(withOpen.message, /\[PR\] #2405 Implement feature X/u)

    // Fail-closed when open_issues > 0 and openItems is omitted.
    const noList = evaluateReleaseMilestone({
      targetVersion: 'v0.4.2',
      milestones: [{ number: 4, title: 'v0.4.2', state: 'open', open_issues: 1 }],
      openItems: null,
    })
    assert.equal(noList.ok, false)
    assert.equal(noList.reason, 'open-items-remaining')
  })

  it('exempts open issues already fixed in dev (pending merge to main) while still blocking unmerged PRs and unfixed issues', () => {
    const allFixedInDev = evaluateReleaseMilestone({
      targetVersion: 'v0.4.2',
      milestones: [{ number: 4, title: 'v0.4.2', state: 'open', open_issues: 2, closed_issues: 3 }],
      openItems: [
        { number: 2500, title: 'release: v0.4.2', state: 'open', pull_request: {} },
        { number: 2401, title: 'Already fixed on dev', state: 'open', html_url: 'https://github.com/Fei-Craft/DS-Bot/issues/2401' },
      ],
      ignorePrNumber: 2500,
      resolvedIssueNumbers: [2401],
    })
    assert.equal(allFixedInDev.ok, true)
    assert.equal(allFixedInDev.resolvedPendingMain.length, 1)
    assert.match(allFixedInDev.message, /will auto-close on merge to main/u)

    // Even if a PR number appears in resolvedIssueNumbers, unmerged PRs are never exempted.
    const unmergedPrStillBlocks = evaluateReleaseMilestone({
      targetVersion: 'v0.4.2',
      milestones: [{ number: 4, title: 'v0.4.2', state: 'open', open_issues: 1 }],
      openItems: [
        { number: 2405, title: 'Open feature PR', state: 'open', pull_request: {} },
      ],
      resolvedIssueNumbers: [2405],
    })
    assert.equal(unmergedPrStillBlocks.ok, false)
    assert.equal(unmergedPrStillBlocks.blockingItems[0].number, 2405)
  })

  it('ignores the release PR itself via ignorePrNumber and allows clean, closed, hotfix, prerelease, or allowOpen runs', () => {
    const onlySelfPr = evaluateReleaseMilestone({
      targetVersion: 'v0.4.2',
      milestones: [{ number: 4, title: 'v0.4.2', state: 'open', open_issues: 1, closed_issues: 8 }],
      openItems: [
        { number: 2500, title: 'release: v0.4.2', state: 'open', pull_request: {} },
      ],
      ignorePrNumber: 2500,
    })
    assert.equal(onlySelfPr.ok, true)
    assert.equal(onlySelfPr.reason, 'milestone-clean')

    // Closed milestone with 0 open items passes.
    const closedClean = evaluateReleaseMilestone({
      targetVersion: 'v0.4.2',
      milestones: [{ number: 4, title: 'v0.4.2', state: 'closed', open_issues: 0, closed_issues: 12 }],
      openItems: [],
    })
    assert.equal(closedClean.ok, true)

    // Prerelease and hotfix skip strict milestone gate.
    assert.equal(evaluateReleaseMilestone({ targetVersion: 'v0.4.2-rc.1', milestones: [] }).skipped, true)
    assert.equal(evaluateReleaseMilestone({ targetVersion: 'v0.4.2', milestones: [], hotfix: true }).skipped, true)

    // allowOpen allows open items with warning.
    const allowed = evaluateReleaseMilestone({
      targetVersion: 'v0.4.2',
      milestones: [{ number: 4, title: 'v0.4.2', state: 'open', open_issues: 1 }],
      openItems: [{ number: 2410, title: 'Unfinished bug', state: 'open' }],
      allowOpen: true,
    })
    assert.equal(allowed.ok, true)
    assert.equal(allowed.allowedOpen, true)
  })

  it('blocks PRs with needs-product-ok and blocks dev PRs with a future Milestone ahead of the active dev Milestone', () => {
    const openMilestones = [
      { number: 1, title: 'v0.3.9', state: 'open', open_issues: 0 },
      { number: 2, title: 'v0.4.0', state: 'open', open_issues: 0 },
      { number: 5, title: 'v0.4.1', state: 'open', open_issues: 0 },
      { number: 4, title: 'v0.4.2', state: 'open', open_issues: 2 },
      { number: 6, title: 'v0.4.3', state: 'open', open_issues: 1 },
    ]

    const active = resolveActiveDevMilestone('0.4.1', openMilestones)
    assert.equal(active?.parsed.tag, 'v0.4.2')

    const okDev = evaluatePrMergeGuard({
      baseRef: 'dev',
      labels: ['agent/antigravity', 'review/approved'],
      prMilestoneTitle: 'v0.4.2',
      currentVersion: '0.4.1',
      milestones: openMilestones,
    })
    assert.equal(okDev.ok, true)
    assert.equal(okDev.activeMilestone, 'v0.4.2')

    const futureDev = evaluatePrMergeGuard({
      baseRef: 'dev',
      labels: ['agent/antigravity'],
      prMilestoneTitle: 'v0.4.3',
      currentVersion: '0.4.1',
      milestones: openMilestones,
    })
    assert.equal(futureDev.ok, false)
    assert.equal(futureDev.blockedByFutureMilestone, true)
    assert.equal(futureDev.blockedByProductOk, false)
    assert.match(futureDev.summary, /v0\.4\.3.*v0\.4\.2/u)

    const needsProductOk = evaluatePrMergeGuard({
      baseRef: 'dev',
      labels: [{ name: 'needs-product-ok' }],
      prMilestoneTitle: 'v0.4.2',
      currentVersion: '0.4.1',
      milestones: openMilestones,
    })
    assert.equal(needsProductOk.ok, false)
    assert.equal(needsProductOk.blockedByProductOk, true)
    assert.equal(needsProductOk.blockedByFutureMilestone, false)

    const bothBlocked = evaluatePrMergeGuard({
      baseRef: 'dev',
      labels: ['needs-product-ok'],
      prMilestoneTitle: 'v0.4.3',
      currentVersion: '0.4.1',
      milestones: openMilestones,
    })
    assert.equal(bothBlocked.ok, false)
    assert.equal(bothBlocked.reasons.length, 2)

    const mainPrOk = evaluatePrMergeGuard({
      baseRef: 'main',
      labels: [],
      prMilestoneTitle: 'v0.4.3',
      currentVersion: '0.4.1',
      milestones: openMilestones,
    })
    assert.equal(mainPrOk.ok, true)

    // UI composer-slot allowlist expansion and debt increases are blocked without ui-slot-approved.
    const baseAllowlist = {
      allowed: { desktopComposerRoot: { 'component:CardDock': 2, 'component:Composer': 1 } },
      forbiddenLegacy: { desktopComposerRoot: { 'dock:todo:component:TodoDock': 1 } },
    }
    const expandedAllowlist = {
      allowed: { desktopComposerRoot: { 'component:CardDock': 2, 'component:Composer': 1, 'dock:progress:component:ProgressBar': 1 } },
      forbiddenLegacy: { desktopComposerRoot: { 'dock:todo:component:TodoDock': 1 } },
    }
    const raisedCountAllowlist = {
      allowed: { desktopComposerRoot: { 'component:CardDock': 3, 'component:Composer': 1 } },
      forbiddenLegacy: {},
    }
    const shrunkAllowlist = {
      allowed: { desktopComposerRoot: { 'component:CardDock': 2, 'component:Composer': 1 } },
      forbiddenLegacy: {},
    }

    const blockedExpand = evaluatePrMergeGuard({
      baseRef: 'dev',
      labels: [],
      prMilestoneTitle: 'v0.4.2',
      currentVersion: '0.4.1',
      milestones: openMilestones,
      uiGuard: {
        changedFiles: ['ds-bot/test/composer-slot-allowlist.json'],
        allowlistTouched: true,
        baseAllowlist,
        headAllowlist: expandedAllowlist,
      },
    })
    assert.equal(blockedExpand.ok, false)
    assert.equal(blockedExpand.blockedByUiGuard, true)
    assert.match(blockedExpand.summary, /ProgressBar/)

    const blockedCountRaise = evaluatePrMergeGuard({
      baseRef: 'dev',
      labels: [],
      prMilestoneTitle: 'v0.4.2',
      currentVersion: '0.4.1',
      milestones: openMilestones,
      uiGuard: {
        changedFiles: ['ds-bot/test/composer-slot-allowlist.json'],
        allowlistTouched: true,
        baseAllowlist,
        headAllowlist: raisedCountAllowlist,
      },
    })
    assert.equal(blockedCountRaise.ok, false)
    assert.match(blockedCountRaise.summary, /2->3/)

    // Missing base allowlist with non-empty head fails closed without ui-slot-approved.
    const missingBaseBlocked = evaluatePrMergeGuard({
      baseRef: 'dev',
      labels: [],
      prMilestoneTitle: 'v0.4.2',
      currentVersion: '0.4.1',
      milestones: openMilestones,
      uiGuard: {
        changedFiles: ['ds-bot/test/composer-slot-allowlist.json'],
        allowlistTouched: true,
        baseAllowlist: null,
        headAllowlist: expandedAllowlist,
      },
    })
    assert.equal(missingBaseBlocked.ok, false)

    // Shrinking forbiddenLegacy passes without extra labels.
    const shrunkOk = evaluatePrMergeGuard({
      baseRef: 'dev',
      labels: [],
      prMilestoneTitle: 'v0.4.2',
      currentVersion: '0.4.1',
      milestones: openMilestones,
      uiGuard: {
        changedFiles: ['ds-bot/test/composer-slot-allowlist.json'],
        allowlistTouched: true,
        baseAllowlist,
        headAllowlist: shrunkAllowlist,
      },
    })
    assert.equal(shrunkOk.ok, true)

    // Explicit maintainer ui-slot-approved label unblocks an intentional slot addition.
    const approvedExpand = evaluatePrMergeGuard({
      baseRef: 'dev',
      labels: ['ui-slot-approved'],
      prMilestoneTitle: 'v0.4.2',
      currentVersion: '0.4.1',
      milestones: openMilestones,
      uiGuard: {
        changedFiles: ['ds-bot/test/composer-slot-allowlist.json'],
        allowlistTouched: true,
        baseAllowlist,
        headAllowlist: expandedAllowlist,
      },
    })
    assert.equal(approvedExpand.ok, true)

    // Increasing UI architecture debt is blocked; lowering debt passes.
    const baseDebt = { dialogs: { 'app/ui/src/a.js': { "role:'dialog'": 1 } } }
    const higherDebt = { dialogs: { 'app/ui/src/a.js': { "role:'dialog'": 2 } } }
    const lowerDebt = { dialogs: {} }
    const blockedDebt = evaluatePrMergeGuard({
      baseRef: 'dev',
      labels: [],
      prMilestoneTitle: 'v0.4.2',
      currentVersion: '0.4.1',
      milestones: openMilestones,
      uiGuard: {
        changedFiles: ['ds-bot/test/ui-architecture-debt.json'],
        debtTouched: true,
        baseDebt,
        headDebt: higherDebt,
      },
    })
    assert.equal(blockedDebt.ok, false)
    assert.equal(blockedDebt.blockedByUiGuard, true)

    const loweredDebtOk = evaluatePrMergeGuard({
      baseRef: 'dev',
      labels: [],
      prMilestoneTitle: 'v0.4.2',
      currentVersion: '0.4.1',
      milestones: openMilestones,
      uiGuard: {
        changedFiles: ['ds-bot/test/ui-architecture-debt.json'],
        debtTouched: true,
        baseDebt,
        headDebt: lowerDebt,
      },
    })
    assert.equal(loweredDebtOk.ok, true)

    // Symmetric style-debt baseline guard: raising counts blocks without ui-slot-approved; lowering passes freely.
    const baseStyleDebt = { importants: { 'styles.js': { '!important': 65 } } }
    const higherStyleDebt = { importants: { 'styles.js': { '!important': 66 } } }
    const lowerStyleDebt = { importants: { 'styles.js': { '!important': 60 } } }
    const blockedStyleDebt = evaluatePrMergeGuard({
      baseRef: 'dev',
      labels: [],
      prMilestoneTitle: 'v0.4.2',
      currentVersion: '0.4.1',
      milestones: openMilestones,
      uiGuard: {
        changedFiles: ['ds-bot/test/style-debt.json'],
        styleDebtTouched: true,
        baseStyleDebt,
        headStyleDebt: higherStyleDebt,
      },
    })
    assert.equal(blockedStyleDebt.ok, false)
    assert.equal(blockedStyleDebt.reasons[0].code, 'style-debt-increase')

    const loweredStyleDebtOk = evaluatePrMergeGuard({
      baseRef: 'dev',
      labels: [],
      prMilestoneTitle: 'v0.4.2',
      currentVersion: '0.4.1',
      milestones: openMilestones,
      uiGuard: {
        changedFiles: ['ds-bot/test/style-debt.json'],
        styleDebtTouched: true,
        baseStyleDebt,
        headStyleDebt: lowerStyleDebt,
      },
    })
    assert.equal(loweredStyleDebtOk.ok, true)

    const approvedStyleDebtOk = evaluatePrMergeGuard({
      baseRef: 'dev',
      labels: ['ui-slot-approved'],
      prMilestoneTitle: 'v0.4.2',
      currentVersion: '0.4.1',
      milestones: openMilestones,
      uiGuard: {
        changedFiles: ['ds-bot/test/style-debt.json'],
        styleDebtTouched: true,
        baseStyleDebt,
        headStyleDebt: higherStyleDebt,
      },
    })
    assert.equal(approvedStyleDebtOk.ok, true)

    // Standalone modification or rename of ANY enforcement file (including app mirror or workflow) requires ui-slot-approved.
    for (const fileEntry of [
      'ds-bot/scripts/composer-slot-guard.mjs',
      'app/test/composer-slot-guard.test.mjs',
      { filename: 'app/test/renamed-guard.mjs', previous_filename: 'app/test/composer-slot-guard.test.mjs' },
      '.github/workflows/pr-merge-guard.yml',
      'scripts/check-release-milestone.mjs',
      'ds-bot/scripts/ui-architecture-guard.mjs',
      'ds-bot/scripts/style-debt.mjs',
      'ds-bot/scripts/lib/acorn.mjs',
      'ds-bot/scripts/lib/ast-facts.mjs',
      'ds-bot/test/ui-architecture-guard.test.js',
      'ds-bot/test/style-debt.test.js',
    ]) {
      const blockedEnforcement = evaluatePrMergeGuard({
        baseRef: 'dev',
        labels: [],
        prMilestoneTitle: 'v0.4.2',
        currentVersion: '0.4.1',
        milestones: openMilestones,
        uiGuard: { changedFiles: [fileEntry] },
      })
      assert.equal(blockedEnforcement.ok, false)
      assert.equal(blockedEnforcement.reasons[0].code, 'ui-guard-enforcement-modified')
    }

    // Truncated GitHub PR file list (>3000 files) fails closed even with ui-slot-approved.
    const truncatedBlocked = evaluatePrMergeGuard({
      baseRef: 'dev',
      labels: ['ui-slot-approved'],
      prMilestoneTitle: 'v0.4.2',
      currentVersion: '0.4.1',
      milestones: openMilestones,
      uiGuard: { changedFiles: ['README.md'], truncatedFileList: true },
    })
    assert.equal(truncatedBlocked.ok, false)
    assert.equal(truncatedBlocked.reasons[0].code, 'ui-guard-file-list-truncated')

    // Non-maintainer (unverified) ui-slot-approved label does not bypass the guard.
    const unverifiedLabelBlocked = evaluatePrMergeGuard({
      baseRef: 'dev',
      labels: ['ui-slot-approved'],
      prMilestoneTitle: 'v0.4.2',
      currentVersion: '0.4.1',
      milestones: openMilestones,
      uiGuard: {
        changedFiles: ['ds-bot/test/composer-slot-allowlist.json'],
        allowlistTouched: true,
        baseAllowlist,
        headAllowlist: expandedAllowlist,
        uiSlotApprovedVerified: false,
      },
    })
    assert.equal(unverifiedLabelBlocked.ok, false)

    // Non-integer / negative / array-surface / invalid counts in allowlist or debt fail closed even with ui-slot-approved.
    for (const badHead of [
      { allowed: { desktopComposerRoot: { 'component:CardDock': '2' } }, forbiddenLegacy: {} },
      { allowed: { desktopComposerRoot: { 'component:CardDock': -1 } }, forbiddenLegacy: {} },
      { allowed: { desktopComposerRoot: ['component:CardDock'] }, forbiddenLegacy: {} },
    ]) {
      const invalidCountBlocked = evaluatePrMergeGuard({
        baseRef: 'dev',
        labels: ['ui-slot-approved'],
        prMilestoneTitle: 'v0.4.2',
        currentVersion: '0.4.1',
        milestones: openMilestones,
        uiGuard: {
          changedFiles: ['ds-bot/test/composer-slot-allowlist.json'],
          allowlistTouched: true,
          baseAllowlist,
          headAllowlist: badHead,
          uiSlotApprovedVerified: true,
        },
      })
      assert.equal(invalidCountBlocked.ok, false)
      assert.match(invalidCountBlocked.summary, /invalid counts/)
    }

    const invalidDebtBlocked = evaluatePrMergeGuard({
      baseRef: 'dev',
      labels: ['ui-slot-approved'],
      prMilestoneTitle: 'v0.4.2',
      currentVersion: '0.4.1',
      milestones: openMilestones,
      uiGuard: {
        changedFiles: ['ds-bot/test/ui-architecture-debt.json'],
        debtTouched: true,
        baseDebt,
        headDebt: { dialogs: { 'app/ui/src/a.js': { "role:'dialog'": -2 } } },
        uiSlotApprovedVerified: true,
      },
    })
    assert.equal(invalidDebtBlocked.ok, false)
    assert.match(invalidDebtBlocked.summary, /invalid counts/)
  })

  it('verifies HTTP pagination, same-origin guard, dev-fixed issue detection, fork restricted-token fallback, and CLI exit codes', async (t) => {
    // Create a tiny temp git repo with origin/main and origin/dev containing "Fixes #201" + a merged PR commit.
    const gitDir = mkdtempSync(join(tmpdir(), 'dsb-milestone-git-'))
    t.after(() => rmSync(gitDir, { recursive: true, force: true }))
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
    }
    const git = (args) => {
      const res = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: gitDir, encoding: 'utf8', env: gitEnv })
      assert.equal(res.status, 0, res.stderr)
      return res.stdout.trim()
    }
    git(['init', '-b', 'dev'])
    git(['config', 'user.email', 'test@example.com'])
    git(['config', 'user.name', 'Test'])
    writeFileSync(join(gitDir, 'a.txt'), 'v1\n')
    git(['add', '.'])
    git(['commit', '-m', 'Merge pull request #400 from Fei-Craft/fix/old-reopened'])
    const oldMainPrSha = git(['rev-parse', 'HEAD'])
    git(['update-ref', 'refs/remotes/origin/main', oldMainPrSha])
    writeFileSync(join(gitDir, 'a.txt'), 'v2\n')
    git(['add', '.'])
    git(['commit', '-m', 'fix(core): resolve bug\n\nFixes #201'])
    writeFileSync(join(gitDir, 'b.txt'), 'v3\n')
    git(['add', '.'])
    git(['commit', '-m', 'Merge pull request #500 from Fei-Craft/fix/issue-202'])
    const mergedPrSha = git(['rev-parse', 'HEAD'])
    git(['update-ref', 'refs/remotes/origin/dev', mergedPrSha])

    const serverPrs = {
      'acme/reopened': {
        400: makeMockGraphqlPr({
          number: 400,
          repo: 'acme/reopened',
          mergedAt: '2026-11-01T10:00:00Z',
          mergeCommitSha: oldMainPrSha,
          title: 'fix: earlier fix already shipped in main',
          body: 'Fixes #203',
        }),
      },
      'acme/ds-bot': {
        500: makeMockGraphqlPr({
          number: 500,
          repo: 'acme/ds-bot',
          mergedAt: '2026-11-27T10:00:00Z',
          mergeCommitSha: mergedPrSha,
          title: 'fix: resolve 202',
          body: 'Fixes #202',
        }),
      },
    }

    const server = createServer(async (req, res) => {
      res.setHeader('connection', 'close')
      const url = new URL(req.url, 'http://127.0.0.1')
      if (req.method === 'POST' && url.pathname === '/graphql') {
        const body = await readReqBody(req)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(respondGraphqlPrs(body, serverPrs)))
        return
      }
      if (url.pathname === '/repos/acme/reopened/milestones') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([{ number: 7, title: 'v0.4.2', state: 'open', open_issues: 1, closed_issues: 0 }]))
        return
      }
      if (url.pathname === '/repos/acme/reopened/issues') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([
          { number: 203, title: 'Reopened regression', state: 'open', html_url: 'https://example.test/issues/203' },
        ]))
        return
      }
      if (url.pathname === '/repos/acme/reopened/issues/203/timeline') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([
          {
            event: 'cross-referenced',
            source: {
              issue: {
                number: 400,
                state: 'closed',
                pull_request: { url: 'https://example.test/pull/400' },
                repository: { full_name: 'acme/reopened' },
              },
            },
          },
        ]))
        return
      }
      if (url.pathname === '/repos/acme/reopened/pulls/400') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          number: 400,
          merged: true,
          merged_at: '2026-11-01T10:00:00Z',
          merge_commit_sha: oldMainPrSha,
          base: { ref: 'dev' },
          title: 'fix: earlier fix already shipped in main',
          body: 'Fixes #203',
        }))
        return
      }
      if (url.pathname === '/repos/acme/rate-limited/milestones') {
        res.writeHead(403, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ message: 'Resource not accessible by integration' }))
        return
      }
      if (url.pathname === '/repos/acme/cross-origin/milestones') {
        res.writeHead(200, {
          'content-type': 'application/json',
          link: '<https://evil.example/steal-token>; rel="next"',
        })
        res.end(JSON.stringify([]))
        return
      }
      if (url.pathname === '/repos/acme/ds-bot/milestones') {
        const page = url.searchParams.get('page') || '1'
        if (page === '1') {
          const next = `http://127.0.0.1:${String(server.address().port)}/repos/acme/ds-bot/milestones?state=all&per_page=100&page=2`
          res.writeHead(200, { 'content-type': 'application/json', link: `<${next}>; rel="next"` })
          res.end(JSON.stringify([
            { number: 1, title: 'v0.4.1', state: 'open', open_issues: 0, closed_issues: 5 },
          ]))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([
          { number: 2, title: 'v0.4.2', state: 'open', open_issues: 3, closed_issues: 3 },
          { number: 3, title: 'v0.4.3', state: 'open', open_issues: 2, closed_issues: 0 },
        ]))
        return
      }
      if (url.pathname === '/repos/acme/ds-bot/issues') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([
          { number: 99, title: 'release: v0.4.2', state: 'open', pull_request: {}, html_url: 'https://example.test/pull/99' },
          { number: 201, title: 'Fixed via commit in dev', state: 'open', html_url: 'https://example.test/issues/201' },
          { number: 202, title: 'Fixed via PR body merged to dev', state: 'open', html_url: 'https://example.test/issues/202' },
        ]))
        return
      }
      if (url.pathname === '/repos/acme/ds-bot/issues/202/timeline') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([
          {
            event: 'cross-referenced',
            source: {
              issue: {
                number: 500,
                state: 'closed',
                pull_request: { url: 'https://example.test/pull/500' },
                repository: { full_name: 'acme/ds-bot' },
              },
            },
          },
        ]))
        return
      }
      if (url.pathname === '/repos/acme/ds-bot/pulls/500') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          number: 500,
          merged: true,
          merged_at: '2026-11-27T10:00:00Z',
          merge_commit_sha: mergedPrSha,
          base: { ref: 'dev' },
          title: 'fix: resolve 202',
          body: 'Fixes #202',
        }))
        return
      }
      if (url.pathname === '/repos/acme/ds-bot/pulls/123') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          number: 123,
          state: 'open',
          changed_files: 1,
          base: { ref: 'dev' },
          head: { sha: 'deadbeef'.repeat(5) },
          labels: [{ name: 'agent/antigravity' }],
          milestone: { title: 'v0.4.3' },
        }))
        return
      }
      if (url.pathname === '/repos/acme/ds-bot/pulls/123/files') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([{ filename: 'README.md', status: 'modified' }]))
        return
      }
      res.writeHead(404)
      res.end('{}')
    })

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => {
      server.closeAllConnections?.()
      server.close()
    })
    const apiBase = `http://127.0.0.1:${String(server.address().port)}`

    // Without headRef, issues #201 and #202 + PR #99 all block.
    const blocked = await runReleaseMilestoneCheck({
      version: 'v0.4.2',
      repo: 'acme/ds-bot',
      apiBase,
    })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.blockingItems.length, 3)

    // With headRef=origin/dev + ignorePrNumber=99: #201 is cleared via git log Fixes #201 and #202 via timeline merged PR #500.
    const passedViaDevFixes = await runReleaseMilestoneCheck({
      version: 'v0.4.2',
      repo: 'acme/ds-bot',
      apiBase,
      ignorePrNumber: 99,
      baseRef: 'origin/main',
      headRef: 'origin/dev',
      cwd: gitDir,
    })
    assert.equal(passedViaDevFixes.ok, true, passedViaDevFixes.message)
    assert.deepEqual(passedViaDevFixes.resolvedPendingMain.map(i => i.number), [201, 202])

    // Reopened issue #203 whose only merged PR (#400) is ALREADY an ancestor of origin/main must NOT be exempted.
    const reopenedBlocked = await runReleaseMilestoneCheck({
      version: 'v0.4.2',
      repo: 'acme/reopened',
      apiBase,
      baseRef: 'origin/main',
      headRef: 'origin/dev',
      cwd: gitDir,
    })
    assert.equal(reopenedBlocked.ok, false)
    assert.deepEqual(reopenedBlocked.blockingItems.map(i => i.number), [203])
    assert.deepEqual(reopenedBlocked.resolvedPendingMain, [])

    // Cross-origin pagination Link header must fail closed without forwarding Authorization.
    await assert.rejects(
      runReleaseMilestoneCheck({
        version: 'v0.4.2',
        repo: 'acme/cross-origin',
        apiBase,
        token: 'placeholder-token-for-test',
      }),
      /cross-origin/u,
    )

    // Fork PR with non-empty restricted token skips cleanly when allowMissingToken is true and GitHub returns 403.
    const forkSkip = await runReleaseMilestoneCheck({
      version: 'v0.4.2',
      repo: 'acme/rate-limited',
      apiBase,
      token: 'restricted-fork-token-placeholder',
      allowMissingToken: true,
    })
    assert.equal(forkSkip.ok, true)
    assert.equal(forkSkip.skipped, true)
    assert.equal(forkSkip.reason, 'restricted-token')

    // PR guard via HTTP API blocks future Milestone v0.4.3 when active dev milestone is v0.4.2.
    const prGuard = await runPrMergeGuard({
      prNumber: 123,
      currentVersion: '0.4.1',
      repo: 'acme/ds-bot',
      apiBase,
    })
    assert.equal(prGuard.ok, false)
    assert.equal(prGuard.blockedByFutureMilestone, true)

    // CLI contract (must spawn asynchronously so the in-process mock HTTP server stays responsive).
    const runCli = (args, cwd = PLUGIN_ROOT) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [MILESTONE_SCRIPT, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
      child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
      child.once('error', reject)
      child.once('close', (status) => { resolve({ status, stdout, stderr }) })
    })

    const cliFail = await runCli(['--version', 'v0.4.2', '--repo', 'acme/ds-bot', '--api-base', apiBase])
    assert.equal(cliFail.status, 1)
    assert.match(cliFail.stderr, /#99 release: v0\.4\.2/u)

    const cliOk = await runCli([
      '--version', 'v0.4.2',
      '--repo', 'acme/ds-bot',
      '--api-base', apiBase,
      '--ignore-pr', '99',
      '--base-ref', 'origin/main',
      '--head-ref', 'origin/dev',
    ], gitDir)
    assert.equal(cliOk.status, 0, cliOk.stderr)
    assert.match(cliOk.stdout, /passed/u)
  })

  it('supports daily release train mode: allows open non-blocker milestone items, blocks on release-blocker/P0, and exempts fixes in dev', async () => {
    // Pure unit checks for dailyTrain mode
    const noMilestonePass = evaluateReleaseMilestone({
      targetVersion: 'v0.4.9',
      milestones: [],
      openItems: [],
      releaseBlockerItems: [],
      dailyTrain: true,
    })
    assert.equal(noMilestonePass.ok, true)
    assert.equal(noMilestonePass.reason, 'daily-train-clean')

    const nonBlockerMilestonePass = evaluateReleaseMilestone({
      targetVersion: 'v0.4.3',
      milestones: [{ number: 4, title: 'v0.4.3', state: 'open', open_issues: 2 }],
      openItems: [
        { number: 2432, title: 'Feature tracking', state: 'open', labels: [{ name: 'enhancement' }] },
        { number: 2501, title: 'Draft PR', state: 'open', pull_request: {}, labels: [{ name: 'P2' }] },
      ],
      releaseBlockerItems: [],
      dailyTrain: true,
    })
    assert.equal(nonBlockerMilestonePass.ok, true)
    assert.equal(nonBlockerMilestonePass.reason, 'daily-train-clean')

    const p0AndBlockerFail = evaluateReleaseMilestone({
      targetVersion: 'v0.4.3',
      milestones: [{ number: 4, title: 'v0.4.3', state: 'open', open_issues: 2 }],
      openItems: [
        { number: 2432, title: 'Feature tracking', state: 'open', labels: [{ name: 'enhancement' }] },
        { number: 2600, title: 'Crash on launch', state: 'open', labels: [{ name: 'P0' }] },
      ],
      releaseBlockerItems: [
        { number: 2601, title: 'Data loss on save', state: 'open', labels: [{ name: 'release-blocker' }] },
      ],
      dailyTrain: true,
    })
    assert.equal(p0AndBlockerFail.ok, false)
    assert.equal(p0AndBlockerFail.reason, 'release-blockers-remaining')
    assert.deepEqual(p0AndBlockerFail.blockingItems.map(i => i.number), [2600, 2601])

    const resolvedBlockerPass = evaluateReleaseMilestone({
      targetVersion: 'v0.4.3',
      milestones: [{ number: 4, title: 'v0.4.3', state: 'open', open_issues: 1 }],
      openItems: [
        { number: 2600, title: 'Crash on launch', state: 'open', labels: [{ name: 'P0' }] },
      ],
      releaseBlockerItems: [
        { number: 2601, title: 'Data loss on save', state: 'open', labels: [{ name: 'release-blocker' }] },
      ],
      resolvedIssueNumbers: [2600, 2601],
      dailyTrain: true,
    })
    assert.equal(resolvedBlockerPass.ok, true)
    assert.deepEqual(resolvedBlockerPass.resolvedPendingMain.map(i => i.number), [2600, 2601])

    // Open PR labeled release-blocker is never exempted by resolvedIssueNumbers, is ignored only via ignorePrNumber,
    // and duplicate issue entries across openItems + releaseBlockerItems are deduplicated cleanly.
    const blockerPrAndDedup = evaluateReleaseMilestone({
      targetVersion: 'v0.4.3',
      milestones: [{ number: 4, title: 'v0.4.3', state: 'open', open_issues: 1 }],
      openItems: [
        { number: 2601, title: 'Data loss on save', state: 'open', labels: [{ name: 'release-blocker' }, { name: 'P0' }] },
      ],
      releaseBlockerItems: [
        { number: 2601, title: 'Data loss on save', state: 'open', labels: [{ name: 'release-blocker' }] },
        { number: 2602, title: 'Blocking PR', state: 'open', pull_request: {}, labels: [{ name: 'release-blocker' }] },
        { number: 2699, title: 'Self release PR', state: 'open', pull_request: {}, labels: [{ name: 'release-blocker' }] },
      ],
      ignorePrNumber: 2699,
      resolvedIssueNumbers: [2602],
      dailyTrain: true,
    })
    assert.equal(blockerPrAndDedup.ok, false)
    assert.deepEqual(blockerPrAndDedup.blockingItems.map(i => i.number), [2601, 2602])

    // --allow-open reports warning without failing under dailyTrain.
    const allowedWarning = evaluateReleaseMilestone({
      targetVersion: 'v0.4.3',
      milestones: [],
      openItems: [],
      releaseBlockerItems: [
        { number: 2601, title: 'Data loss on save', state: 'open', labels: [{ name: 'release-blocker' }] },
      ],
      allowOpen: true,
      dailyTrain: true,
    })
    assert.equal(allowedWarning.ok, true)
    assert.equal(allowedWarning.allowedOpen, true)
    assert.equal(allowedWarning.reason, 'release-blockers-allowed')

    // HTTP + CLI integration check with mock GitHub API
    let blockerList = [{ number: 3001, title: 'Critical blocker', state: 'open', labels: [{ name: 'release-blocker' }] }]
    const dailyPrs = {
      'acme/daily': {
        2555: makeMockGraphqlPr({
          number: 2555,
          repo: 'acme/daily',
          mergedAt: '2026-11-29T00:00:00Z',
          mergeCommitSha: 'deadbeef',
          title: 'feat: finish tracking item',
          body: 'Fixes #2432',
        }),
      },
    }
    const server = createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1')
      res.setHeader('content-type', 'application/json')
      if (req.method === 'POST' && url.pathname === '/graphql') {
        const body = await readReqBody(req)
        res.end(JSON.stringify(respondGraphqlPrs(body, dailyPrs)))
        return
      }
      if (url.pathname === '/repos/acme/daily/milestones') {
        res.end(JSON.stringify([{ number: 4, title: 'v0.4.3', state: 'open', open_issues: 1 }]))
        return
      }
      if (url.pathname === '/repos/acme/daily/issues' && url.searchParams.get('milestone') === '4') {
        res.end(JSON.stringify([{ number: 2432, title: 'Non-blocker feature', state: 'open', labels: [{ name: 'enhancement' }] }]))
        return
      }
      if (url.pathname === '/repos/acme/daily/issues' && url.searchParams.get('labels') === 'release-blocker') {
        res.end(JSON.stringify(blockerList))
        return
      }
      if (url.pathname === '/repos/acme/daily/issues/2432/timeline') {
        res.end(JSON.stringify([{
          event: 'cross-referenced',
          source: { issue: { number: 2555, state: 'closed', pull_request: {}, repository: { full_name: 'acme/daily' } } },
        }]))
        return
      }
      if (url.pathname === '/repos/acme/daily/pulls/2555') {
        res.end(JSON.stringify({
          number: 2555,
          merged: true,
          merged_at: '2026-11-29T00:00:00Z',
          base: { ref: 'dev' },
          title: 'feat: finish tracking item',
          body: 'Fixes #2432',
          merge_commit_sha: 'deadbeef',
        }))
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ message: 'Not Found' }))
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()
    const apiBase = `http://127.0.0.1:${String(port)}`
    try {
      const blocked = await runReleaseMilestoneCheck({
        version: 'v0.4.3',
        repo: 'acme/daily',
        apiBase,
        dailyTrain: true,
      })
      assert.equal(blocked.ok, false)
      assert.equal(blocked.reason, 'release-blockers-remaining')
      assert.deepEqual(blocked.blockingItems.map(i => i.number), [3001])

      // Non-blocking milestone issue fixed via PR body-only `Fixes #2432` is still discovered for auto-fixes.
      blockerList = []
      const withTimelineFix = await runReleaseMilestoneCheck({
        version: 'v0.4.3',
        repo: 'acme/daily',
        apiBase,
        headRef: 'origin/dev',
        cwd: tmpdir(),
        dailyTrain: true,
      })
      assert.equal(withTimelineFix.ok, true)
      assert.deepEqual(withTimelineFix.resolvedPendingMain.map(i => i.number), [2432])
      const cliPass = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [
          MILESTONE_SCRIPT,
          '--version', 'v0.4.3',
          '--repo', 'acme/daily',
          '--api-base', apiBase,
          '--daily-train',
          '--json',
        ], { cwd: PLUGIN_ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
        child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
        child.once('error', reject)
        child.once('close', (status) => { resolve({ status, stdout, stderr }) })
      })
      assert.equal(cliPass.status, 0, cliPass.stderr)
      const parsed = JSON.parse(cliPass.stdout)
      assert.equal(parsed.ok, true)
      assert.equal(parsed.reason, 'daily-train-clean')
    } finally {
      await new Promise(resolve => server.close(resolve))
    }
  })

  it('excludes reverted commit-message and timeline-PR fixes in baseRef..headRef while respecting re-reverts and later replacement PRs', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'dsb-milestone-revert-'))
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
    const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }
    const g = (args) => {
      const r = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8', env: gitEnv })
      assert.equal(r.status, 0, r.stderr)
      return r.stdout.trim()
    }
    g(['init', '-b', 'main'])
    g(['config', 'user.email', 'test@example.com'])
    g(['config', 'user.name', 'Test'])
    writeFileSync(join(dir, 'file.txt'), 'base\n')
    g(['add', '.'])
    g(['commit', '-m', 'base'])
    const mainSha = g(['rev-parse', 'HEAD'])
    g(['update-ref', 'refs/remotes/origin/main', mainSha])

    // 1. Commit-message fix (#201) then reverted (revert message quotes "Fixes #201").
    writeFileSync(join(dir, 'file.txt'), 'fix-201\n')
    g(['add', '.'])
    g(['commit', '-m', 'fix: issue 201 (Fixes #201)'])
    const fix201Sha = g(['rev-parse', 'HEAD'])
    writeFileSync(join(dir, 'file.txt'), 'base\n')
    g(['add', '.'])
    g(['commit', '-m', 'Revert "fix: issue 201 (Fixes #201)"', '-m', `This reverts commit ${fix201Sha}.`])
    const revert201Sha = g(['rev-parse', 'HEAD'])

    // 2. Timeline-only PR (#2555 fixing #2432) merged then reverted before release.
    writeFileSync(join(dir, 'feature.txt'), 'pr-2555\n')
    g(['add', '.'])
    g(['commit', '-m', 'Merge pull request #2555 from acme/feat-2432'])
    const pr2555Sha = g(['rev-parse', 'HEAD'])
    writeFileSync(join(dir, 'feature.txt'), '')
    g(['add', '.'])
    g(['commit', '-m', 'Revert "Merge pull request #2555 from acme/feat-2432"', '-m', `This reverts commit ${pr2555Sha}.`])
    const revert2555Sha = g(['rev-parse', 'HEAD'])
    g(['update-ref', 'refs/remotes/origin/dev', revert2555Sha])

    let replacementPr = null
    const server = createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1')
      res.setHeader('content-type', 'application/json')
      if (req.method === 'POST' && url.pathname === '/graphql') {
        const body = await readReqBody(req)
        const revPrs = {
          'acme/rev': {
            2555: makeMockGraphqlPr({
              number: 2555,
              repo: 'acme/rev',
              mergedAt: '2026-11-29T00:00:00Z',
              mergeCommitSha: pr2555Sha,
              title: 'feat: tracking item (Fixes #2432)',
              body: 'Fixes #2432',
            }),
            2557: makeMockGraphqlPr({
              number: 2557,
              repo: 'acme/rev',
              mergedAt: '2026-11-29T01:00:00Z',
              mergeCommitSha: revert2555Sha,
              title: 'Revert "feat: tracking item (Fixes #2432)"',
              body: `Reverts acme/rev#2555\n\n* Revert "feat: tracking item (Fixes #2432)"\n\nThis reverts commit ${pr2555Sha}.`,
            }),
            ...(replacementPr ? { [replacementPr.number]: replacementPr } : {}),
          },
        }
        res.end(JSON.stringify(respondGraphqlPrs(body, revPrs)))
        return
      }
      if (url.pathname === '/repos/acme/rev/milestones') {
        res.end(JSON.stringify([{ number: 4, title: 'v0.4.3', state: 'open', open_issues: 1 }]))
        return
      }
      if (url.pathname === '/repos/acme/rev/issues' && url.searchParams.get('milestone') === '4') {
        res.end(JSON.stringify([{ number: 2432, title: 'Tracking item', state: 'open', labels: [{ name: 'enhancement' }] }]))
        return
      }
      if (url.pathname === '/repos/acme/rev/issues' && url.searchParams.get('labels') === 'release-blocker') {
        res.end(JSON.stringify([{ number: 201, title: 'Critical regression', state: 'open', labels: [{ name: 'release-blocker' }] }]))
        return
      }
      if (url.pathname === '/repos/acme/rev/issues/201/timeline') {
        res.end(JSON.stringify([]))
        return
      }
      if (url.pathname === '/repos/acme/rev/issues/2432/timeline') {
        const refs = [
          {
            event: 'cross-referenced',
            source: { issue: { number: 2555, state: 'closed', pull_request: {}, repository: { full_name: 'acme/rev' } } },
          },
          {
            event: 'cross-referenced',
            source: { issue: { number: 2557, state: 'closed', pull_request: {}, repository: { full_name: 'acme/rev' } } },
          },
        ]
        if (replacementPr) {
          refs.push({
            event: 'cross-referenced',
            source: { issue: { number: 2556, state: 'closed', pull_request: {}, repository: { full_name: 'acme/rev' } } },
          })
        }
        res.end(JSON.stringify(refs))
        return
      }
      if (url.pathname === '/repos/acme/rev/pulls/2555') {
        res.end(JSON.stringify({
          number: 2555,
          merged: true,
          merged_at: '2026-11-29T00:00:00Z',
          base: { ref: 'dev' },
          title: 'feat: tracking item (Fixes #2432)',
          body: 'Fixes #2432',
          merge_commit_sha: pr2555Sha,
        }))
        return
      }
      if (url.pathname === '/repos/acme/rev/pulls/2557') {
        res.end(JSON.stringify({
          number: 2557,
          merged: true,
          merged_at: '2026-11-29T01:00:00Z',
          base: { ref: 'dev' },
          title: 'Revert "feat: tracking item (Fixes #2432)"',
          body: `Reverts acme/rev#2555\n\n* Revert "feat: tracking item (Fixes #2432)"\n\nThis reverts commit ${pr2555Sha}.`,
          merge_commit_sha: revert2555Sha,
        }))
        return
      }
      if (url.pathname === '/repos/acme/rev/pulls/2556' && replacementPr) {
        res.end(JSON.stringify(replacementPr))
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ message: 'Not Found' }))
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => new Promise(resolve => server.close(resolve)))
    const apiBase = `http://127.0.0.1:${String(server.address().port)}`

    // Both reverted fixes must be excluded: blocker #201 still blocks, and non-blocker #2432 is NOT emitted as resolvedPendingMain.
    const revertedRes = await runReleaseMilestoneCheck({
      version: 'v0.4.3',
      repo: 'acme/rev',
      apiBase,
      baseRef: 'origin/main',
      headRef: 'origin/dev',
      cwd: dir,
      dailyTrain: true,
    })
    assert.equal(revertedRes.ok, false)
    assert.deepEqual(revertedRes.blockingItems.map(i => i.number), [201])
    assert.deepEqual(revertedRes.resolvedPendingMain, [])

    // 3. Re-reverting the revert restores #201, and a replacement PR #2556 restores #2432.
    writeFileSync(join(dir, 'file.txt'), 'fix-201\n')
    g(['add', '.'])
    g(['commit', '-m', 'Revert "Revert fix 201"', '-m', `This reverts commit ${revert201Sha}.`])
    writeFileSync(join(dir, 'feature.txt'), 'pr-2556\n')
    g(['add', '.'])
    g(['commit', '-m', 'Merge pull request #2556 from acme/feat-2432-v2'])
    const pr2556Sha = g(['rev-parse', 'HEAD'])
    g(['update-ref', 'refs/remotes/origin/dev', pr2556Sha])
    replacementPr = makeMockGraphqlPr({
      number: 2556,
      repo: 'acme/rev',
      mergedAt: '2026-11-30T00:00:00Z',
      mergeCommitSha: pr2556Sha,
      title: 'feat: tracking item v2',
      body: 'Fixes #2432',
    })

    const restoredRes = await runReleaseMilestoneCheck({
      version: 'v0.4.3',
      repo: 'acme/rev',
      apiBase,
      baseRef: 'origin/main',
      headRef: 'origin/dev',
      cwd: dir,
      dailyTrain: true,
    })
    assert.equal(restoredRes.ok, true, restoredRes.message)
    assert.deepEqual(restoredRes.resolvedPendingMain.map(i => i.number).sort((a, b) => a - b), [201, 2432])
  })

  it('extractEffectiveClosingIssueNumbers strips revert/reapply subject boilerplate while preserving author-written Fixes', () => {
    const repo = 'acme/rev'

    // Revert commit body with author-written Fixes #244 must count, while auto-quoted Fixes #201 must not.
    assert.deepEqual(
      [...extractEffectiveClosingIssueNumbers(
        'Revert "fix: issue 201 (Fixes #201)"\n\nThis reverts commit 1234567890abcdef.\n\nRolling back a bad interaction with the parser.\n\nFixes #244',
        repo,
      )],
      [244],
      'revert commit must honor its own author-written Fixes #244 while stripping the auto-quoted Fixes #201',
    )

    // Plain revert without author-written Fixes adds nothing.
    assert.deepEqual(
      [...extractEffectiveClosingIssueNumbers(
        'Revert "chore: unrelated change (Resolves #245)"\n\nThis reverts commit 1234567890abcdef.',
        repo,
      )],
      [],
      'revert without author-written Fixes must strip the quoted subject and close nothing new',
    )

    // Squash revert PR, merge-commit revert PR, Reapply subject, and bulleted revert summary must not leak quoted Fixes.
    assert.deepEqual(
      [...extractEffectiveClosingIssueNumbers(
        'Revert "fix: squash target (Fixes #246) (#500)" (#501)\n\nThis reverts commit 1234567890abcdef.',
        repo,
      )],
      [],
    )
    assert.deepEqual(
      [...extractEffectiveClosingIssueNumbers(
        'Merge pull request #502 from acme/revert-247\n\nRevert "fix: merge target (Fixes #247)"',
        repo,
      )],
      [],
    )
    assert.deepEqual(
      [...extractEffectiveClosingIssueNumbers(
        'Reapply "fix: shipped earlier (Fixes #248)"\n\nThis reverts commit deadbeef1234.',
        repo,
      )],
      [],
    )
    assert.deepEqual(
      [...extractEffectiveClosingIssueNumbers(
        'chore: rollback multi-commit revert (#503)\n\n* Revert "fix: bullet target (Fixes #249)"\n- fix lint',
        repo,
      )],
      [],
    )
  })

  it('extractEffectiveClosingIssueNumbers strips quoted Fixes from edited revert subjects while keeping author-written Fixes', () => {
    const editedRevert = [
      'Revert "fix: parser crash (Fixes #201)" due to a regression',
      '',
      'This reverts commit 1234567890abcdef.',
      '',
      'Fixes #202',
    ].join('\n')

    assert.deepEqual(
      [...extractEffectiveClosingIssueNumbers(editedRevert)],
      [202],
      'quoted Fixes #201 in edited revert subject must be stripped while body Fixes #202 is preserved',
    )
    assert.deepEqual(
      [...extractEffectiveClosingIssueNumbers(editedRevert, undefined, ['fix: parser crash (Fixes #201)'])],
      [202],
      'verified targetSubjects must also preserve body Fixes #202 while stripping quoted Fixes #201',
    )
  })

  it('extractEffectiveClosingIssueNumbers handles inner-quoted revert subjects (with and without targetSubjects) and Markdown blockquotes', () => {
    // Inner double quotes + Markdown blockquote quoting original PR text.
    assert.deepEqual(
      [...extractEffectiveClosingIssueNumbers(
        'Revert "fix: handle "Ready" label (Fixes #201)"\n\nThis reverts commit 1234567890abcdef.\n\n> Original PR:\n> Fixes #201\n> Revert "fix: handle "Ready" label (Fixes #201)"',
        undefined,
        ['fix: handle "Ready" label (Fixes #201)'],
      )],
      [],
    )

    // With verified targetSubjects, trailing author-written Fixes #204 after inner-quoted subject and quoted reason is preserved.
    const editedInnerQuoted = 'Revert "fix: quote "Draft" state (Fixes #203)" due to "flaky" CI (Fixes #204)\n\nThis reverts commit 1234567890abcdef.'
    assert.deepEqual(
      [...extractEffectiveClosingIssueNumbers(editedInnerQuoted, undefined, ['fix: quote "Draft" state (Fixes #203)'])],
      [204],
      'verified targetSubjects must strip inner-quoted Fixes #203 while preserving trailing Fixes #204',
    )
    // Without targetSubjects, trailing Fixes #204 after the last quote still survives while #203 is stripped.
    assert.deepEqual(
      [...extractEffectiveClosingIssueNumbers(editedInnerQuoted)],
      [204],
    )

    // Verified targetSubjects preserves author-written Fixes #208 even before a quoted word in the trailing explanation,
    // whereas without targetSubjects the fallback fails closed through the rightmost quote.
    const quotedTrailing = 'Revert "chore: base" (Fixes #208, see "base" note)\n\nThis reverts commit 1234567890abcdef.'
    assert.deepEqual(
      [...extractEffectiveClosingIssueNumbers(quotedTrailing, undefined, ['chore: base'])],
      [208],
      'verified targetSubjects must preserve Fixes #208 before a quoted word in trailing explanation',
    )
    assert.deepEqual(
      [...extractEffectiveClosingIssueNumbers(quotedTrailing)],
      [],
      'without targetSubjects, fallback must fail closed through the rightmost quote',
    )

    // External/unknown-target reverts with inner double quotes must fail closed and never leak #205 or #207.
    assert.deepEqual(
      [...extractEffectiveClosingIssueNumbers(
        'Revert "fix: external "Beta" flag (Fixes #205)" (#999)\n\nThis reverts commit deadbeef1234567890deadbeef1234567890dead.',
      )],
      [],
    )
    assert.deepEqual(
      [...extractEffectiveClosingIssueNumbers(
        'Revert "docs: document the trailer "- Fixes #207:" syntax" (roll back confusing copy)\n\nThis reverts commit cafebabe1234567890cafebabe1234567890cafe.',
      )],
      [],
    )

    // Blockquote separating "fix" from a later "#206" reference must NEVER join them into "fix #206".
    assert.deepEqual(
      [...extractEffectiveClosingIssueNumbers(
        'docs: follow-up notes\n\n## Follow-up fix\n> Do not change the wire format.\n#206 tracks the remaining work.',
      )],
      [],
    )
  })

  it('timeline lookup fails closed when a revert PR title quotes an original PR title containing inner quotes', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'dsb-timeline-revert-'))
    t.after(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
    const g = (args) => {
      const res = spawnSync('git', args, { cwd: dir, encoding: 'utf8' })
      assert.equal(res.status, 0, res.stderr || res.stdout)
      return res.stdout.trim()
    }
    g(['init', '-b', 'main'])
    g(['config', 'user.name', 'Test'])
    g(['config', 'user.email', 'test@example.com'])
    writeFileSync(join(dir, 'file.txt'), 'base\n')
    g(['add', '.'])
    g(['commit', '-m', 'chore: base'])
    const baseSha = g(['rev-parse', 'HEAD'])
    g(['update-ref', 'refs/remotes/origin/main', baseSha])

    // Commit whose subject ends right before an inner quote in the original PR title.
    writeFileSync(join(dir, 'file.txt'), 'alt\n')
    g(['add', '.'])
    g(['commit', '-m', 'fix: allow empty alt='])
    const origSha = g(['rev-parse', 'HEAD'])

    writeFileSync(join(dir, 'file.txt'), 'base\n')
    g(['add', '.'])
    g(['commit', '-m', 'chore: merge revert PR #555'])
    const revertMergeSha = g(['rev-parse', 'HEAD'])
    g(['update-ref', 'refs/remotes/origin/dev', revertMergeSha])

    const fakeFetch = async (url, init = {}) => {
      const u = String(url)
      if (u.endsWith('/graphql')) {
        const data = respondGraphqlPrs(init.body, {
          'fei-craft/ds-bot': {
            555: makeMockGraphqlPr({
              number: 555,
              repo: 'Fei-Craft/DS-Bot',
              mergedAt: '2026-12-01T00:00:00Z',
              mergeCommitSha: revertMergeSha,
              title: 'Revert "fix: allow empty alt="" (Fixes #42)" (roll back)',
              body: `This reverts commit ${origSha}.`,
            }),
          },
        })
        return new Response(JSON.stringify(data), { status: 200 })
      }
      if (u.includes('/milestones')) {
        return new Response(JSON.stringify([{ number: 1, title: 'v0.4.6', state: 'open' }]), { status: 200 })
      }
      if (u.includes('labels=release-blocker') || u.includes('milestone=1')) {
        return new Response(JSON.stringify([
          { number: 42, title: 'Blocker', state: 'open', labels: [{ name: 'release-blocker' }] },
        ]), { status: 200 })
      }
      if (u.includes('/issues/42/timeline')) {
        return new Response(JSON.stringify([
          { event: 'cross-referenced', source: { issue: { number: 555, state: 'closed', pull_request: {} } } },
        ]), { status: 200 })
      }
      if (u.includes('/pulls/555')) {
        throw new Error('Milestone check must verify PRs via GraphQL merge snapshot, never raw REST pulls/{num}')
      }
      return new Response(JSON.stringify([]), { status: 200 })
    }

    const result = await runReleaseMilestoneCheck({
      version: '0.4.6',
      dailyTrain: true,
      baseRef: 'origin/main',
      headRef: 'origin/dev',
      cwd: dir,
      token: 'test-token',
      fetchImpl: fakeFetch,
    })
    assert.equal(result.ok, false, 'revert PR quoting inner-quoted original PR title must NOT exempt blocker #42')
  })

  it('rejects post-merge PR edits, same-second ambiguous edits, negated phrases, and code blocks in Milestone exemption and verifiedClosingIssues (P1-2)', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'dsb-milestone-snapshot-'))
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
    const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }
    const g = (args) => {
      const res = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8', env: gitEnv })
      assert.equal(res.status, 0, res.stderr || res.stdout)
      return res.stdout.trim()
    }
    g(['init', '-b', 'main'])
    g(['config', 'user.name', 'Test'])
    g(['config', 'user.email', 'test@example.com'])
    writeFileSync(join(dir, 'file.txt'), 'base\n')
    g(['add', '.'])
    g(['commit', '-m', 'chore: base'])
    const baseSha = g(['rev-parse', 'HEAD'])
    g(['update-ref', 'refs/remotes/origin/main', baseSha])

    // Commit 1: negated & code-block-only mentions of #801 must NEVER exempt #801
    writeFileSync(join(dir, 'file.txt'), 'v1\n')
    g(['add', '.'])
    g(['commit', '-m', 'docs: notes\n\nDoes not close #801.\n\n    Fixes #801\n\n````md\n```\nFixes #801\n```\n````'])

    // Commit 2: merged PR #700 whose body was edited POST-MERGE to smuggle `Fixes #802`
    writeFileSync(join(dir, 'file.txt'), 'v2\n')
    g(['add', '.'])
    g(['commit', '-m', 'Merge pull request #700 from acme/snap/fix-safe\n\nfix: unrelated'])
    const sha700 = g(['rev-parse', 'HEAD'])

    // Commit 3: merged PR #701 with genuine pre-merge `Fixes #803` (and negated #804)
    writeFileSync(join(dir, 'file.txt'), 'v3\n')
    g(['add', '.'])
    g(['commit', '-m', 'Merge pull request #701 from acme/snap/fix-803\n\nfix: real 803'])
    const sha701 = g(['rev-parse', 'HEAD'])
    g(['update-ref', 'refs/remotes/origin/dev', sha701])

    const prFixtures = {
      'acme/snap': {
        700: makeMockGraphqlPr({
          number: 700,
          repo: 'acme/snap',
          mergedAt: '2026-12-10T10:00:00Z',
          mergeCommitSha: sha700,
          title: 'fix: unrelated (Fixes #802)',
          body: 'Unrelated change\nFixes #802',
          lastEditedAt: '2026-12-10T12:00:00Z',
          timelineNodes: [
            { __typename: 'MergedEvent', createdAt: '2026-12-10T10:00:00Z' },
            { __typename: 'RenamedTitleEvent', createdAt: '2026-12-10T11:00:00Z', previousTitle: 'fix: unrelated', currentTitle: 'fix: unrelated (Fixes #802)' },
          ],
          editPages: [{
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              { editedAt: '2026-12-10T12:00:00Z', diff: 'Unrelated change\nFixes #802', deletedAt: null },
              { editedAt: '2026-12-10T09:00:00Z', diff: 'Unrelated change', deletedAt: null },
            ],
          }],
        }),
        701: makeMockGraphqlPr({
          number: 701,
          repo: 'acme/snap',
          mergedAt: '2026-12-11T10:00:00Z',
          mergeCommitSha: sha701,
          title: 'fix: real 803',
          body: 'Fixes #803\nDoes not close #804.\n```md\nFixes #805',
          timelineNodes: [{ __typename: 'MergedEvent', createdAt: '2026-12-11T10:00:00Z' }],
        }),
      },
    }

    const fakeFetch = async (url, init = {}) => {
      const u = String(url)
      if (u.endsWith('/graphql')) {
        return new Response(JSON.stringify(respondGraphqlPrs(init.body, prFixtures)), { status: 200 })
      }
      if (u.includes('/milestones')) {
        return new Response(JSON.stringify([{ number: 9, title: 'v0.4.14', state: 'open', open_issues: 5 }]), { status: 200 })
      }
      if (u.includes('/issues?milestone=9')) {
        return new Response(JSON.stringify([
          { number: 801, title: 'Code-block only mention', state: 'open' },
          { number: 802, title: 'Post-merge edited PR smuggling', state: 'open' },
          { number: 803, title: 'Genuinely fixed pre-merge', state: 'open' },
          { number: 804, title: 'Negated in PR body', state: 'open' },
          { number: 805, title: 'Inside unclosed fence in PR body', state: 'open' },
        ]), { status: 200 })
      }
      if (u.includes('/issues/802/timeline')) {
        return new Response(JSON.stringify([
          { event: 'cross-referenced', source: { issue: { number: 700, state: 'closed', pull_request: {}, repository: { full_name: 'acme/snap' } } } },
        ]), { status: 200 })
      }
      if (u.includes('/pulls/')) {
        throw new Error('Must never call unverified REST /pulls/{num} endpoint during milestone check')
      }
      return new Response(JSON.stringify([]), { status: 200 })
    }

    const result = await runReleaseMilestoneCheck({
      version: 'v0.4.14',
      repo: 'acme/snap',
      baseRef: 'origin/main',
      headRef: 'origin/dev',
      cwd: dir,
      token: 'test-token',
      fetchImpl: fakeFetch,
    })

    assert.equal(result.ok, false)
    assert.deepEqual(result.verifiedClosingIssues, [803])
    assert.deepEqual(result.resolvedPendingMain.map((i) => i.number), [803])
    assert.deepEqual(result.blockingItems.map((i) => i.number).sort((a, b) => a - b), [801, 802, 804, 805])
  })

  it('never exempts Milestone issues mentioned only inside list-item / blockquote code blocks (P1-1)', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'dsb-milestone-list-code-'))
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
    const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }
    const g = (args) => {
      const res = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8', env: gitEnv })
      assert.equal(res.status, 0, res.stderr || res.stdout)
      return res.stdout.trim()
    }
    g(['init', '-b', 'main'])
    g(['config', 'user.name', 'Test'])
    g(['config', 'user.email', 'test@example.com'])
    writeFileSync(join(dir, 'file.txt'), 'base\n')
    g(['add', '.'])
    g(['commit', '-m', 'chore: base'])
    const baseSha = g(['rev-parse', 'HEAD'])
    g(['update-ref', 'refs/remotes/origin/main', baseSha])

    writeFileSync(join(dir, 'file.txt'), 'v1\n')
    g(['add', '.'])
    g(['commit', '-m', 'docs: list code\n\n- ```text\n  Fixes #481\n  ```\n- item\n\n      Fixes #483'])

    writeFileSync(join(dir, 'file.txt'), 'v2\n')
    g(['add', '.'])
    g(['commit', '-m', 'Merge pull request #710 from acme/snap/fix-482\n\nfix: real 482'])
    const sha710 = g(['rev-parse', 'HEAD'])
    g(['update-ref', 'refs/remotes/origin/dev', sha710])

    const prFixtures = {
      'acme/snap': {
        710: makeMockGraphqlPr({
          number: 710,
          repo: 'acme/snap',
          mergedAt: '2026-12-11T10:00:00Z',
          mergeCommitSha: sha710,
          title: 'fix: real 482',
          body: 'Fixes #482\n\n- ```text\n  Fixes #481\n  ```\n> 1. ~~~\n>    Closes #484\n>    ~~~',
          timelineNodes: [{ __typename: 'MergedEvent', createdAt: '2026-12-11T10:00:00Z' }],
        }),
      },
    }

    const fakeFetch = async (url, init = {}) => {
      const u = String(url)
      if (u.endsWith('/graphql')) {
        return new Response(JSON.stringify(respondGraphqlPrs(init.body, prFixtures)), { status: 200 })
      }
      if (u.includes('/milestones')) {
        return new Response(JSON.stringify([{ number: 9, title: 'v0.4.14', state: 'open', open_issues: 4 }]), { status: 200 })
      }
      if (u.includes('/issues?milestone=9')) {
        return new Response(JSON.stringify([
          { number: 481, title: 'List-item fenced code only', state: 'open' },
          { number: 482, title: 'Genuinely fixed', state: 'open' },
          { number: 483, title: 'List-item indented code only', state: 'open' },
          { number: 484, title: 'Blockquote list fenced code only', state: 'open' },
        ]), { status: 200 })
      }
      return new Response(JSON.stringify([]), { status: 200 })
    }

    const result = await runReleaseMilestoneCheck({
      version: 'v0.4.14',
      repo: 'acme/snap',
      baseRef: 'origin/main',
      headRef: 'origin/dev',
      cwd: dir,
      token: 'test-token',
      fetchImpl: fakeFetch,
    })

    assert.equal(result.ok, false)
    assert.deepEqual(result.verifiedClosingIssues, [482])
    assert.deepEqual(result.blockingItems.map((i) => i.number).sort((a, b) => a - b), [481, 483, 484])
  })

  it('never exempts Milestone issues from title/body joins, lazy blockquote lines, or soft-wrapped negations (P1-1 / P1-2)', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'dsb-gate-softbreak-'))
    t.after(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
    const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }
    const g = (args) => {
      const res = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8', env: gitEnv })
      assert.equal(res.status, 0, res.stderr || res.stdout)
      return res.stdout.trim()
    }
    g(['init', '-b', 'main'])
    g(['config', 'user.name', 'Test'])
    g(['config', 'user.email', 'test@example.com'])
    writeFileSync(join(dir, 'file.txt'), 'base\n')
    g(['add', '.'])
    g(['commit', '-m', 'chore: base'])
    g(['update-ref', 'refs/remotes/origin/main', g(['rev-parse', 'HEAD'])])

    writeFileSync(join(dir, 'file.txt'), 'v1\n')
    g(['add', '.'])
    g(['commit', '-m', 'fix: partial\n\nDoes not\nfix #493 yet.\n\n> Reporter wrote:\nFixes #494 lazily quoted\n\nFixes #490'])
    writeFileSync(join(dir, 'file.txt'), 'v2\n')
    g(['add', '.'])
    g(['commit', '-m', 'Merge pull request #720 from acme/snap/fix-491\n\nfix: snapshot'])
    const sha720 = g(['rev-parse', 'HEAD'])
    g(['update-ref', 'refs/remotes/origin/dev', sha720])

    const prFixtures = {
      'acme/snap': {
        720: makeMockGraphqlPr({
          number: 720,
          repo: 'acme/snap',
          mergedAt: '2026-12-11T10:00:00Z',
          mergeCommitSha: sha720,
          title: 'fix: snapshot',
          body: '2. ```\n   Fixes #495\n   ```\n\nDoes not fix\n#496 here.\n\n> quoted\nCloses #497 lazily\n\nFixes #491',
          timelineNodes: [{ __typename: 'MergedEvent', createdAt: '2026-12-11T10:00:00Z' }],
        }),
      },
    }
    const milestoneIssues = [490, 491, 493, 494, 495, 496, 497].map((number) => ({ number, title: `Issue ${number}`, state: 'open' }))
    const fakeFetch = async (url, init = {}) => {
      const u = String(url)
      if (u.endsWith('/graphql')) return new Response(JSON.stringify(respondGraphqlPrs(init.body, prFixtures)), { status: 200 })
      if (u.includes('/milestones')) {
        return new Response(JSON.stringify([{ number: 9, title: 'v0.4.14', state: 'open', open_issues: milestoneIssues.length }]), { status: 200 })
      }
      if (u.includes('/issues?milestone=9')) return new Response(JSON.stringify(milestoneIssues), { status: 200 })
      return new Response(JSON.stringify([]), { status: 200 })
    }

    const result = await runReleaseMilestoneCheck({
      version: 'v0.4.14',
      repo: 'acme/snap',
      baseRef: 'origin/main',
      headRef: 'origin/dev',
      cwd: dir,
      token: 'test-token',
      fetchImpl: fakeFetch,
    })

    assert.equal(result.ok, false)
    assert.deepEqual(result.verifiedClosingIssues, [490, 491])
    assert.deepEqual(result.blockingItems.map((i) => i.number).sort((a, b) => a - b), [493, 494, 495, 496, 497])
  })

  it('never exempts Milestone issues negated through Markdown emphasis such as "does **not** fix #N" (P1-3)', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'dsb-gate-emphasis-'))
    t.after(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
    const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }
    const g = (args) => {
      const res = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8', env: gitEnv })
      assert.equal(res.status, 0, res.stderr || res.stdout)
      return res.stdout.trim()
    }
    g(['init', '-b', 'main'])
    g(['config', 'user.name', 'Test'])
    g(['config', 'user.email', 'test@example.com'])
    writeFileSync(join(dir, 'file.txt'), 'base\n')
    g(['add', '.'])
    g(['commit', '-m', 'chore: base'])
    g(['update-ref', 'refs/remotes/origin/main', g(['rev-parse', 'HEAD'])])

    writeFileSync(join(dir, 'file.txt'), 'v1\n')
    g(['add', '.'])
    g(['commit', '-m', 'fix: partial\n\nThis change does **not** fix #123.\nIt __does not__ close #124 either.\n\nFixes #120'])
    writeFileSync(join(dir, 'file.txt'), 'v2\n')
    g(['add', '.'])
    g(['commit', '-m', 'Merge pull request #730 from acme/snap/fix-121\n\nfix: snapshot'])
    const sha730 = g(['rev-parse', 'HEAD'])
    g(['update-ref', 'refs/remotes/origin/dev', sha730])

    const prFixtures = {
      'acme/snap': {
        730: makeMockGraphqlPr({
          number: 730,
          repo: 'acme/snap',
          mergedAt: '2026-12-11T10:00:00Z',
          mergeCommitSha: sha730,
          title: 'fix: snapshot',
          body: 'This change does *not* fix #125.\nThis PR ~~does not~~ resolve #126 and _never_ fixes #127.\n\nFixes #121',
          timelineNodes: [{ __typename: 'MergedEvent', createdAt: '2026-12-11T10:00:00Z' }],
        }),
      },
    }
    const milestoneIssues = [120, 121, 123, 124, 125, 126, 127].map((number) => ({ number, title: `Issue ${number}`, state: 'open' }))
    const fakeFetch = async (url, init = {}) => {
      const u = String(url)
      if (u.endsWith('/graphql')) return new Response(JSON.stringify(respondGraphqlPrs(init.body, prFixtures)), { status: 200 })
      if (u.includes('/milestones')) {
        return new Response(JSON.stringify([{ number: 9, title: 'v0.4.14', state: 'open', open_issues: milestoneIssues.length }]), { status: 200 })
      }
      if (u.includes('/issues?milestone=9')) return new Response(JSON.stringify(milestoneIssues), { status: 200 })
      return new Response(JSON.stringify([]), { status: 200 })
    }

    const result = await runReleaseMilestoneCheck({
      version: 'v0.4.14',
      repo: 'acme/snap',
      baseRef: 'origin/main',
      headRef: 'origin/dev',
      cwd: dir,
      token: 'test-token',
      fetchImpl: fakeFetch,
    })

    assert.equal(result.ok, false)
    assert.deepEqual(result.verifiedClosingIssues, [120, 121])
    assert.deepEqual(result.blockingItems.map((i) => i.number).sort((a, b) => a - b), [123, 124, 125, 126, 127])
  })
})

describe('Windows test shard runner', () => {
  it('validates shard specifiers and rejects out-of-range inputs', () => {
    assert.deepEqual(parseShardSpec('1/4'), { index: 1, total: 4 })
    assert.deepEqual(parseShardSpec('4/4'), { index: 4, total: 4 })
    for (const bad of ['', '0/4', '5/4', '1/0', 'abc', '1/2/3']) {
      assert.throws(() => parseShardSpec(bad), /shard/i)
    }
  })

  it('partitions test files deterministically with complete non-overlapping coverage and balanced weights', () => {
    const entries = [
      { file: 'test/a.test.js', size: 130_000 },
      { file: 'test/b.test.js', size: 80_000 },
      { file: 'test/c.test.js', size: 70_000 },
      { file: 'test/d.test.js', size: 65_000 },
      { file: 'test/e.test.js', size: 30_000 },
      { file: 'test/f.test.js', size: 25_000 },
      { file: 'test/g.test.js', size: 20_000 },
      { file: 'test/h.test.js', size: 15_000 },
    ]
    const forward = partitionTestFiles(entries, 4)
    const reversed = partitionTestFiles([...entries].reverse(), 4)
    assert.deepEqual(forward, reversed, 'partitioning must be invariant to input order')

    const shardOf = (name) => forward.findIndex(bucket => bucket.includes(name))
    assert.equal(new Set(['test/a.test.js', 'test/b.test.js', 'test/c.test.js', 'test/d.test.js'].map(shardOf)).size, 4)

    const union = forward.flat().sort()
    assert.deepEqual(union, entries.map(e => e.file).sort())
    assert.deepEqual(selectShardFiles(entries, 2, 4), forward[1])
  })

  it('lists all ds-bot top-level tests across 6 CLI shards with zero drops or duplicates', () => {
    const all = discoverTopLevelTests().map(e => e.file).sort()
    assert.ok(all.length > 50, `expected >50 top-level tests, got ${String(all.length)}`)

    const seen = new Set()
    const collected = []
    for (let shard = 1; shard <= 6; shard += 1) {
      const run = spawnSync(process.execPath, [SHARD_SCRIPT, '--shard', `${String(shard)}/6`, '--list'], {
        cwd: PLUGIN_ROOT,
        encoding: 'utf8',
      })
      assert.equal(run.status, 0, run.stderr)
      const files = run.stdout.trim().split(/\r?\n/).filter(Boolean)
      assert.ok(files.length > 0, `shard ${String(shard)}/6 must not be empty`)
      for (const file of files) {
        assert.ok(!seen.has(file), `duplicate test file ${file} in shard ${String(shard)}/6`)
        seen.add(file)
        collected.push(file)
      }
    }
    assert.deepEqual(collected.sort(), all)
  })

  it('parses --retries and --timeout flags with local defaults and validates invalid values', () => {
    const defaults = parseCliArgs(['--shard', '1/6'], {})
    assert.equal(defaults.index, 1)
    assert.equal(defaults.total, 6)
    assert.equal(defaults.concurrency, 2)
    assert.equal(defaults.timeoutMs, 120_000)
    assert.equal(defaults.retries, 0)

    const configured = parseCliArgs(['--shard=3/6', '--retries', '1', '--timeout=240000'], {})
    assert.equal(configured.index, 3)
    assert.equal(configured.total, 6)
    assert.equal(configured.retries, 1)
    assert.equal(configured.timeoutMs, 240_000)

    assert.throws(() => parseCliArgs(['--shard', '1/6', '--retries', '-1'], {}), /retries/i)
    assert.throws(() => parseCliArgs(['--shard', '1/6', '--retries', 'abc'], {}), /retries/i)
    assert.throws(() => parseCliArgs(['--shard', '1/6', '--retries='], {}), /retries/i)
    assert.throws(() => parseCliArgs(['--shard', '1/6', '--retries', ''], {}), /retries/i)
    assert.throws(() => parseCliArgs(['--shard', '1/6', '--retries', '   '], {}), /retries/i)
    assert.throws(() => parseCliArgs(['--shard', '1/6', '--retries'], {}), /retries/i)
    assert.throws(() => parseCliArgs(['--shard', '1/6', '--timeout', '0'], {}), /timeout/i)
    assert.throws(() => parseCliArgs(['--shard', '1/6', '--timeout='], {}), /timeout/i)
  })

  it('matches a failure reported from the real directory of an aliased shard cwd', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsb-shard-alias-'))
    try {
      const actual = join(root, 'actual')
      const alias = join(root, 'alias')
      mkdirSync(actual)
      symlinkSync(actual, alias, process.platform === 'win32' ? 'junction' : 'dir')
      writeFileSync(join(actual, 'retry.test.js'), [
        "import { existsSync, writeFileSync } from 'node:fs'",
        "import test from 'node:test'",
        "test('transient failure', () => {",
        "  if (!existsSync('attempt')) { writeFileSync('attempt', '1'); throw new Error('retry me') }",
        '})',
      ].join('\n'))
      const { NODE_TEST_CONTEXT: _ignored, ...env } = process.env
      const logs = []
      const result = runShardFiles({
        files: ['retry.test.js'], cwd: alias, retries: 1, env, importModule: null,
        log: line => logs.push(line),
      })
      assert.equal(result.status, 0, logs.join('\n'))
      assert.deepEqual(result.flaked, ['retry.test.js'])
      assert.deepEqual(result.failed, [])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('retries only failing files sequentially, logs a flake warning on recovery, and still fails on persistent errors', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsb-shard-retry-'))
    try {
      const passFile = join(dir, 'pass.test.js')
      const flakyFile = join(dir, 'flaky.test.js')
      const alwaysFailFile = join(dir, 'always-fail.test.js')
      const passCountPath = join(dir, 'pass-count.txt')
      const flakyCountPath = join(dir, 'flaky-count.txt')

      writeFileSync(passFile, [
        "import { appendFileSync } from 'node:fs'",
        "import test from 'node:test'",
        `test('passes once', () => { appendFileSync(${JSON.stringify(passCountPath)}, '1\\n') })`,
      ].join('\n'))

      writeFileSync(flakyFile, [
        "import assert from 'node:assert/strict'",
        "import { existsSync, writeFileSync } from 'node:fs'",
        "import test from 'node:test'",
        `const marker = ${JSON.stringify(flakyCountPath)}`,
        "test('fails first then passes', () => {",
        "  if (!existsSync(marker)) { writeFileSync(marker, '1'); assert.fail('transient flake') }",
        '})',
      ].join('\n'))

      writeFileSync(alwaysFailFile, [
        "import assert from 'node:assert/strict'",
        "import test from 'node:test'",
        "test('always fails', () => { assert.fail('real regression') })",
      ].join('\n'))

      // Strip NODE_TEST_CONTEXT so nested `node --test` does not skip execution as a recursive run.
      const { NODE_TEST_CONTEXT: _ignored, ...cleanEnv } = process.env

      // Flaky file passes on retry with a warning, and passing files are NOT re-executed.
      const flakeLogs = []
      const flakeOutcome = runShardFiles({
        files: ['pass.test.js', 'flaky.test.js'],
        concurrency: 2,
        timeoutMs: 30_000,
        retries: 1,
        cwd: dir,
        importModule: null,
        env: { ...cleanEnv, GITHUB_ACTIONS: 'true' },
        log: line => flakeLogs.push(line),
      })
      assert.equal(flakeOutcome.status, 0, flakeLogs.join('\n'))
      assert.deepEqual(flakeOutcome.flaked, ['flaky.test.js'])
      assert.deepEqual(flakeOutcome.failed, [])
      assert.equal(readFileSync(passCountPath, 'utf8').trim().split('\n').length, 1, 'passing file must not be rerun during retry')
      assert.ok(
        flakeLogs.some(line => line.includes('::warning::') && line.includes('flaky.test.js')),
        `expected flake warning in logs, got:\n${flakeLogs.join('\n')}`,
      )

      // Persistent failure still exits non-zero even with retries enabled.
      const persistLogs = []
      const persistOutcome = runShardFiles({
        files: ['pass.test.js', 'always-fail.test.js'],
        concurrency: 2,
        timeoutMs: 30_000,
        retries: 1,
        cwd: dir,
        importModule: null,
        env: cleanEnv,
        log: line => persistLogs.push(line),
      })
      assert.notEqual(persistOutcome.status, 0)
      assert.deepEqual(persistOutcome.failed, ['always-fail.test.js'])
      assert.ok(
        persistLogs.some(line => line.includes('persistent failure') && line.includes('always-fail.test.js')),
        `expected persistent failure log, got:\n${persistLogs.join('\n')}`,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('closing keyword sanitization across HTML comments and HTML code elements', () => {
  const ids = (text) => [...extractEffectiveClosingIssueNumbers(text, 'Fei-Craft/DS-Bot')].sort((a, b) => a - b)

  it('keeps a negation intact across an inline HTML comment inside one visible paragraph (P1-4)', () => {
    assert.deepEqual(ids('This does not <!-- note -->\nfix #123'), [])
    assert.deepEqual(ids('This does not<!-- note --> fix #124'), [])
    assert.deepEqual(ids('This does not <!-- a\nmulti-line note --> fix #125'), [])
    assert.deepEqual(ids('Does not fix #126 <!-- x --> or close #127.'), [])
    // An HTML comment never joins a positive keyword to its issue ref.
    assert.deepEqual(ids('Fixes <!-- x --> #128'), [])
    // A comment on its own line is an HTML block (paragraph boundary), not part of the negation.
    assert.deepEqual(ids('This does not apply.\n<!-- note -->\n\nFixes #129'), [129])
    assert.deepEqual(ids('Does not\n<!-- note -->\nfix #130'), [130])
    assert.deepEqual(ids('Does not <!-- note\n\nstill comment -->\nfix #131'), [131])
  })

  it('never extracts closing keywords from HTML <pre> / <code> examples (P1-4)', () => {
    assert.deepEqual(ids('<pre>\nFixes #200\n</pre>\n\nFixes #201'), [201])
    assert.deepEqual(ids('Use <code>Fixes #202</code> to close an issue.'), [])
    assert.deepEqual(ids('<PRE lang="md">Fixes #203\nCloses #204</PRE>'), [])
    assert.deepEqual(ids('<code class="x">\nresolves #205\n</code> and Fixes #206'), [206])
    // An unclosed <pre> block runs to the end of the document (fail closed).
    assert.deepEqual(ids('Fixes #207\n<pre>\nFixes #208'), [207])
    // An unclosed <code> element runs to the end of its paragraph.
    assert.deepEqual(ids('See <code>Fixes #209\n\nFixes #210'), [210])
    // Tags that merely start with "pre"/"code" are not code elements.
    assert.deepEqual(ids('<preview>Fixes #211</preview>'), [211])
  })

  it('skips HTML comments inside <pre> / <code> blocks and masks <pre> examples in markdownCodeLineMask (R6-8)', () => {
    // A `<!-- </pre> -->` or `<!-- </code> -->` HTML comment inside a code element must not close it early.
    assert.deepEqual(ids('<pre>\n<!-- </pre> -->\nFixes #220\n</pre>\n\nFixes #221'), [221])
    assert.deepEqual(ids('<code><!-- </code> -->Fixes #222</code> and Fixes #223'), [223])
    // An unterminated HTML comment inside `<pre>` fails closed to EOF.
    assert.deepEqual(ids('<pre>\n<!-- </pre>\nFixes #224\n</pre>\nFixes #225'), [])

    const doc = [
      'Intro',
      '<pre>',
      '<!-- </pre> -->',
      '<!-- auto-fixes -->',
      'Fixes #226',
      '<!-- /auto-fixes -->',
      '</pre>',
      '<!-- auto-fixes -->',
      'Fixes #227',
      '<!-- /auto-fixes -->',
    ].join('\n')
    assert.deepEqual(markdownCodeLineMask(doc), [false, true, true, true, true, true, true, false, false, false])
  })
})

describe('PR merge guard baselines, enforcement files, workflow parity, and CODEOWNERS', () => {
  const openMilestones = [{ number: 1, title: 'v0.4.2', state: 'open' }]

  it('protects all host, desktop, mobile, triage, and ownership enforcement files against unapproved edits or renames', () => {
    const newlyProtected = [
      'ds-bot/scripts/rt-contract.mjs',
      'ds-bot/test/rt-contract.test.js',
      'ds-bot/scripts/host-cycles.mjs',
      'ds-bot/test/host-cycles.test.js',
      'app/test/ui-cycles.test.mjs',
      'scripts/check-desktop-selectors.mjs',
      'mobile/src/ui/architecture-guard.test.ts',
      '.github/workflows/pr-triage-labels.yml',
      '.github/CODEOWNERS',
    ]

    for (const filePath of newlyProtected) {
      assert.ok(
        UI_GUARD_ENFORCEMENT_FILES.includes(filePath),
        `UI_GUARD_ENFORCEMENT_FILES must include ${filePath}`,
      )

      const blockedDirect = evaluatePrMergeGuard({
        baseRef: 'dev',
        labels: [],
        prMilestoneTitle: 'v0.4.2',
        currentVersion: '0.4.1',
        milestones: openMilestones,
        uiGuard: { changedFiles: [filePath] },
      })
      assert.equal(blockedDirect.ok, false, `direct edit to ${filePath} must be blocked`)
      assert.equal(blockedDirect.reasons[0].code, 'ui-guard-enforcement-modified')

      const blockedRename = evaluatePrMergeGuard({
        baseRef: 'dev',
        labels: [],
        prMilestoneTitle: 'v0.4.2',
        currentVersion: '0.4.1',
        milestones: openMilestones,
        uiGuard: {
          changedFiles: [{ filename: 'docs/renamed-guard.txt', previous_filename: filePath }],
        },
      })
      assert.equal(blockedRename.ok, false, `rename of ${filePath} must be blocked`)
      assert.equal(blockedRename.reasons[0].code, 'ui-guard-enforcement-modified')

      const approved = evaluatePrMergeGuard({
        baseRef: 'dev',
        labels: ['ui-slot-approved'],
        prMilestoneTitle: 'v0.4.2',
        currentVersion: '0.4.1',
        milestones: openMilestones,
        uiGuard: { changedFiles: [filePath], uiSlotApprovedVerified: true },
      })
      assert.equal(approved.ok, true, `verified ui-slot-approved must unblock ${filePath}`)
    }
  })

  it('enforces ratchet-down checks on ds-bot/test/rt-contract-baseline.json', () => {
    const baseBaseline = {
      overwrites: {
        load: ['src/host/btw.js', 'src/host/side.js', 'src/host/store.js'],
        refresh: ['src/host/btw.js', 'src/host/side.js'],
      },
      externalHooks: {
        dshSpawn: 'test spawn override in dsh-update.js',
        pushFetch: 'test/host fetch override in phone.js',
      },
    }

    // Shrinking overwrites (removing a key or provider) and removing externalHooks passes freely.
    const shrunkOk = evaluatePrMergeGuard({
      baseRef: 'dev',
      labels: [],
      prMilestoneTitle: 'v0.4.2',
      currentVersion: '0.4.1',
      milestones: openMilestones,
      uiGuard: {
        changedFiles: [RT_CONTRACT_BASELINE_FILE],
        rtContractBaselineTouched: true,
        baseRtContractBaseline: baseBaseline,
        headRtContractBaseline: {
          overwrites: {
            load: ['src/host/btw.js', 'src/host/store.js'],
          },
          externalHooks: {
            dshSpawn: 'updated description for existing hook',
          },
        },
      },
    })
    assert.equal(shrunkOk.ok, true)

    // Adding a new externalHooks key fails without ui-slot-approved.
    const addedHookBlocked = evaluatePrMergeGuard({
      baseRef: 'dev',
      labels: [],
      prMilestoneTitle: 'v0.4.2',
      currentVersion: '0.4.1',
      milestones: openMilestones,
      uiGuard: {
        changedFiles: [RT_CONTRACT_BASELINE_FILE],
        rtContractBaselineTouched: true,
        baseRtContractBaseline: baseBaseline,
        headRtContractBaseline: {
          overwrites: baseBaseline.overwrites,
          externalHooks: { ...baseBaseline.externalHooks, newHook: 'brand new hook' },
        },
      },
    })
    assert.equal(addedHookBlocked.ok, false)
    assert.equal(addedHookBlocked.reasons[0].code, 'rt-contract-baseline-expansion')

    // Adding a new overwrites key fails without ui-slot-approved.
    const addedOverwriteKeyBlocked = evaluatePrMergeGuard({
      baseRef: 'dev',
      labels: [],
      prMilestoneTitle: 'v0.4.2',
      currentVersion: '0.4.1',
      milestones: openMilestones,
      uiGuard: {
        changedFiles: [RT_CONTRACT_BASELINE_FILE],
        rtContractBaselineTouched: true,
        baseRtContractBaseline: baseBaseline,
        headRtContractBaseline: {
          overwrites: { ...baseBaseline.overwrites, extra: ['src/host/a.js', 'src/host/b.js'] },
          externalHooks: baseBaseline.externalHooks,
        },
      },
    })
    assert.equal(addedOverwriteKeyBlocked.ok, false)
    assert.equal(addedOverwriteKeyBlocked.reasons[0].code, 'rt-contract-baseline-expansion')

    // Adding a new provider file to an existing overwrites key fails without ui-slot-approved.
    const addedProviderBlocked = evaluatePrMergeGuard({
      baseRef: 'dev',
      labels: [],
      prMilestoneTitle: 'v0.4.2',
      currentVersion: '0.4.1',
      milestones: openMilestones,
      uiGuard: {
        changedFiles: [RT_CONTRACT_BASELINE_FILE],
        rtContractBaselineTouched: true,
        baseRtContractBaseline: baseBaseline,
        headRtContractBaseline: {
          overwrites: {
            ...baseBaseline.overwrites,
            refresh: ['src/host/btw.js', 'src/host/side.js', 'src/host/new-provider.js'],
          },
          externalHooks: baseBaseline.externalHooks,
        },
      },
    })
    assert.equal(addedProviderBlocked.ok, false)
    assert.equal(addedProviderBlocked.reasons[0].code, 'rt-contract-baseline-expansion')

    // Prototype property names (e.g. toString) are treated as new keys, never inherited.
    const protoKeyBlocked = evaluatePrMergeGuard({
      baseRef: 'dev',
      labels: [],
      prMilestoneTitle: 'v0.4.2',
      currentVersion: '0.4.1',
      milestones: openMilestones,
      uiGuard: {
        changedFiles: [RT_CONTRACT_BASELINE_FILE],
        rtContractBaselineTouched: true,
        baseRtContractBaseline: baseBaseline,
        headRtContractBaseline: {
          overwrites: baseBaseline.overwrites,
          externalHooks: { ...baseBaseline.externalHooks, toString: 'prototype key' },
        },
      },
    })
    assert.equal(protoKeyBlocked.ok, false)
    assert.equal(protoKeyBlocked.reasons[0].code, 'rt-contract-baseline-expansion')

    // Verified maintainer ui-slot-approved unblocks intentional expansion; unverified label does not.
    const approvedExpansion = evaluatePrMergeGuard({
      baseRef: 'dev',
      labels: ['ui-slot-approved'],
      prMilestoneTitle: 'v0.4.2',
      currentVersion: '0.4.1',
      milestones: openMilestones,
      uiGuard: {
        changedFiles: [RT_CONTRACT_BASELINE_FILE],
        rtContractBaselineTouched: true,
        baseRtContractBaseline: baseBaseline,
        headRtContractBaseline: {
          overwrites: baseBaseline.overwrites,
          externalHooks: { ...baseBaseline.externalHooks, newHook: 'approved hook' },
        },
        uiSlotApprovedVerified: true,
      },
    })
    assert.equal(approvedExpansion.ok, true)

    const unverifiedExpansion = evaluatePrMergeGuard({
      baseRef: 'dev',
      labels: ['ui-slot-approved'],
      prMilestoneTitle: 'v0.4.2',
      currentVersion: '0.4.1',
      milestones: openMilestones,
      uiGuard: {
        changedFiles: [RT_CONTRACT_BASELINE_FILE],
        rtContractBaselineTouched: true,
        baseRtContractBaseline: baseBaseline,
        headRtContractBaseline: {
          overwrites: baseBaseline.overwrites,
          externalHooks: { ...baseBaseline.externalHooks, newHook: 'unverified hook' },
        },
        uiSlotApprovedVerified: false,
      },
    })
    assert.equal(unverifiedExpansion.ok, false)
    assert.equal(unverifiedExpansion.reasons[0].code, 'rt-contract-baseline-expansion')

    // Base read error and invalid/deleted head JSON fail closed even with verified ui-slot-approved.
    const baseReadErrBlocked = evaluatePrMergeGuard({
      baseRef: 'dev',
      labels: ['ui-slot-approved'],
      prMilestoneTitle: 'v0.4.2',
      currentVersion: '0.4.1',
      milestones: openMilestones,
      uiGuard: {
        changedFiles: [RT_CONTRACT_BASELINE_FILE],
        rtContractBaselineTouched: true,
        baseRtContractBaseline: null,
        baseRtContractBaselineError: true,
        headRtContractBaseline: baseBaseline,
        uiSlotApprovedVerified: true,
      },
    })
    assert.equal(baseReadErrBlocked.ok, false)
    assert.equal(baseReadErrBlocked.reasons[0].code, 'ui-guard-read-error')

    for (const badHead of [
      null,
      {},
      { overwrites: [], externalHooks: {} },
      { overwrites: { load: 'not-an-array' }, externalHooks: {} },
      { overwrites: { load: [''] }, externalHooks: {} },
      { overwrites: {}, externalHooks: { dshSpawn: 123 } },
      { overwrites: {}, externalHooks: { dshSpawn: '   ' } },
    ]) {
      const invalidHeadBlocked = evaluatePrMergeGuard({
        baseRef: 'dev',
        labels: ['ui-slot-approved'],
        prMilestoneTitle: 'v0.4.2',
        currentVersion: '0.4.1',
        milestones: openMilestones,
        uiGuard: {
          changedFiles: [RT_CONTRACT_BASELINE_FILE],
          rtContractBaselineTouched: true,
          baseRtContractBaseline: baseBaseline,
          headRtContractBaseline: badHead,
          uiSlotApprovedVerified: true,
        },
      })
      assert.equal(invalidHeadBlocked.ok, false)
      assert.equal(invalidHeadBlocked.reasons[0].code, 'rt-contract-baseline-expansion')
    }
  })

  it('runPrMergeGuard fetches and evaluates style-debt.json and rt-contract-baseline.json', async () => {
    const encodeJson = (obj) => ({ content: Buffer.from(JSON.stringify(obj), 'utf8').toString('base64') })
    const makeFetch = ({ files, baseContents, headContents, labels = [] }) => async (url) => {
      const u = new URL(String(url))
      if (u.pathname === '/repos/acme/ds-bot/pulls/42') {
        return new Response(JSON.stringify({
          number: 42,
          state: 'open',
          changed_files: files.length,
          labels: labels.map(name => ({ name })),
          milestone: { title: 'v0.4.2' },
          base: { ref: 'dev', sha: 'base-sha' },
          head: { sha: 'head-sha', repo: { full_name: 'acme/ds-bot' } },
        }), { status: 200 })
      }
      if (u.pathname === '/repos/acme/ds-bot/milestones') {
        return new Response(JSON.stringify(openMilestones), { status: 200 })
      }
      if (u.pathname === '/repos/acme/ds-bot/pulls/42/files') {
        return new Response(JSON.stringify(files.map(filename => ({ filename }))), { status: 200 })
      }
      if (u.pathname.startsWith('/repos/acme/ds-bot/contents/')) {
        const relPath = decodeURIComponent(u.pathname.replace('/repos/acme/ds-bot/contents/', ''))
        const ref = u.searchParams.get('ref')
        const map = ref === 'head-sha' ? headContents : baseContents
        if (Object.hasOwn(map, relPath)) {
          return new Response(JSON.stringify(encodeJson(map[relPath])), { status: 200 })
        }
        return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 })
      }
      return new Response(JSON.stringify([]), { status: 200 })
    }

    // Standalone rt-contract-baseline.json expansion blocks; reduction passes.
    const rtExpanded = await runPrMergeGuard({
      prNumber: 42,
      currentVersion: '0.4.1',
      repo: 'acme/ds-bot',
      fetchImpl: makeFetch({
        files: [RT_CONTRACT_BASELINE_FILE],
        baseContents: { [RT_CONTRACT_BASELINE_FILE]: { overwrites: {}, externalHooks: { a: 'hook a' } } },
        headContents: { [RT_CONTRACT_BASELINE_FILE]: { overwrites: {}, externalHooks: { a: 'hook a', b: 'hook b' } } },
      }),
    })
    assert.equal(rtExpanded.ok, false)
    assert.equal(rtExpanded.reasons[0].code, 'rt-contract-baseline-expansion')

    const rtShrunk = await runPrMergeGuard({
      prNumber: 42,
      currentVersion: '0.4.1',
      repo: 'acme/ds-bot',
      fetchImpl: makeFetch({
        files: [RT_CONTRACT_BASELINE_FILE],
        baseContents: { [RT_CONTRACT_BASELINE_FILE]: { overwrites: {}, externalHooks: { a: 'hook a', b: 'hook b' } } },
        headContents: { [RT_CONTRACT_BASELINE_FILE]: { overwrites: {}, externalHooks: { a: 'hook a' } } },
      }),
    })
    assert.equal(rtShrunk.ok, true)

    // Co-edit of style-debt.json (lowered) + enforcement file with ui-slot-approved evaluates real JSON.
    const coEditOk = await runPrMergeGuard({
      prNumber: 42,
      currentVersion: '0.4.1',
      repo: 'acme/ds-bot',
      fetchImpl: makeFetch({
        files: [STYLE_DEBT_FILE, 'ds-bot/scripts/style-debt.mjs'],
        labels: ['ui-slot-approved'],
        baseContents: { [STYLE_DEBT_FILE]: { importants: { 'styles.js': { '!important': 10 } } } },
        headContents: { [STYLE_DEBT_FILE]: { importants: { 'styles.js': { '!important': 9 } } } },
      }),
    })
    assert.equal(coEditOk.ok, true)
  })

  it('keeps .github/workflows/pr-merge-guard.yml in parity with every exported baseline constant and failure code', () => {
    const workflow = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'pr-merge-guard.yml'), 'utf8')
    const baselineConstants = Object.keys(milestoneGuard).filter(key => key.endsWith('_FILE')).sort()
    assert.ok(baselineConstants.length >= 4, `expected at least 4 *_FILE exports, got ${baselineConstants.join(', ')}`)
    assert.ok(baselineConstants.includes('STYLE_DEBT_FILE'))
    assert.ok(baselineConstants.includes('RT_CONTRACT_BASELINE_FILE'))

    const importBlockMatch = workflow.match(/const\s*\{([\s\S]*?)\}\s*=\s*await import\(pathToFileURL\(guardPath\)\.href\)/)
    assert.ok(importBlockMatch, 'pr-merge-guard.yml must destructure exports from check-release-milestone.mjs')
    const importBlock = importBlockMatch[1]

    for (const constantName of baselineConstants) {
      assert.match(
        importBlock,
        new RegExp(`\\b${constantName}\\b`),
        `pr-merge-guard.yml must import ${constantName}`,
      )
      assert.match(
        workflow,
        new RegExp(`changedFiles\\.includes\\(${constantName}\\)`),
        `pr-merge-guard.yml must check changedFiles.includes(${constantName})`,
      )
      assert.match(
        workflow,
        new RegExp(`readRepoJson\\(owner,\\s*repo,\\s*${constantName},\\s*baseRef\\)`),
        `pr-merge-guard.yml must fetch base ${constantName} via readRepoJson`,
      )
      assert.match(
        workflow,
        new RegExp(`readRepoJson\\(headOwner,\\s*headRepo,\\s*${constantName},\\s*headRef\\)`),
        `pr-merge-guard.yml must fetch head ${constantName} via readRepoJson`,
      )
    }

    // Milestone refresh recheck filter must match ui-*, style-debt-increase, and rt-contract-baseline-expansion.
    const recheckRegexMatch = workflow.match(/existingStatus\.state !== 'success' && (\/[^/]+\/)\.test\(String\(existingStatus\.description \|\| ''\)\)/)
    assert.ok(recheckRegexMatch, 'pr-merge-guard.yml must define a milestone refresh recheck regex')
    const recheckRegex = new RegExp(recheckRegexMatch[1].slice(1, -1))
    for (const code of [
      'ui-slot-allowlist-expansion: PR expands composer-slot allowlist',
      'ui-debt-increase: PR increases UI architecture debt',
      'ui-guard-enforcement-modified: PR modifies UI guard enforcement files',
      'style-debt-increase: PR increases style debt',
      'rt-contract-baseline-expansion: PR expands host rt contract baseline',
    ]) {
      assert.ok(recheckRegex.test(code), `milestone refresh regex must match "${code}"`)
    }
    assert.equal(recheckRegex.test('future-milestone: PR targets dev'), false)
  })

  it('maintains a valid .github/CODEOWNERS covering all protected enforcement files and baselines', () => {
    const raw = readFileSync(join(REPO_ROOT, '.github', 'CODEOWNERS'), 'utf8')
    const rules = raw
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line.length > 0 && !line.startsWith('#'))

    assert.ok(rules.length > 0, '.github/CODEOWNERS must define ownership rules')
    const patterns = []
    for (const rule of rules) {
      const parts = rule.split(/\s+/)
      assert.ok(parts.length >= 2, `invalid CODEOWNERS line (missing owner): ${rule}`)
      const [pattern, ...owners] = parts
      for (const owner of owners) {
        assert.match(owner, /^@[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?$/, `invalid CODEOWNERS handle "${owner}" in "${rule}"`)
      }
      patterns.push(pattern)
    }

    const isCoveredByCodeowners = (relPath) => {
      const anchored = `/${relPath}`
      return patterns.some((pattern) => {
        if (pattern === anchored || pattern === relPath) return true
        if (pattern.endsWith('/') && anchored.startsWith(pattern)) return true
        return false
      })
    }

    const baselinePaths = Object.entries(milestoneGuard)
      .filter(([key]) => key.endsWith('_FILE'))
      .map(([, value]) => value)

    for (const protectedPath of [...UI_GUARD_ENFORCEMENT_FILES, ...baselinePaths]) {
      assert.ok(
        isCoveredByCodeowners(protectedPath),
        `.github/CODEOWNERS must cover protected file ${protectedPath}`,
      )
    }
  })
})
