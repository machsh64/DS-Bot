import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  buildAlphaInAppReleaseNotesEntry,
  computeNextAlphaVersion,
  findLatestAlphaTag,
  formatAlphaReleaseNotes,
  formatAlphaSourceMarker,
  parseAlphaSourceSha,
  parseAlphaVersion,
  parseStableVersion,
  readAlphaTrainTargetCore,
  stampAlphaVersion,
  summarizeAlphaCommits,
} from '../../scripts/alpha-version.mjs'
import { validateReleaseNotes } from '../scripts/build-release-notes.mjs'
import { getReleaseEntry, pendingReleaseVersions, selectReleaseNotes } from '../src/shared/release-notes.js'

describe('scripts/alpha-version.mjs', () => {
  it('computes the next semantic alpha tag monotonically ahead of the latest stable release', () => {
    const first = computeNextAlphaVersion('v0.4.6', ['v0.4.5', 'v0.4.6'])
    assert.deepEqual(first, {
      version: '0.4.7-alpha.1',
      tag: 'v0.4.7-alpha.1',
      targetStable: '0.4.7',
      number: 1,
      rolledOver: false,
      baseStableTag: 'v0.4.6',
      latestAlphaTag: null,
    })

    const next = computeNextAlphaVersion('v0.4.6', [
      'v0.4.6',
      'v0.4.7-alpha.1',
      'v0.4.7-alpha.2',
      'v0.4.7-alpha.10',
    ])
    assert.equal(next.version, '0.4.7-alpha.11')
    assert.equal(next.tag, 'v0.4.7-alpha.11')
    assert.equal(next.latestAlphaTag, 'v0.4.7-alpha.10')

    // Once v0.4.7 promotes to main, the next Alpha rolls cleanly to v0.4.8-alpha.1.
    const rolled = computeNextAlphaVersion('v0.4.7', [
      'v0.4.6',
      'v0.4.7-alpha.1',
      'v0.4.7-alpha.11',
      'v0.4.7',
    ])
    assert.equal(rolled.version, '0.4.8-alpha.1')
    assert.equal(rolled.targetStable, '0.4.8')
    assert.equal(rolled.rolledOver, false)
    assert.equal(rolled.latestAlphaTag, 'v0.4.7-alpha.11')
  })

  it('rolls forward to the next patch core when alpha.98 is reached and rejects invalid inputs', () => {
    assert.equal(parseStableVersion('v0.4.7-alpha.1'), null)
    assert.equal(parseAlphaVersion('v0.4.7'), null)
    assert.throws(() => computeNextAlphaVersion('nightly', []), /Invalid main stable tag/u)

    const overflow = computeNextAlphaVersion('v0.4.6', ['v0.4.7-alpha.98'])
    assert.equal(overflow.version, '0.4.8-alpha.1')
    assert.equal(overflow.rolledOver, true)
    const afterOverflow = computeNextAlphaVersion('v0.4.6', ['v0.4.7-alpha.98', 'v0.4.8-alpha.1'])
    assert.equal(afterOverflow.version, '0.4.8-alpha.2')
    assert.equal(afterOverflow.rolledOver, true)

    assert.throws(() => stampAlphaVersion('0.4.7-alpha.99'), /Android versionCode/u)
  })

  it('supports advancing to a higher target release core (e.g. 0.5.0-alpha.1), declarative train floor, and Android bounds', (t) => {
    const start050 = computeNextAlphaVersion('v0.4.15', ['v0.4.15', 'v0.4.16-alpha.14'], { targetCore: '0.5.0' })
    assert.deepEqual(start050, {
      version: '0.5.0-alpha.1',
      tag: 'v0.5.0-alpha.1',
      targetStable: '0.5.0',
      number: 1,
      rolledOver: false,
      baseStableTag: 'v0.4.15',
      latestAlphaTag: 'v0.4.16-alpha.14',
    })

    // Without targetCore, subsequent scheduled runs continue on 0.5.0-alpha.N instead of regressing to 0.4.16.
    const next050 = computeNextAlphaVersion('v0.4.15', ['v0.4.15', 'v0.4.16-alpha.14', 'v0.5.0-alpha.1'])
    assert.equal(next050.version, '0.5.0-alpha.2')
    assert.equal(next050.targetStable, '0.5.0')
    assert.equal(next050.rolledOver, false)
    assert.equal(next050.latestAlphaTag, 'v0.5.0-alpha.1')

    // Explicit targetCore equal to active train core increments smoothly on that core.
    const same050 = computeNextAlphaVersion('v0.4.15', ['v0.4.15', 'v0.5.0-alpha.1'], { targetCore: '0.5.0' })
    assert.equal(same050.version, '0.5.0-alpha.2')

    // Even if main cuts a 0.4.16 hotfix, dev stays on the 0.5.0 alpha train monotonically.
    const afterHotfix = computeNextAlphaVersion('v0.4.16', ['v0.4.16', 'v0.5.0-alpha.1', 'v0.5.0-alpha.2'])
    assert.equal(afterHotfix.version, '0.5.0-alpha.3')
    assert.equal(afterHotfix.rolledOver, false)

    // Rollover at alpha.98 works on minor trains too, and rejects patch > 999 overflow.
    const roll050 = computeNextAlphaVersion('v0.4.15', ['v0.5.0-alpha.98'])
    assert.equal(roll050.version, '0.5.1-alpha.1')
    assert.equal(roll050.rolledOver, true)
    assert.throws(() => computeNextAlphaVersion('v0.4.15', ['v0.5.999-alpha.98']), /Android versionCode range/u)
    assert.throws(() => computeNextAlphaVersion('v0.4.999', []), /Android versionCode range/u)

    // Once v0.5.0 promotes to main, the next Alpha moves cleanly to v0.5.1-alpha.1 (ignoring stale floorCore 0.5.0).
    const after050Stable = computeNextAlphaVersion(
      'v0.5.0',
      ['v0.5.0-alpha.1', 'v0.5.0-alpha.3', 'v0.5.0'],
      { floorCore: '0.5.0' },
    )
    assert.equal(after050Stable.version, '0.5.1-alpha.1')
    assert.equal(after050Stable.rolledOver, false)

    // Declarative floorCore lifts 0.4.16 -> 0.5.0-alpha.1 ahead of main, and never downgrades past 0.6.0-alpha.1.
    const floored = computeNextAlphaVersion('v0.4.15', ['v0.4.16-alpha.14'], { floorCore: '0.5.0' })
    assert.equal(floored.version, '0.5.0-alpha.1')
    const pastFloor = computeNextAlphaVersion('v0.4.15', ['v0.6.0-alpha.1'], { floorCore: '0.5.0' })
    assert.equal(pastFloor.version, '0.6.0-alpha.2')

    // Explicit targetCore validation (fail-closed on invalid, <= main, < active train, non-alpha conflict, or Android range overflow).
    assert.throws(() => computeNextAlphaVersion('v0.4.15', [], { targetCore: '0.5.0-alpha.1' }), /Invalid target core/u)
    assert.throws(() => computeNextAlphaVersion('v0.4.15', [], { targetCore: '0.4.15' }), /must be greater than main stable/u)
    assert.throws(() => computeNextAlphaVersion('v0.4.15', ['v0.5.0-alpha.1'], { targetCore: '0.4.17' }), /must not be lower than active alpha core/u)
    assert.throws(() => computeNextAlphaVersion('v0.4.15', ['v0.5.0-rc.1'], { targetCore: '0.5.0' }), /conflicts with existing non-alpha tag/u)
    assert.throws(() => computeNextAlphaVersion('v0.4.15', ['v0.5.0'], { targetCore: '0.5.0' }), /conflicts with existing non-alpha tag/u)
    // Final-target non-alpha conflict guard also protects active trains and alpha.98 rollovers,
    // while still allowing an operator to advance past a blocked floor via explicit targetCore.
    assert.throws(
      () => computeNextAlphaVersion('v0.4.15', ['v0.5.0-alpha.1', 'v0.5.0-rc.1'], { floorCore: '0.5.0' }),
      /conflicts with existing non-alpha tag/u,
    )
    assert.throws(
      () => computeNextAlphaVersion('v0.4.15', ['v0.5.0-alpha.98', 'v0.5.1-rc.1'], { floorCore: '0.5.0' }),
      /conflicts with existing non-alpha tag/u,
    )
    const overridePastRc = computeNextAlphaVersion(
      'v0.4.15',
      ['v0.4.16-alpha.14', 'v0.5.0-rc.1'],
      { floorCore: '0.5.0', targetCore: '0.5.1' },
    )
    assert.equal(overridePastRc.version, '0.5.1-alpha.1')
    assert.throws(() => computeNextAlphaVersion('v0.4.15', [], { targetCore: '0.1000.0' }), /Android versionCode range/u)
    assert.throws(() => computeNextAlphaVersion('v0.4.15', [], { targetCore: '21.0.0' }), /Android versionCode range/u)
    assert.throws(() => computeNextAlphaVersion('v0.4.15', [], { targetCore: '2026.12.28' }), /Android versionCode range/u)

    // CLI reads `.github/alpha-train.json` by default, accepts --train-file / --target-core / --no-train-file,
    // and fails closed on bare flags or missing explicit --train-file.
    const dir = mkdtempSync(join(tmpdir(), 'dsb-alpha-cli-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const tagsFile = join(dir, 'tags.txt')
    writeFileSync(tagsFile, 'v0.4.15\nv0.4.16-alpha.14\n', 'utf8')
    const fixtureTrain = join(dir, 'train.json')
    writeFileSync(fixtureTrain, '{"targetCore":"0.5.0"}\n', 'utf8')

    const cliFixtureTrain = JSON.parse(execFileSync(process.execPath, [
      join(import.meta.dirname, '..', '..', 'scripts', 'alpha-version.mjs'),
      'next', '--main-tag', 'v0.4.15', '--tags-file', tagsFile, '--train-file', fixtureTrain,
    ], { encoding: 'utf8' }))
    assert.equal(cliFixtureTrain.version, '0.5.0-alpha.1')

    // Validate live repo `.github/alpha-train.json` dynamically so future train bumps stay green.
    const liveFloor = readAlphaTrainTargetCore()
    const expectedLive = computeNextAlphaVersion('v0.4.15', ['v0.4.15', 'v0.4.16-alpha.14'], { floorCore: liveFloor })
    const cliDefaultTrain = JSON.parse(execFileSync(process.execPath, [
      join(import.meta.dirname, '..', '..', 'scripts', 'alpha-version.mjs'),
      'next', '--main-tag', 'v0.4.15', '--tags-file', tagsFile,
    ], { encoding: 'utf8' }))
    assert.equal(cliDefaultTrain.version, expectedLive.version)

    const cliNoTrain = JSON.parse(execFileSync(process.execPath, [
      join(import.meta.dirname, '..', '..', 'scripts', 'alpha-version.mjs'),
      'next', '--main-tag', 'v0.4.15', '--tags-file', tagsFile, '--no-train-file', '--target-core', '',
    ], { encoding: 'utf8' }))
    assert.equal(cliNoTrain.version, '0.4.16-alpha.15')

    const cliExplicit = JSON.parse(execFileSync(process.execPath, [
      join(import.meta.dirname, '..', '..', 'scripts', 'alpha-version.mjs'),
      'next', '--main-tag', 'v0.4.15', '--tags-file', tagsFile, '--no-train-file', '--target-core', 'v0.5.0',
    ], { encoding: 'utf8' }))
    assert.equal(cliExplicit.version, '0.5.0-alpha.1')

    assert.throws(
      () => execFileSync(process.execPath, [
        join(import.meta.dirname, '..', '..', 'scripts', 'alpha-version.mjs'),
        'next', '--main-tag', 'v0.4.15', '--tags-file', tagsFile, '--target-core',
      ], { encoding: 'utf8', stdio: 'pipe' }),
      /Missing value for --target-core/u,
    )
    assert.throws(
      () => execFileSync(process.execPath, [
        join(import.meta.dirname, '..', '..', 'scripts', 'alpha-version.mjs'),
        'next', '--main-tag', 'v0.4.15', '--tags-file', tagsFile, '--train-file', join(dir, 'missing-train.json'),
      ], { encoding: 'utf8', stdio: 'pipe' }),
      /Alpha train file not found/u,
    )

    const badTrain = join(dir, 'bad-train.json')
    writeFileSync(badTrain, '{"targetCore":"2026.12.28"}\n', 'utf8')
    assert.throws(() => readAlphaTrainTargetCore(badTrain), /Android versionCode range/u)
    const nonStringTrain = join(dir, 'non-string-train.json')
    writeFileSync(nonStringTrain, '{"targetCore":[]}\n', 'utf8')
    assert.throws(() => readAlphaTrainTargetCore(nonStringTrain), /expected a version string/u)
  })

  it('formats and parses alpha-source markers safely', () => {
    const sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
    const marker = formatAlphaSourceMarker(sha)
    assert.equal(marker, `<!-- alpha-source: ${sha} -->`)
    assert.equal(parseAlphaSourceSha(`Header\n${marker}\nBody`), sha)
    assert.equal(parseAlphaSourceSha('no marker'), null)
    assert.throws(() => formatAlphaSourceMarker('not-a-sha'), /Invalid commit SHA/u)
  })

  it('finds the highest semver alpha tag regardless of input order', () => {
    assert.equal(
      findLatestAlphaTag(['v0.4.7-alpha.2', 'v0.4.8-alpha.1', 'v0.4.7-alpha.10', 'v0.4.8']),
      'v0.4.8-alpha.1',
    )
  })

  it('stamps ds-bot and app manifests + lockfiles in place without touching other files', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'dsb-alpha-stamp-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    mkdirSync(join(dir, 'ds-bot'), { recursive: true })
    mkdirSync(join(dir, 'app'), { recursive: true })
    writeFileSync(join(dir, 'ds-bot', 'package.json'), JSON.stringify({ name: 'ds-bot', version: '0.4.6' }, null, 2))
    writeFileSync(join(dir, 'ds-bot', 'package-lock.json'), JSON.stringify({ version: '0.4.6', packages: { '': { version: '0.4.6' } } }, null, 2))
    writeFileSync(join(dir, 'app', 'package.json'), JSON.stringify({ name: 'ds-bot-app', version: '0.4.6' }, null, 2))
    writeFileSync(join(dir, 'app', 'package-lock.json'), JSON.stringify({
      version: '0.4.6',
      packages: {
        '': { version: '0.4.6' },
        'node_modules/ds-bot': { version: '0.4.6' },
        '../ds-bot': { version: '0.4.6' },
      },
    }, null, 2))

    const res = stampAlphaVersion('0.4.7-alpha.2', dir)
    assert.deepEqual(res, { version: '0.4.7-alpha.2', tag: 'v0.4.7-alpha.2' })
    assert.equal(JSON.parse(readFileSync(join(dir, 'ds-bot', 'package.json'), 'utf8')).version, '0.4.7-alpha.2')
    assert.equal(JSON.parse(readFileSync(join(dir, 'ds-bot', 'package-lock.json'), 'utf8')).packages[''].version, '0.4.7-alpha.2')
    assert.equal(JSON.parse(readFileSync(join(dir, 'app', 'package.json'), 'utf8')).version, '0.4.7-alpha.2')
    const appLock = JSON.parse(readFileSync(join(dir, 'app', 'package-lock.json'), 'utf8'))
    assert.equal(appLock.version, '0.4.7-alpha.2')
    assert.equal(appLock.packages['node_modules/ds-bot'].version, '0.4.7-alpha.2')
    assert.equal(appLock.packages['../ds-bot'].version, '0.4.7-alpha.2')
  })

  it('formats Alpha GitHub release notes with human-readable highlights ahead of collapsible commits', () => {
    const devSha = '6eb1a663756055d35907a20a5884814006fdf025'
    const releaseNotes = [
      {
        version: '0.4.10',
        date: '2026-12-11',
        notes: {
          zh: { intro: '卡片与灵动岛全面统一。', items: ['新增代码模式', '新增实时预览'] },
          en: { intro: 'Unified cards and Dynamic Island.', items: ['Added Code Mode', 'Added Live Preview'] },
        },
      },
      {
        version: '0.4.10-alpha.5',
        date: '2026-12-11',
        notes: {
          zh: { items: ['alpha.5 专属亮点'] },
          en: { items: ['Alpha 5 specific highlight'] },
        },
      },
    ]

    // Base fallback: 0.4.10-alpha.4 picks up 0.4.10 highlights in separate zh/en sections and puts commits inside <details>.
    const body = formatAlphaReleaseNotes({
      version: '0.4.10-alpha.4',
      devSha,
      shortSha: '6eb1a663',
      mainTag: 'v0.4.9',
      prevAlphaTag: 'v0.4.10-alpha.3',
      buildAndroid: true,
      recentCommits: ['- `abc123456` fix: sample commit'],
      releaseNotes,
    })
    assert.equal(parseAlphaSourceSha(body), devSha)
    assert.match(body, /Alpha 预览版/u)
    assert.match(body, /### 更新亮点 \(v0\.4\.10\)/u)
    assert.match(body, /### Highlights \(v0\.4\.10\)/u)
    assert.match(body, /- 新增代码模式/u)
    assert.match(body, /- Added Live Preview/u)
    assert.match(body, /<details>/u)
    assert.ok(body.indexOf('- 新增代码模式') < body.indexOf('### Highlights (v0.4.10)'), 'zh highlights must precede en highlights')
    assert.ok(body.indexOf('- Added Live Preview') < body.indexOf('<details>'), 'highlights must appear before collapsible build details')
    assert.match(body, /`abc123456` fix: sample commit/u)

    // Exact prerelease match wins over base release.
    const exactBody = formatAlphaReleaseNotes({
      version: '0.4.10-alpha.5',
      devSha,
      shortSha: '6eb1a663',
      mainTag: 'v0.4.9',
      prevAlphaTag: 'v0.4.10-alpha.4',
      buildAndroid: false,
      recentCommits: [],
      releaseNotes,
    })
    assert.match(exactBody, /### 更新亮点 \(v0\.4\.10-alpha\.5\)/u)
    assert.match(exactBody, /### Highlights \(v0\.4\.10-alpha\.5\)/u)
    assert.match(exactBody, /- alpha\.5 专属亮点/u)
    assert.doesNotMatch(exactBody, /- 新增代码模式/u)

    // Upcoming major/minor cycle (e.g. dev targeting 0.5.0 while main is v0.4.15 -> 0.4.16-alpha.10):
    // reuses the upcoming 0.5.0 entry strictly above mainTag, never an older/equal stable entry.
    const upcomingNotes = [
      {
        version: '0.5.0',
        date: '2026-12-30',
        notes: {
          zh: { items: ['全新设置页与代码模式 v3'] },
          en: { items: ['Redesigned Settings and Code Mode v3'] },
        },
      },
      {
        version: '0.4.15',
        date: '2026-12-20',
        notes: {
          zh: { items: ['旧版 0.4.15 亮点'] },
          en: { items: ['Old 0.4.15 highlight'] },
        },
      },
    ]
    const upcomingBody = formatAlphaReleaseNotes({
      version: '0.4.16-alpha.10',
      devSha,
      shortSha: '6eb1a663',
      mainTag: 'v0.4.15',
      prevAlphaTag: 'v0.4.16-alpha.9',
      buildAndroid: false,
      recentCommits: ['- `def987654` fix(ui): polish dialog'],
      releaseNotes: upcomingNotes,
    })
    assert.match(upcomingBody, /### 更新亮点 \(v0\.5\.0\)/u)
    assert.match(upcomingBody, /- 全新设置页与代码模式 v3/u)
    assert.doesNotMatch(upcomingBody, /旧版 0\.4\.15 亮点/u)

    // When no matching release-notes entry exists above mainTag, falls back cleanly to a
    // bilingual Alpha summary with build metadata and raw commits tucked inside <details>.
    const fallbackBody = formatAlphaReleaseNotes({
      version: '0.4.16-alpha.10',
      devSha,
      shortSha: '6eb1a663',
      mainTag: 'v0.4.15',
      prevAlphaTag: 'v0.4.16-alpha.9',
      buildAndroid: true,
      recentCommits: [
        '- `def987654` feat(code-mode): layered execution',
        '- `111222333` fix(plugins): tighten restart mask',
        '- `444555666` fix(ui): 修复设置页高亮错位 (#4600)',
        '- `777888999` test(memory): deflake async write test',
      ],
      releaseNotes: upcomingNotes.filter(item => item.version === '0.4.15'),
    })
    assert.equal(parseAlphaSourceSha(fallbackBody), devSha)
    assert.doesNotMatch(fallbackBody, /旧版 0\.4\.15 亮点/u)
    assert.match(fallbackBody, /### 更新说明（Alpha 预览版）/u)
    assert.match(fallbackBody, /- 相对 `v0\.4\.16-alpha\.9` 包含 4 项开发更新（1 项新功能、2 项问题修复、1 项测试与工程维护）/u)
    assert.match(fallbackBody, /- 主要涉及：代码模式、插件、界面/u)
    assert.match(fallbackBody, /- 修复设置页高亮错位$/mu)
    assert.match(fallbackBody, /- 同步包含重新构建的 Android 安装包/u)
    assert.match(fallbackBody, /### Alpha Preview Notes/u)
    assert.match(fallbackBody, /- 4 development commits since `v0\.4\.16-alpha\.9` \(1 feature, 2 fixes, 1 test & maintenance update\)/u)
    assert.match(fallbackBody, /- Areas updated: Code Mode, plugins, UI/u)
    assert.match(fallbackBody, /- Includes a rebuilt Android APK/u)
    assert.ok(fallbackBody.indexOf('### 更新说明（Alpha 预览版）') < fallbackBody.indexOf('<details>'))
    assert.ok(fallbackBody.indexOf('- **Version**:') > fallbackBody.indexOf('<details>'), 'build metadata must stay inside <details>')
    assert.match(fallbackBody, /`def987654` feat\(code-mode\): layered execution/u)

    // Truncated commit window (>40 commits) reports totalCommitCount honestly alongside sampled breakdown.
    const truncatedBody = formatAlphaReleaseNotes({
      version: '0.4.16-alpha.11',
      devSha,
      shortSha: '6eb1a663',
      mainTag: 'v0.4.15',
      prevAlphaTag: 'v0.4.16-alpha.10',
      buildAndroid: false,
      recentCommits: ['- `aaa111222` fix(host): guard timer', '- `bbb333444` feat(im): send files'],
      totalCommitCount: 52,
      releaseNotes: [],
    })
    assert.match(truncatedBody, /包含 52 项开发更新（最近 2 项含 1 项新功能、1 项问题修复）/u)
    assert.match(truncatedBody, /52 development commits since `v0\.4\.16-alpha\.10` \(latest 2 include 1 feature, 1 fix\)/u)
    assert.doesNotMatch(truncatedBody, /同步包含重新构建的 Android 安装包/u)

    // Mixed conventional + freeform commits use "含 / including" so counts stay accurate.
    const mixedBody = formatAlphaReleaseNotes({
      version: '0.4.16-alpha.12',
      devSha,
      shortSha: '6eb1a663',
      mainTag: 'v0.4.15',
      prevAlphaTag: 'v0.4.16-alpha.11',
      buildAndroid: false,
      recentCommits: [
        '- `aaa111222` fix(host): guard timer',
        '- `bbb333444` Keep script output intact when switching modes',
      ],
      releaseNotes: [],
    })
    assert.match(mixedBody, /包含 2 项开发更新（含 1 项问题修复）/u)
    assert.match(mixedBody, /2 development commits since `v0\.4\.16-alpha\.11` \(including 1 fix\)/u)

    // Forced rebuild with 0 commits produces clean bilingual copy.
    const emptyBody = formatAlphaReleaseNotes({
      version: '0.4.16-alpha.12',
      devSha,
      shortSha: '6eb1a663',
      mainTag: 'v0.4.15',
      prevAlphaTag: 'v0.4.16-alpha.11',
      buildAndroid: false,
      recentCommits: [],
      releaseNotes: [],
    })
    assert.match(emptyBody, /无新增代码提交/u)
    assert.match(emptyBody, /no new commits since `v0\.4\.16-alpha\.11`/u)

    // Literal </details> outside backticks in commit subjects is escaped so it cannot break the details block.
    const detailsEscapeBody = formatAlphaReleaseNotes({
      version: '0.4.16-alpha.13',
      devSha,
      shortSha: '6eb1a663',
      mainTag: 'v0.4.15',
      prevAlphaTag: 'v0.4.16-alpha.12',
      buildAndroid: false,
      recentCommits: [
        '- `aaa111222` fix(updates): handle </details> and `</details>` safely',
        '- `bbb333444` fix(ui): follow-up commit stays inside details',
      ],
      releaseNotes: [],
    })
    assert.match(detailsEscapeBody, /&lt;\/details> and `<\/details>`/u)
    assert.equal((detailsEscapeBody.match(/<\/details>/gu) ?? []).length, 2, 'only code-span literal and closing tag exist')

    // Pure internal scopes only appear when no user-facing scopes exist.
    const internalOnly = summarizeAlphaCommits(['- `abc1234` test(ci): stabilize runner'])
    assert.deepEqual(internalOnly.areas, [{ zh: '测试与构建', en: 'CI & build' }])

    // When prevAlphaSource could not be verified as an ancestor, changesBaseTag overrides prevAlphaTag
    // so commit counts and heading base labels stay aligned with the actual git log range.
    const rebasedBaseBody = formatAlphaReleaseNotes({
      version: '0.4.16-alpha.14',
      devSha,
      shortSha: '6eb1a663',
      mainTag: 'v0.4.15',
      prevAlphaTag: 'v0.4.16-alpha.13',
      changesBaseTag: 'v0.4.15',
      buildAndroid: false,
      recentCommits: ['- `aaa111222` fix(host): stabilize startup'],
      releaseNotes: [],
    })
    assert.match(rebasedBaseBody, /相对 `v0\.4\.15` 包含 1 项开发更新/u)
    assert.match(rebasedBaseBody, /1 development commit since `v0\.4\.15`/u)
    assert.match(rebasedBaseBody, /commits since v0\.4\.15 \(1\)/u)
  })

  it('builds validated bilingual in-app Alpha release notes and stamps release-notes-generated.js', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'dsb-alpha-inapp-notes-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    mkdirSync(join(dir, 'ds-bot', 'src', 'shared'), { recursive: true })
    mkdirSync(join(dir, 'app'), { recursive: true })
    writeFileSync(join(dir, 'ds-bot', 'package.json'), JSON.stringify({ name: 'ds-bot', version: '0.4.15' }, null, 2))
    writeFileSync(join(dir, 'app', 'package.json'), JSON.stringify({ name: 'dsbot', version: '0.4.15' }, null, 2))
    const existingReleaseNotes = [{
      version: '0.4.15',
      date: '2026-12-20',
      notes: {
        zh: { intro: '稳定维护版。', items: ['飞书聊天支持发送文件'] },
        en: { intro: 'Maintenance release.', items: ['Send files in Feishu chats'] },
      },
    }]
    writeFileSync(
      join(dir, 'ds-bot', 'src', 'shared', 'release-notes.json'),
      `${JSON.stringify(existingReleaseNotes, null, 2)}\n`,
    )

    // 1. Everyday Alpha without a 0.4.16 entry generates a validator-clean bilingual in-app entry,
    // filtering internal jargon commits while preserving plain user-facing items.
    const entry = buildAlphaInAppReleaseNotesEntry({
      version: '0.4.16-alpha.11',
      date: '2026-12-25',
      mainTag: 'v0.4.15',
      prevAlphaTag: 'v0.4.16-alpha.10',
      changesBaseTag: 'v0.4.16-alpha.10',
      buildAndroid: true,
      recentCommits: [
        '- `1111111` feat(ui): 优化聊天列表滚动体验 (#4650)',
        '- `2222222` fix(plugins): 修复插件掩码竞态和 SQLite 锁问题 (#4651)',
        '- `3333333` fix(host): keep feature-pack catalog literal',
        '- `4444444` fix(memory): avoid SQLite WAL EBUSY crash',
      ],
      releaseNotes: existingReleaseNotes,
    })
    assert.ok(entry !== null)
    assert.equal(entry.version, '0.4.16-alpha.11')
    assert.equal(entry.date, '2026-12-25')
    assert.doesNotThrow(() => validateReleaseNotes([entry]))
    assert.ok(entry.notes.zh.items.some(item => item.includes('包含 4 项开发更新')))
    assert.ok(entry.notes.zh.items.includes('优化聊天列表滚动体验'))
    assert.ok(entry.notes.zh.items.includes('同步包含重新构建的 Android 安装包'))
    assert.ok(!entry.notes.zh.items.some(item => /掩码|竞态|SQLite/u.test(item)), 'jargon commits must be filtered out')
    assert.ok(entry.notes.en.items.includes('Keep feature-pack catalog literal'))
    assert.ok(!entry.notes.en.items.some(item => /SQLite|WAL|EBUSY/u.test(item)), 'en jargon commits must be filtered out')

    // 2. Stamping with notesEntry writes release-notes.json and regenerates release-notes-generated.js
    // so getReleaseEntry & pendingReleaseVersions work offline across Desktop, Plugin, and Mobile.
    stampAlphaVersion('0.4.16-alpha.11', dir, { notesEntry: entry })
    const stampedJson = JSON.parse(readFileSync(join(dir, 'ds-bot', 'src', 'shared', 'release-notes.json'), 'utf8'))
    assert.equal(stampedJson[0].version, '0.4.16-alpha.11')
    assert.equal(stampedJson[1].version, '0.4.15')
    const generatedSource = readFileSync(join(dir, 'ds-bot', 'src', 'shared', 'release-notes-generated.js'), 'utf8')
    assert.match(generatedSource, /"version": "0\.4\.16-alpha\.11"/u)
    assert.equal(getReleaseEntry('0.4.16-alpha.11', stampedJson)?.version, '0.4.16-alpha.11')
    assert.deepEqual(
      pendingReleaseVersions({ current: '0.4.16-alpha.11', lastSeenVersion: '0.4.16-alpha.10', releases: stampedJson }),
      ['0.4.16-alpha.11'],
    )
    assert.deepEqual(
      pendingReleaseVersions({ current: '0.4.16-alpha.11', lastSeenVersion: '0.4.16-alpha.11', releases: stampedJson }),
      [],
    )
    const zhBlock = selectReleaseNotes(getReleaseEntry('0.4.16-alpha.11', stampedJson), 'zh')
    assert.ok(zhBlock?.items.includes('优化聊天列表滚动体验'))

    // 3. Even when an upcoming stable entry (e.g. 0.5.0) exists in release-notes.json, in-app Alpha
    // entries keep per-Alpha delta notes instead of cloning static 0.5.0 copy verbatim across alphas.
    const deltaWithUpcoming = buildAlphaInAppReleaseNotesEntry({
      version: '0.4.16-alpha.12',
      date: '2026-12-25',
      mainTag: 'v0.4.15',
      prevAlphaTag: 'v0.4.16-alpha.11',
      changesBaseTag: 'v0.4.16-alpha.11',
      recentCommits: ['- `5555555` fix(ui): 修复设置页高亮'],
      releaseNotes: [{
        version: '0.5.0',
        date: '2026-12-30',
        notes: {
          zh: {
            intro: '新设置页与代码模式。',
            items: ['全新输入框设置窗'],
            sponsor: { title: 'Sponsor', body: 'Promo text', url: 'https://example.com' },
          },
          en: {
            intro: 'New Settings and Code Mode.',
            items: ['Redesigned Settings window'],
          },
        },
      }, ...existingReleaseNotes],
    })
    assert.equal(deltaWithUpcoming?.version, '0.4.16-alpha.12')
    assert.ok(deltaWithUpcoming?.notes.zh.items.includes('修复设置页高亮'))
    assert.ok(!deltaWithUpcoming?.notes.zh.items.includes('全新输入框设置窗'))
    assert.equal(deltaWithUpcoming?.notes.zh.sponsor, undefined)

    // 4. Native exact or same-core entries return null so hand-authored notes and dedup stay untouched.
    assert.equal(buildAlphaInAppReleaseNotesEntry({
      version: '0.4.16-alpha.11',
      mainTag: 'v0.4.15',
      releaseNotes: [{ version: '0.4.16', date: '2026-12-25', notes: { zh: ['已有同核说明'] } }],
    }), null)

    // 5. Mismatched notesEntry version is rejected fail-closed, and CLI --notes-entry fails on missing files.
    assert.throws(
      () => stampAlphaVersion('0.4.16-alpha.12', dir, { notesEntry: entry }),
      /does not match/u,
    )
    assert.throws(
      () => execFileSync(process.execPath, [
        join(import.meta.dirname, '..', '..', 'scripts', 'alpha-version.mjs'),
        'stamp', '0.4.16-alpha.12', '--root', dir, '--notes-entry', join(dir, 'missing.json'),
      ], { encoding: 'utf8', stdio: 'pipe' }),
      /not found/u,
    )
  })
})
