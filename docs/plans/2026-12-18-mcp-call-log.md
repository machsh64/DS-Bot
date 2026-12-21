# MCP 调用日志：团队在 MCP 服务器上调用了什么

- 日期：2026-12-18
- 相关：ds-bot-plugins 的 MCP Call Lens 侧边栏应用（只读消费本端点）

## 为什么

团队挂的 MCP 服务器（目录里的 MCP 插件、保存的 MCP 能力、远程连接器）调用时没有任何可观测性：慢在哪个工具、哪个工具反复失败、一次返回有多大，只能等出问题再去翻会话日志。侧边栏应用要画流量、延迟和错误，需要宿主先给一份调用记录。

## 怎么拿到

DS Bot 挂的每个 MCP 服务器都经 DSH 的 `@deepseek-ai/dsh-mcp-client` 把工具注册成 `mcp__<server>__<tool>`，每次工具调用都跑在 DSH 的 `tools/execute` 瀑布里。日志在这个瀑布里监听（`ds-bot/src/host/mcp-calls.js`），三种来源一视同仁，不改 DSH。

计时从瀑布内开始到结果返回。审批等待不在其中：DSH 在 `tools/pre-execute` 阶段就处理完审批，之后才进入 `tools/execute`。

监听器注册在密钥脱敏包装之外，所以记下的大小是脱敏之后、模型实际拿到的结果的大小。

## 记什么

每条记录只有元数据：

| 字段 | 含义 |
|---|---|
| `id` | 单调递增序号，调用完成时分配 |
| `server` / `tool` | 从工具名拆出的服务器与工具 |
| `sessionId` / `botId` | 发起调用的会话与 Bot |
| `nested` | 是否为 `run_code` 内的子调用 |
| `startedAt` / `durationMs` | 开始时刻与耗时 |
| `status` | `ok`、`tool-error`（工具返回失败）、`failed`（瀑布抛出） |
| `errorName` / `errorCode` | DSH 给出的错误类名与代码 |
| `argKeys` / `argBytes` | 顶层参数名与参数大小 |
| `resultBytes` | 返回大小，按脱敏后模型实际拿到的返回内容计 |
| `blobBytes` / `blobItems` | 返回里内联二进制（图片、音频、blob）的大小与个数 |

记录放在内存环形缓冲里，最多 2000 条，不落盘，宿主重启即清空。

## 不记什么

参数值、返回内容、错误文本一律不记。

MCP 工具的参数和返回可能带着密钥、文件内容和隐私数据。日志一旦存下这些，就成了会话日志之外的第二份副本，清理和权限都要跟着多一处。所以只留形状与大小：错误只留类名与代码，参数只留顶层键名。

## 端点

`POST /api/bot`，`{ endpoint: 'mcp-calls', payload: { since?, afterId?, server?, errorsOnly?, limit? } }`。

- `since`：只返回该时刻（毫秒）之后开始的调用。
- `afterId`：只返回序号大于它的调用。序号在调用完成时分配，所以并发乱序完成时它不会漏掉更早开始、更晚完成的慢调用；增量轮询用它做游标。
- `server` / `errorsOnly`：按服务器过滤、只看失败。
- `limit`：最多返回多少条，默认 500，上限为缓冲容量；结果按序号倒序（后完成的在前），并带 `matched` 说明符合条件的总数。

响应里的 `recorded` 是最新一条的序号，`oldestAt` 与 `newestAt` 是缓冲里最早与最晚的开始时刻。并发调用乱序完成时，记录顺序是完成顺序，不等于开始顺序。

端点只读。`mcp-` 前缀在 `src/shared/remote-endpoints.js` 里已经是 computer-only，手机和浏览器远程一律拒绝。

## 已知限制

- 看不到 `tools/list`、工具 schema 体积、服务器 stderr 和 JSON-RPC 原始报文：这些都在 `@deepseek-ai/dsh-mcp-client` 内部，宿主不 patch DSH 就拿不到。
- 看不到外部智能体打给 DS Bot 自己的 `/mcp`，也看不到本机智能体经 loopback MCP 调用团队工具。
- 记录只在宿主进程存活期间保留。

## 变更

- 2026-12-18：建立。
- 2026-12-18：服务器名按首个 `__` 切分；`oldestAt` / `newestAt` 取真实极值；增量游标补 `afterId`。
