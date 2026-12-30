# docs/plans：已定设计目录

这里收录 DS Bot 已定下的架构与功能设计：为什么这样做、当前已定的行为、不做什么、已知限制。拿不准一个现象是 bug 还是设计如此时，先查这里、[文档总导航](../README.md) 和 [愿景](../vision.zh.md)。

## 维护原则（活文档）

- **大功能**：在同一个 Pull Request 里附一份 `docs/plans/<日期>-<主题>.md`，随代码一起审查合并。
- **改动已定设计**：先在 Issue 里和维护者确认（带 `maintainer` 标签），合并时**直接就地更新对应文档的「已定的行为」**，删掉已失效的旧方案，仅在文末「变更」留一行记录，不要用「（已作废：…）」层叠堆砌旧稿。
- **修 bug**：不用写设计文档。

## 按领域索引

### 1. 架构、权限与核心边界

| 文档 | 内容 |
|---|---|
| [架构与代码结构渐进加固](2026-12-04-architecture-hardening.md) | 9 步不停更架构加固：`rt` 成员契约守卫、路由增量注册表、drop-in UI 插件门禁、持久化清单、`privacy.js` 瘦身、提交时写租约、`store.js` 解耦与高内聚叶子拆分 |
| [DSH 让步总账](2026-10-13-dsh-concessions.md) | 当前仍在生效的 DSH 上游限制、现行绕法与清理方向（以及已清理清单） |
| [角色与权限](2026-10-07-roles-and-permissions.md) | 用户、Main Bot、群管理员、普通 Bot 的权责边界；Bot 权限预设与群统一权限 |
| [风险驱动的独立自动审批 V2](2026-11-10-approval-review.md) | 独立的风险分级自动审批与模型复核机制，减少低风险打断同时守住高危边界 |
| [遥测与隐私控制](2026-11-25-telemetry-and-privacy.md) | 匿名可选遥测、首次告知卡、最近 20 条原文审计、隐私 Bot 永久排除与 DSH 上游日志关闭（英文） |
| [SessionPool 内存生命周期](2026-12-01-session-pool.md) | 活跃会话池与空闲回收策略，控制长驻进程内存占用（英文） |
| [隐私 Bot](2026-10-27-private-bots.md) | 独立工作文件夹、团队内隔离边界、外发审批与删除后保留保护 |
| [Bot 运行配置](2026-10-10-bot-runtime.md) | Agent 预设、每 Bot 模型与思考强度、新 Bot 默认模型、工作文件夹与能力 |
| [每个 Bot 的 Agent 预设](2026-11-06-bot-presets.md) | `bot.agentPreset`：默认跟着目录走（可用的 standard，否则 DSH 的默认），用户可给 Bot 显式换兼容的预设；失效即报错不静默回落；换预设后空闲换段生效，没成就在下一轮补；预设不解除 Bot 的 guard 和角色限制 |
| [额外工作文件夹](2026-11-10-extra-folders.md) | Bot 和群聊在工作文件夹之外再列几个文件夹；文件工具写那里由 DS Bot 自动批准，shell 命令仍问用户；群文件夹优先；隐私 Bot 只用自己的文件夹 |
| [功能包](2026-11-21-feature-packs.md) | 团队库三档状态（常驻 / 清单 / 关）、按会话 `use_pack` / `drop_pack` 装卸与 `team-admin` 内置包 |
| [Token 效率优化](2026-12-21-token-efficiency.md) | `feature-packs` Compaction-Window 冻结与目录预算、内置 Bot Browser 开放 `browser_exec` 与紧凑 ARIA 快照，以及上游 DSH `dsh-cua` 批处理/语义 Diff 提案 |

### 2. Bot 对话、异步工作与协作

| 文档 | 内容 |
|---|---|
| [Bot 主动工作](2026-12-22-bot-initiative.md) | 两层主动：工作时推到交付（工作约定与 `come_back`）；对交给它负责的一件事，自己找活、做完、交付，再找下一件 |
| [Bot 异步工作](2026-11-16-async-work.md) | 慢 Shell 自动转后台 job、前台忙收新消息转后台、`task_*` 后台任务工具与顶栏灵动岛 |
| [消息与异步协作底座](2026-11-25-message-coordination.md) | 本机 SQLite 协调真相库（`coordination.sqlite`）、逻辑地址投递、原子终态与报告义务、统一冷历史核实与不打断工作更正（英文） |
| [事件驱动 Watch 引擎与看门狗](2026-12-11-events-watch-engine.md) | 统一持久 Watch 引擎、零模型开销外部探针、群任务板 `task_change` 协同、回合/委派卡死看门狗、信任边界与崩溃恢复契约 |
| [Bot 之间派活](2026-10-16-bot-handoffs.md) | 同伴状态可见、独立委托编号与派活树（子活交回后再向上交回） |
| [本地 Agent CLI 作为 Bot](2026-11-04-local-agents.md) | 将本机编程 CLI 接入为 Bot：运行切换、会话映射、工具桥、审批与记忆（英文） |
| [Side chat（侧边对话）](2026-10-21-btw.md) | 右侧栏 `/side` 顺手提问：基于快照回答、不执行工具、不打断主对话 |
| [Bot 聊天和群聊的 `/` 菜单](2026-11-13-bot-slash-commands.md) | agent 作用域命令遮蔽（`commandShield`）与 DS Bot 动作注入（`/scheduled-task`、`/goal`） |
| [长消息](2026-10-16-long-messages.md) | 超过 2 万字的 Bot 消息转存为附件与全文按需读取 |
| [读长回复](2026-11-13-long-reply-reading.md) | 长回复滚动后顶部阅读胶囊：回到开头、当前小节与目录跳转 |
| [批量换 Bot 的模型](2026-11-13-bot-models.md) | 设置页多选 Bot 一次切换模型与逐个结果报告（英文） |
| [经典模式会话 Trace 契约](classic-session-trace-contract.md) | 桌面自绘前端与经典 Agent 会话之间的事件流与渲染数据契约（英文） |
| [路由模式与独立工作会话](2026-12-18-router-sessions.md) | 主对话分派 DSH 与本地 CLI 工作，按执行轮次核对回执，支持群聊隔离、批量汇总与重启恢复 |

### 3. 群聊协作

| 文档 | 内容 |
|---|---|
| [群聊](2026-10-07-group-chat.md) | 管理员先答与全员轮流、`@` 并行开工与接力、派活批次、空转守卫、审批与全部停止 |
| [消息账本](2026-11-10-message-ledger.md) | 群聊只追加账本（`ledger/group-<id>.jsonl`），统一服务界面、成员、记忆整理与 IM |
| [群聊 Goal](2026-11-01-group-goal.md) | 管理员对齐完成标准、分阶段派活与带证据验收、空闲推进与头部进度胶囊 |
| [群聊任务面板](2026-11-12-group-task-board.md) | `group_task` 显式登记负责人、目标、进度与结果摘要 |
| [群聊共享待办](2026-11-10-group-todos.md) | `group_todo` 群内共享待办清单（上限 100 条） |
| [群聊里的改动](2026-11-12-group-changes.md) | 每轮消息下方展示该轮文件改动摘要并可打开改动审查（英文） |
| [群成员实时活动](2026-12-03-group-activity.md) | 群聊中各成员运行态、当前发言人与实时活动展示（英文） |

### 4. 上下文、记忆与自我改进

| 文档 | 内容 |
|---|---|
| [上下文与记忆](2026-10-09-context-and-memory.md) | 自动分段、上下文管家（压缩检查点 vs 换段交接包）、`read_own_chat` 全文索引与记忆存储 |
| [记忆的四种读法](2026-11-09-memory-layers.md) | 常驻、增量、自动召回、按需四层机制、额度计算、团队常驻层与每日整理 |
| [记忆撤销与更改记录](2026-11-01-memory-restore.md) | 基于 `journal.jsonl` 的单条记忆逆操作撤销 |
| [AGENTS.md 维护](2026-10-27-agents-md-upkeep.md) | 从项目工作中提炼持久规则，经用户批准后原子写入 |
| [自动缺陷报告](self-report-issue.md) | 内置 `report-ds-bot-issue` 技能脱敏起草并在确认卡授权后提交 GitHub Issue（英文） |

### 5. 工具、浏览器、服务与安全

| 文档 | 内容 |
|---|---|
| [Bot 浏览器、联网搜索与密钥](2026-10-08-browser-and-secrets.md) | 隔离浏览器面板与 Cookie/localStorage 导入、`auto` 搜索、密钥卡与出站脱敏 |
| [浏览器插件](2026-10-21-browser-plugins.md) | 可选交互式浏览器后端（`refs` / `script` / `task`）、每 Bot 独立 Profile、动作预授权与用户接管 |
| [Bot 插件体系与面板](2026-11-22-bot-plugins.md) | DS Bot 统一插件运行时、互斥槽位、按 Bot 开关、独立插件面板、可替换浏览器插件与插件收录仓库目录 |
| [电脑操控](2026-11-04-computer-use.md) | 按 Bot 四档权限、应用授权与禁碰清单、应用/前台租约与顶部指示条 |
| [连接器](2026-11-04-connectors.md) | 通用连接器引擎、OAuth 浏览器登录、自定义 MCP 服务器与邮箱集成 |
| [内置 X 连接器](2026-12-09-x-connector.md) | 基于 Grok CLI 与 X Platform API 的内置 X 连接器接入与凭据边界（英文） |
| [代码模式 v2（独立脚本沙箱）](2026-12-09-code-mode-v2.md) | 独立脚本沙箱 Worker、工具桥接与执行编排（默认模式与分层策略见 v3） |
| [代码模式 v3（分层并发融合架构）](2026-12-21-code-mode-v3.md) | 默认 `layered` 模式、真实三层工具面、前缀缓存锁、按需发现、TS 擦除、持久化 `store`/`load`、预算自适应四步结构化输出漏斗与可复现基准 |
| [代码模式检查脚本定时任务](2026-12-09-code-mode-schedules.md) | 结合代码模式沙箱的低成本定时检查脚本调度（英文） |
| [ChatGPT 套餐登录](2026-11-22-chatgpt-sign-in.md) | 桌面端 OAuth 登录 ChatGPT 套餐并经系统安全存储持久化（英文） |
| [xAI 套餐 OAuth 登录（`xai-plan`）](2026-12-09-xai-subscription.md) | SpaceXSI / xAI 套餐 OAuth 接入、本机回调中继与 `0600` 凭据存储（英文） |
| [MCP 调用日志](2026-12-18-mcp-call-log.md) | 团队 Bot 的 MCP 工具调用只读元数据日志与 `mcp-calls` 端点：只记形状与大小，不记参数值、返回内容与错误文本 |
| [密钥的静态加密](2026-11-12-encrypted-secrets.md) | `secrets.json` 可选 scrypt + AES-256-GCM 口令加密与无人值守解锁 |
| [搜索来源摘要](2026-11-14-search-summaries.md) | `auto` 联网搜索接入同源官方 Search API 与来源 summary 透传 |
| [DeepSeek 文档识别](2026-11-14-read-document.md) | 独立 DeepSeek API Key 驱动的只读 `read_document` OCR 与凭据隔离 |
| [DeepSeek 语音](2026-11-14-deepseek-services.md) | 独立 DeepSeek API Key 驱动的 ASR 听写与分段串行 TTS 朗读 |
| [全栈语音能力（Real Voice Stack）](2026-12-26-real-voice-stack.md) | macOS 原生麦克风 TCC 与权限、同源 AudioWorklet 与代理穿透 Realtime WS 中继、多引擎 ASR/TTS、Live 闭环与统一语音设置页（英文） |
| [Office 文档](2026-10-27-office-documents.md) | 离线读写 `.docx` / `.pptx` / `.xlsx` 与页面渲染核对 |

### 6. 桌面应用、移动端、IM 与外部访问

| 文档 | 内容 |
|---|---|
| [桌面应用](2026-10-16-desktop-app.md) | Electron 壳与锁定 DSH 引擎、无边框材质、托盘、自建选择框、数据搬迁与自动更新 |
| [桌面应用自绘前端](2026-11-21-own-frontend.md) | 脱离 DSH Web 前端，桌面端自绘三栏与经典模式界面架构 |
| [桌面端安装与上手流程](2026-10-26-windows-onboarding.md) | 下载资产、安装向导、首次启动定根与导入、模型配置与恢复卡 |
| [启动窗口：领航鲸](2026-10-26-start-window.md) | 固定小窗双窗口交接、三段/四段真实进度弧、鲸鱼动作与页内恢复卡 |
| [启动页文案](2026-10-29-start-copy.md) | 启动页与壳内卡片的文案分层、`text.mjs` 单表与扫描校验 |
| [Linux 桌面包](2026-10-21-linux-app-package.md) | 同轮产出 AppImage（自更新）与 deb（沙箱兜底） |
| [手机 App](2026-10-24-mobile-app.md) | iOS / Android 原生远程端：Noise IK 加密中转、高权限生物解锁与同步规则 |
| [移动端客户端 API](2026-10-24-mobile-api.md) | 握手版本、头像引用、群聊分页、提醒补发、分块下载与 Gateway Remote 方法 |
| [浏览器远程客户端](2026-11-17-web-remote.md) | Expo 网页版与 Relay 同源部署；浏览器链接配对、独立设备身份、localStorage 与 CSP 安全边界 |
| [远程传输模式（Relay / Tailscale / SSH）](2026-12-05-remote-transports.md) | 中转之外的局域网、Tailscale 与 SSH 隧道直连传输及路由切换（英文） |
| [远程媒体与极端负载性能](2026-12-04-remote-media-performance.md) | 远程端图片/文件传输优化与大消息高负载性能治理（英文） |
| [云账号登录与官方 Relay 鉴权](2026-11-30-cloud-auth.md) | 开源 Cloudflare Worker + D1 账号服务（Google / GitHub / 知乎 OAuth + Ed25519 JWT）、Relay 三态验签（自建默认关）与三端 PKCE 登录 |
| [iOS 出包与 TestFlight](2026-11-13-ios-release.md) | Apple 账号准备、签名归档与 TestFlight 上传指引 |
| [IM](2026-11-04-im.md) | 微信、飞书、钉钉、企业微信、QQ、Telegram、Discord、Slack 双向桥接与配对边界 |
| [Slack IM 能力对齐](2026-12-21-slack-im-parity.md) | Slack 唤醒词触发、参与过的 thread 隐式触发、频道回复走 thread、bot 作者免配对受理与互唤醒限流、最近 50 条频道历史作为 context-only 上下文 |
| [官方远程主动公告通知](2026-12-25-remote-notices.md) | 基于公开静态 JSON 清单的三端官方公告通知（与遥测物理隔离、代理/SSRF 防护、不叠窗队列与关于页开关） |
| [对外统一 API](2026-11-21-external-api.md) | 持锁宿主自建本机网关（默认关闭、`127.0.0.1:17830`）：独立可撤销 Bearer Token、Scope × 目标白名单与隐私隔离、统一 `Run` 状态机、`/v1/*` REST+SSE、`/mcp` Streamable HTTP、薄层 `ds-bot` CLI 与可选 OpenAI 兼容层 |

### 7. 界面与交互

| 文档 | 内容 |
|---|---|
| [统一前端 UI 载体架构](2026-11-28-unified-ui-carriers.md) | 统一卡片（`DeepView`）、灵动岛（`DynamicIsland`）与 AST/样式门禁架构（英文） |
| [外观与主题](2026-11-21-appearance.md) | 主题配色、强调色、布局宽度、字体与动效分档设置 |
| [Side App 统一侧边栏工作台](2026-11-25-side-app-workbench.md) | Canvas / Reader / 文件预览与第三方 UI 插件统一侧边栏工作台 |
| [设置总控台](2026-11-22-settings-console.md) | Overview 概览、⌘K 搜索面板、分组一页滚动锚点、外观实时预览与 `OverlayBoundary` 隔离 |
| [设置窗：一个输入框](2026-12-18-settings-intent.md) | 打开设置只有一个输入框：模型把一句话拆成逐项改动，用户确认后一起保存并可撤销；会变形的玻璃面、密钥不外发；设置页在同一个窗口里展开，输入框一直在顶部 |
| [键盘快捷键系统](2026-11-25-shortcuts.md) | 统一快捷键注册表、切换经典模式/收件箱/浏览器/1–9 切对话、设置页自定义改键与冲突检测、Bot 浏览器视图透传 |
| [Bot 视图](2026-10-20-widget-views.md) | `show_view` 结构化蓝图组件（图表/表格/表单/公式）与沙箱 HTML 视图 |
| [收件箱](2026-11-25-inbox.md) | 宿主派生一份「等你处理」清单（决定 / 修复 / 建议），侧栏标记、收件箱页、桌面通知、手机「需要你」与推送都读它 |
| [侧边栏分组](2026-11-04-sidebar-sections.md) | 折叠分组、微缩角色簇与待处理状态透出、右键/拖拽归组与 88px 窄栏 |
| [消息布局和宽度](2026-10-22-message-layout.md) | 气泡 / 平铺两种消息布局与百分比宽度滑块 |
| [头像库](2026-10-23-avatar-library.md) | 按内容哈希去重的可复用自定义头像库与批量导入 |
| [头像动效](2026-11-24-avatar-motion.md) | 同一 3D 模型运行时转身、14 种表情、多轨片段与状态动作袋、三档与省电时钟 |

## 新文档模板

```markdown
# 标题

- 日期：YYYY-MM-DD
- 相关：Issue / PR 编号

## 为什么
要解决的问题与核心取舍。

## 已定的行为
可验证的现行规则（只写现在，不写过程）。

## 不做什么

## 已知限制

## 变更
- YYYY-MM-DD：简述改动与对应 PR。
```
