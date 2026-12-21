<!--
Base branch: dev. Hotfixes and releases only: main.
目标分支选 dev。只有热修和发版才选 main。
-->

## Issue

Fixes #

## Agent

<!-- Required when an AI agent opens this PR. Keep human as git author. / 由 AI Agent 开 PR 时必填；git 提交作者仍保留人类。 -->
Agent: <Agent> (<Model>)

## What changed / 改了什么



## Changelog

<!-- One sentence that users will notice, or "none". Do not edit CHANGELOG.md. / 一句用户能看到的变化，没有写「无」。不要改 CHANGELOG.md。 -->



## How I checked it / 怎么验证的

- [ ] `npm test` (in `ds-bot/`)
- [ ] `node scripts/build-client.mjs --check` & `node scripts/build-link.mjs --check`
- [ ] `npm run lint`
- [ ] Other touched packages tested (`app/`, `link/`, `mobile/`, `cloud-auth/`, `telemetry/`, `scripts/check-desktop-selectors.mjs`) / 涉及的其他包均已自测
- [ ] Smoke test (for `ds-bot/index.js` or `src/host/`) or `npm run test:browser` (for `src/host/browser/`) / 改了服务端或浏览器时跑冒烟/浏览器测试
- [ ] Screenshot or preview attached, for interface changes / 界面改动已附截图或预览

## Checklist / 检查

- [ ] One issue, one subject. / 只做一件事。
- [ ] Generated bundles rebuilt and committed (`npm run build` in `ds-bot/` when `src/client/`, `src/deep-view/`, `src/office/`, `src/shared/`, or `link/` changed). / 改动涉及生成产物时已重新 `npm run build` 并提交。
- [ ] New `t('...')` UI copy translated across all locale packs (`ds-bot/test/i18n.test.js`). / 新增 `t('...')` 界面文案已补齐多语言翻译。
- [ ] No keys, tokens or personal data, also in screenshots. / 没有密钥、token 或个人信息，截图里也没有。
- [ ] No AI tool as author or `Co-authored-by`. / 没有把 AI 工具写成作者或 `Co-authored-by`。
- [ ] Substantive external issue/idea credited with `Co-authored-by` (GitHub noreply, unless opted out), or N/A. / 促成改动的高质量外部 Issue/想法已按规范加 `Co-authored-by`（GitHub noreply 邮箱，对方介意除外），或不适用。
