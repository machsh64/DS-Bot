# Built-in X connector (Grok CLI + X Platform API)

Date: 2026-12-09. Code: `ds-bot/src/host/connectors/x/` (`runner.js`, `installer.js`, `api.js`, `index.js`), wired through `ds-bot/src/host/connectors/catalog.js` and `index.js`, surfaced in `ds-bot/src/client/connectors.js`, `connectors-page.js`, and `bot-connectors.js`.

## Connection modes

The X connector supports two top-level connection methods in Settings → Connectors → X:

1. **Grok CLI (`mode: 'cli'`)**: uses headless Grok Build (`grok -p`) with xAI/SpaceXSI's backend `x_search` toolset. Clicking **Connect** automatically downloads and verifies the official release binary into `~/.grok/bin/grok` (no website detour or shell rc edits) and runs built-in `grok login --device-auth` via the standard Connectors `DevicePanel`. Exposes 3 public read-only tools (`x_search_posts`, `x_get_user`, `x_get_thread`).
2. **X Platform API (`mode: 'oauth'` / `mode: 'api'`)**: connects directly to official X Developer Platform API v2 (`https://api.x.com/2`), pinned to `api.x.com` / `api.twitter.com` with redirects disabled:
   - **OAuth 2.0 PKCE (default, full read/write)**: local loopback callback (`http://127.0.0.1:56122/callback`), automatic 2-hour token refresh (`offline.access`), native `Read-only` toggle, and up to 14 tools (`x_search_posts`, `x_get_user`, `x_get_thread`, `x_get_me`, `x_get_home_timeline`, `x_get_mentions`, `x_get_bookmarks`, `x_get_dms`, `x_post_tweet`, `x_delete_tweet`, `x_like_post`, `x_repost`, `x_bookmark_post`, `x_send_dm`) dynamically mounted by granted scopes and `readOnly`.
   - **App-Only Bearer Token (`mode: 'api'`, quick read-only)**: single Bearer Token from `console.x.com` for the 3 public read-only tools.

All tokens and client secrets (`CONNECTOR_X_ACCESS_TOKEN`, `CONNECTOR_X_REFRESH_TOKEN`, `CONNECTOR_X_CLIENT_SECRET`, `CONNECTOR_X_BEARER_TOKEN`) stay strictly inside DS Bot's encrypted Secrets vault (`scope: []`), never in `state.json`.

## Why headless Grok CLI

Direct X API v2 search tiers are costly for individual users, and direct xAI OAuth bearer requests against `api.x.ai/v1/responses` can silently degrade `x_search` into unsourced text without citations. Grok Build CLI (`grok -p`) executes xAI's backend `x_search` toolset (`x_keyword_search`, `x_semantic_search`, `x_user_search`, `x_thread_fetch`) through Grok Build's own proxy using the connector's own isolated device sign-in (never the user's personal CLI credentials), with built-in OAuth refresh and `--output-format json` / `--json-schema` structured output.

## Connector-owned Grok credential namespace

The Grok CLI connector never borrows, probes, or executes with the user's personal CLI credentials at `~/.grok/auth.json`. It owns a dedicated namespace at `<bot-home>/connectors/x/grok/` — `GROK_HOME` and `GROK_AUTH_PATH` are pinned inside it on every spawn, written only by the connector's own device sign-in flow, wiped on disconnect, and rebuilt by an explicit sign-in. The whole `<bot-home>/connectors/` tree is registered as host-owned storage (`privacyTier: 'host'` in `storage-manifest.js`), so no Bot — even in a default non-private team — can read, write, or search connector credentials via file tools, shells, or `run_code`.

Every Grok invocation (device sign-in and headless queries alike) additionally pins its own `--leader-socket` derived with the same `grokLeaderSocket`/`ensureSecureSocketDir` helpers named Grok accounts use, so connector sessions never interleave with the personal CLI's shared `~/.grok/leader.sock`. Grok CLI older than `1.0.97` cannot isolate that socket: probing surfaces `socketIsolated: false`, and connect/sign-in/query paths **fail closed** with an actionable update error rather than silently sharing the global leader. The legacy-flag retry for older CLI dialects never drops `--leader-socket`.

## Isolation and execution contract

Every X connector query invokes the discovered `grok` binary directly (`execFile`/`spawn`, no shell interpolation) inside a freshly created empty temp directory removed in `finally`, with `GROK_HOME`/`GROK_AUTH_PATH` pinned to the connector-owned namespace (never the user's personal `~/.grok`), `cleanEnv()` (no leaked DS Bot or API keys), the isolated `--leader-socket`, `--permission-mode dontAsk`, `--no-subagents`, `--no-memory`, `--deny` rules, and `--disallowed-tools` blocking all local filesystem, shell, web, MCP, and subagent tools plus `--disable-web-search`, `--max-turns 4`, and `--no-wait-for-background`. Older Grok CLI versions that reject newer flags automatically fall back once to the portable flag set and parse JSON from `text`.

Concurrency is capped at 3 parallel `grok` runs per host, and all active child processes abort cleanly on disconnect or plugin disposal.

## Tools and permissions

Only while X is enabled and ready (Grok CLI installed and signed in), the connector registers three read-only team tools:

- `x_search_posts` — keyword/topic search with optional handle allow/exclude lists (max 20), `YYYY-MM-DD` date window, sort, and limit (1–30).
- `x_get_user` — public profile lookup and optional recent public posts.
- `x_get_thread` — public post and connected thread/replies lookup by x.com URL or numeric status ID.

Per-Bot connector switches (`state.connectors.x.offFor`) hide the exact `X_TOOL_NAMES` (`x_search_posts`, `x_get_user`, `x_get_thread`). Because these are native bridged team tools rather than DSH MCP servers, both model Bots and local-agent Bots can use them.

## Known limits

- Grok CLI mode requires Grok CLI `1.0.97` or newer (the first release with `--leader-socket`); older installs are refused with an update prompt instead of sharing the personal CLI's leader socket.
- Grok Build returns model-synthesized structured summaries and citations rather than raw Twitter API v2 tweet payloads; X Platform API modes cover full read/write timelines, bookmarks, posting, engagement, and DMs where granted scopes allow.
