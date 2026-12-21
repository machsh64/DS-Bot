# DS Bot 云账号登录与官方 Relay 鉴权

- 日期：2026-11-30
- 相关：`#2715`、[手机 App](2026-10-24-mobile-app.md)、[浏览器远程客户端](2026-11-17-web-remote.md)、[愿景](../vision.zh.md)

## 为什么

DS Bot 的本地使用保持零登录，团队、聊天和记忆留在用户自己的电脑上。但面向公网提供的官方云服务（首先是远控中转 `relay.dsbot.app`，以及后续的离线推送配额与云能力）不能长期完全匿名：仅靠 IP 限流既防不住刷带宽和推送滥用，也会在公司/校园 NAT 下误伤正常用户。

因此引入独立的开源云账号服务（`cloud-auth/`），为官方云服务提供统一、轻量、无发信运维成本的 OAuth 登录边界，同时保持：

- 本地使用永远不强制登录；
- 开源自建 Relay 默认不开启账号校验（零门槛）；
- 原有 X25519 设备密钥与端到端加密握手完全不变，Relay 依旧无法读取聊天内容。

## 已定的行为

### 1. 统一账号服务（`cloud-auth/`）

- 开源、无外部运行时依赖的 Cloudflare Worker + D1 服务（与 `telemetry/` 同技术栈），官方部署于 `https://auth.dsbot.app`。
- 支持三个 OAuth 2.0 登录提供方（不建设自维护邮箱验证码 / SMTP 基础设施）：
  - **Google**：仅申请非敏感基础权限 `openid email profile`（不涉及受限的 Gmail API，不需要 CASA 评估）。
  - **GitHub**：使用独立的最小权限登录 OAuth App（仅 `read:user user:email`），与 GitHub 连接器（`repo`）完全隔离。
  - **知乎（Zhihu）**：标准 OAuth 2.0 适配器，授权/换码/用户信息端点均支持环境变量配置，原生支持不返回邮箱的账号。
- 账号模型以 `(provider, provider_user_id)` 为唯一标识，`email` 字段允许为空；绝不凭未验证邮箱跨提供方自动合并账号，防止账号冒领。
- 所有客户端登录强制使用 **PKCE (`S256`)** 与一次性短效授权码（2 分钟有效、单次原子消费），并对 `redirect_uri` 按客户端类型做严格白名单校验：
  - `desktop`：仅 `http://127.0.0.1:<port>/callback` 或 `http://localhost:<port>/callback`；
  - `mobile`：仅 `dsbot://auth/callback`（及显式配置白名单）；
  - `web`：仅白名单 `ALLOWED_WEB_ORIGINS` 下的同源回调。
- 令牌机制：
  - **Access Token**：Ed25519（`EdDSA`）非对称签名 JWT，默认 1 小时有效，`aud = "dsbot-cloud"`，通过 `GET /.well-known/jwks.json` 暴露公钥，支持平滑密钥轮换。
  - **Refresh Token**：随机高熵令牌，数据库只存 SHA-256 哈希，默认 30 天有效；每次刷新强制轮换，若检测到已轮换的旧令牌被重放，立即吊销该令牌家族（`family_id`）。
- 未配置对应 `CLIENT_ID` / `CLIENT_SECRET` 的提供方自动从 `/v1/providers` 隐藏。

### 2. Relay 网关与 Link 客户端（`link/`）

- `link/server` 新增账号鉴权配置：
  - `DSBOT_LINK_AUTH_MODE`：`off`（默认，开源自建零门槛）| `optional`（官方过渡期）| `required`（强制登录）。
  - `DSBOT_LINK_AUTH_ISSUER`（如 `https://auth.dsbot.app`）、`DSBOT_LINK_AUTH_JWKS_URL`、`DSBOT_LINK_AUTH_PUBLIC_KEY`（静态 JWK/PEM，优先用于本地测试或离线验签）、`DSBOT_LINK_AUTH_AUDIENCE`（默认 `dsbot-cloud`）。
- 网关提供公开元数据接口 `GET /v1/auth-info`，返回 `{ authMode, authIssuer }`，供三端探测目标 Relay 是否需要登录。
- 令牌通过 WebSocket `hello` 控制帧的可选字段 `accountToken` 传递，**不进入 URL 查询串**（避免写入代理日志或浏览器历史），且桌面、手机、浏览器三端协议一致。
- `hello` 验签使用 Node 原生 Ed25519 公钥本地校验，不依赖每次握手回源请求；失败时返回明确错误码：`ACCOUNT_AUTH_REQUIRED`、`ACCOUNT_AUTH_EXPIRED` 或 `ACCOUNT_AUTH_INVALID`。
- 验签通过后在 `Peer` 记录 `accountId`，流量与设备限流优先按 `accountId` 记账，未登录连接回退按来源 IP 记账。
- `HostLink` 与 `RelayTransport` 支持 `getAccountToken` 异步回调，连接前动态获取最新有效 Access Token，遇到 `ACCOUNT_AUTH_EXPIRED` 触发刷新并重连，遇到 `ACCOUNT_AUTH_REQUIRED` 上报状态而不做高频空转重连。

### 3. 桌面端宿主与界面（`ds-bot/`）

- 新增宿主模块 `ds-bot/src/host/cloud-auth.js`：
  - Refresh Token 加密存储在 DS Bot 本地密钥库（`CLOUD_AUTH_REFRESH_TOKEN`，`scope: []`，任何 Bot 均不可读取），`cloud-auth.json` 只存非敏感用户档案与 issuer 元数据（权限 `0600`），Access Token 仅驻留内存并在到期前 60 秒单飞刷新。
  - 本地桌面端发起登录时在 `127.0.0.1:0` 临时启动一次性回调服务，返回授权 URL 交由系统浏览器打开；收到回调后换取令牌、保存并通知 `phone.js` 立刻重连 Relay，并提供折叠的手动粘贴回调链接兜底（`cloud-auth-complete`）以兼容 SSH 端口转发等场景。
  - 当浏览器通过非回环地址访问（如 NAS / 局域网 / 反代域名）或运行在 Docker 容器（`DS_BOT_CLOUD_AUTH_MODE=device`）时，自动改走云端托管回调的远程设备授权流（`POST /v1/device/start` + `GET/POST /v1/device/verify` 核对码确认页 + `POST /v1/token` `urn:ietf:params:oauth:grant-type:device_code` + PKCE `S256` 轮询），不回调 `127.0.0.1`；若目标认证服务尚未启用该端点则自动降级并默认展开手动回调链接粘贴入口。
  - `cloud-auth-*` 全部归入 `COMPUTER_ONLY_PREFIXES`，远端手机和浏览器不能读取或修改电脑本机的云账号状态。
- 界面入口：
  - **Settings → Account**：始终可见，展示 DS Bot 云账号卡片（支持 Google / GitHub / 知乎 登录、查看已登录账号信息与提供方、退出登录）；若引擎同时提供 DeepSeek 账号分区，保留在其下方。
  - **Settings → Connect → Phone**：使用需要鉴权的 Relay 且未登录时，在页面顶部展示明确的登录引导与直达入口；已登录时正常开启并显示当前云账号。

### 4. 手机 App 与 Web 远控（`mobile/`）

- 新增 `mobile/src/cloud-auth.ts`，Refresh Token 与用户档案存入现有安全存储（原生 SecureStore / Web AES-GCM + IndexedDB CryptoKey）。
- 连接或配对前通过 `/v1/auth-info` 识别目标 Relay 鉴权要求；遇到需要登录或 `ACCOUNT_AUTH_REQUIRED` 时引导登录：
  - **Web 远控（`/web/`）**：PKCE 状态和未完成配对片段暂存 `sessionStorage`，跳转 `auth.dsbot.app` 登录，回跳后立即通过 `history.replaceState` 清除 URL 中的 `code` 与 `state` 再换取令牌并继续连接。
  - **原生手机 App**：拉起系统浏览器走 PKCE，回跳 `dsbot://auth/callback` 完成换码。

### 5. 标准 OAuth 2.0 / OIDC Identity Provider（对外「使用 DS Bot 登录」）

为允许外部生态服务通过标准 OAuth 2.0 / OIDC 接入 DS Bot 云账号（复用同一套 `users.id` 身份与 Google / GitHub / 知乎上游登录，无需重复配置上游回调），`cloud-auth/` 额外暴露以下标准端点：

- `GET /.well-known/openid-configuration`（及 `/.well-known/oauth-authorization-server`）：发布标准发现文档与现有 `/.well-known/jwks.json` 公钥地址。
- `GET /oauth2/authorize` 与 `POST /oauth2/authorize`：
  - 先严格校验 `client_id` 与精确匹配的 `redirect_uri`（失败只返回 400 错误页，绝不重定向防开放跳转）；
  - 未登录或 `prompt=login` 时展示零 JS 的提供方选择页，通过 `/oauth2/login/:provider` 复用现有 `/oauth/:provider/callback`，并以 `__Host-dsb_oauth_tx` Cookie 绑定 `auth_requests` 防御 Login CSRF；
  - 登录成功后签发 7 天 `HttpOnly; Secure; SameSite=Lax` 的 `__Host-dsb_session` 会话 Cookie，展示明确列出目标域名与权限范围的授权确认页（受绑定会话的 `csrf_token`、`X-Frame-Options: DENY` 与 CSP 保护；`/v1/logout` 的 `all: true` 同步吊销浏览器会话）。
- `POST /oauth2/token`：支持 `authorization_code` 授权码换票，支持 `client_secret_basic`、`client_secret_post` 与公开客户端 `none`（公开客户端强制 PKCE `S256`；机密客户端可选 PKCE）；授权码一次性原子消费。
- `GET /oauth2/userinfo` 与 `POST /oauth2/userinfo`：仅接受 `typ: "at+jwt"`、`aud: "<issuer>/oauth2/userinfo"` 且 `token_use: "oauth_access"` 的 OAuth 令牌，与 DS Bot 自用 `dsbot-cloud` 令牌严格隔离；返回不可变 `sub` 及按 `scope` 过滤的 `name`、`picture`、`email`、`email_verified`（不按未验证邮箱合并，无邮箱账号省略 `email` 字段）。
- 客户端管理同时支持 `OAUTH_CLIENTS_JSON` 环境变量/密钥与 D1 `oauth_clients` 表（D1 记录优先，`disabled_at` 可立即吊销）。

## 不做什么

- 不强制纯本地使用 DS Bot 的用户登录，不把团队数据、聊天记录或记忆同步上云。
- 不自建邮件验证码发送服务（SMTP / 邮件 API）。
- 不允许在 Electron 内嵌 WebView 中渲染 Google/GitHub/知乎登录页，统一走系统浏览器。
- 不改变 Relay 盲转发密文的零信任假设；设备访问权限仍由电脑本机的 `DeviceRegistry` 与配对码裁决。
