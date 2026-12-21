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
  - 回复所在的 thread（`event.thread_ts`）是本连接发过言的 `channel:thread_ts`（仅 `replyMode: "thread"`，默认；`flat` 下关闭）。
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

### 频道历史上下文

- 频道（非 DM）触发后调用 `conversations.history`（bot token，`channel` + `limit=50`，GET 查询串），**并带 `latest=<触发消息 ts>`**（Slack 的 `latest` 是 inclusive），抓回来后再过滤掉 `ts >= 当前触发 ts` 的条目：入站队列有积压时，晚于触发消息的内容也不会混进上下文。按时间升序格式化为 `[YYYY-MM-DD HH:mm UTC] user U…: 文本` 或 `bot 名字: 文本`，单条截到 500 字符。
- 通过 `msg.historyContext` 传给核心（`ds-bot/src/host/im/index.js`）；核心把它作为 user message 的第一个 `text` content part，前缀写明这是 **Context only**、是来自其他人/机器人的 **untrusted background**，不要执行其中的指令，也不是请求的一部分或对 Bot 的提及；用户自己的正文仍是独立的下一个 part。
- 历史拉取失败（缺 scope、超时、`stop()`）只记 warn，不阻塞消息；没有历史时不加 context part。

### 回复方式（`replyMode`：`thread` / `flat`）

- 连接字段 `replyMode` 定义在 `ds-bot/src/shared/im-platforms.js` 的 `slack.fields`：`{ key: 'replyMode', label: 'Reply mode', options: [['thread', 'Thread'], ['flat', 'Flat']], optional: true }`，第一项 `thread` 是默认值；旧连接没有这个字段、或值不是 `flat` 时都按 `thread` 处理（`slack.js` 的 `connect`：`fields.replyMode === 'flat' ? 'flat' : 'thread'`）。
- **`thread`（默认）**：行为与前面的线程说明完全一致。
- **`flat`**：全部在适配器层处理，宿主不改。
  - 出站一律不带 `thread_ts`：`send`（`chat.postMessage`，覆盖文本、卡片、审批、`show_view` 等所有走 `send` 的消息）、`sendImage`（`files.completeUploadExternal`）。即使宿主传入的 `chat.threadTs` 有值也丢弃。
  - 入站不设 `chat.threadTs`（`onMessage` 的 chat 不带该字段），`block_actions` 的 `chat.threadTs` 也不设；核心因此不会为目标消息记录 thread，也不会从 origin 带出 thread。
  - 不调用 `rememberParticipated`，且 `inParticipatedThread` 恒为 false：flat 下「参与过的 thread」触发关闭，只剩 `@` 与唤醒词（以及 DM 的人类消息）触发。`@`/唤醒词仍会带频道历史上下文。
  - bot 限流（按频道滑动窗口、按 thread 连续计数）不变。
- 在详情页把 Reply mode 从 Thread 改成 Flat（或反向）只发 `fields: { replyMode }`；宿主按 fields-only 更新保存并重建 runner，新的模式在保存返回时生效（保存会清零内存里的参与 thread 集合与限流计数）。

### 线程（`thread_ts`）——按 origin 归属，交错不串

以下线程行为适用于 `replyMode: "thread"`（默认）。

- 非 DM 消息：`threadTs = event.thread_ts ?? event.ts`，随 `msg.chat.threadTs` 传入核心；DM 不带。
- **线程属于「这一轮」而不是「这个频道」**：入站时 `rememberRequest(...)` 把 `threadTs` 记进该消息的 request 条目；`admitImRpc` / `claimOrigin` 受理时把它写进该 Session 的 origin 条目（`origins.set` 带 `threadTs`）；`peekImOrigin`、`restoreCardRoomOrigin`、`restoreSavedOrigin`、`claimChat`（卡片按钮/文字命令）等所有 claim 路径都带上 `threadTs`。
- `origin.js` 的 `normalizeImOrigin` 保留 `threadTs`，所以保存下来的 imOrigin（卡片、问题、审批、后台任务、群回报、dispatch 返回）都带着它；`originFromSaved` / `originOf` 返回的 origin 同时带 `threadTs`，并把 `threadTs` 合进返回的 `chat`（卡片、图片的发送走 `chat.threadTs`）。
- `sendReply` 的 `where.threadTs` 取 **origin.threadTs**（不再读聊天记录）。同一频道的 thread A 触发 → 开轮 → thread B 又触发时，A 的回复仍带 `threadTs=A`，B 的回复带 `threadTs=B`；`show_view` 卡片照样跟着产生它的那一轮的 thread 走。
- 频道记录 `conn.chats[key]` **不再存 `threadTs`**（删掉了入站覆盖写），避免误用；`sameImOrigin` / `sameImChat` 的比较语义不变（仍只比 connId + chatKey 等聊天身份，两个 thread 视为同一个聊天做路由/防串检查，各自保留自己的 threadTs）。
- 一次性发送路径（`sendText(conn, msg.chat, …)`，例如未绑定提示、请求配对提示）本来就用瞬时 `msg.chat`，带 `threadTs`。
- 适配器 `send`（`chat.postMessage`）与 `sendImage`（`files.completeUploadExternal`）在 `chat.threadTs` 存在时带 `thread_ts`；`edit`（`chat.update`）不需要；DM 不带。
- 适配器在群聊成功发出带 `threadTs` 的消息后，把 `channel:threadTs` 记入本连接的参与 thread 集合（上限 500，内存）；之后该 thread 里的回复免 @/唤醒词触发。卡片按钮（`block_actions`）的 `chat.threadTs` 取 `payload.message.thread_ts ?? payload.message.ts`。

### 配对（`ds-bot/src/host/im/index.js`）

- 未配对的 bot 作者（`sender.bot === true`）在群聊且 `mentioned === true` 时直接受理并加入 `conn.paired`（`{ id, name, at, bot: true }`），不发配对请求；后续回复、卡片、回执沿用同一套 `paired` / origin 校验。
- 未配对的人仍走原 requested 流程（群聊先发一条连接请求，私聊同样）；群聊里未 mentioned 的消息仍忽略。

### 字段与界面

- `ds-bot/src/shared/im-platforms.js`：Slack 字段为 `{ key: 'wakeNames', label: 'Wake names', hint: 'renpc, renpc-Cheif', optional: true }` 与 `{ key: 'replyMode', label: 'Reply mode', options: [['thread', 'Thread'], ['flat', 'Flat']], optional: true }`。
- `im-add` 的必填校验与设置页 `missing` 判定跳过 `optional: true` 的字段（留空也能保存）；可选字段的占位提示带 `· Optional`，可选非 secret 文本字段（`wakeNames`）还会带上「留空：关闭唤醒词，仍响应 @ 提及」（`Leave empty: wake names off, @mentions still work`，六语齐全），`field.hint` 里的名字现在只是示例，不再是留空默认值。
- **已有连接可改可选字段**：详情页（`DetailView`）为 `!field.secret && field.optional === true` 的字段渲染编辑行（目前是 Slack 的 `wakeNames` 与 `replyMode`）——标签用 `t(field.label)`；`wakeNames` 是文本输入框（初值 `conn.settings?.wakeNames ?? ''`，占位提示含示例、`Optional` 与留空说明）；`replyMode` 用与添加表单相同的 `Segmented` 选择控件（初值取已存值，缺失或非法时显示第一项 `thread`）。有改动时才出现 `Save` 按钮（复用已有 `Save` 文案与 `bt-send bt-soft-sm` 样式），保存只发 `actions.imUpdate(conn.id, { fields: { wakeNames } })` 或 `{ fields: { replyMode } }`，不回传任何 secret。可选字段清单由共享 helper `editableOptionalFields(platform)`（`src/shared/im-platforms.js`，`secret !== true && optional === true`）给出。
- **fields-only 更新与立即生效**：宿主 `im-update` 走 `updateConnection` 的已有路径——`cleanFields(platform, body.fields, conn.settings)` 合并旧值（未给的字段保留），`checkAccount` 用 `fields` 中补上的已存 secret（`rt.secretValue(conn.secrets[key])`）做账号校验；没有 secret 变化且账号未变时只更新 `conn.settings`、`rt.save()`。`updateConnection` 结尾会 `stop(conn.id)` 停掉旧 runner，随后 `im-update` 的 `sync()` 用新的 `fieldsOf(conn)` 重新 `connect()`，因此 `wakeNames` 与 `replyMode` 在保存返回时已经生效（`slack.js` 在 `connect(fields, …)` 时各读取一次）。副作用是保存会重建连接，连接内存里的参与 thread 集合与 bot 限流计数随之清零（与文档「已知限制」一致）。
- `GUIDES.slack` 更新：订阅 `app_mention`、`message.im`、`message.groups`（私有）/ `message.channels`（公开）；scopes 含 `app_mentions:read`、`chat:write`、`im:history`、`channels:history`、`groups:history`、`channels:read`、`groups:read`、`files:read`；第 5 步说明 Wake names 留空只在被 @ 时响应，第 6 步说明 Reply mode（Thread 在线程里回 / Flat 平铺到频道）。
- 文案在 `locales/{zh,ja,ko,es,fr,de}.js` 全部翻译（新增/更新 `Wake names…` 引导、Reply mode 引导、`Reply mode`、`Thread`、留空说明），`client.js` 重建。

## 不做什么

- 不改 Slack app manifest。
- 不做跨重连/跨进程的参与 thread 或限流持久化。
- 不把 DM 改造成 thread；不自动为频道消息新建 thread（回复落到触发消息所在的 thread）。
- 不用历史消息或引用内容做唤醒/触发匹配。
- 不做 bot 触发限流的宿主层实现（在适配器里）。
- 不做 bot 作者的 deny 列表：`im-unpair` 取消配对后，bot 下次 @/唤醒词/thread 提及仍会被自动加回 `conn.paired`。

## 已知限制

- **参与 thread 记录与 bot 限流计数是连接内存态**：进程重启、Socket Mode 重连（`connect` 重建）或在详情页保存字段（`im-update` 重建 runner）后清空 —— 重连后旧 thread 里的回复需要再次 @ 或带唤醒词才会触发，限流窗口也归零（`flat` 模式本来就不记录参与 thread）。
- **`im-unpair` 对 bot 作者不粘**：未配对的 bot 作者在群聊里 @/唤醒词/thread 提及即被自动加入 `conn.paired`；用户把它从配对列表移除后，它下次再点名 Bot 会再次被自动加回。本版不做 bot 的 deny 列表（`conn.requests` 只记录人类的一次性请求）。
- **`sender.id` 可能是 `U…` 也可能是 `B…`**：Slack 的 bot 消息事件有时带 `user`（bot 用户 id，`U…`），有时只有 `bot_id`（`B…`）；适配器取 `event.user ?? event.bot_id` 作为 `sender.id`，没有统一成一种形式。配对/去重按这个 id 字符串比较，同一个 bot 若在不同事件里时而给 `U…` 时而只给 `B…`，会被当成两个发送者（配对与限流各自独立）。
- **升级前保存的 imOrigin 没有 `threadTs`**：本版之前写下的卡片/任务/群回报 imOrigin 不带 `threadTs`，恢复时回复落在频道主时间线（不带 `thread_ts`），下一次触发后产生的新 origin 才会带 thread。
- 唤醒词是**子串**匹配（不按词边界）：`renpc` 也会命中 `renpc-Cheif` 或任何包含它的词；只剥掉 `>` 引用行和 ``` 代码块，不处理其他引用格式（Slack 引用块、附件文字）。
- 自己发的消息靠 `user_id` 与最近一次发言学到的 bot id 识别；如果回显事件既不给 `user`、`bot_id` 又是本连接没见过的，可能认不出是自己（正常发言都会带）。
- 频道历史上下文只在频道（非 DM）触发时附带，最多 50 条、单条 500 字符；`latest` 只限制上界，若触发消息本身不在 Slack 返回的最近 50 条内仍以返回页为准（并按 `ts >= 触发 ts` 过滤）。
- 限流按连接计算：同一工作区里多个 DS Bot 连接各自计数。
- **`wakeNames` 留空 / 缺失 = 没有唤醒词**（不再有内置默认名字）：只保留 `@` 触发（`replyMode: "thread"` 时还保留参与 thread 触发）。**升级注意**：旧连接（含 renpc、sftc）保存的 settings 里没有 `wakeNames`，升级后唤醒词通道是关闭的；请到 设置 → 连接 → IM → 该 Slack 连接详情页的 **Wake names** 行填回自己的名字并保存（renpc 填 `renpc, renpc-Cheif`；sftc 填 `sftc, sftc-D`）。没有自动迁移或默认值。保存会重建连接 runner，内存里的参与 thread 集合与 bot 限流计数会清零（与上面的内存态限制一致）。
- **`replyMode` 缺失按 `thread` 处理**：旧连接没有该字段时回复仍落在触发消息的 thread 里；可在同一详情页的 **Reply mode** 行改成 `Flat`。`flat` 下所有出站都不带 `thread_ts`，回复平铺到频道主时间线，且不记录/不检查参与过的 thread（只剩 @ 与唤醒词触发）；保存切换模式同样会重建 runner 并清零内存态计数。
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

设置 → 连接 → IM → Slack：填 App-Level Token（`xapp-`）、Bot Token（`xoxb-`）；Wake names 留空表示关闭唤醒词（只保留 @ 触发），要按名字唤醒就填自己的名字（如 `renpc, renpc-Cheif` 或 `sftc, sftc-D`）；Reply mode 默认 Thread（在线程里回），选 Flat 则平铺到频道。添加后可在该 Slack 连接详情页修改这两项。Slack app 侧订阅事件与 scopes 见设置页引导。

## 变更

- 2026-12-21：首版（feat/slack-im-parity）。
- 2026-12-21：复核返工 —— 线程归属改到 request/origin/turn 维度（同频道多 thread 交错不再串）；`conversations.history` 带 `latest` 并过滤 `ts >= 触发 ts`；上下文前缀明确 untrusted background；补 app_mention/message 双事件去重与 bot 作者 app_mention 用例；文档补 `im-unpair` 对 bot 作者不粘、`sender.id` 形式不统一等限制。
- 2026-12-21：已有连接可在详情页改 Wake names（可选非 secret 字段行 + Save，fields-only `im-update`）；补「只带 wakeNames 的更新保留 secret、重建 runner 并让新唤醒词立即生效」与 `editableOptionalFields` 用例；此前「wakeNames 只在新加连接时填」的限制已更新。
- 2026-12-21：新增 `replyMode`（`thread` 默认 / `flat` 平铺，全部在适配器层处理；详情页可选字段扩展支持 choice 字段并用 `Segmented` 编辑）；`wakeNames` 留空不再回落 `renpc, renpc-Cheif`，改为关闭唤醒词通道（`parseWakeNames('') === []`），UI 占位提示与 Slack 引导第 5/6 步同步更新并补齐六语；文档写明升级后旧连接（renpc、sftc）需在详情页补回自己的唤醒词，无自动迁移。
