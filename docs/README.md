# DS Bot 文档导航

这里汇总 DS Bot 仓库的全部有效文档。每份文档只记录当前实现与已拍板的设计；代码改动时直接更新对应文档，不再靠层叠补丁保留过期方案。

## 上手与使用

| 文档 | 内容 |
|---|---|
| [README（中文）](../README.zh.md) · [README (English)](../README.md) | 项目简介、安装（桌面应用 / DSH 插件 / Docker）、核心功能与设置入口 |
| [已知问题（中文）](known-issues.zh.md) · [Known issues](known-issues.md) | 常见问题与恢复步骤（Kiro CLI 代理、损坏会话修复、插件模式等待中的 `@`、插件行损坏、关闭 `auto` 搜索/抓取、旧 Linux glibc） |
| [内置用户手册（供 Bot 读取）](../ds-bot/src/host/skills/ds-bot-manual/SKILL.md) | 随插件分发的 `ds-bot-manual` 技能与 12 篇分主题参考（另含 `ds-bot-maintenance` 与 `ds-bot-plugin-dev` 运维/开发技能） |
| [自维护与排障手册](self-maintenance.md) | 部署路径、数据文件总账、在线检查、日志诊断、升级与故障恢复 |

## 模块说明

| 模块 | 说明文档 | 职责 |
|---|---|---|
| `ds-bot/` | [ds-bot/README.md](../ds-bot/README.md) | 核心 DSH 插件：宿主（`plugin.js` / `index.js` / `src/host/`）、界面与蓝图（`src/client/` / `src/deep-view/`）、Office（`src/office/`）、`web-search.js` / `web-fetch.js` / `code-mode.js` 与 `bin/` CLI |
| `app/` | [app/README.md](../app/README.md) | 独立桌面应用（Windows / macOS / Linux Electron 壳、自绘前端 `app/ui/`、锁定 DSH 引擎 `app/engine/`、首次启动导入、自动更新） |
| `mobile/` | [mobile/README.md](../mobile/README.md) | Expo React Native 手机 App（iOS / Android）与浏览器远程导出 |
| `link/` | [link/README.md](../link/README.md) | 端到端加密（Noise IK）连接协议与自建中转服务器 |
| `cloud-auth/` | [cloud-auth/README.md](../cloud-auth/README.md) | Cloudflare Worker + D1 云账号 OAuth 2.0 / OIDC 服务（`auth.dsbot.app`） |
| `telemetry/` | [telemetry/README.md](../telemetry/README.md) | 可选匿名遥测 Cloudflare Worker + D1 接收端与隐私保证 |
| `browser-plugins/` | [browser-plugins/README.md](../browser-plugins/README.md) | 独立 DSH 浏览器插件包装与基准测试（`refs` / `script` / `task`；桌面与插件默认已内置 Bot Browser） |
| `docker/` | [docker/README.md](../docker/README.md) · [README.dev.md](../docker/README.dev.md) | NAS / Linux 服务器 Docker 部署与容器化开发环境 |

## 产品、架构与安全

| 文档 | 内容 |
|---|---|
| [愿景（中文）](vision.zh.md) · [Vision (English)](vision.md) | 产品定位、产品形态、十条核心要求与取舍原则 |
| [安全模型](../SECURITY_MODEL.md) | 信任边界、资产分级、威胁模型（重点防 Prompt Injection）与现行防护 |
| [DSH 让步总账](plans/2026-10-13-dsh-concessions.md) | 因 DSH 自身限制所做的让步与当前边界（区分 DS Bot 缺陷与上游限制） |
| [UI 设计标准](design/ui-standard.md) | 主题变量、排版、圆角、动效弹簧、标准载体（`DeepView` / `DynamicIsland`）、文案与无障碍规范 |
| [插件开发参考](plugin-development.md) | Bot 插件、浏览器插件、连接器、能力包与 MCP 扩展开发指南 |
| [已定设计目录](plans/README.md) | 按领域分类的全部核心功能设计文档 |

## 开发与发版

| 文档 | 内容 |
|---|---|
| [AGENTS.md](../AGENTS.md) | AI 编程 Agent 操作手册：仓库地图、硬规则、架构/样式/i18n 门禁与各包测试命令 |
| [参与开发（中文）](../CONTRIBUTING.zh.md) · [Contributing](../CONTRIBUTING.md) | 开发环境、各包测试命令、分支与 PR 协作规则、发版步骤 |
| [插件开发指南（中文）](plugin-guide.zh.md) · [Plugin Developer Guide](plugin-guide.md) | 第三方插件开发指引：侧边栏 App（`sidebar.right.pane.tab`）、宿主 SDK（`ds-bot/plugin-sdk`）、主题、能力与连接器 |
| [发版前真机检查](dev/release-checklist.md) | Windows / macOS / Linux / 插件版 / Android 发版前的真机验收清单 |
| [更新日志](../CHANGELOG.md) | 各已发布版本的用户可见变更历史 |

## 架构速览

```text
用户界面（桌面自绘窗口 / DSH Desktop / DSH Web / 手机 App / 浏览器远程 / IM / 本地 API & MCP）
        │
        ▼  POST /api/bot · GET /api/bot/feed · Noise IK 中转/直连 · 127.0.0.1:17830 (/v1/* · /mcp)
ds-bot 服务端宿主（ds-bot/plugin.js → index.js + ds-bot/src/host/）
  ├── 团队与状态：roster · store · storage-manifest · coordination-db · home-lock · feed · usage
  ├── 对话与执行：turns · delivery · steer · parts · steward · session-pool · bot-tasks · handoffs · side · schedules
  ├── 群聊协作：groups · ledger · goals · tasks · group-search
  ├── 记忆与学习：memory · memory-review · memory-tidy · learning · chat-index
  ├── 能力与隔离：tools · capabilities · builtin-packs · plugins · code-mode · connectors · secrets · secret-providers · approval-review · permissions · privacy
  └── 外部桥接：local-agents · browser · computer · im · phone / phone-transports · api/ · cloud-auth · chatgpt / xai-plan · deepseek-services · telemetry
        │
        ▼  仅通过公开插件 API（不修改 DSH）
DeepSeek Harness（DSH 引擎：Agent 循环、Session 存储、模型服务、基础工具与插件系统）
```

- **单 Bot 单连续对话**：每个 Bot（含本地 Agent CLI）对外只有一条连续对话；上下文接近上限时由上下文管家自动压缩或换段，旧段归档可搜；耗时任务走后台异步任务。
- **配置隔离**：每个 Bot 拥有独立保存的配置（模型、思考强度、指令、工作文件夹、权限预设），不同于 DSH 的安装 profile。
- **请求路径**：模型 Bot 走 DSH Agent 循环与模型服务；本地 Agent Bot 走对应 CLI 自身的工具与模型；辅助调用（记忆整理、上下文管家、交接、侧边对话等）在 Agent 循环外调用模型服务；DeepSeek 独立服务（OCR/TTS/ASR）与网页搜索/抓取直接请求对应接口。
