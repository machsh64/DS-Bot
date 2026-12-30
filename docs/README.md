# DS Bot 文档导航

汇总 DS Bot 仓库的有效文档。文档只记录当前实现与已拍板设计，改动代码时同步更新对应文档。

## 上手与使用

| 文档 | 内容 |
|---|---|
| [README（中文）](../README.zh.md) · [README (English)](../README.md) | 项目简介、安装（桌面应用 / DSH 插件 / Docker）、核心功能与设置入口 |
| [已知问题（中文）](known-issues.zh.md) · [Known issues](known-issues.md) | 常见问题与恢复步骤 |
| [内置用户手册（供 Bot 读取）](../ds-bot/src/host/skills/ds-bot-manual/SKILL.md) | 随插件分发的 `ds-bot-manual` / `ds-bot-maintenance` / `ds-bot-plugin-dev` 技能 |
| [自维护与排障手册](self-maintenance.md) | 部署路径、数据文件总账、在线检查、日志诊断、升级与故障恢复 |

## 模块说明

| 模块 | 说明文档 | 职责 |
|---|---|---|
| `ds-bot/` | [ds-bot/README.md](../ds-bot/README.md) | 核心 DSH 插件（宿主、客户端界面、Deep View、Office、`web-search`/`web-fetch`/`code-mode`、CLI） |
| `app/` | [app/README.md](../app/README.md) | 独立桌面应用（Electron 壳、自绘前端 `app/ui/`、锁定 DSH 引擎 `app/engine/`） |
| `mobile/` | [mobile/README.md](../mobile/README.md) | Expo React Native 手机 App 与浏览器远程导出 |
| `link/` | [link/README.md](../link/README.md) | Noise IK 加密连接协议与自建中转服务器 |
| `cloud-auth/` | [cloud-auth/README.md](../cloud-auth/README.md) | Cloudflare Worker + D1 云账号 OAuth 2.0 / OIDC 服务 |
| `telemetry/` | [telemetry/README.md](../telemetry/README.md) | 可选匿名遥测 Cloudflare Worker + D1 接收端 |
| `browser-plugins/` | [browser-plugins/README.md](../browser-plugins/README.md) | 独立 DSH 浏览器插件包装与基准测试 |
| `docker/` | [docker/README.md](../docker/README.md) · [README.dev.md](../docker/README.dev.md) | NAS / Linux 服务器 Docker 部署与开发环境 |

## 产品、架构与安全

| 文档 | 内容 |
|---|---|
| [愿景（中文）](vision.zh.md) · [Vision (English)](vision.md) | 产品定位、产品形态、十条核心要求与取舍原则 |
| [安全模型](../SECURITY_MODEL.md) | 信任边界、资产分级、威胁模型与现行防护 |
| [DSH 让步总账](plans/2026-10-13-dsh-concessions.md) | 因 DSH 上游限制所做的让步与当前边界 |
| [UI 设计标准](design/ui-standard.md) | 动效、交互质感、文案术语与无障碍判断标准 |
| [插件开发参考](plugin-development.md) | Bot 插件、浏览器插件、连接器、能力包与 MCP 扩展开发指南 |
| [已定设计目录](plans/README.md) | 按领域分类的全部核心功能设计文档 |

## 开发与发版

| 文档 | 内容 |
|---|---|
| [AGENTS.md](../AGENTS.md) | AI 编程 Agent 精简操作约束与校验入口 |
| [参与开发（中文）](../CONTRIBUTING.zh.md) · [Contributing](../CONTRIBUTING.md) | 开发环境、各包测试命令、分支与 PR 协作规则、发版步骤 |
| [插件开发指南（中文）](plugin-guide.zh.md) · [Plugin Developer Guide](plugin-guide.md) | 第三方插件开发指引：侧边栏 App（`sidebar.right.pane.tab`）、宿主 SDK（`ds-bot/plugin-sdk`）、主题、能力与连接器 |
| [发版前真机检查](dev/release-checklist.md) | 多端发版前真机验收清单 |
| [更新日志](../CHANGELOG.md) | 已发布版本的用户可见变更历史 |
