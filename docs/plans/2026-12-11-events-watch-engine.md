# Unified Event-Driven Watch Engine (Backend Core)

## Goal

Promote persistent observation into a first-class host primitive — **Watch** — so users and Bots can continuously monitor internal team activity and external sources with zero LLM overhead and automatic recovery across restarts.

## Architecture

All Watch modules live under `ds-bot/src/host/events/`:

- `envelope.js`: canonical `EventEnvelope`, trust boundary (`internal` vs `external_untrusted`), source kind classification, and untrusted prompt framing (`formatEventMessage`, `formatContextInjection`).
- `ledger.js`: append-only monthly sharded ledger (`events-YYYY-MM`) with private-Bot isolated shards (`events-priv-<botId>-YYYY-MM`), atomic concurrent dedupe, and indexed queries.
- `router.js`: unified `watches.json` store (with automatic legacy `subscriptions.json` migration), Fast Path routing (`wake` / `context` / `notify`), persistent `context-queue.json`, entity coalescing, quiet hours, rate-limit circuit breaker (`status: 'paused'`, `pauseReason: 'rate_limit'`) + `dead-letters.json` replay, and `once: true` auto-completion (`status: 'completed'`).
- `internal.js`: zero-LLM listeners for internal team signals (`session`, `work`, `room`, `watchdog`) driven by host events, lightweight `turns.js` / `groups.js` hooks, `rt.onSaved` diffing, and `rt.coordDb`.
- `probes.js`: external pollers (`github` ETag 304 + `pr_state`/CI/review/issues, `http` 304/SHA-256/RSS/health, `folder` workspace-fenced diffing, `mail` IMAP delta with graceful unconfigured degradation) plus shared `probe-state.json` baseline persistence.
- `ssrf.js`: DNS-pinning anti-SSRF TOCTOU HTTP fetcher with per-hop redirect validation and cross-origin credential stripping.
- `tools.js`: four Bot tools (`watch`, `unwatch`, `list_watches`, `read_event`) with strict ownership, group membership, workspace boundary, and private-Bot privacy enforcement.
- `index.js`: lifecycle wiring (active lock holder only; read-only hosts never run pollers/watchdog), `agent/pre-step` silent context injection, Inbox notify source registration, channel endpoints, and `rt.eventsIngest` for `POST /v1/events`.

## Watch Kinds & Trust Boundaries

| Kind | Trust | Trigger / Poller | Key Events / Config |
|---|---|---|---|
| `session` | `internal` | Real-time host signals + `onSaved` | `turn_done`, `idle`, `blocked`, `error`, `reply`, `part_switch` (`config.botId`, `config.events`) |
| `work` | `internal` | `rt.coordDb` + `onSaved` + tick | `completed`, `blocked`, `failed`, `stale` (`config.workId` / `config.workRef`, `config.staleAfterSec`) |
| `room` | `internal` | `groups.js` + `onSaved` | `message`, `member_done`, `goal_change`, `task_change` (`config.roomId`, `config.events`; structured `task_change` payload `{ roomId, taskId, botId, status, prevStatus, goal, progress, result }`) |
| `watchdog` | `internal` | Host timer (zero LLM) | `watchdog.stalled` (`config.botId` / `config.workId` / `config.workRef`, `config.staleAfterSec`) |
| `github` | `external_untrusted` | ETag 304 poller | `github.pr.state_changed`, `github.pr.ci_changed`, `github.pr.review`, `github.issue.opened`, `github.event` (`config.repo`, `config.prNumbers`, `config.watch`: `pr_ci` / `pr_review` / `pr_state` / `issues` / `events`) |
| `http` | `external_untrusted` | DNS-pinned SSRF-safe poller | `http.content_changed`, `http.health_down`, `http.health_recovered`, `http.rss_item` (`config.url`, `config.mode`: `health` / `change` / `both` / `rss`) |
| `folder` | `external_untrusted` | `lstatSync` + `realpathSync` poller | `folder.changed` (`config.path`, `config.extensions`, `config.ignore`, `config.maxDepth`, `config.maxFiles`) |
| `mail` | `external_untrusted` | IMAP connector delta poller | `mail.unread` (`config.account`, `config.folder`, `config.from`, `config.subject`, `config.unreadOnly`) |
| `push` | `external_untrusted` | `POST /v1/events` | Arbitrary push events matched by `config.match` (`sourceKind`, `sourceId`, `eventTypes`, `threadKey`, `keywords`) |

## Anti-Runaway & Security Invariants

1. **First-run baseline**: pollers (`github`, `http`, `folder`, `mail`) and internal trackers (`session`, `room`, `work`) seed initial state without flooding historical events.
2. **Self-trigger suppression**: an event-originated turn cannot re-trigger a `session` Watch back onto the same originating Bot.
3. **Coalescing**: repeated hits on the same `(watchId, entityKey)` inside `fastPath.coalesceMs` (default `0`, optional per-Watch window) are folded.
4. **Pause-on-limit (never silent drop)**: exceeding `maxPerHour` transitions the Watch to `status: 'paused'`, `pauseReason: 'rate_limit'`, records overflow in `dead-letters.json`, and allows explicit `events-watch-resume` and `events-dlq-replay`. Active 1-hour sliding windows are persisted atomically in `events/rate-hits.json` so cold restarts and host lock takeovers cannot bypass `maxPerHour`.
5. **Privacy & host-lock isolation**:
   - Event storage paths (`events`, `events/watches.json`, `events/probe-state.json`, `events/dead-letters.json`, `events/context-queue.json`, `events/pending-deliveries.json`, `events/rate-hits.json`, `events/subscriptions.json`) are registered in `ds-bot/src/host/storage-manifest.js` and protected by `privacy.js`.
   - `guardTeam` blocks `watch` targeting a private Bot as a second defense layer alongside `tools.js`.
   - `folder` Watches reject `rt.home`, `rt.dshHome`, their ancestors, private Bot folders, out-of-workspace paths for Bots, and symlinks escaping the watched root on both save and every poll.
   - Read-only hosts (`rt.readOnly() !== undefined`) serve read queries only and never start pollers, internal listeners, or Watchdog timers.
6. **Per-target durable delivery plan & crash recovery**:
   - Before appending to the ledger or dispatching Target A, `acceptEvent` resolves and persists the full authorized `deliveryPlan` (`watchId`, `watchVersion`, `target`, `targetKey`, `deliveryKey`, `mode`) on the ledger event AND stages all undecided targets atomically in `pending-deliveries.json`.
   - Recovery and idempotent retries check terminal decisions **per `deliveryKey`** (never treating one target's decision as whole-event completion), so a crash after Target A finishes always resumes Target B without duplicating A. Coalesced/folded entries commit `coalesced_into` terminal decisions.
   - For `principalScoped` API events without an explicit direct target, `deliveryPlan` captures the exact principal-authorized matching Watch snapshot inside the original authorized request context; cold restart recovers ONLY those persisted authorized targets (re-validating watch existence, version, target identity, and live `sourceScope`). Legacy `principalScoped` events without a snapshot are never permanently closed as `no_match`, allowing an authorized producer's idempotent retry to recover them.
7. **Two-phase `context` queue claim + confirm & per-session room rollback**:
   - `agent/pre-step` stages a durable per-session claim (`claims[sessionId] = { claimId, state: 'staged', idempotencyKey }`) in `context-queue.json` without deleting the item or mutating `consumedBy`, transitions to `handed_off` after `next()` succeeds, and finalizes removal/`consumedBy` on `session/event` `user/message` commit.
   - On cold restart, `reconcileContextClaims` checks each session log via `queryDeliveryStatus` / event inspection: committed claims finalize without duplication; uncommitted claims release without loss.
   - Rejected/aborted room member pre-steps roll back ONLY that session's claim or `consumedBy` marker while preserving sibling room members' confirmed consumption.
8. **Historical & mobile transcript preservation**:
   - `ds-bot/src/host/parts.js` (`displayItems` / `earlierPage`) and `ds-bot/src/host/mobile.js` (`roomItems`) project non-deferred, non-silent `{ kind: 'bot', role: 'event' }` and `{ kind: 'event' }` user messages with full event metadata/envelope fields while hiding `silent: true` / `deferred: true` context injections and honoring locked group vault redaction.

## Frozen Client Channel Contract

Registered via `rt.registerChannelRoutes('events', ...)` and classified in `ds-bot/src/shared/remote-endpoints.js`:

- `events-watches-list` (`readOnly: true`, `{ kind?, status?, target? }`) -> `{ watches, summary }`
- `events-watch-save` (`readOnly: false`, `{ watch }`) -> `{ watch }`
- `events-watch-delete` (`readOnly: false`, `{ id }`) -> `{ ok: true, id }`
- `events-watch-toggle` (`readOnly: false`, `{ id, enabled }`) -> `{ watch }`
- `events-watch-resume` (`readOnly: false`, `{ id }`) -> `{ watch }`
- `events-watch-poll` (`readOnly: false`, `{ id }`) -> `{ ok: true, emitted, watch }`
- `events-list` (`readOnly: true`, `{ limit?, kind?, watchId?, sourceId?, threadKey?, eventType?, privateBotId?, includeShared? }`) -> `{ events }`
- `events-read` (`readOnly: true`, `{ id, privateBotId? }`) -> `{ event }`
- `events-dlq-list` (`readOnly: true`, `{ limit? }`) -> `{ items }`
- `events-dlq-replay` (`readOnly: false`, `{ id }`) -> `{ ok: true, replayed }`

Compatibility routes preserved: `events-probes-list`, `events-probe-save`, `events-probe-delete`, `events-probe-poll`, `events-subs-list`, `events-sub-save`, `events-sub-delete`, `im-proactive-list`, `im-proactive-set`.

## Proactive IM Delivery

`ds-bot/src/host/im/index.js` preserves default opt-out IM forwarding while adding explicit per-chat opt-in (`im-proactive-list` / `im-proactive-set`) for scheduled reminders, `wake` event turns, and zero-token `mode: 'notify'` Watch alerts via `rt.imDeliverProactiveNotify`, with Web-taint suppression, locked-vault fail-closed checks, secret redaction, and SHA-256 dedupe.
