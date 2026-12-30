# Remote Access Transport Modes (Relay / Tailscale / SSH Tunnel)

- Date: 2026-12-05
- Related: [Mobile App](2026-10-24-mobile-app.md), [Web Remote](2026-11-17-web-remote.md), [Cloud Auth](2026-11-30-cloud-auth.md)

## Why

Previously, remote control in `Settings → Connect → Phone` only supported outbound connections to an external Relay Server (`wss://relay.dsbot.app/v1/link` or a custom `link/server` URL hidden behind an `Edit` button). Users who already run a private Tailscale mesh, own a plain SSH server (without wanting to deploy Node + `link/server`), or run their own Relay Server lacked first-class direct/tunnel transports and latency diagnostics.

## Design

### 1. Embedded Direct Listener (`DirectHostLink`)

`link/src/direct-host.ts` adds a Node-only single-host HTTP + WebSocket listener (`DirectHostLink`, bundled via `link/src/node.ts` into `ds-bot/link.js` while keeping `link/src/index.ts` free of Node built-ins for React Native and browser builds):

- Serves `GET /healthz`, `GET /v1/auth-info` (`{ authMode: "off" }`), and `UPGRADE /v1/link`.
- Speaks the exact same `/v1/link` control + Noise IK E2E encrypted protocol as `RelayTransport` + `SecureTransport` + `RpcClient`.
- Existing mobile apps pair and connect with zero protocol fork, preserving X25519 identity pinning, one-time pairing codes, `DeviceRegistry` revocation, frame byte limits, per-address connection limits, and `sameOrigin` checks.

### 2. Four First-Class Connection Modes

Stored in `phone.json` (`mode: 'official' | 'custom-relay' | 'tailscale' | 'ssh'`; legacy configs without `mode` infer `'custom-relay'` when a non-official `server` is present and `'official'` otherwise):

| Mode | Host Transport | Exposure & TLS |
|---|---|---|
| **Official relay** | Outbound `DshHostLink` to `https://dsh.r2049.cn` (DSBot OAuth via `auth.dsbot.app`, `/api/v1/routing/host`, Control WS `/ws/v1/connect`, and independent Relay Data WS `relay.attach`/`relay.ready` when negotiated and assigned by the server, falling back to Control WS when the server omits `transport.relay.attach` or `relayEndpoint`/`relayTicket`; overrideable via `DS_BOT_DSH_REMOTE_URL` / `config.dshRemoteServer`). Retains Noise IK E2EE, local X25519 key pinning via deterministic UUIDv8 `dshDeviceIdFor`, one-time `proto=dsh` QR pairing, `bot` RPC, and UnifiedPush; `webSupported: false` while `custom-relay` keeps Web Remote | No open port; TLS via DSH Remote |
| **Custom relay** | Outbound `HostLink` to user-entered `ws(s)://...` + live `/v1/auth-info` & `/healthz` latency test (`phone-test`) | No open port; user's own `link/server` |
| **Tailscale** | Embedded `DirectHostLink` + cross-platform Tailscale probe (`phone-probe`) | **Default (Tailscale HTTPS):** binds strictly `127.0.0.1:<localPort>` and runs `tailscale serve --bg --https=<servePort> http://127.0.0.1:<localPort>` (never `tailscale funnel`), exposing `wss://<node>.<tailnet>.ts.net:<servePort>/v1/link` only inside the user's Tailnet with real Let's Encrypt TLS (works on iOS, Android, and Web). Cleans up via `tailscale serve --https=<servePort> off` on stop. **Direct IP option:** binds strictly to the detected `100.64.0.0/10` Tailscale IP, never `0.0.0.0`. |
| **SSH tunnel** | Embedded `DirectHostLink` bound strictly to `127.0.0.1:<localPort>` | **Managed reverse tunnel:** spawns `ssh -N -T -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -R <bind>:<remotePort>:127.0.0.1:<localPort> -- <target>` (no shell, strict option-injection validation, auto-reconnect, clean `SIGTERM` teardown). **Manual forward:** keeps local listener on `127.0.0.1:<localPort>` and provides one-click copyable `ssh -N -L` / `ssh -N -R` commands. |

### 3. Security Boundaries

- `phone-probe`, `phone-test`, `phone-auth-start`, `phone-auth-cancel`, and `phone-auth-signout` are registered via `registerChannelRoutes('phone', phoneRoutes(rt))` alongside existing `phone-*` routes, remaining computer-only (`COMPUTER_ONLY_PREFIXES` includes `phone-`).
- `remoteState()` strips `pairing`, `dshAuth`, `ssh`, `tailscale`, `probe`, and `listening` from state snapshots sent over remote links so local host paths (such as `ssh.identityFile`), pending sign-in URLs, and pairing codes never cross the wire.
- `DirectHostLink` never serves `/web/` by default and official `dsh.r2049.cn` mode currently sets `webSupported: false`, so `phone-pair` omits `browserUri` outside `custom-relay` mode to avoid broken browser links.
- All subprocess calls (`tailscale`, `ssh`) run with `shell: false`, explicit argument arrays, `--` before SSH target, and leading-dash/control-character rejection.
