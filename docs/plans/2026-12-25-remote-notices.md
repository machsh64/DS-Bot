# Official Announcements (Remote Notices)

- Date: 2026-12-25
- Code: `announcements.json`, `scripts/validate-announcements.mjs`, `ds-bot/src/shared/announcements.js`, `ds-bot/src/host/announcements.js`, `ds-bot/src/client/announcement-dialog.js`, `mobile/src/team/announcements.ts`, `mobile/src/ui/AnnouncementModal.tsx`

## Why

Maintainers sometimes need to reach active DS Bot users without waiting for a full release cycle (for example: service advisories, critical compatibility or security notices, migration reminders, or community events). Existing in-app dialogs only cover bundled offline release notes (`release-notes.json`) and one-time privacy consent (`TelemetryNotice`).

At the same time, DS Bot's telemetry privacy contract (`docs/plans/2026-11-25-telemetry-and-privacy.md`) strictly requires `telemetry.dsbot.app` to remain a one-way `204 No Content` collector that never returns remote config or messages. Official announcements must therefore be completely separate, stateless, transparent, and user-controllable.

## Decided Architecture

1. **Static public feed (zero extra backend, fully auditable)**:
   - Official feed lives in public static JSON:
     1. Primary: `https://dsbot.app/announcements.json`
     2. Fallback mirror: `https://raw.githubusercontent.com/Fei-Craft/DS-Bot/main/announcements.json`
   - Clients fetch sources in order and stop at the first valid `200`/`304` response (even when `announcements: []`), so clearing the primary feed withdraws notices immediately without resurrecting stale mirror content.
   - Self-hosted and open-source deployments can override the source URL list via `DS_BOT_ANNOUNCEMENTS_URL` (comma-separated HTTPS URLs; mobile supports `EXPO_PUBLIC_DS_BOT_ANNOUNCEMENTS_URL`).
   - Completely isolated from telemetry: plain read-only `GET` with optional `If-None-Match` (`ETag`) only — no install ID, no cookies, no tracking headers.
   - Proxy support on Host honors `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` (`http://` and `https://` CONNECT proxies, plus `NO_PROXY` bypass; SOCKS proxy URLs are ignored and fall back to direct HTTPS).

2. **Consistent centered `Dialog` UX across all three surfaces**:
   - **Desktop app & DSH plugin**: renders through DS Bot's canonical `Dialog` (`ds-bot/src/client/ui/dialog.js`), matching the visual language of `ReleaseNotesDialog` (BotMark header, optional severity pill for `warning`/`critical`, publish date, multi-notice queue pager, structured paragraphs and bullet items, optional safe HTTPS action link, and primary `Got it` / `Next` button).
   - Desktop loads `AnnouncementDialog` lazily via `app/ui/src/overlays-lazy.js` so cold-start JS bundle budget stays unchanged.
   - **Mobile app**: renders through `mobile/src/ui/AnnouncementModal.tsx`, sharing the exact same schema, eligibility filter, and locale picker from `ds-bot/src/shared/announcements.js`, and fetches directly on device so notices still arrive even when the paired computer or relay is offline.
   - **No modal collisions**: auto-pop waits behind onboarding, settings, `ReleaseNotesDialog`, and `TelemetryNotice`.

3. **User control & privacy**:
   - **In-app toggle**: `Settings → About DS Bot → Official notices` on desktop/plugin and `Settings → About → Official notices` on mobile. Turning it off cancels in-flight fetches, stops polling, and suppresses auto-pop.
   - **Environment kill switch**: setting any non-empty `DS_BOT_ANNOUNCEMENTS_DISABLED` (or `EXPO_PUBLIC_DS_BOT_ANNOUNCEMENTS_DISABLED` on mobile) hard-disables all fetching and UI prompts.
   - **Manual review**: `Settings → About DS Bot → Announcements` lets users revisit active notices or manually check for new ones at any time.
   - **Host isolation**: `<DSH_HOME>/bot/announcements.json` is registered in `storage-manifest.js` with `hideFromBots: true` so Bot tool calls cannot tamper with notice state or preferences.

## Schema (`schemaVersion: 1`)

```json
{
  "schemaVersion": 1,
  "announcements": [
    {
      "id": "2026-12-25-service-advisory",
      "publishedAt": "2026-12-25",
      "startsAt": "2026-12-25T10:00:00Z",
      "expiresAt": "2027-01-10T23:59:59Z",
      "severity": "info",
      "platforms": ["desktop", "plugin", "mobile"],
      "channels": ["stable", "alpha"],
      "minVersion": "0.4.0",
      "maxVersion": "0.5.0",
      "locales": {
        "zh": {
          "title": "标题",
          "body": "正文说明（支持使用 \\n\\n 分段）。",
          "items": ["可选要点 1", "可选要点 2"],
          "footer": "可选底部备注",
          "action": {
            "label": "查看详情",
            "url": "https://dsbot.app/"
          }
        },
        "en": {
          "title": "Title",
          "body": "Message body (supports \\n\\n paragraphs).",
          "items": ["Optional bullet 1"],
          "footer": "Optional footer note",
          "action": {
            "label": "Learn more",
            "url": "https://dsbot.app/"
          }
        }
      }
    }
  ]
}
```

### Field Reference

| Field | Required | Rules |
|---|---|---|
| `id` | Yes | Unique stable ID (`/^[a-z0-9][a-z0-9._-]{1,80}$/i`). Dismissed state is keyed by `id`; use a new `id` to re-notify users. |
| `publishedAt` | No | Display date (`YYYY-MM-DD` or canonical RFC 3339 timestamp with `T` and explicit `Z`/`±HH:MM` timezone). |
| `startsAt` / `expiresAt` | No | Canonical RFC 3339 visibility window (`YYYY-MM-DD` UTC midnight, or `YYYY-MM-DDTHH:MM:SSZ` / `±HH:MM`). Invalid calendar dates or timezone-less timestamps are rejected. |
| `severity` | No | `info` (default), `warning`, or `critical`. Controls sort priority and header badge tone. |
| `platforms` | No | Optional allowlist from `desktop`, `plugin`, `mobile`, `ios`, `android`, `web`. Omit for all platforms. |
| `channels` | No | Optional allowlist from `stable`, `alpha`. Omit for all channels. |
| `minVersion` / `maxVersion` | No | Inclusive SemVer bounds (via `compareSemver`). |
| `locales` | Yes | Map of BCP-47 locale keys (`zh`, `en`, `ja`, `ko`, `es`, `fr`, `de`, `zh-tw`, …). Each locale requires `title` (<= 120 chars) and at least one of `body` (<= 1200 chars) or `items` (<= 12 bullets, <= 280 chars each). Optional `action.url` must be a valid `https://` URL. |

## Maintainer Workflow: Publish, Edit, or Withdraw

1. Edit `announcements.json` at the repository root (add, update, or remove entries in `announcements`).
2. Validate before pushing:
   ```sh
   node scripts/validate-announcements.mjs
   ```
3. Push to `main` (and sync the same file to `https://dsbot.app/announcements.json` when hosted on the website).
4. Active clients pick up changes on startup (12s after launch on desktop/plugin, immediately after shell mount on mobile) and every 30 minutes via `ETag` conditional `GET`.
5. To withdraw a notice early, remove it from `announcements` (or set `expiresAt` in the past) and publish.
