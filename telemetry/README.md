# DS Bot Telemetry Collector

Open-source Cloudflare Worker + D1 collector (`telemetry.dsbot.app`) that receives DS Bot's opt-in anonymous telemetry.

Design & privacy specification: [docs/plans/2026-11-25-telemetry-and-privacy.md](../docs/plans/2026-11-25-telemetry-and-privacy.md).

## Privacy Guarantees

- **Zero IP or header retention**: Never reads or stores `CF-Connecting-IP`, `X-Forwarded-For`, `User-Agent`, `Referer`, or cookies.
- **Strict allowlist schema**: Rejects unexpected fields, free-text error messages, or absolute filesystem paths with HTTP `400`.
- **One-way ingest**: Always returns `204 No Content` on accepted payloads; never returns remote config, experiments, or scripts.

## Endpoints & D1 Schema

- `POST /v1/collect` — accepts `application/json` payloads (`403` on browser `Origin`, `413` over max body size, `429` above `600 req/min` rate limit, `204` on success)
- `GET /healthz` — liveness probe

Tables defined in `schema.sql`:
- `daily_pings` — anonymous daily active pings (app version, OS/arch, runtime mode)
- `daily_model_usage` — previous-day coarse 10K-token buckets by built-in provider category
- `error_reports` — allowlisted error fingerprints, codes, and module names (no stack traces or message text)

## Test & Deploy

Requires Node `24`:

```sh
npm test
```

To deploy to Cloudflare Workers + D1:

1. Copy `wrangler.example.jsonc` to an untracked `wrangler.jsonc` and fill in your D1 database ID and route.
2. Apply the schema:

   ```sh
   wrangler d1 execute dsbot-telemetry --remote --file=schema.sql
   ```

3. Deploy with `wrangler deploy`.

## Example Analytics Queries (Cloudflare D1)

```sql
-- Daily Active Users (DAU) over the last 30 days
SELECT day, COUNT(DISTINCT anon_id) AS dau
FROM daily_pings
WHERE day >= date('now', '-30 days')
GROUP BY day
ORDER BY day DESC;

-- Weekly Active Users (WAU) in the last 7 days
SELECT COUNT(DISTINCT anon_id) AS wau
FROM daily_pings
WHERE day >= date('now', '-7 days');

-- Top errors by affected anonymous installs over the last 7 days
SELECT fingerprint, source, error_name, error_code, where_mod,
       COUNT(DISTINCT anon_id) AS affected, SUM(occurrences) AS total_hits
FROM error_reports
WHERE day >= date('now', '-7 days')
GROUP BY fingerprint
ORDER BY affected DESC, total_hits DESC
LIMIT 20;
```
