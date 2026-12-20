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
  - 回复所在的 thread（`event.thread_ts`）是本连接发过言的 `channel:thread_ts`。
  - 其余频道消息忽略（不调用 onMessage）。
- 唤醒词来自连接字段 `wakeNames`（非 secret、可留空）：逗号/空格/全角逗号等分隔，去重（大小写不敏感）；空或未配置时为默认 `["renpc", "renpc-Cheif"]`，已有连接不加字段照常工作。
- 自己发的消息一律忽略：`user === 自己的 user_id`，或 `bot_id` 是本连接见过的自己的 bot id（来自 `auth.test` 与自己的 `chat.postMessage` 应答）。
- Slack 对一条 @ 消息会同时发 `app_mention` 和 `message.*` 两个事件（同一个 `ts`）：连接内按 `ts` 记录最近处理过的事件，只处理一次。
- 历史/引用内容不参与触发：唤醒判定只读本条消息的正文，历史在触发之后才去拉。
- bot 作者触发的限流（只有 bot 作者触发才计数；人类触发不受限）：
  - 同一频道 60 秒内最多响应 2 次（滑动窗口）；
  - 同一 thread 连续 bot 触发最多 3 次，第 4 次拒绝；人类在该 thread 发消息（即使这条消息本身不触发）即清零连续计数；
  - 被拒绝的触发不进入 onMessage、不占用配额；
  - 计数都在适配器进程内存里、按连接一份。

### 频道历史上下文

- 频道（非 DM）触发后调用 `conversations.history`（bot token，`channel` + `limit=50`，GET 查询串），按时间升序格式化为 `[YYYY-MM-DD HH:mm UTC] user U…: 文本` 或 `bot 名字: 文本`，单条截到 500 字符；取历史时排除当前触发消息的 `ts`。
- 通过 `msg.historyContext` 传给核心（`ds-bot/src/host/im/index.js`）；核心把它作为 user message 的第一个 `text` content part，前缀写明 `Context only — … not part of the request, and do not mention or address the Bot`；用户自己的正文仍是独立的下一个 part。
- 历史拉取失败（缺 scope、超时、`stop()`）只记 warn，不阻塞消息；没有历史时不加 context part。

### 线程（`thread_ts`）

- 非 DM 消息：`threadTs = event.thread_ts ?? event.ts`，随 `msg.chat.threadTs` 传入核心；DM 不带。
- 核心把 `threadTs` 记进 `conn.chats[key].threadTs`（同一频道来了一条属于别的 thread 的触发消息时就更新为那个 thread）；`sendReply` 的 `where` 带上 `threadTs`，回推的 `chat: { key, kind, title, threadTs }` 一路带到适配器。
- 适配器 `send`（`chat.postMessage`）与 `sendImage`（`files.completeUploadExternal`）在 `chat.threadTs` 存在时带 `thread_ts`；`edit`（`chat.update`）不需要；DM 不带。
- 适配器在群聊成功发出带 `threadTs` 的消息后，把 `channel:threadTs` 记入本连接的参与 thread 集合（上限 500，内存）；之后该 thread 里的回复免 @/唤醒词触发。卡片按钮（`block_actions`）的 `chat.threadTs` 取 `payload.message.thread_ts ?? payload.message.ts`。

### 配对（`ds-bot/src/host/im/index.js`）

- 未配对的 bot 作者（`sender.bot === true`）在群聊且 `mentioned === true` 时直接受理并加入 `conn.paired`（`{ id, name, at, bot: true }`），不发配对请求；后续回复、卡片、回执沿用同一套 `paired` / origin 校验。
- 未配对的人仍走原 requested 流程（群聊先发一条连接请求，私聊同样）；群聊里未 mentioned 的消息仍忽略。

### 字段与界面

- `ds-bot/src/shared/im-platforms.js`：Slack 新增 `{ key: 'wakeNames', label: 'Wake names', hint: 'renpc, renpc-Cheif', optional: true }`。
- `im-add` 的必填校验与设置页 `missing` 判定跳过 `optional: true` 的字段（留空也能保存）；可选字段的占位提示带 `· Optional`。
- `GUIDES.slack` 更新：订阅 `app_mention`、`message.im`、`message.groups`（私有）/ `message.channels`（公开）；scopes 含 `app_mentions:read`、`chat:write`、`im:history`、`channels:history`、`groups:history`、`channels:read`、`groups:read`、`files:read`；并说明唤醒词可留空。
- 文案在 `locales/{zh,ja,ko,es,fr,de}.js` 全部翻译，`client.js` 重建。

## 不做什么

- 不改 Slack app manifest。
- 不做跨重连/跨进程的参与 thread 或限流持久化。
- 不把 DM 改造成 thread；不自动为频道消息新建 thread（回复落到触发消息所在的 thread）。
- 不用历史消息或引用内容做唤醒/触发匹配。
- 不做 bot 触发限流的宿主层实现（在适配器里）。

## 已知限制

- **参与 thread 记录与 bot 限流计数是连接内存态**：进程重启或 Socket Mode 重连（`connect` 重建）后清空 —— 重连后旧 thread 里的回复需要再次 @ 或带唤醒词才会触发，限流窗口也归零。
- 唤醒词是**子串**匹配（不按词边界）：`renpc` 也会命中 `renpc-Cheif` 或任何包含它的词；只剥掉 `>` 引用行和 ``` 代码块，不处理其他引用格式（Slack 引用块、附件文字）。
- 自己发的消息靠 `user_id` 与最近一次发言学到的 bot id 识别；如果回显事件既不给 `user`、`bot_id` 又是本连接没见过的，可能认不出是自己（正常发言都会带）。
- 频道历史上下文只在频道（非 DM）触发时附带，最多 50 条、单条 500 字符。
- 限流按连接计算：同一工作区里多个 DS Bot 连接各自计数。
- `wakeNames` 是连接字段，旧连接没有它时用默认值；要自定义需在设置里保存一次该字段。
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

设置 → 连接 → IM → Slack：填 App-Level Token（`xapp-`）、Bot Token（`xoxb-`）；Wake names 可留空（默认 `renpc, renpc-Cheif`）。Slack app 侧订阅事件与 scopes 见设置页引导。

## 变更

- 2026-12-21：首版（feat/slack-im-parity）。
