# DS Bot browser plugins (standalone wrappers & benchmarks)

Standalone DSH browser plugin wrappers and benchmark harness built on the shared browser implementation in `ds-bot/src/host/browser/`.

> **Note:** DS Bot ships **Bot Browser** (`builtin:bot-browser`, backed by `refs`) built in and **enabled by default**. Toggle it in **Settings → Plugins** or set `config.browserPlugin: bot-browser | readonly` in `cordis.patch.yml` (`refs`, `script`, and `task` remain accepted only as legacy aliases mapped to `builtin:bot-browser`).

| Directory | Package | Interaction model |
|---|---|---|
| `refs/` | `ds-bot-browser-refs` | DOM snapshots with numbered element refs, click/fill actions, screenshots |
| `script/` | `ds-bot-browser-script` | Single-call multi-step Playwright script execution |
| `task/` | `ds-bot-browser-task` | Goal-oriented browser sub-task returning answer and steps |

Each Bot keeps an isolated Chromium profile under `bot/browser-profiles/<botId>/` (reused in group chats; cookies are never shared across Bots). Logins, payments, and CAPTCHAs hand control to the user via `browser_handoff` / `browser_resume`.

## Benchmark & tests

```sh
npm install
npx playwright install chromium
BENCH_BASE_URL=... BENCH_MODEL=... BENCH_API_KEY=... npm run bench
npm run report
```

- Shared browser implementation tests run inside `ds-bot/` via `npm run test:browser` (`ds-bot/test/browser/`).
- Design notes and consolidation history: [docs/plans/2026-10-21-browser-plugins.md](../docs/plans/2026-10-21-browser-plugins.md).
