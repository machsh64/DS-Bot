# Slack IM 能力对齐：唤醒词、线程与 bot 协作

- 日期：2026-12-21
- 相关：feat/slack-im-parity（对齐 OpenClaw / 赫萝在 Slack 里的用法）

## 为什么

DS Bot 的 Slack 适配器原本只认两种触发：私聊消息和 `app_mention`（@ 机器人）；并且任何带 `bot_id` 的消息都被直接丢弃。频道里要叫醒它只能 @，回复落在频道主时间线里刷屏，其他 agent（bot）也没法在群里和它协作。这次把触发、线程、上下文和 bot 协作补齐：

- 频道消息正文里带唤醒词就能触发；
- 机器人在某个 thread 里说过话之后，那个 thread 里的回复直接算找它；
- 频道回复走 thread（`thread_ts`），thread 里的回复能收回来；
- 其他 bot 作者发来的、明确点名它的消息直接受理（无需配对），但 bot 之间有频次上限，防互相刷屏；
- 被叫醒时把最近 50 条频道历史作为「仅供背景参考」的上下文带给模型。

## 已定的行为

### 触发（`ds-bot/src/host/im/platforms/slack.js` 的 `onEvent`）

- 只看 `message` 与 `app_mention` 两种事件；`subtype` 只放行空、`file_share`、`bot_message`、`thread_broadcast`。
- 私聊（`channel_type === 'im'`）：人发的消息总是触发；bot 作者必须 @ 它或正文带唤醒词才触发（不让人和 bot 在 DM 里互相刷屏）。
- 频道（`message.channels` 公开 / `message.groups` 私有 / `app_mention`），满足任一即触发，且 `mentioned = true`：
  - `app_mention` 事件（@ 机器人）；
  - 本条消息正文（去掉 `<@自己>` 后，再剥掉 `>` 开头的引用行和 ``` 围栏代码块）包含任一唤醒词，大小写不敏感、任意位置命中；
  - 回复所在的 thread（`event.thread_ts`）是本连接发过言的 `channel:thread_ts`（`replyMode` 为默认的 `auto` 或 `thread` 时启用；`flat` 下关闭）。
  - 其余频道消息忽略（不调用 onMessage）。
- 唤醒词来自连接字段 `wakeNames`（非 secret、可留空）：逗号/空格/全角逗号等分隔，去重（大小写不敏感）。**空或未配置时没有唤醒词**（`parseWakeNames` 返回 `[]`，不再回落 `renpc, renpc-Cheif`），频道里只剩 `@` 触发（thread 模式另有参与 thread 触发）。因此升级后没有 `wakeNames` 的旧连接（包括 renpc、sftc）唤醒词通道默认是关闭的，需要到 设置 → 连接 → IM → 该 Slack 连接详情页的 Wake names 行填回自己的名字（renpc 填 `renpc, renpc-Cheif`；sftc 填 `sftc, sftc-D`）；本版不做自动迁移或默认值。
- 自己发的消息一律忽略：`user === 自己的 user_id`，或 `bot_id` 是本连接见过的自己的 bot id（来自 `auth.test` 与自己的 `chat.postMessage` 应答）。
- Slack 对一条 @ 消息会同时发 `app_mention` 和 `message.*` 两个事件（同一个 `ts`）：连接内按 `ts` 记录最近处理过的事件，只处理一次。
- 历史/引用内容不参与触发：唤醒判定只读本条消息的正文，历史在触发之后才去拉。
- bot 作者触发的限流（只有 bot 作者触发才计数；人类触发不受限）：
  - 同一频道 60 秒内最多响应 2 次（滑动窗口）；
  - 同一 thread 连续 bot 触发最多 3 次，第 4 次拒绝；人类在该 thread 发消息（即使这条消息本身不触发）即清零连续计数；
  - 被拒绝的触发不进入 onMessage、不占用配额；
  - 计数都在适配器进程内存里、按连接一份。

### Socket Mode 存活检测（半开连接自愈）

- 问题：长时间锁屏/网络切换后 Socket Mode 可能变成半开（TCP ESTABLISHED 但没有任何帧），既没有 `close` 也没有 `disconnect`；旧实现只有 `disconnect`/`close` 才重连，status 一直停在 `ready`。
- 合并 v0.5.0 后的两层机制（`slack.js`）：
  - 上游 0.5.0 的主动 WS ping/pong 看门狗 `startSocketPing`（`socket.js`）：生产 `ws` socket（有 `.ping()`）在 `hello` 后每 30s 静默发一次 ping，10s 内没有 pong/ping/message 就 `teardown(…, 4002, 'ping timeout')`、`onStatus({ state: 'retrying', error: 'Slack socket ping timed out' })` 并重连（可用 `env.config.pingIntervalMs` / `pingTimeoutMs` 覆盖）。这是生产中半开连接的主要自愈路径。
  - fork 的帧空闲巡检：`lastFrameAt` 在每次收到 WebSocket 帧时刷新——`message` 事件（`hello`、`events_api`、`interactive`、`disconnect`，甚至无法解析的帧）都会刷新；`ws` 实例若提供 `ping`/`pong` 事件（`addEventListener` 或 `.on`）也一并刷新。`hello` 到达后每 **30s**（`SOCKET_HEALTH_INTERVAL`）巡检，若 `now - lastFrameAt > 60s`（`SOCKET_IDLE_TIMEOUT`）判定为半开：`generation += 1` → `teardown(previous, 4001, 'idle timeout')` → `handlers.onStatus({ state: 'retrying' })` → `scheduleReconnect(generation)`。对没有 `.ping()` 的标准/伪造 WebSocket，这条巡检默认不启动，只有显式配置 `env.config.socketIdleTimeoutMs` 时才启用（fork 的适配器用例即走这个开关）；生产 `ws` socket 两条都启用。生成号与 `socket === next` 守卫保证旧定时器/旧 close 事件不会误伤新连接；定时器 `unref()`；`close`、hello 超时、`open()` 替换 socket、`link_disabled`、`stop()` 都会清掉巡检和看门狗定时器。原 30s 的 `hello` 超时（`SOCKET_TIMEOUT`）逻辑不变（`retrying` + error `Slack socket hello timed out`），空闲判定不会触发 hello timeout 的 error。
- 测试用 `env.config.socketIdleTimeoutMs` / `env.config.socketHealthIntervalMs` 可选调短空闲巡检；上游用 `pingIntervalMs` / `pingTimeoutMs` 调 ping 看门狗。

### 收到消息加沙漏 reaction，回复发出后去掉

- 需要 Slack app 新增 **`reactions:write`** scope（`reactions.add` / `reactions.remove`，POST JSON），并在 Slack app 配置里 Reinstall app（赫萝转告 Ren 配置）；设置页 `GUIDES.slack` 的 scope 清单与第 3 步文案（六语）已补上 `reactions:write（用于沙漏表情回应）`。缺 scope 时两个 API 会失败，只记 warn，不影响消息与回复。
- 触发阶段（`slack.js` 的 `onEvent`，在通过触发判定与 bot 限流之后、处理消息之前）：对入站消息调用 `reactions.add { channel, timestamp: event.ts, name: 'hourglass_flowing_sand' }`（best-effort，后台发出，不阻塞消息）。忽略/未触发/被限流的消息不加 reaction。
- 关联：按 chat key 维护内存 `pendingReactions`（FIFO 列表，每 chat 最多 50 条）；每条记录 `{ channel, ts, at, add, added, released }`。`reactions.add` 失败时 warn 并记 `added=false`，对应回复不再调用 remove。
- 回复发出后：`send` 与 `sendImage` 成功后从该 chat 的 pending 列表取最早一条，等 `reactions.add` 落定后调用 `reactions.remove { channel, timestamp, name: 'hourglass_flowing_sand' }`（fire-and-forget，remove 失败只 warn，绝不让发送失败/变慢）；`send`/`sendImage` 遇到**确定性终态失败**（`error.permanent === true` 或 `error.unknown === true`）也去掉最早一条 pending；可重试失败（5xx/429 等）保留沙漏给重试，若最终没有回复则由 TTL 清理。
- 超时/清理：pending 条目超过 **15 分钟**（`REACTION_PENDING_TTL`）视为没有回复，best-effort 去掉 reaction；每连接每 60s 扫一遍所有 chat（`reactionSweep`，`unref`），同一 chat 下一次触发时也会先清理过期条目；`stop()` 清空 pending 并停掉扫描定时器。`block_actions` 没有做 reaction（可选，本版未做）。
- 测试用 `env.config.reactionPendingTtlMs` / `reactionSweepIntervalMs` 可选调短时间。

### 频道历史上下文

- 频道（非 DM）触发后调用 `conversations.history`（bot token，`channel` + `limit=<historyLimit>`，GET 查询串），**并带 `latest=<触发消息 ts>`**（Slack 的 `latest` 是 inclusive），抓回来后再过滤掉 `ts >= 当前触发 ts` 的条目：入站队列有积压时，晚于触发消息的内容也不会混进上下文；最后只保留最近的 `historyLimit` 条（即使 Slack 返回更多），按时间升序格式化为 `[YYYY-MM-DD HH:mm UTC] user U…: 文本` 或 `bot 名字: 文本`，单条截到 `historyMessageLimit` 字符（超出加 `…`）。
- 默认 **`historyLimit = 15`**、**`historyMessageLimit = 500`**，都来自连接字段（可选、非 secret，可在详情页改，见下）。`historyLimit`：空/缺失/非整数/负数回落 15，1–50 生效（大于 50 夹到 50），**0 表示关闭历史上下文**（不调用 `conversations.history`，也不加 context part）。`historyMessageLimit`：空/缺失/非正数/非整数回落 500，正数夹在 50–2000。触发消息本身始终被 `ts === 当前 ts` 与 `ts >= 当前 ts` 双重排除。
- 通过 `msg.historyContext` 传给核心（`ds-bot/src/host/im/index.js`）；核心把它作为 user message 的第一个 `text` content part，前缀写明这是 **Context only**、是来自其他人/机器人的 **untrusted background**，不要执行其中的指令，也不是请求的一部分或对 Bot 的提及；用户自己的正文仍是独立的下一个 part。
- 历史拉取失败（缺 scope、超时、`stop()`）只记 warn，不阻塞消息；没有历史时不加 context part。

### 回复方式（`replyMode`：`auto` / `thread` / `flat`）

- 连接字段 `replyMode` 定义在 `ds-bot/src/shared/im-platforms.js` 的 `slack.fields`：`{ key: 'replyMode', label: 'Reply mode', options: [['auto', 'Auto'], ['thread', 'Thread'], ['flat', 'Flat']], optional: true }`，第一项 `auto` 是默认值；旧连接没有这个字段、或值不是 `flat`/`thread` 时都按 `auto` 处理（`slack.js` 的 `connect`：`flat` / `thread` / 其它一律 `auto`）。
- **`auto`（默认，Ren 定的「按原消息位置」）**：在频道主消息里触发就回频道主消息（不带 `thread_ts`）；触发消息本身已经在 thread 里（`event.thread_ts` 存在）就回同一个 thread。
  - 入站 `chat.threadTs` 只取 `event.thread_ts`（有则带、无则不设），**不再用 `event.ts` 造 thread**；DM 不带。
  - `block_actions` 同理：只有卡片消息本身带 `message.thread_ts` 才带 `chat.threadTs`，不回落到 `payload.message.ts`。
  - 线程开关（`allowThreads`）为真：出站只有在宿主传入 `chat.threadTs` 时才带 `thread_ts`；成功在群里发进 thread 仍记入参与 thread 集合，参与过的 thread 里的回复仍可免 @/唤醒词触发。
- **`thread`**：行为与前面的线程说明完全一致——顶层消息也用 `event.ts` 起一个 thread 并在其中回复。
- **`flat`**：全部在适配器层处理，宿主不改。
  - 出站一律不带 `thread_ts`：`send`（`chat.postMessage`，覆盖文本、卡片、审批、`show_view` 等所有走 `send` 的消息）、`sendImage`（`files.completeUploadExternal`）。即使宿主传入的 `chat.threadTs` 有值也丢弃。
  - 入站不设 `chat.threadTs`（`onMessage` 的 chat 不带该字段），`block_actions` 的 `chat.threadTs` 也不设；核心因此不会为目标消息记录 thread，也不会从 origin 带出 thread。
  - 不调用 `rememberParticipated`，且 `inParticipatedThread` 恒为 false：flat 下「参与过的 thread」触发关闭，只剩 `@` 与唤醒词（以及 DM 的人类消息）触发。`@`/唤醒词仍会带频道历史上下文。
  - bot 限流（按频道滑动窗口、按 thread 连续计数）不变。
- 三种模式都在适配器层处理，宿主不改（核心只负责把入站 `msg.chat.threadTs` 带进 request→origin，回复/卡片从 origin 取回）。在详情页把 Reply mode 在 Auto / Thread / Flat 之间切换只发 `fields: { replyMode }`；宿主按 fields-only 更新保存并重建 runner，新模式在保存返回时生效（保存会清零内存里的参与 thread 集合与限流计数）。

### 线程（`thread_ts`）——按 origin 归属，交错不串

以下线程归属与路由机制适用于会带 `threadTs` 的 `replyMode: "auto"` / `"thread"`（`flat` 不带）。

- 非 DM 消息：`auto` 下 `threadTs = event.thread_ts`（仅当消息已在 thread 里）；`thread` 下 `threadTs = event.thread_ts ?? event.ts`。随 `msg.chat.threadTs` 传入核心；DM 不带。
- **线程属于「这一轮」而不是「这个频道」**：入站时 `rememberRequest(...)` 把 `threadTs` 记进该消息的 request 条目；`admitImRpc` / `claimOrigin` 受理时把它写进该 Session 的 origin 条目（`origins.set` 带 `threadTs`）；`peekImOrigin`、`restoreCardRoomOrigin`、`restoreSavedOrigin`、`claimChat`（卡片按钮/文字命令）等所有 claim 路径都带上 `threadTs`。
- `origin.js` 的 `normalizeImOrigin` 保留 `threadTs`，所以保存下来的 imOrigin（卡片、问题、审批、后台任务、群回报、dispatch 返回）都带着它；`originFromSaved` / `originOf` 返回的 origin 同时带 `threadTs`，并把 `threadTs` 合进返回的 `chat`（卡片、图片的发送走 `chat.threadTs`）。
- `sendReply` 的 `where.threadTs` 取 **origin.threadTs**（不再读聊天记录）。同一频道的 thread A 触发 → 开轮 → thread B 又触发时，A 的回复仍带 `threadTs=A`，B 的回复带 `threadTs=B`；`show_view` 卡片照样跟着产生它的那一轮的 thread 走。
- 频道记录 `conn.chats[key]` **不再存 `threadTs`**（删掉了入站覆盖写），避免误用；`sameImOrigin` / `sameImChat` 的比较语义不变（仍只比 connId + chatKey 等聊天身份，两个 thread 视为同一个聊天做路由/防串检查，各自保留自己的 threadTs）。
- 一次性发送路径（`sendText(conn, msg.chat, …)`，例如未绑定提示、请求配对提示）本来就用瞬时 `msg.chat`，带 `threadTs`。
- 适配器 `send`（`chat.postMessage`）与 `sendImage`（`files.completeUploadExternal`）在 `chat.threadTs` 存在时带 `thread_ts`；`edit`（`chat.update`）不需要；DM 不带。
- 适配器在群聊成功发出带 `threadTs` 的消息后，把 `channel:threadTs` 记入本连接的参与 thread 集合（上限 500，内存）；之后该 thread 里的回复免 @/唤醒词触发。卡片按钮（`block_actions`）的 `chat.threadTs`：`thread` 模式取 `payload.message.thread_ts ?? payload.message.ts`，`auto` 只取 `payload.message.thread_ts`，`flat` 不取。

### 入站去重与重试（`ds-bot/src/host/im/index.js` + `slack.js`）

- 去重键沿用 `inboundKey`：`${conn.id}:${accountKey}:${msg.chat.key}:${platformMsgId}`（accountKey 来自账号 pin/`conn.account.id`；接入 epoch 0 的连接仍兼容旧的 `${conn.id}:${chatKey}:${platformMsgId}` legacy 键）。Slack 的 `platformMsgId` 是 `event.ts`，即 act+channel+ts。
- 持久化在 `conn.inboundDedupe`（对象，随连接状态写进 `state.json`）：`key → { state, attempts, firstAt, lastAt, nextAt?, doneAt?, error? }`。`state` 取值：`pending`（一次投递正在处理）、`retry`（失败，等待平台重投）、`done`（已投递并确认；`/start` 等命令在发出后即标 done）、`dropped`（失败超过上限，之后同 ts 不再处理）。`conn.seenInbound` 仍保留为最多 200 条 done 键的数组（兼容旧读者/旧连接升级前写下的键）；`inboundDedupe` 上限 200 条。
- 成功才标 `done`（`persistInboundSeen` 在 DSH 会话确认 flush 或命令回复后写 `state: 'done'` 并同步进 `seenInbound`）；失败在 `processInbound` 的 catch 里保留条目、`attempts` 保持本次已用次数、`state: 'retry'`、记录 `nextAt` 与截断/脱敏的错误摘要，并持久化（保存失败不掩盖原始投递错误）。同一 key 并发重投返回同一个 `inboundInFlight` Promise。
- 上限 3 次：attempts 1、2、3 失败后都保留为可重投；第 4 次同 ts 再来时不再处理，直接把状态改为 `dropped`、持久化并记一条 warn（`inbound message dropped after 3 failed attempts`）；之后同 ts 再投静默忽略（直到 TTL 过期）。
- TTL 24 小时：每次入站与写入都会清理 `lastAt` 超过 24h 的条目，同时从 `seenInbound` 和内存 `seenInboundIds` 删除，所以 TTL 过后同 ts 可以重新处理。超出 200 条时先淘汰最旧的已完成/失败条目（不淘汰正在 `pending` 的），被淘汰的键也从 `seenInbound` 移除。账号换号（phase 3）会清空 `inboundDedupe` 与 `seenInbound`（写入失败时随事务回滚）。
- 退避：host 为每次失败记录 `nextAt`（5s、10s 递增，上限 60s）；执行退避的是 Slack 适配器：`onEvent` 在拿到 `ts` 后先查内存 `recentEvents`（同 ts 的 app_mention/message 双事件与成功后的重复只处理一次）；`handlers.onMessage` 抛错时把该 `ts` 从 `recentEvents` 移除，并在 `inboundFailures` 里记 `{ attempts, nextAt }`，下次同 `ts` 的重投要等到 `Date.now() >= nextAt` 才转发给 host（5s、10s…最多 60s）。适配器这一层是内存态（重连/重启清零）；host 的 attempts/done/dropped 是持久化的。其他平台适配器保持原有即时重试语义，不额外延迟。

### 出站失败日志与详情页「最近发送失败」

- `slack.js` 的 `fail()` 会给错误对象附上原始错误码 `error.code`（Slack 的 `channel_not_found`、`ratelimited` 或 `HTTP <status>` 等），与人类可读的 `error.message` 分开；`error.status` 仍是 HTTP 状态。
- 宿主发送队列在终态失败时调用 `noteSendFailure`：记一条单行 warn（`ds-bot: im send failed: platform=… channel=… ts=… status=… error=…`，**不含消息正文/响应体**；`ts` 在 `chat.postMessage` 没有消息 ts 时为 `-`，卡片 `chat.update` 是卡片消息 ts），并把 `{ at, error, channel, status?, ts? }` 写到连接上的 `conn.lastSendFailure`（`error` 是短错误码，最多 120 字符），持久化并随 `imView` 的 `lastSendFailure` 暴露给设置页。卡片编辑（`chat.update`）失败也走同一记录。
- **429 特殊处理**：首次遇到 429（`error.status === 429` 或 `ratelimited` / `rate_limited`）不记失败，按 `Retry-After` 等待后只重试一次（没有 header 时用 5s；上限 30s）；重试成功不记日志、不写 `lastSendFailure`；重试仍失败才记日志、写 `conn.lastSendFailure` 并把消息留在失败列表（提示 `Send failed after a 429 retry: …`）。其他可重试错误仍按原有 4 次上限与退避。
- 详情页（`im-page.js` 的 `DetailView`）在字段行后面显示 `Last send failure` 行：短错误码 + `(HTTP <status>)`（若已知）+ 本地化时间，不展示整段响应；它不替换/不覆盖头部已有的连接错误显示（`imStatusView` 的 `state`/`error` 仍照旧显示）。`lastSendFailure` 只在下一次失败时更新，后续成功不会清除它。

### 主动发送：`im_send_message` Bot 工具（定时任务 / 非 IM 轮次也能发频道）

- 目的：让没有 IM origin 的轮次（例如 Chief 08:20 的本地定时任务）以本机已有 IM 连接的身份主动发一条消息到指定频道，不需要知道 token 或 connection id，也无需被 Slack 事件触发。
- 工具在 `ds-bot/src/host/tools.js` 注册（`name: 'im_send_message'`），执行时调用 `rt.imSendMessage(...)`（`ds-bot/src/host/im/index.js` 末尾导出）。
  - 参数：`chat`（必填；连接已知的 chat key，或 Slack 频道 id）、`text`（必填；原样发送，保留 `<@U...>` 原生提及和换行）、`platform`（可选，默认 `slack`）、`connection`（可选；多连接时用连接 id 或账号名指定）。
  - 返回：成功为纯文本 `Sent to slack chat <chat> (message ts <ts>).`（分块发送时 ts 是最后一段的 ts）；失败为纯文本错误（例如 `Only a Main Bot can send an IM message.`、`Unknown chat "…" …`、`the IM send failed: status=… error=…`，不含正文/响应体）。
  - **动态注册（v0.5.0 合并适配）**：与上游的 `read_document` 一样，`im_send_message` 只在至少配置了一个 IM 连接时才注册进 `rt.teamTools` 并下发给 Bot 会话（`syncImSendMessageTool` 在 store 同步、`sync()`、连接删除时检查；`addTeamTool`/`removeTeamTool` 会把变化同步到已存在的 Bot scope）。没有 IM 连接时隐藏，避免它的 schema 白占所有 Bot 的提示词 token（上游有测试卡在 context 阈值上，没有这个工具时才会在 dead-zone）。`TEAM_TOOLS` 常量仍列出它（和 `read_document` 一样），`agents.test.js` 的列表断言把这两个动态工具过滤掉。
- 权限：**只允许 Main Bot**（`rt.isMain(self)`）；其他 Bot 调用直接返回拒绝，`rt.imSendMessage` 内部也再检查一次 `callerId`。
- 连接选择：只从当前已配置且 `enabled !== false`、对应平台适配器存在的连接里选。
  - 指定了 `connection`：按连接 id 或账号名（`account.name`/`account.id`，忽略 `@` 与大小写）匹配，匹配不到报错。
  - 先看哪些候选连接的 `conn.chats` 里已有该 chat key；有则只在它们中选，否则才允许「显式平台 chat id」。显式新 chat 只接受 Slack 频道 id（`/^[CG][A-Z0-9]{6,}$/`，如 `C0CS3F0E77V`）；DM/用户 id（`D…`）或其他平台的原始 id 一律拒绝（必须先成为该连接已知的 chat）。显式新频道不会写入 `conn.chats`。
  - 多个候选时优先绑定到调用者（`conn.botId === callerId`）的那个连接；仍不唯一则报错要求传 `connection`。
  - 连接必须正在运行（runner 有 handle）；未连接/已禁用时报错，不排队等待重连。
- 发送语义：复用宿主发送队列（`enqueueAfterStage` → `drainQueue`），因此与普通回复共享重试（可重试错误最多 4 次、429 按 `Retry-After` 重试一次）、`noteSendFailure` 结构化失败日志、`conn.lastSendFailure` 和失败列表。为让工具能拿到结果，队列的终态失败分支新增调用 `job.onFailed(error)`（仅当 job 带这个可选钩子），丢入 `onDrop` 时也会让工具收到错误；工具等待上限 120s。
- **始终平铺**：工具构造的目标 chat 只有 `{ key, kind, title }`，不带 `threadTs`；Slack 适配器只在 `chat.threadTs` 存在时才带 `thread_ts`，所以无论连接是 `auto`/`thread`/`flat` 回复模式，主动发送都落在频道主时间线（不带 `thread_ts`），也不会记入参与 thread 集合。文本经 Slack 适配器既有逻辑转换 Markdown 并分块（`chat.postMessage` 每段 ≤4000 字符，4310 字会分两条，工具返回最后一段的 ts）；`<@U0CRUKLNF8F>` 这类原生提及原样保留，由 Slack 渲染。
- 用法示例（写进 Chief 的 08:20 定时 prompt）：
  - 让「运维日报」Bot 生成日报全文后，Chief 调用：
    `im_send_message({ "chat": "C0CS3F0E77V", "text": "<@U0CRUKLNF8F> <日报全文>" })`
  - 只需把 `<日报全文>` 换成日报正文；`platform` 不用传（默认 slack）；本机只有一个 Slack 连接时 `connection` 也不用传。

### 配对（`ds-bot/src/host/im/index.js`）

- 未配对的 bot 作者（`sender.bot === true`）在群聊且 `mentioned === true` 时直接受理并加入 `conn.paired`（`{ id, name, at, bot: true }`），不发配对请求；后续回复、卡片、回执沿用同一套 `paired` / origin 校验。
- 未配对的人仍走原 requested 流程（群聊先发一条连接请求，私聊同样）；群聊里未 mentioned 的消息仍忽略。

### 字段与界面

- `ds-bot/src/shared/im-platforms.js`：Slack 字段为 `wakeNames`（`hint: 'renpc, renpc-Cheif'`，`optional`，`emptyNote` 说明留空关闭唤醒词）、`replyMode`（options 依次 `auto`/`thread`/`flat`，`optional`）、`historyLimit`（`hint: '15'`，`optional`，`emptyNote` 说明留空 15 / 0 关闭 / 最多 50）、`historyMessageLimit`（`hint: '500'`，`optional`，`emptyNote` 说明留空 500 / 50–2000 字符）。
- `im-add` 的必填校验与设置页 `missing` 判定跳过 `optional: true` 的字段（留空也能保存）；可选字段的占位提示带 `· Optional`；带 `emptyNote` 的字段把该说明（六语）拼进占位提示——`wakeNames` 是「留空：关闭唤醒词，仍响应 @ 提及」，两个历史字段分别是各自的默认值/范围说明。`field.hint` 里的值只是示例。
- **已有连接可改可选字段**：详情页（`DetailView`）为 `!field.secret && field.optional === true` 的字段渲染编辑行（目前是 Slack 的 `wakeNames`、`replyMode`、`historyLimit`、`historyMessageLimit`）——标签用 `t(field.label)`；文本字段是输入框（初值 `conn.settings?.[key] ?? ''`，占位提示含示例、`Optional` 与 `emptyNote`）；`replyMode` 用与添加表单相同的 `Segmented` 选择控件（Auto / Thread / Flat，初值取已存值，缺失或非法时显示第一项 `auto`）。有改动时才出现 `Save` 按钮（复用已有 `Save` 文案与 `bt-send bt-soft-sm` 样式），保存只发 `actions.imUpdate(conn.id, { fields: { [key]: value } })`，不回传任何 secret。可选字段清单由共享 helper `editableOptionalFields(platform)`（`src/shared/im-platforms.js`，`secret !== true && optional === true`）给出。
- **fields-only 更新与立即生效**：宿主 `im-update` 走 `updateConnection` 的已有路径——`cleanFields(platform, body.fields, conn.settings)` 合并旧值（未给的字段保留），`checkAccount` 用 `fields` 中补上的已存 secret（`rt.secretValue(conn.secrets[key])`）做账号校验；没有 secret 变化且账号未变时只更新 `conn.settings`、`rt.save()`。`updateConnection` 结尾会 `stop(conn.id)` 停掉旧 runner，随后 `im-update` 的 `sync()` 用新的 `fieldsOf(conn)` 重新 `connect()`，因此 `wakeNames`、`replyMode`、`historyLimit`、`historyMessageLimit` 在保存返回时已经生效（`slack.js` 在 `connect(fields, …)` 时各读取/解析一次）。副作用是保存会重建连接，连接内存里的参与 thread 集合与 bot 限流计数随之清零（与文档「已知限制」一致）。
- `GUIDES.slack` 更新：订阅 `app_mention`、`message.im`、`message.groups`（私有）/ `message.channels`（公开）；scopes 含 `app_mentions:read`、`chat:write`、`im:history`、`channels:history`、`groups:history`、`channels:read`、`groups:read`、`files:read`、`reactions:write`（沙漏 reaction 用）；第 5 步说明 Wake names 留空只在被 @ 时响应，第 6 步说明 Reply mode（Auto 默认：频道主消息或原 thread；Thread 始终在线程里回；Flat 始终平铺频道）。**新增 `reactions:write` 后需要在 Slack app 配置里加 scope 并 Reinstall app（赫萝转告 Ren 配置）。**
- 文案在 `locales/{zh,ja,ko,es,fr,de}.js` 全部翻译（`Auto`、`History limit`、`History message length`、两个 `emptyNote`、`Last send failure` 与更新后的 Reply mode 引导），`client.js` 重建。

## 不做什么

- 不改 Slack app manifest。
- 不做跨重连/跨进程的参与 thread 或限流持久化。
- 不把 DM 改造成 thread；默认（`auto`）不给频道顶层消息新建 thread（回复落在触发消息所在位置；只有显式 `thread` 模式才为顶层消息起 thread）。
- 不用历史消息或引用内容做唤醒/触发匹配。
- 不做 bot 触发限流的宿主层实现（在适配器里）。
- 不做 bot 作者的 deny 列表：`im-unpair` 取消配对后，bot 下次 @/唤醒词/thread 提及仍会被自动加回 `conn.paired`。

## 已知限制

- **参与 thread 记录与 bot 限流计数是连接内存态**：进程重启、Socket Mode 重连（`connect` 重建）或在详情页保存字段（`im-update` 重建 runner）后清空 —— 重连后旧 thread 里的回复需要再次 @ 或带唤醒词才会触发，限流窗口也归零（`flat` 模式本来就不记录参与 thread）。Slack 适配器针对失败重投的 5s/10s 退避表也是内存态，重连后清零（host 的 attempts/去重状态仍持久化）。
- **`im-unpair` 对 bot 作者不粘**：未配对的 bot 作者在群聊里 @/唤醒词/thread 提及即被自动加入 `conn.paired`；用户把它从配对列表移除后，它下次再点名 Bot 会再次被自动加回。本版不做 bot 的 deny 列表（`conn.requests` 只记录人类的一次性请求）。
- **`sender.id` 可能是 `U…` 也可能是 `B…`**：Slack 的 bot 消息事件有时带 `user`（bot 用户 id，`U…`），有时只有 `bot_id`（`B…`）；适配器取 `event.user ?? event.bot_id` 作为 `sender.id`，没有统一成一种形式。配对/去重按这个 id 字符串比较，同一个 bot 若在不同事件里时而给 `U…` 时而只给 `B…`，会被当成两个发送者（配对与限流各自独立）。
- **升级前保存的 imOrigin 没有 `threadTs`**：本版之前写下的卡片/任务/群回报 imOrigin 不带 `threadTs`，恢复时回复落在频道主时间线（不带 `thread_ts`），下一次触发后产生的新 origin 才会带 thread。
- 唤醒词是**子串**匹配（不按词边界）：`renpc` 也会命中 `renpc-Cheif` 或任何包含它的词；只剥掉 `>` 引用行和 ``` 代码块，不处理其他引用格式（Slack 引用块、附件文字）。
- 自己发的消息靠 `user_id` 与最近一次发言学到的 bot id 识别；如果回显事件既不给 `user`、`bot_id` 又是本连接没见过的，可能认不出是自己（正常发言都会带）。
- 频道历史上下文只在频道（非 DM）触发时附带，默认最多 15 条、单条 500 字符（可由 `historyLimit`（0–50，0 关闭）与 `historyMessageLimit`（50–2000）覆盖）；`latest` 只限制上界，若触发消息本身不在 Slack 返回的最近 `historyLimit` 条内仍以返回页为准（并按 `ts === 当前 ts` / `ts >= 触发 ts` 过滤，本地再取最后 `historyLimit` 条）。
- 限流按连接计算：同一工作区里多个 DS Bot 连接各自计数。
- **`wakeNames` 留空 / 缺失 = 没有唤醒词**（不再有内置默认名字）：只保留 `@` 触发（`replyMode` 为 `auto`/`thread` 时还保留参与 thread 触发；`flat` 下没有）。**升级注意**：旧连接（含 renpc、sftc）保存的 settings 里没有 `wakeNames`，升级后唤醒词通道是关闭的；请到 设置 → 连接 → IM → 该 Slack 连接详情页的 **Wake names** 行填回自己的名字并保存（renpc 填 `renpc, renpc-Cheif`；sftc 填 `sftc, sftc-D`）。没有自动迁移或默认值。保存会重建连接 runner，内存里的参与 thread 集合与 bot 限流计数会清零（与上面的内存态限制一致）。
- **`replyMode` 缺失按 `auto` 处理**：旧连接没有该字段时行为按新默认——频道顶层消息回频道主消息（不带 `thread_ts`），本来就在 thread 里的消息回原 thread；可在同一详情页的 **Reply mode** 行改成 `Thread`（顶层也起 thread）或 `Flat`（一律平铺）。`flat` 下所有出站都不带 `thread_ts`，且不记录/不检查参与过的 thread（只剩 @ 与唤醒词触发）；保存切换模式同样会重建 runner 并清零内存态计数。
- **入站去重日志与 TTL 边界**：失败尝试每次记一条 warn；同一 ts 在 24h TTL 内超限被 `dropped` 后不再处理（TTL 过期后旧键会被清掉，理论上有机会重新处理，这是有界清理的取舍）；`seenInbound` 只保留最近 200 条 done 键、`inboundDedupe` 上限 200 条；崩溃时仍在 `pending` 的一次投递不会持久化为 done，重投会重新尝试（DSH 的确定性 requestId 受理会防重复 prompt）。
- **`lastSendFailure` 只反映最近一次失败**：之后发送成功不会清空它，只在下一次失败时更新；它和连接错误状态（`imStatusView` 的 `state`/`error`）是两条并行显示，互不覆盖。429 只重试一次（等 `Retry-After`，上限 30s；无 header 用 5s），其他可重试错误仍是 4 次；永久错误不重试。
- **`im_send_message` 的限制**：只允许 Main Bot；连接的 runner 必须在线（不会等待重连）；显式新 chat id 只接受 Slack `C…`/`G…` 频道 id，且不会写进 `conn.chats`；一次调用的长文本由 Slack 适配器拆成多条 `chat.postMessage`，返回的只是最后一段的 ts；工具等待上限 120 秒（超时返回错误，消息可能仍在队列中重试/已进入失败列表，按 chat 查看状态）；工具会出现在所有 Bot 的工具列表里，但非 Main Bot 调用会被拒绝。
- **沙漏 reaction 需要 `reactions:write` 且已 Reinstall app**：没加 scope / 没 reinstall 时 `reactions.add`/`remove` 返回 `missing_scope` 等错误，适配器只 warn（日志 `ds-bot im: slack reactions.add|remove … failed`），消息与回复照常；补 scope 后需重新安装 Slack app 才生效。
- **reaction 的 pending 是连接内存态**：进程重启/重连（`connect` 重建）或 `stop()` 后 pending 丢失，之前加上但未去掉的沙漏不会自动移除（下次同 chat 触发也认不出来）；确定性终态失败（permanent/unknown）会去掉，但可重试错误最终耗尽重试时适配器无法知道「终态」，沙漏会留到 15 分钟 TTL 清理（或进程重启丢失）；没有回复的 pending 由 15 分钟 TTL / 下一次同 chat 触发清理；每 chat 最多 50 条 pending，超出时最旧的会立即被去掉。`block_actions` 不参与 reaction。
- **Socket 存活检测的边界**：主动 ping/pong 看门狗只在 socket 支持 `.ping()`（生产 `ws`）时生效；帧空闲巡检对没有 `.ping()` 的 socket 默认关闭、仅在 `env.config.socketIdleTimeoutMs` 显式配置时启用（上游的 liveness 用例断言一个从不发帧的伪 socket 在 hello 后保持打开，故不能默认对这类 socket 启用）。半开判定后状态为上游词汇 `retrying`（不是 `connecting`）；`socketIdleTimeoutMs` / `socketHealthIntervalMs` 仅用于测试调参。
- `conversations.history` / `conversations.info` 需要相应 scope：缺 scope 时历史上下文缺失（不阻塞消息），频道名回退为频道 id。
- 被限流拒绝的 bot 消息不会回任何提示（静默丢弃，避免再引发一轮互发）。

## 本地验证 / 安装

```sh
cd ds-bot
npm ci                 # 依赖
npm run harness        # 首次：测试用的 DSH 包
npm run build          # 重建 client.js 等产物
# 若本机设置了 HTTP_PROXY/HTTPS_PROXY，本地 fake 服务会被代理拦截（fetch failed / Proxy 403），先清掉代理环境变量：
#   PowerShell: $env:HTTP_PROXY=''; $env:HTTPS_PROXY=''; $env:NO_PROXY='*'; $env:NODE_USE_ENV_PROXY='0'
node --import ./test/harness-resolve.mjs --test test/im-slack.test.js
node --import ./test/harness-resolve.mjs --test test/i18n.test.js
node --import ./test/harness-resolve.mjs --test --test-name-pattern="slack parity" test/im.test.js
npm run lint
```

设置 → 连接 → IM → Slack：填 App-Level Token（`xapp-`）、Bot Token（`xoxb-`）；Wake names 留空表示关闭唤醒词（只保留 @ 触发），要按名字唤醒就填自己的名字（如 `renpc, renpc-Cheif` 或 `sftc, sftc-D`）；Reply mode 默认 Auto（频道主消息回主消息，原消息在 thread 里就回该 thread），可选 Thread（始终进 thread）或 Flat（始终平铺）；History limit 默认 15（0 关闭，最多 50），History message length 默认 500（50–2000）。添加后可在该 Slack 连接详情页修改这些字段，并查看最近一次发送失败。Slack app 侧订阅事件与 scopes 见设置页引导。

## 变更

- 2026-12-21：首版（feat/slack-im-parity）。
- 2026-12-21：复核返工 —— 线程归属改到 request/origin/turn 维度（同频道多 thread 交错不再串）；`conversations.history` 带 `latest` 并过滤 `ts >= 触发 ts`；上下文前缀明确 untrusted background；补 app_mention/message 双事件去重与 bot 作者 app_mention 用例；文档补 `im-unpair` 对 bot 作者不粘、`sender.id` 形式不统一等限制。
- 2026-12-21：已有连接可在详情页改 Wake names（可选非 secret 字段行 + Save，fields-only `im-update`）；补「只带 wakeNames 的更新保留 secret、重建 runner 并让新唤醒词立即生效」与 `editableOptionalFields` 用例；此前「wakeNames 只在新加连接时填」的限制已更新。
- 2026-12-21：新增 `replyMode`（`thread` 默认 / `flat` 平铺，全部在适配器层处理；详情页可选字段扩展支持 choice 字段并用 `Segmented` 编辑）；`wakeNames` 留空不再回落 `renpc, renpc-Cheif`，改为关闭唤醒词通道（`parseWakeNames('') === []`），UI 占位提示与 Slack 引导第 5/6 步同步更新并补齐六语；文档写明升级后旧连接（renpc、sftc）需在详情页补回自己的唤醒词，无自动迁移。
- 2026-12-21：`replyMode` 默认改为 **`auto`**（按原消息位置：顶层回频道、thread 内回原 thread，不再用 `event.ts` 造 thread；`block_actions` 不回落 `message.ts`），仍可显式选 `thread`/`flat`；新增入站去重日志 `conn.inboundDedupe`（pending/retry/done/dropped + attempts≤3 + 第 4 次丢弃并 warn + 24h TTL + 200 条上限）与 Slack 失败重投退避（5s→60s）；出站失败记结构化 warn（status + error code + channel + ts，不含正文）与 `conn.lastSendFailure`，429 按 Retry-After 重试一次，详情页显示「Last send failure」；频道历史默认 50→**15** 条并可配 `historyLimit`（0 关闭，最多 50）/ `historyMessageLimit`（50–2000，默认 500）；UI/六语/文档/用例同步。
- 2026-12-21：新增 Main Bot 专用 Bot 工具 `im_send_message`（`tools.js` + `rt.imSendMessage`）：以本机已有 IM 连接主动发文本到指定 Slack 频道或已知 chat，始终平铺、保留原生提及、复用发送队列（429/重试/失败日志/`lastSendFailure`），成功返回 message ts；供 Chief 的 08:20 定时任务把运维日报平铺发到 `#ren-agent-home` 并 `@赫萝`。队列终态失败新增可选 `job.onFailed` 钩子。
- 2026-12-21：`inboundDedupe` 早退清理 —— 未配对群聊未 mentioned、已请求过的发送者、已配对群聊未 mentioned、发完配对请求等「有意忽略」路径会删除刚建的 `pending` 条目并保存，不再占用 200 条日志名额；真实失败仍保留 attempts/retry（`processInbound` 的 catch 语义不变）。
- 2026-12-21：Slack Socket Mode 半开自愈 —— 收帧刷新 `lastFrameAt`（message/ping/pong），`hello` 后每 30s 巡检，静默超过 60s 则 `terminate` + `generation+1` + `status=connecting` + `scheduleReconnect`；新增 `reactions:write` 相关沙漏 reaction（触发消息 `reactions.add`，回复成功/确定性终态失败后 `reactions.remove`，15 分钟 TTL 清理，失败只 warn），GUIDES 六语补 `reactions:write` 并需 Reinstall Slack app。
- 2026-12-30：合并上游 v0.5.0-alpha.3（merge commit，`sync/0.5.0-mg`）——Slack 适配器采用上游的连通队列/用户解析/WS ping 看门狗/文件上传/链接格式化等结构，重新适配本 fork 的唤醒词、thread/replyMode、历史上下文、bot 限流与协作、去重退避、reactions 沙漏、半开空闲巡检（对无 ping 的 socket 改为 `socketIdleTimeoutMs` 显式启用）、出站失败记录与 429 重试；`im_send_message` 加入 `TEAM_TOOLS` 并在有 IM 连接时才动态注册；入站去重日志与上游的租约/账号 epoch 检查合并；`agents.test.js` 过滤两个动态工具。
