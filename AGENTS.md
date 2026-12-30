# AGENTS.md

Instructions for AI coding agents. Policy & setup: [CONTRIBUTING.md](CONTRIBUTING.md) · Docs: [docs/README.md](docs/README.md) · UI principles: [docs/design/ui-standard.md](docs/design/ui-standard.md).

## Domain invariants

- **One continuous chat per Bot:** Each Bot has its own saved profile (separate from DSH's profile) and runs in DSH Sessions (one continuous private chat, one per group, separate background tasks; condenses in place or rolls to a fresh part).
- **Distinct request paths:** Model Bots use DSH's agent loop; local-agent Bots delegate tools/models/context to their CLI; auxiliary calls bypass the agent loop; DeepSeek OCR/TTS/ASR and web search/fetch call services directly.
- **Role & privacy boundaries:** Only Main Bots manage other Bots; only the user deletes Bots, changes Main Bot status, or toggles privacy. Private Bots stay isolated from other Bots (never copied or exposed across Bots).

## Non-negotiable rules

1. **Build on DSH; never patch it.** Use documented plugin APIs/entry points only (`repo-invariants.test.js`). Stop and report if DSH lacks a capability.
2. **No secrets & no user data.** Never commit/print secrets or touch `~/.dsh` / `~/.ds-bot` (`scripts/scan.mjs`, `repo-invariants.test.js`). Use `ds-bot/dev/mock-llm.mjs` for tests.
3. **Original material only.** Apache-2.0-compatible code or official connected third-party logos must be listed in `NOTICE`.
4. **Never hand-edit generated bundles.** Edit source, run `npm run build` in `ds-bot/`, and commit rebuilt outputs (`client-bundle.test.js`, `link-bundle.test.js`).
5. **Minimal, on-brand UI via canonical carriers only (`ds-bot/src/client/ui/index.js`).** Keep frontend/UI changes as small and focused as possible—fit existing layouts and entry points, follow [docs/design/ui-standard.md](docs/design/ui-standard.md), avoid unsolicited redesigns, redundant helper copy, or foreign styling, verify light/dark themes, and attach Before/After screenshots in UI PRs. Compose UI from `DeepView`, `DynamicIsland`, `Dialog`, `LiquidSurface`, `Slider`, `PopoverMenu`, `HoverTip`, `controls.js`, `LAYER`, and `motion.js` springs—never invent parallel cards, raw controls, or composer status docks, and never raise debt/allowlist baselines (`ui-architecture-guard`, `composer-slot-guard`, `style-debt`, `ui-standard-guards`, `PR merge guard`).
6. **Git, PRs & scope.** Branch from `origin/dev`, target `dev` (never `main` or `dev/*`), keep human authorship only (never add AI as author or `Co-authored-by`), never edit `CHANGELOG.md` in feature PRs, fill `.github/pull_request_template.md` (`Agent:`, `Changelog`, `Fixes #`), skip `maintainer`/assigned issues, and close issues only with evidence. Read `docs/plans/` and `docs/vision.md` before changing decided behavior.

## Verify every change

- `ds-bot/`: `npm run build && npm test && npm run lint` (covers UI/style/i18n/host-cycles/`rt`-contract/docs/repo-invariant guards; add `dev/smoke.mjs` for host changes, `npm run test:browser` for browser changes, and `npm run test:windows:shard -- --shard 1/6 --retries 1 --timeout 240000` to reproduce a Windows CI shard; use `node scripts/rt-contract.mjs --write-types` when changing `rt`).
- Other touched packages: `app/` (`npm run build && npm test && node ../scripts/check-desktop-selectors.mjs`; `app/` edits are also checked by `ds-bot/` cross-package guards in CI), `link/` (`npm run typecheck && npm test`), `mobile/` (`npm run typecheck && npm run lint && npm run export:web && npm test`), `cloud-auth/` & `telemetry/` (`npm test`).
- Android native (`mobile/plugins/android-native*`, `mobile/app.json`, `mobile/app.config.js`): in `mobile/`, run `npx expo prebuild --platform android --no-install && (cd android && ./gradlew :app:compileDebugKotlin :app:testDebugUnitTest --no-daemon --build-cache --console=plain)`.
- Repo-wide: `git archive HEAD | tar -x -C /tmp/ds-bot-tree && node scripts/scan.mjs /tmp/ds-bot-tree`.
- Commit messages in English (imperative subject, why in body); comment **why**, not **what**.
