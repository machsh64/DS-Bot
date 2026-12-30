# Token 效率优化：功能包窗口冻结与 Bot Browser 感知批处理

- 日期：2026-12-21
- 代码：`ds-bot/src/host/capabilities.js`、`ds-bot/src/host/context-runtime.js`、`ds-bot/src/host/time-context.js`、`ds-bot/src/host/context-messages.js`、`ds-bot/src/host/browser-plugins.js`、`ds-bot/src/host/browser/mount.js`、`ds-bot/src/host/browser/refs.js`、`ds-bot/src/host/browser/script-runner.js`、`ds-bot/src/host/browser/script-child.js`、`ds-bot/src/host/browser/session.js`、`ds-bot/src/host/browser/worker.js`、`ds-bot/src/host/browser/worker-client.js`、`ds-bot/src/host/script-schedules.js`、`ds-bot/src/host/code-mode.js`、`ds-bot/src/host/code-mode/sdk-gen.js`、`ds-bot/src/host/tools.js`

## 背景与目标

长会话多步 Agent 循环中的 Token 账单由两类隐形开销放大：
1. **前缀缓存中途击穿**：节点 0 系统提示词中途变动会令整段对话历史退回未缓存重算；
2. **高频单步浏览器往返与冗长快照**：多步网页操作逐点击返回全页快照，使请求轮次 $N$ 与单步体积 $g$ 叠加膨胀。

在严格遵守「不改 DSH、只用公开插件 API」的前提下，本设计将两项低风险高收益的宿主层优化落地到 DS Bot，并整理面向 DSH 上游 `dsh-cua` 的电脑操控优化提案。

## 已定行为

### 1. Feature Packs 目录按 Compaction Window 冻结与预算封顶（`capabilities.js`、`time-context.js`、`context-messages.js`）

- 会话在首轮提交 `system/message` 之前（无缓存前缀）保持轮界刷新；一旦 node-0 系统提示词已提交，在同一 Compaction Window（`contextRuntime.epochOf(sessionId)`）内保持 `feature-packs` 段落字节级冻结，不再在 `turn/start` 或 `turn/end` 原地删除重写。
- 增量变更通知在 `time-context.js` 的 `agent/pre-step` 最终非中止返回点通过 `rt.consumeFeaturePackDelta(sessionId, session)` 惰性计算（归入 `CONTEXT_ONLY_SOURCE_KINDS` 与 `INCREMENTAL_CONTEXT_KINDS`，避免被 Local-Agent 适配器误作用户提示词，并在 `source.entries` 记录投递基线），**仅在 `session/event` 观测到该 `user/message` 真正写入会话日志后才推进 `deliveredEntries`**——始终对比「上次实际已提交的目录快照 `deliveredEntries`」与当前实时目录：
  - 外层 `parts.js` 拒绝本步或 `agent/pre-step` 返回后被中止时，不提前消费增量，自动保留至下一次有效步骤重试；
  - 进程冷重启或会话重载时从最新已提交 `system/message`（兼容 DSH 0.2.2 扁平与 0.3.0 named-section 退役语义）与同窗口内最近一条增量通知的 `source.entries` 重建 `headEntries` / `deliveredEntries`（跳过仅改其他段落的 `in-history` `system/message`），并在 `state.contextParts[sessionId].featurePacksEpoch` 持久化目录冻结代次：同代次重启保持前缀字节冻结，压缩换窗（`bumpEpoch`）后即使进程重启再进入 `system-prompt/assemble` 仍能准确刷新为新窗口实时目录；
  - 原地压缩（`compaction/summary` 保留原 `nodes[0]`）若尚未触发 `system-prompt/assemble` 刷新，则从保留的 `nodes[0]` 基线重新发出增量，避免被摘要折叠的增量丢失；发生 `system-prompt/assemble` 换窗刷新时再刷新冻结基线；
  - 未投递前「先加后删」自动抵消，不产生幽灵通知；
  - 已投递后再回滚到冻结基线，仍准确发出 `Removed` 通知；
  - 目录超预算被折叠成仅包名后修改描述仍准确发出 `Updated` 通知（冷重启且此前无任何 `source.entries` 增量时，以重启时刻的实时描述初始化折叠行基线避免误报，重启后的后续描述修改继续正常发出 `Updated`）；
- 目录总估算 Token 与单条增量通知文本均受 `featurePacksCatalogBudgetTokens`（默认 `3_000`）约束：超预算时优先折叠描述并保留包名（极端批量变更按数量截断并显式标注 `+N more`），提示模型调用 `list_capabilities` 查完整说明，绝不静默隐藏功能包。

### 2. Bot Browser 开放 `browser_exec` 批处理与紧凑 ARIA 快照（`browser-plugins.js`、`browser/mount.js`、`browser/session.js`、`script-schedules.js`、`code-mode/sdk-gen.js`）

- 内置 `builtin:bot-browser` 在保留 12 个单步 ARIA ref 工具的同时，一并开放经 QuickJS WASM 沙箱与 Node `--permission` 隔离的 `browser_exec` 批量脚本工具，复用同一套 `session` 写审批与付款拦截，让搜索/翻页/批量提取在单轮内完成。
- 交接、沙箱与调度边界对齐：
  - `builtin:bot-browser` 暴露的 `browser_exec` 在入口显式注入 `origin.allowHandoff = false`（仅在调用方原本允许交接时附加 `handoffHint: 'top-level'`，不覆盖后台任务/定时巡检的禁止原因），拒绝在脚本内发起 `handoff()` / `resume()` 并引导模型调用顶层 `browser_handoff`，确保与 Local-Agent 卡片路由（`REPLY_CARD_TOOLS`）、`USER_UI_TOOLS` 及后台任务隐藏 `browser_handoff` / `browser_resume` 保持单一语义契约；
  - `runScript()` 在写操作审批等待期间暂停 45s 墙钟超时并向审批门透传与外层信号、浏览器生命周期双绑定的 `gateSignal`（脚本退出/浏览器关闭即取消悬空审批卡），同时在 QuickJS worker 内独立统计 guest CPU 耗时（与 IPC 等待解耦），阻断未 `await` 审批调用后死循环耗尽 CPU；
  - `shot()` 仅在 `browser_exec` 执行期间记录 `lastImage` 并在入口及异常路径清空，防止独立 `browser_screenshot` 或失败脚本残留截图跨会话泄露；
  - `mountBrowserPlugin(..., { canHandoff })` 同时拦截后台任务会话与定时巡检脚本（`rt.inScheduledCheck?.() === true`）；
  - `browser_exec` 与 `browser_resume` 加入 `DISALLOWED_SCRIPT_TOOLS`（禁止无人值守定时巡检脚本嵌套调用），`browser_exec` 加入 `TOP_LEVEL_ONLY_TOOLS`（禁止 `run_code` 内二次嵌套 `browser_exec`；在 `hybrid`/`script` 模式保留顶层直调，在 `code-only` 模式同时排除出顶层直调与脚本绑定，并给出改在 `run_code` 内通过 `tools.browser_*` 批处理的清晰错误指引）。
- 增强 `compactAriaSnapshot`：
  - 跨多子节点内联直接 `- /url:` 为 `-> <href>`（通过 `blockedUntilIndent` 严守子树边界，不跨层级误吸孙节点链接）；
  - 移除与父链接标签完全重复的无 `ref`/无交互态子文本；
  - 折叠空壳 `generic`/`presentation`/`none`/`group` 容器；
  - 识别无引号与 YAML 单/双引号包裹的超长 `data:` URI（>64 字符），按 UTF-8 字节数紧凑截断为 `data:...(<N>B)`，防止内联 base64 / SVG 撑爆快照。

## 明确不做 / 归属他处

- **MCP 延迟工具搜索**：由独立 PR #4493（`fix/lazy-mcp-tools`：`mcp_search` / `mcp_call`）承接，本设计不重复引入第二套机制。
- **上下文预判线与默认工作台软线**：维持 `2026-10-09-context-and-memory.md` 已定案契约（`DEFAULT_CHECK_RATIO = 0.8`、仅显式配置 `checkTokens` 时启用上限），不改动默认值。
- **Code Mode 默认开关**：随维护者独立主线推进，本设计不改动默认关闭状态。

## 上游 DSH 建议：`dsh-cua` 电脑操控高效感知提案

> 依据「不补丁 DSH」硬规则，电脑操控工具接口属于上游 `@deepseek-ai/dsh-cua-*` 范畴。以下为建议提交给上游 DeepSeek Harness 仓库的功能提案要点（参考 MiniMax Code `arXiv:2612.13801` §3.6 在 OSWorld 2.1 上 **-51% token、-45% 请求数、+6.4pt 得分** 的实测范式）：

1. **动作批处理（`cua` `batch` 动作）**：
   - 允许在单次 `cua` 调用中顺序执行一组原子 GUI 操作（如 `click` / `type` / `key` / `wait`），遇到首个失败步骤即中断并返回已执行进度与失败点状态。
   - **安全与权限约束**：批次内每步仍需通过上游及 DS Bot 的应用租约、敏感应用拦截与前台同意检查（不可借 batch 绕过单步风险审核）。
2. **动作后无障碍树语义 Diff（Before/After AX Semantic Diff）**：
   - 对已经读取过无障碍树的窗口执行动作后，由驱动在本地对比动作前后的无障碍节点快照，仅返回结构化语义变化（`+` 新增节点、`-` 移除节点、`~` 属性/文案变更，附短引用 ID `eN`），替代「动作返回空回执 → 下一轮再全量重读窗口」。
   - 默认窗口读取增加节点上限与显式截断提示，避免电子表格/IDE 上千节点撑爆上下文。
3. **局部放大截图（`zoom` / region crop）**：
   - 当密集界面或无无障碍标签控件需要像素定位时，允许对指定局部区域裁剪放大并自动把局部坐标映射回窗口坐标，减少整屏高分辨率截图反复进入上下文与误点重试。
