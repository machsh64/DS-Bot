# Code Mode Check-Script Scheduled Tasks

## Why

Standard scheduled tasks (`@deepseek-ai/dsh-schedule`) deliver a prompt to a Bot or group Session on every tick. For monitoring and polling tasks (CI checks, new issues, inbox polling, webpage diffs), most ticks have nothing to report—waking the model every time burns tokens, fills the chat transcript with no-op messages, and accelerates context part switches.

Code Mode check-script scheduled tasks split **checking** from **acting**:

1. On each tick, DS Bot runs a TypeScript/JS check script inside DSH's native `ctx.ptcRuntime` (`@deepseek-ai/dsh-ptc-runtime-node`, enabled by default in `@deepseek-ai/dsh-base`).
2. The script calls the target Bot's allowed tools through `tools.*` (routed through DSH's `ToolExecutionPipeline` and `privacy.js`) and persists deduplication cursors via `state.get/set/delete/keys`.
3. Returning `null`, `undefined`, `false`, `""`, or `{ wake: false, summary? }` finishes silently with **zero model tokens** and zero chat messages.
4. Returning a non-empty prompt string (or `true` / `{ prompt, summary }`) wakes the target Bot or group chat using standard `[SCHEDULE REMINDER]` framing with `source: { kind: 'schedule' }`, automatically resolving the target's latest part.

## Architecture

- **Host engine (`ds-bot/src/host/script-schedules.js`)**:
  - Durable store `<bot-home>/script-schedules.json` registered in `src/host/storage-manifest.js` (`atomic-replace`, `writeLeaseRequired: true`, `hideFromBots: true`, `privacyTier: 'host'`, `privacyShared: true`).
  - Single-timer scheduler active only on the lock-holding host (`rt.readOnly() === undefined`), with per-task re-entrancy guards and clean abort on disposal.
  - Consecutive-error circuit breaker (default 3 failures) pauses broken scripts (`pausedReason: 'error_limit'`) and wakes the target once with the error so checks never die silently.
  - Unified Bot team tool `schedule_script` (`action: 'create' | 'list' | 'edit' | 'delete' | 'run'`), scoped to the caller's own chat or group, hidden when `ptcRuntime` is absent or read-only, and gated by explicit user approval on script creation or script edits.
- **Security & isolation**:
  - Check scripts run inside a hardened runtime wrapper that removes/shadows `process`, `fetch`, `WebSocket`, `XMLHttpRequest`, `EventSource`, `Buffer`, `require`, `module`, `exports`, `eval`, and `Function` before user code executes, and statically blocks `import(...)`, `require(...)`, `getBuiltinModule`, `process.binding`, and `process.dlopen` so checks stay on `tools.*` + `state.*`.
  - Before execution, each script passes through `tools/pre-execute` and `tools/execute` (`name: 'run_code'`) so `privacy.js` enforces private-Bot and host-file fences, and `ptcRuntime` receives a read-only `sandboxPolicy` scoped to `cwd`.
  - Disallowed shell, mutating, UI, capability-admin, and recursive scheduling tools are excluded from `tools.*`; every allowed tool call passes through `ToolExecutionPipeline` and caps at 25 sub-calls per run.
  - Creating or dry-testing draft check scripts is computer-only (`remote: true` refused); creating or editing scripts via the Bot tool requires explicit user approval (`allowed-once`).
  - Per-task `state` is capped at 64 keys / 64 KB with prototype-safe key validation.
- **Settings UI (`ds-bot/src/client/schedules.js`)**:
  - Reuses the existing `Settings → Scheduled tasks` page, `BotSchedules`, and `ScheduleSummary` without adding new pages, docks, or card shells.
  - `TaskForm` offers a `Mode` segmented switch (`Prompt` vs `Check script`) with a `Test check` dry-run button.
  - `TaskRow` shows a `Check script` badge, check/wake counts, a `Run check now` button, and expandable script/summary/error details.
