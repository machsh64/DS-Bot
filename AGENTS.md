# AGENTS.md

Instructions for AI coding agents. Full workflow: [CONTRIBUTING.md](CONTRIBUTING.md) · Docs index: [docs/README.md](docs/README.md) · UI standard: [docs/design/ui-standard.md](docs/design/ui-standard.md).

## Repo map (DSH `0.2.2-rc.5`)

| Path | Scope |
|---|---|
| `ds-bot/` | Core DSH plugin (`plugin.js` → `index.js`, `src/{host,client,deep-view,office,shared}/`, `web-search.js`, `web-fetch.js`, `code-mode.js`, `bin/`, `cordis.patch.yml`) |
| `app/` | Electron desktop app (`src/` main, `ui/src/` own React frontend, `engine/` pinned DSH host profile) |
| `link/` | Noise IK encrypted link (`src/`) and Relay Server (`server/`) |
| `mobile/` | Expo React Native app (iOS / Android) and browser remote (`export:web`) |
| `cloud-auth/`, `telemetry/` | Cloudflare Worker + D1 OAuth 2.0/OIDC service and opt-in anonymous telemetry collector |
| `browser-plugins/`, `docker/` | Standalone DSH browser wrappers/benchmarks and Docker images/Compose |
| `docs/`, `scripts/` | Plans (`docs/plans/`), vision, self-maintenance, release checklist, and CI/hygiene scripts |

**Core invariants:** Each Bot has its own saved profile (separate from DSH's profile) and runs in DSH Sessions (one continuous private chat, one per group, separate background tasks; condenses in place or rolls to a fresh part). Request paths differ—model Bots use DSH's agent loop; local-agent Bots use the CLI's tools/models; auxiliary calls bypass the agent loop; DeepSeek OCR/TTS/ASR and web search/fetch call services directly. Only Main Bots manage other Bots; only the user deletes Bots or changes Main Bot status.

## Hard rules

1. **Build on DSH; never patch it.** Use documented plugin APIs and entry points (`@deepseek-ai/dsh/profile-boot`, `dsh` CLI). Stop and report if DSH lacks a capability.
2. **No secrets.** Never write, print, or commit API keys, tokens, cookies, personal paths/emails, or `DSH_HOME` contents. Use `ds-bot/dev/mock-llm.mjs` for tests.
3. **Original material only.** Apache-2.0-compatible code or official logos for connected third-party products must be listed in `NOTICE`.
4. **Never hand-edit generated bundles.** `npm run build` in `ds-bot/` produces **5 committed outputs**: `client.js`, `assets/deep-view-rich.js`, `office.js`, `src/shared/release-notes-generated.js`, and `link.js`. Edit source, rebuild, commit both.
5. **Do not touch user DSH data.** Desktop app import only reads `~/.dsh`; tests isolate state in `.dsh-test-<name>/`. Never point tests at `~/.dsh`, `~/.ds-bot`, or a running user DSH.
6. **Canonical UI carriers only (`ds-bot/src/client/ui/index.js`).**
   - **One card:** `DeepView` (`ui/deep-view.js`, blocks in `ui/deep-view-blocks.js` / `ui/deep-view-row.js`, `show_view` blueprints in `deep-view-blueprint.js`, approvals in `approval-card.js`). Pending cards mount inline in `RequestTail` / `IntoTranscript` (`transcript-tail.js`). Never add a second card, `.bt-q` frame, `bt-q-raised`, or `bt-q-dock`.
   - **One status surface:** `DynamicIsland` (`ui/island.js`). Never add persistent bars or docks above the composer.
   - **Primitives:** reuse `Slider`, `Dialog` (no custom mask/scrim props), `LAYER`/`--bt-z-*` (no `z-index >= 45`), `PopoverMenu`, `HoverTip`, `useScrollFade`, `controls.js`, and `motion.js` springs. No raw `<select>`, `<input type="range">`, `role="switch"`, or hand-rolled modals in `ds-bot/src/client/` or `app/ui/src/`.
   - **Strict gates:** `ui/deep-view*.js`, `request-registry.js`, and `transcript-tail.js` must not import `src/deep-view/*` or business cards. Enforced by `ui-architecture-guard.test.js`, `composer-slot-guard.test.js`, `style-debt.test.js`, `app/test/composer-slot-guard.test.mjs`, `mobile/src/ui/architecture-guard.test.ts`, and `PR merge guard` (`.github/workflows/pr-merge-guard.yml` blocks allowlist/debt increases and edits to `UI_GUARD_ENFORCEMENT_FILES` without maintainer `ui-slot-approved`). When removing debt, update baselines with `node scripts/style-debt.mjs --write` or `node scripts/ui-architecture-guard.mjs --write`.
7. **Host, desktop & i18n guards.**
   - Zero ESM cycles in `ds-bot/index.js` + `ds-bot/src/host/` (`host-cycles.test.js`); keep `rt` contract & types synced (`rt-contract.test.js`, `node scripts/rt-contract.mjs --write-types`).
   - No `--dsh-*` vars or DSH-private selectors in `app/ui/src/` outside `*-dsh.js` (`scripts/check-desktop-selectors.mjs`).
   - Every `t('...')` key in `ds-bot/src/{client,shared}/` must be translated in `ds-bot/src/client/locales/{zh,ja,ko,es,fr,de}.js` (`i18n.test.js`).

## Commands

```sh
# ds-bot/ (uses dev/harness/ via `npm run harness` or DSH_HARNESS)
npm ci && npm ci --prefix ../link && npm run harness
npm run build                                 # builds all 5 committed artifacts
npm test                                      # unit tests + bundle checks (npm run test:windows for --test-concurrency=2)
node scripts/build-client.mjs --check && node scripts/build-link.mjs --check
npm run lint                                  # oxlint
npm run test:browser                          # Chromium tests (once: npx playwright-core install --only-shell chromium)
CONTEXT_WINDOW=100000 CHECK_RATIO=0.45 dev/bench.sh smoke 3096 8796 reset && node dev/smoke.mjs smoke 3096
dev/bench.sh smoke 3096 8796 stop             # always stop benches you start

# Other packages (run inside each dir)
# app/:       ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci && npm run build && npm test && node ../scripts/check-desktop-selectors.mjs
# link/:      npm ci && npm run typecheck && npm test
# mobile/:    npm ci --prefix ../link && npm ci && npm run typecheck && npm test
# cloud-auth/ & telemetry/: npm test

# Repo-wide leak/hygiene scan (run from repo root; CI-enforced on every PR)
mkdir -p /tmp/ds-bot-tree && git archive HEAD | tar -x -C /tmp/ds-bot-tree && node scripts/scan.mjs /tmp/ds-bot-tree
```

Run checks for every touched package; add smoke test for `ds-bot/index.js` or `src/host/`, and `test:browser` for `src/host/browser/`.

## Git, PRs & reviews

See [CONTRIBUTING.md](CONTRIBUTING.md#how-we-work) for full policy. Agent rules:

- **Branches:** From `origin/dev` as `fix/<issue>-<name>`, `feat/<issue>-<name>`, `docs/<name>`, or `chore/<name>` (never `dev/*`). Target `dev`, not `main`. Sync with `scripts/merge-dev.sh`; never rebase or force-push pushed branches.
- **PRs:** Fill `.github/pull_request_template.md`, link `Fixes #<n>`, put the user-visible one-liner in **Changelog** (never edit `CHANGELOG.md`), include `Agent: <Agent> (<Model>)`, add `agent/*` label (`agent/antigravity`, `agent/claude-code`, `agent/codex`, `agent/devin`, `agent/dsbot`, `agent/other`), and set the Milestone if decided.
- **Authorship:** Human requester is git author/committer; never add AI as author or `Co-authored-by`. Human issue/idea credit follows [CONTRIBUTING.md](CONTRIBUTING.md#issue-co-author-credit).
- **Reviews:** Start with `Review: approved | changes-requested | needs-decision` and `Reviewer: <Agent> (<Model>) @ <short-sha>`, then set mutually-exclusive `review/*` and `reviewed-by/<agent>` labels (auto-reset on non-base-sync pushes via `pr-triage-labels.yml`).
- **Scope & skills:** Read `docs/plans/` and `docs/vision.md` before changing behavior; add a plan doc in the same PR for large features; skip `maintainer`-labeled or assigned issues; close issues only with evidence. Skills: [issue-triage](.agents/skills/issue-triage/SKILL.md) · [ui-interaction-audit](.agents/skills/ui-interaction-audit/SKILL.md) · [record-browser-gif](.agents/skills/record-browser-gif/SKILL.md).

## Style

- Match surrounding code; comment **why**, not **what**.
- Commit messages in English: imperative subject, rationale in body.
- Keep EN/ZH doc pairs (`README*`, `CONTRIBUTING*`, `docs/known-issues*`, `docs/vision*`) in sync.
