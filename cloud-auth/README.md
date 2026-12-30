# DS Bot Cloud Auth

Open-source, zero-dependency Cloudflare Worker + D1 account service for DS Bot cloud services (starting with the remote control Relay at `relay.dsbot.app`).

Design doc: [docs/plans/2026-11-30-cloud-auth.md](../docs/plans/2026-11-30-cloud-auth.md).

## What it does

- Signs users in with **Google** (`openid email profile`), **GitHub** (`read:user user:email`, separate from the GitHub connector app), or **Zhihu** (pluggable OAuth 2.0 adapter with nullable email).
- Uses PKCE (`S256`) and one-time authorization codes for desktop loopback (`http://127.0.0.1:<port>/callback`), remote/NAS/Docker device sign-in (`POST /v1/device/start`, `GET/POST /v1/device/verify`, and `POST /v1/token` with `urn:ietf:params:oauth:grant-type:device_code`), mobile deep links (`dsbot://auth/callback`), and allowlisted web remote origins.
- Issues short-lived **Ed25519 (`EdDSA`) JWT** access tokens verified locally by `link/server` via `/.well-known/jwks.json`, plus rotating refresh tokens stored hashed in D1 with replay-family revocation.
- Exposes a standard **OAuth 2.0 / OIDC Identity Provider** so external services can offer "Sign in with DS Bot".

## Endpoints

| Group | Endpoints |
|---|---|
| Health & discovery | `GET /healthz`, `GET /v1/providers`, `GET /v1/config`, `GET /.well-known/jwks.json`, `GET /.well-known/openid-configuration`, `GET /.well-known/oauth-authorization-server` |
| DS Bot client sign-in | `GET /v1/oauth/:provider/start`, `GET /oauth/:provider/callback`, `POST /v1/device/start`, `GET/POST /v1/device/verify`, `POST /v1/token`, `GET /v1/me`, `POST /v1/logout` |
| External OAuth 2.0 / OIDC | `GET/POST /oauth2/authorize`, `GET /oauth2/login/:provider`, `POST /oauth2/token`, `GET/POST /oauth2/userinfo` |

## Environment variables

| Variable / Secret | Default | Purpose |
|---|---|---|
| `AUTH_ISSUER` | request origin (set explicitly in prod) | Canonical JWT `iss` / OIDC issuer URL (e.g. `https://auth.dsbot.app`) |
| `AUTH_AUDIENCE` | `dsbot-cloud` | JWT `aud` claim for DS Bot cloud access tokens |
| `AUTH_JWT_PRIVATE_JWK` | *(required secret)* | Ed25519 private signing JWK |
| `ALLOWED_WEB_ORIGINS` | `https://relay.dsbot.app,https://dsbot.app` | Comma-separated allowlist of web remote origins |
| `ALLOWED_MOBILE_REDIRECTS` | `dsbot://auth/callback` | Comma-separated allowlist of mobile deep-link callbacks |
| `TRUSTED_RELAY_ORIGINS` | none | Additional trusted Relay origins allowed in redirect/CORS checks |
| `AUTH_RATE_LIMIT_MAX` | `120` | Built-in per-isolate write quota (requests/min per IP per write group) |
| `OAUTH_CLIENTS_JSON` | none | Optional JSON array of registered external OAuth 2.0/OIDC clients (D1 `oauth_clients` takes precedence) |

## Registering an OAuth 2.0 / OIDC Client

Clients can be registered either via the `OAUTH_CLIENTS_JSON` Worker secret (quickest) or in the D1 `oauth_clients` table (DB rows take precedence, and setting `disabled_at` in D1 revokes a client immediately).

1. Generate a high-entropy `client_secret` and its SHA-256 hash:

   ```sh
   node -e 'import("node:crypto").then(c => { const s = "dsb_sec_" + c.randomBytes(24).toString("base64url"); console.log({ client_secret: s, client_secret_hash: "sha256:" + c.createHash("sha256").update(s).digest("hex") }) })'
   ```

2. Store the client config in `OAUTH_CLIENTS_JSON` (never commit secrets):

   ```sh
   wrangler secret put OAUTH_CLIENTS_JSON
   ```

   Example JSON payload:

   ```json
   [
     {
       "client_id": "partner-app",
       "client_secret_hash": "sha256:<64-hex-digest>",
       "name": "Partner App",
       "redirect_uris": ["https://partner.example/api/v1/auth/oauth/dsbot/callback"],
       "allowed_scopes": ["openid", "profile", "email"],
       "token_endpoint_auth_method": "client_secret",
       "auto_approve": false
     }
   ]
   ```

   Supported `token_endpoint_auth_method` values: `"client_secret"` (accepts either HTTP Basic or POST body), `"client_secret_basic"`, `"client_secret_post"`, or `"none"` (public client, requires PKCE `S256`).

   > **Security note**: Keep `"auto_approve": false` for all external/third-party clients. Only enable `"auto_approve": true` for trusted first-party clients, as it skips the consent screen for any signed-in user visiting an authorization link. Always set `AUTH_ISSUER` explicitly in production (do not rely on the request host fallback). OAuth access tokens (`at+jwt`) are stateless JWTs valid for 1 hour until expiry; disabling a client in D1 `oauth_clients` revokes its `/oauth2/userinfo` access immediately.

3. Hand the partner the `client_id`, plain `client_secret`, and discovery URL (`https://auth.dsbot.app/.well-known/openid-configuration`). Partners MUST key accounts on the immutable `sub` claim (not `email`, which may be absent for providers such as Zhihu).

## Test

Requires Node 24:

```sh
npm test
```

## Deploy (Cloudflare Workers + D1)

> **Monorepo sibling dependency**: `src/oauth-pages.js` imports shared stage primitives from `../ds-bot/src/shared/oauth-stage.js` (`../../ds-bot/src/shared/oauth-stage.js` relative to `src/`). Deploy from the repository checkout with the sibling `ds-bot/src/shared/oauth-stage.js` path intact and Wrangler's default esbuild bundling enabled (do not deploy an isolated copy of `cloud-auth/` or set `no_bundle = true`).

1. Copy `wrangler.example.jsonc` to a local untracked config (for example `wrangler.jsonc`) and fill in your D1 database id and route (`auth.dsbot.app`).
2. Apply the D1 schema:

   ```sh
   wrangler d1 execute dsbot-cloud-auth --remote --file=schema.sql
   ```

3. Generate an Ed25519 signing JWK (never commit the output) and store it as a Worker secret:

   ```sh
   node -e 'import("./src/crypto.js").then(async m => console.log(JSON.stringify(await m.generateSigningJwk())))' | wrangler secret put AUTH_JWT_PRIVATE_JWK
   ```

4. Configure OAuth provider secrets (only configured providers appear in `/v1/providers`):

   - **Google** (callback `https://auth.dsbot.app/oauth/google/callback`): `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`
   - **GitHub** (callback `https://auth.dsbot.app/oauth/github/callback`): `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`
   - **Zhihu** (callback `https://auth.dsbot.app/oauth/zhihu/callback`): `ZHIHU_CLIENT_ID`, `ZHIHU_CLIENT_SECRET`, `ZHIHU_AUTH_URL`, `ZHIHU_TOKEN_URL`, `ZHIHU_USERINFO_URL` (and optional `ZHIHU_SCOPE`)

5. Deploy with `wrangler deploy`.
6. **Production rate-limiting contract (required)**: In addition to the Worker's built-in per-isolate write quota (`AUTH_RATE_LIMIT_MAX`, default `120` requests/min per IP per write group), configure Cloudflare edge Rate Limiting rules for `auth.dsbot.app`:
   - `GET /v1/oauth/*/start`, `POST /v1/device/start`, `POST /v1/device/verify`, `GET /oauth2/login/*`, and `GET /oauth/*/callback`: e.g. 30 requests / minute per IP.
   - `GET /oauth2/authorize` and `POST /oauth2/authorize`: e.g. 30 requests / minute per IP.
   - `POST /v1/token`, `POST /oauth2/token`, and `POST /v1/logout`: e.g. 60 requests / minute per IP.
