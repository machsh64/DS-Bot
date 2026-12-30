import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { importTeam } from '../src/import.mjs'
import { createDeferredPrompt } from '../src/update-prompt.mjs'
import { summarizeReleaseNotes, watchReleases, watchUpdates } from '../src/updates.mjs'
import { formatAlphaReleaseNotes } from '../../scripts/alpha-version.mjs'

describe('pre-update release notes summary', () => {
  test('summarizeReleaseNotes strips download blocks, tables, HTML, and PR citations', () => {
    const body = [
      '<!-- downloads -->',
      '## Download / 下载',
      '| System | File |',
      '| --- | --- |',
      '| macOS | DS-Bot.zip |',
      '<!-- /downloads -->',
      '',
      '### Added',
      '- **Settings console**: New [overview](https://example.com) and `⌘K` search. (#2028)',
      '- **Feature packs**: Load MCP and skills on demand. (by @alice; #2019)',
      '- Third item',
      '- Fourth item',
      '- Fifth item should be capped',
    ].join('\n')

    const summary = summarizeReleaseNotes(body)
    assert.equal(summary.split('\n').length, 4)
    assert.match(summary, /^• Settings console: New overview and ⌘K search\./)
    assert.doesNotMatch(summary, /Download|DS-Bot\.zip|#2028|@alice|Fifth item/)

    const htmlSummary = summarizeReleaseNotes([
      { version: '0.3.10', note: '<ul><li><strong>Clean UI</strong> (<a href="https://x">#12</a>)</li><li>Fast startup</li></ul>' },
    ])
    assert.equal(htmlSummary, '• Clean UI\n• Fast startup')

    const htmlWithDownloadsAndEntities = summarizeReleaseNotes(
      '<h2>Download / 下载</h2><table><tr><th>System</th><th>File</th></tr><tr><td>macOS</td><td>DS-Bot.zip</td></tr></table>'
      + '<p>Manual download instructions should be skipped</p>'
      + '<h2>Highlights</h2><ul><li>It&#x27;s faster &amp;amp; &#39;cleaner&#39;</li><li>Keep &amp;lt;tag&amp;gt; literal</li></ul>',
    )
    assert.equal(htmlWithDownloadsAndEntities, "• It's faster &amp; 'cleaner'\n• Keep &lt;tag&gt; literal")
    assert.doesNotMatch(htmlWithDownloadsAndEntities, /Download|DS-Bot\.zip|Manual download/)

    assert.equal(summarizeReleaseNotes(''), '')
    assert.equal(summarizeReleaseNotes(null), '')
  })

  test('watchReleases passes extracted summary through deferred prompt', async () => {
    const asked = []
    const state = { shown: false }
    const deferred = createDeferredPrompt({
      ask: async (version, meta) => { asked.push({ version, meta }); return false },
      shown: () => state.shown,
      log: { info: () => {}, error: () => {} },
    })
    const watcher = watchReleases({
      current: '0.3.9',
      arch: 'arm64',
      fetch: async () => ({
        ok: true,
        json: async () => [{
          tag_name: 'v0.3.10',
          html_url: 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.3.10',
          body: '<!-- downloads -->\n| a | b |\n<!-- /downloads -->\n- Faster settings\n- Bug fixes (#99)',
          assets: [{ name: 'DS-Bot-0.3.10-mac-arm64.zip' }],
        }],
      }),
      ask: (version, meta) => deferred.prompt(version, meta),
      open: () => {},
      log: { info: () => {}, error: () => {} },
    })
    await watcher.latest()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(deferred.waiting(), '0.3.10')
    assert.equal(watcher.state().notes, '• Faster settings\n• Bug fixes')

    state.shown = true
    await deferred.flush()
    assert.deepEqual(asked, [{ version: '0.3.10', meta: { notes: '• Faster settings\n• Bug fixes' } }])
    watcher.stop()
  })

  test('watchUpdates forwards electron-updater releaseNotes to ask', async () => {
    const listeners = new Map()
    const updater = {
      autoDownload: true,
      autoInstallOnAppQuit: true,
      on: (event, fn) => { listeners.set(event, fn) },
      checkForUpdates: async () => ({ isUpdateAvailable: false }),
      quitAndInstall: () => {},
    }
    const asked = []
    const watcher = watchUpdates({
      updater,
      beforeInstall: async () => {},
      ask: async (version, meta) => { asked.push({ version, meta }); return false },
      log: { info: () => {}, error: () => {} },
    })
    await watcher.latest()
    listeners.get('update-downloaded')({
      version: '0.3.10',
      releaseNotes: '<p>- Smoother chats</p><p>- Better stability</p>',
    })
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.deepEqual(asked, [{ version: '0.3.10', meta: { notes: '• Smoother chats\n• Better stability' } }])
    watcher.stop()
  })

  test('importTeam seeds currentVersion into staged state.json without modifying source DSH home', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'dsb-import-rn-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const from = join(root, 'from')
    const to = join(root, 'to')
    const workspace = join(root, 'workspace')
    mkdirSync(join(from, 'bot'), { recursive: true })
    mkdirSync(to, { recursive: true })
    const sourceState = {
      version: 1,
      mainBotIds: ['b1'],
      bots: { b1: { id: 'b1', name: 'Chief' } },
      rooms: {},
      agents: {},
    }
    writeFileSync(join(from, 'bot', 'state.json'), JSON.stringify(sourceState))

    await importTeam({ from, to, workspace, currentVersion: '0.3.10' })

    const imported = JSON.parse(readFileSync(join(to, 'bot', 'state.json'), 'utf8'))
    assert.equal(imported.lastSeenVersion, '0.3.10')
    // Source DSH home remains untouched.
    const untouched = JSON.parse(readFileSync(join(from, 'bot', 'state.json'), 'utf8'))
    assert.equal('lastSeenVersion' in untouched, false)
  })

  test('preserves backtick angle-bracket tokens and avoids double-decoding numeric entities in summaries', () => {
    const htmlWithCode = [
      '<ul>',
      '<li>Preserve `</DSML>` and `<ThemedShell />` tokens in summaries</li>',
      '<li>Literal &#38;lt; and &amp;lt; stay escaped, while &#x27;ok&#x27; decodes</li>',
      '</ul>',
    ].join('\n')
    const summary = summarizeReleaseNotes(htmlWithCode)
    assert.match(summary, /<\/DSML>/)
    assert.match(summary, /<ThemedShell \/>/)
    assert.match(summary, /&lt;/)
    assert.match(summary, /'ok'/)
  })

  test('summarizeReleaseNotes extracts plain highlights from Alpha pre-release notes ahead of commit hashes', () => {
    const alphaBody = [
      '<!-- downloads -->',
      '## Download / 下载',
      '| System | File |',
      '| --- | --- |',
      '| macOS | DS-Bot-0.4.10-alpha.4-mac-arm64.zip |',
      '<!-- /downloads -->',
      '',
      formatAlphaReleaseNotes({
        version: '0.4.10-alpha.4',
        devSha: '6eb1a663756055d35907a20a5884814006fdf025',
        shortSha: '6eb1a663',
        mainTag: 'v0.4.9',
        prevAlphaTag: 'v0.4.10-alpha.3',
        buildAndroid: true,
        recentCommits: ['- `d5092be66` fix(app): internal commit'],
        releaseNotes: [{
          version: '0.4.10',
          date: '2026-12-11',
          notes: {
            zh: {
              intro: '卡片与灵动岛全面统一。',
              items: ['新增代码模式与脚本定时任务', '新增内置 X 连接器与实时预览'],
            },
            en: {
              intro: 'Unified cards and Dynamic Island.',
              items: ['Added Code Mode and scheduled scripts', 'Added X connector and Live Preview'],
            },
          },
        }],
      }),
    ].join('\n')

    const summary = summarizeReleaseNotes(alphaBody)
    assert.match(summary, /新增代码模式与脚本定时任务/)
    assert.match(summary, /Added Code Mode and scheduled scripts/)
    assert.doesNotMatch(summary, /d5092be66|Source commit|DS-Bot-0\.4\.10/)

    // Short (< 4 highlights) Alpha notes in both Markdown and rendered HTML must strip
    // collapsible <details> blocks so build metadata and commit hashes never leak.
    const shortMd = formatAlphaReleaseNotes({
      version: 'v0.4.10-alpha.5',
      devSha: '6eb1a663756055d35907a20a5884814006fdf025',
      shortSha: '6eb1a663',
      mainTag: 'v0.4.9',
      prevAlphaTag: 'v0.4.10-alpha.4',
      buildAndroid: false,
      recentCommits: ['- `d5092be66` fix(app): internal commit'],
      releaseNotes: [{
        version: '0.4.10-alpha.5',
        date: '2026-12-11',
        notes: {
          zh: { items: ['修复启动弹窗'] },
          en: { items: ['Fixed startup dialog'] },
        },
      }],
    })
    assert.match(shortMd, /- \*\*Version\*\*: `v0\.4\.10-alpha\.5`/u)
    const shortMdSummary = summarizeReleaseNotes(shortMd)
    assert.equal(shortMdSummary, '• 修复启动弹窗\n• Fixed startup dialog')
    assert.doesNotMatch(shortMdSummary, /Version|Source commit|d5092be66/u)

    const shortHtml = [
      '<h3>更新亮点 / Highlights (v0.4.10-alpha.5)</h3>',
      '<ul><li>修复启动弹窗</li></ul>',
      '<ul><li>Fixed startup dialog</li></ul>',
      '<details><summary>Build details</summary><ul><li><strong>Version</strong>: <code>v0.4.10-alpha.5</code></li><li><code>d5092be66</code> fix(app): internal commit</li></ul></details>',
    ].join('\n')
    const shortHtmlSummary = summarizeReleaseNotes(shortHtml)
    assert.equal(shortHtmlSummary, '• 修复启动弹窗\n• Fixed startup dialog')
    assert.doesNotMatch(shortHtmlSummary, /Version|d5092be66|Build details/u)
  })

  test('summarizeReleaseNotes selects locale-matching highlights for bilingual stable and Alpha releases and skips legacy bare build metadata', () => {
    const bilingualStable = [
      '<!-- downloads -->',
      '## Download / 下载',
      '| System | File |',
      '<!-- /downloads -->',
      '',
      '<!-- hotfix -->',
      '## 更新亮点',
      '### ✨ 新增功能',
      '- **飞书发送文件**：支持直接发送本地文件（[#4349](https://example.com)）',
      '- **手机端新建对话**：支持直接与 Bot 开启新对话',
      '',
      '---',
      '',
      '## Release Highlights',
      '### ✨ Added',
      '- **Feishu file sending**: send local files directly ([#4349](https://example.com))',
      '- **Mobile new chat**: start a new chat with a Bot on mobile',
    ].join('\n')

    const zhStable = summarizeReleaseNotes(bilingualStable, { locale: 'zh' })
    assert.equal(zhStable, '• 飞书发送文件：支持直接发送本地文件\n• 手机端新建对话：支持直接与 Bot 开启新对话')
    assert.doesNotMatch(zhStable, /Feishu file sending|Mobile new chat/u)

    const zhTwStable = summarizeReleaseNotes(bilingualStable, { locale: 'zh-TW' })
    assert.equal(zhTwStable, zhStable)

    const enStable = summarizeReleaseNotes(bilingualStable, { locale: 'en' })
    assert.equal(enStable, '• Feishu file sending: send local files directly\n• Mobile new chat: start a new chat with a Bot on mobile')
    assert.doesNotMatch(enStable, /飞书发送文件|手机端新建对话/u)

    const jaStable = summarizeReleaseNotes(bilingualStable, { locale: 'ja' })
    assert.equal(jaStable, enStable)

    // New bilingual Alpha fallback (without release-notes.json entry) shows Chinese in zh and English in en.
    const alphaFallback = formatAlphaReleaseNotes({
      version: '0.4.16-alpha.10',
      devSha: 'cd0756c79c98f0c74549cea86daf51f6c0af1cf8',
      shortSha: 'cd0756c7',
      mainTag: 'v0.4.15',
      prevAlphaTag: 'v0.4.16-alpha.9',
      buildAndroid: true,
      recentCommits: [
        '- `4b1887109` fix(plugins): tighten restart mask',
        '- `a45836848` feat(ui): polish sidebar header',
      ],
      releaseNotes: [],
    })
    const zhAlpha = summarizeReleaseNotes(alphaFallback, { locale: 'zh' })
    assert.match(zhAlpha, /相对 v0\.4\.16-alpha\.9 包含 2 项开发更新/u)
    assert.match(zhAlpha, /主要涉及：插件、界面/u)
    assert.match(zhAlpha, /同步包含重新构建的 Android 安装包/u)
    assert.doesNotMatch(zhAlpha, /development commits|Areas updated|Version:|Source commit:/u)

    const enAlpha = summarizeReleaseNotes(alphaFallback, { locale: 'en' })
    assert.match(enAlpha, /2 development commits since v0\.4\.16-alpha\.9/u)
    assert.match(enAlpha, /Areas updated: plugins, UI/u)
    assert.match(enAlpha, /Includes a rebuilt Android APK/u)
    assert.doesNotMatch(enAlpha, /包含 2 项开发更新|主要涉及|Version:|Source commit:/u)

    // Already-published legacy Alpha bodies with bare build metadata never surface Version/Source commit lines.
    const legacyAlpha = [
      '<!-- alpha-source: cd0756c79c98f0c74549cea86daf51f6c0af1cf8 -->',
      '',
      '> **Alpha pre-release** built from `dev` @ `cd0756c7`.',
      '',
      '- **Version**: `v0.4.16-alpha.10`',
      '- **Source commit**: `cd0756c79c98f0c74549cea86daf51f6c0af1cf8`',
      '- **Base stable**: `v0.4.15` · **Previous Alpha**: `v0.4.16-alpha.9`',
      '- **Android APK**: Rebuilt for this Alpha',
      '',
      '### Changes since v0.4.16-alpha.9',
      '- `1d9a1231b` fix(host): resync the command shield (#4597)',
    ].join('\n')
    const legacySummary = summarizeReleaseNotes(legacyAlpha, { locale: 'zh' })
    assert.equal(legacySummary, '• 1d9a1231b fix(host): resync the command shield')
    assert.doesNotMatch(legacySummary, /Version:|Source commit:|Base stable:|Android APK:|Alpha pre-release/u)

    // HTML blockquote channel callout is stripped too.
    const htmlWithCallout = '<blockquote><p><strong>Alpha pre-release</strong></p></blockquote><p>修复启动弹窗</p><p>Fixed startup dialog</p>'
    assert.equal(summarizeReleaseNotes(htmlWithCallout, { locale: 'zh' }), '• 修复启动弹窗')
    assert.equal(summarizeReleaseNotes(htmlWithCallout, { locale: 'en' }), '• Fixed startup dialog')

    // Explicit English section heading wins even when an English bullet quotes CJK UI text.
    const quotedCjk = [
      '### 更新亮点',
      '- 修复「关于」按钮对齐',
      '',
      '### Highlights',
      '- Fixed 「关于」 button alignment',
    ].join('\n')
    assert.equal(summarizeReleaseNotes(quotedCjk, { locale: 'en' }), '• Fixed 「关于」 button alignment')
    assert.equal(summarizeReleaseNotes(quotedCjk, { locale: 'zh' }), '• 修复「关于」按钮对齐')

    // HTML <hr> resets sectionLang just like Markdown ---.
    const htmlHrDivider = '<h3>更新亮点</h3><p>中文说明</p><hr><p>English note after divider</p>'
    assert.equal(summarizeReleaseNotes(htmlHrDivider, { locale: 'en' }), '• English note after divider')
    assert.equal(summarizeReleaseNotes(htmlHrDivider, { locale: 'zh' }), '• 中文说明')

    // Mixed bilingual heading uses dominant-script detection so an English bullet quoting
    // a short Chinese UI label stays in English summaries instead of routing to Chinese.
    const mixedHeadingQuotedCjk = [
      '### 更新亮点 / Highlights',
      '- 修复「关于」按钮对齐',
      '- Fixed 「关于」 button alignment',
    ].join('\n')
    assert.equal(summarizeReleaseNotes(mixedHeadingQuotedCjk, { locale: 'en' }), '• Fixed 「关于」 button alignment')
    assert.equal(summarizeReleaseNotes(mixedHeadingQuotedCjk, { locale: 'zh' }), '• 修复「关于」按钮对齐')

    // ASCII-only topic subheadings inside a Chinese section preserve Chinese section context.
    const asciiSubheadingInZh = [
      '## 更新亮点',
      '### UI',
      '- 优化侧边栏布局',
      '### MCP',
      '- 支持按需加载工具',
      '## Release Highlights',
      '### UI',
      '- Polished sidebar layout',
    ].join('\n')
    assert.equal(summarizeReleaseNotes(asciiSubheadingInZh, { locale: 'zh' }), '• 优化侧边栏布局\n• 支持按需加载工具')
    // Version-only headings like `## v0.4.16` stay neutral so per-line language detection runs.
    const versionOnlyHeading = [
      '## v0.4.16',
      '- 新增自动更新中文说明',
      '- Added localized Alpha release notes',
    ].join('\n')
    assert.equal(summarizeReleaseNotes(versionOnlyHeading, { locale: 'zh' }), '• 新增自动更新中文说明')
    assert.equal(summarizeReleaseNotes(versionOnlyHeading, { locale: 'en' }), '• Added localized Alpha release notes')
  })

  test('watchReleases and watchUpdates pass dynamic locale to summarizeReleaseNotes', async () => {
    const bilingualBody = [
      '### 更新亮点 (v0.5.0)',
      '- 新增代码模式',
      '',
      '### Highlights (v0.5.0)',
      '- Added Code Mode',
    ].join('\n')

    const askedReleases = []
    let activeLocale = 'zh'
    const watcher = watchReleases({
      current: '0.4.15',
      arch: 'arm64',
      channel: 'alpha',
      locale: () => activeLocale,
      fetch: async () => ({
        ok: true,
        json: async () => [{
          tag_name: 'v0.4.16-alpha.11',
          prerelease: true,
          html_url: 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.4.16-alpha.11',
          body: bilingualBody,
          assets: [{ name: 'DS-Bot-0.4.16-alpha.11-mac-arm64.zip' }],
        }],
      }),
      ask: async (version, meta) => { askedReleases.push({ version, meta }); return false },
      open: () => {},
      log: { info: () => {}, error: () => {} },
    })
    await watcher.latest()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(watcher.state().notes, '• 新增代码模式')
    assert.deepEqual(askedReleases, [{ version: '0.4.16-alpha.11', meta: { notes: '• 新增代码模式' } }])
    watcher.stop()

    const listeners = new Map()
    const updater = {
      autoDownload: true,
      autoInstallOnAppQuit: true,
      on: (event, fn) => { listeners.set(event, fn) },
      checkForUpdates: async () => ({ isUpdateAvailable: false }),
      quitAndInstall: () => {},
    }
    const askedUpdates = []
    activeLocale = 'en'
    const updateWatcher = watchUpdates({
      updater,
      current: '0.4.15',
      channel: 'alpha',
      locale: () => activeLocale,
      beforeInstall: async () => {},
      ask: async (version, meta) => { askedUpdates.push({ version, meta }); return false },
      log: { info: () => {}, error: () => {} },
    })
    await updateWatcher.latest()
    listeners.get('update-downloaded')({
      version: '0.4.16-alpha.11',
      releaseNotes: bilingualBody,
    })
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.deepEqual(askedUpdates, [{ version: '0.4.16-alpha.11', meta: { notes: '• Added Code Mode' } }])
    updateWatcher.stop()
  })
})
