# 已知问题

[English](known-issues.md) | 中文

## Figma 远程 MCP 暂无法直接连接

Figma 远程 MCP 服务（`https://mcp.figma.com/mcp`）目前仅向 Figma MCP Catalog 白名单内的客户端开放，对未收录客户端的动态注册（DCR）直接返回 `HTTP 403 Forbidden`（[#1217](https://github.com/Fei-Craft/DS-Bot/issues/1217)），自建 Figma OAuth 应用也无法申请 `mcp:connect` 权限，因此内置连接器目录不再展示 Figma。

**替代用法（官方本地 MCP）：**

1. 在 **Figma 桌面端**开启 Dev Mode 本地 MCP 服务（需要 Dev 或 Full 席位，默认监听 `http://127.0.0.1:3845/mcp`）。
2. 在 DS Bot 中打开 **设置 → 连接器 → 自定义 → 地址**，填入 **名字**（例如 `Figma`）和 **服务器地址** `http://127.0.0.1:3845/mcp`，保持 **登录** 开关关闭，再点击 **添加**。

## macOS 上 Kiro CLI 需要本地代理时，Bot 的模型列表不完整

如果在终端给 `kiro-cli chat --list-models` 设置代理后才看到预期的模型，可以让 DS Bot 用同一个代理启动 Kiro（[#3032](https://github.com/Fei-Craft/DS-Bot/issues/3032)）。

1. 打开**设置 → 模型 → 本地 Agent → 自定义 Agent → 添加 Agent**。
2. 填入下表内容，将 `7890` 换成本机 HTTP 代理的端口。参数会保存在 Agent 设置中，请使用不含账号密码的本地代理地址。

   | 字段 | 值 |
   | --- | --- |
   | 名称 | Kiro (local proxy) |
   | 命令 | `/usr/bin/env` |
   | 参数 | `HTTP_PROXY=http://127.0.0.1:7890 HTTPS_PROXY=http://127.0.0.1:7890 NO_PROXY=127.0.0.1,localhost,::1 kiro-cli acp` |

   `NO_PROXY` 让 Kiro 直连 DS Bot 的本机团队工具。
   如果原有的代理例外列表包含其他主机，请保留这些主机，并把上表中的三个回环地址加入同一份列表，用英文逗号分隔。
   如果环境使用小写变量，在 `kiro-cli` 前也加上 `http_proxy=http://127.0.0.1:7890`、`https_proxy=http://127.0.0.1:7890` 和 `no_proxy=127.0.0.1,localhost,::1`，大小写两套配置都填写实际端口和完整的例外列表。

3. 保存后，在 Bot 设置中选中 **Kiro (local proxy)**。内置的 **Kiro CLI** 使用自己的启动设置。
4. 从自定义 Agent 的模型列表中选择一个模型，发送消息以验证模型连接。再让 Bot 调用 `list_bots`，确认工具能返回团队成员列表。

## Bot 会话无法打开（`tool/result is outside an open turn` 或回合外孤儿 `tool/result`）

如果报错 `tool/result is outside an open turn` 或 `tool/result does not match an open turn and step`，可能是旧版本在回合结束后裁剪了工具结果（[#2649](https://github.com/Fei-Craft/DS-Bot/issues/2649)），或在轮次之间残留了孤儿 `tool/result` 事件（[#2666](https://github.com/Fei-Craft/DS-Bot/issues/2666)）。DS Bot 会以只读方式隔离该会话，不会修改原日志。按以下步骤诊断并恢复历史：

1. 退出 DS Bot 以及使用同一数据目录的所有 DSH 实例。
2. 在任何 DSH 安装目录或 npm 项目之外新建一个空文件夹，并在该文件夹中打开终端。使用 Node.js 24 或更新版本运行以下命令，以免 npm 复用本地已安装的 `ds-bot`：

   ```sh
   # 可选：先运行 fail-all 诊断，一次列出全部违规项
   npm exec --legacy-peer-deps --package=ds-bot \
     --package=@deepseek-ai/cordis@4.3.0 \
     --package=@deepseek-ai/dsh-error@0.4.0-rc.1 \
     --package=@deepseek-ai/dsh-scope@0.4.0-rc.1 \
     --package=@deepseek-ai/dsh-session@0.4.0-rc.1 \
     --package=@deepseek-ai/dsh-session-format-catalog@0.4.0-rc.1 \
     -- ds-bot repair-session --check "/path/to/session.v4.jsonl.zstd"

   # 生成经过校验的修复副本，不修改原文件
   npm exec --legacy-peer-deps --package=ds-bot \
     --package=@deepseek-ai/cordis@4.3.0 \
     --package=@deepseek-ai/dsh-error@0.4.0-rc.1 \
     --package=@deepseek-ai/dsh-scope@0.4.0-rc.1 \
     --package=@deepseek-ai/dsh-session@0.4.0-rc.1 \
     --package=@deepseek-ai/dsh-session-format-catalog@0.4.0-rc.1 \
     -- ds-bot repair-session "/path/to/session.v4.jsonl.zstd" "/path/to/repaired.zstd"
   ```

   该命令仅为离线修复安装指定版本的 DSH 库，不会更改已安装的插件或 DSH。输入报错中给出的日志路径，并指定一个尚不存在的输出文件（或使用 `--in-place "/path/to/session.v4.jsonl.zstd"`，会先在同目录写入带 SHA-256 校验的 `.corrupt-*.bak` 备份后再原子替换）。命令支持移回回合外替换块、修剪孤儿 `tool/result` 簇、从 0 重编 `seq` 并重写全部事件引用，写入前会通过 DSH 严格 v4 校验；无法安全修复的损坏会拒绝写入并输出全部违规清单。
3. 把原文件（或 `.corrupt-*.bak` 备份）保存到会话存储目录之外。将修复后的副本放回原路径并使用原文件名。如果 `storages/session_projcache/sessions/` 中有该会话的 JSON 缓存文件，也先将其移走，让 DSH 重建缓存，然后重启 DS Bot。

## 已归档的 Bot 会话仍占用磁盘空间

归档只做标记，不会删除会话日志（[#2508](https://github.com/Fei-Craft/DS-Bot/issues/2508)）。Bot 私聊或群聊的早期会话段虽然已归档，仍可能用于回看、搜索或恢复。DS Bot 不会自动清理已归档会话占用的空间。

**离线处理办法（适用于 DSH 0.2.2-rc.5 的 JSONL 存储布局）：** 只移走能够确认已弃用且无引用的单个会话；无法确认就保留。

1. 确认出问题的宿主或 Space 实际使用的数据根目录。彻底退出 DS Bot 桌面应用（包括托盘），停止使用同一份数据的所有 DSH 进程、服务或容器，包括共享该目录的其他 profile。只关浏览器标签页不够。离线备份配套的 `sessions/`、`storages/` 和 Bot 数据目录（默认 `bot/`，也可能由插件的 `home` 配置指定）。
2. 在该根目录下的 `storages/workspace.json` 中，确认会话 ID 完整匹配 `global.archivedSessionIds` 里的成员。这个列表也可能包含已归档的经典会话，并不是 Bot 日志的清理名单。核对整个 Bot `state.json` 的键和值：当前会话、历史段、群成员会话、旧版任务和未完成的换段都可能引用归档。也要保留 `coordination.sqlite` 中尚未完成的工作、投递或交接引用的会话，以及计划任务、其他会话和共享这份数据的其他程序仍在引用的会话。仅凭 `state.json` 中找不到 ID，不能判定可以移走。
3. 在 `sessions/<项目键>/` 下找到与该 ID 唯一对应且含有 `session.v4.jsonl.zstd`（未压缩时为 `session.v4.jsonl`）的目录。没有匹配、存在多个匹配或布局不一致时，跳过。只把该会话目录及其全部文件移到 DSH 存储以外的私密备份位置，并保留相对路径。不要移走整个项目目录，也不要改动 `workspace.json`、Bot 状态或数据库。要释放 DSH 所在盘的空间，请移到另一块盘；在同一块盘内移动不会释放空间。
4. 重启同一个宿主，确认当前聊天、早期会话段、群聊历史和计划任务正常。DSH 可能仍保留归档条目，但文件不在时无法打开该会话的历史。需要撤销时，再次停止所有共享数据的宿主，把目录移回原路径后重启。在确认不再需要历史前，保留备份；删除最后一份副本不可撤销。

## 还没发出的消息里，「@名字」显示成文件

**在哪里：** 仅限 DSH Web / DSH Desktop 插件模式（独立桌面应用使用自绘前端，不受此问题影响）。出现在你自己的消息还在等待时：刚按下发送的一瞬间，或者 Bot 正忙、消息在排队的时候。

**会看到什么：** DeepSeek Harness 会把这条消息里的「@」部分画成文件引用，带一个文件图标。下面这些情况还会把名字切错：

| 你输入的 | 等待时显示 |
| --- | --- |
| `@新 Bot 看一下`（名字里有空格） | 文件「新」，后面是「Bot 看一下」 |
| `@Anvil你看下`（名字后面没空格） | 文件「Anvil你看下」 |
| `@Anvil，帮我查`（名字后面直接跟标点） | 文件「Anvil，帮我查」 |

**不受影响的：** 谁来回答。DS Bot 用自己的规则读「@名字」，被点名的 Bot 照样会被叫到。消息发出以后，会正常显示 Bot 的头像和名字。

**小技巧：** 名字后面加一个空格（`@Anvil 你看下`）。这样只要名字里没有空格，等待时也会显示成 Bot。

**原因：** 这些等待中的行由 DeepSeek Harness 自己画，它读「@」时一直读到下一个空格。插件目前改不了它们的显示。

## DS Bot 没有加载：「disabling profile plugin row "bot"」

**在哪里：** DSH Web（或 Desktop）能启动，但没有 DS Bot。日志里有这一行：

```text
dsh: disabling profile plugin row "bot": its declared peer dependencies cannot be validated: Cannot read properties of undefined (reading 'startsWith')
```

换装别的 DS Bot 版本也没用。

**原因：** DeepSeek Harness 加载插件前，会检查 profile 里的每一行插件配置。这条信息表示有一行的 id 是 `bot`，却没有包名。DS Bot 自己加的那一行带有包名 `ds-bot`，所以没有包名的那一行多半来自 profile 文件夹里的文件，比如 `cordis.patch.yml` 里一条已经对不上 DS Bot 那一行的 `- id: bot` 覆盖配置。我们没能复现这个问题，所以还不知道这样的一行是怎么留下来的。

**怎么处理：** profile 文件夹是 `~/.dsh/profiles/web/`（Windows：`C:\Users\<用户名>\.dsh\profiles\web\`）；设置了 `DSH_HOME` 时，是其中的 `profiles/web/`。Desktop 用 `profiles/desktop/`。

1. 退出 DSH。
2. 打开 profile 文件夹里的 `cordis.patch.yml`，找 `id: bot` 但没有 `name: ds-bot` 的一行，删掉这一行。改之前先备份这个文件。
3. 确认同一文件夹的 `package.json` 在 `dependencies` 里有 `ds-bot`。没有的话，重新添加 DS Bot：`npx @deepseek-ai/dsh@0.2.2-rc.5 plugin --profile web add ds-bot`。
4. 重新启动 DSH。

想知道这一行来自哪里，可以运行 `npx @deepseek-ai/dsh@0.2.2-rc.5 --profile web --dump-config`。它会列出每一行插件配置，以及提供它的文件。如果要报告这个问题，只复制 `id: bot` 的那几行和文件名，不要带上 key 或你不想公开的路径。

删掉整个 profile 文件夹也能解决，但会一并删掉这个 profile 的其他插件和设置（比如模型）。Bot 团队数据在 `~/.dsh/bot/`，两种做法都不会影响它。

## 关掉「web-search-auto」后，所有会话的网页搜索都失败

**在哪里：** 在侧栏的插件页关掉 `web-search-auto` 这一行，或者在 profile 的 `cordis.patch.yml` 里给它写 `disabled: true` 之后，所有会话都受影响，Bot 聊天和普通 Agent 聊天都一样。每次调用 `web_search` 都返回：

```text
Error: configured web provider "auto" is not registered
```

错误码是 `WEB_PROVIDER_CONFIGURED_MISSING`。

独立桌面应用在下次启动时会自动恢复 `web-search-auto`（`searchProvider`）与 `web-fetch-auto`（`fetchProvider`）的基础配置（`app/src/search-patch.mjs`）。先重启应用。下面的手动恢复适用于插件宿主，或没有可用基础选择的情况。

**原因：** 不管 `web-search-auto` / `web-fetch-auto` 这一行开没开，DS Bot 的 `cordis.patch.yml` 都会把 `web` 行的 `searchProvider` 与 `fetchProvider` 设成 `auto`；而指定的 provider 不存在时，DeepSeek Harness 不会换用别的 provider。

**怎么处理：** profile 文件夹和上一条里的一样。

1. 退出 DSH。
2. 打开 profile 文件夹里的 `cordis.patch.yml`。在关掉 `web-search-auto`（或 `web-fetch-auto`）的那一行旁边，加一条 `web` 行，指定另一个 provider。这一条会替换 `web` 行的整个 config，所以 `searchProvider` 和 `fetchProvider` 都要写上（未禁用 `web-fetch-auto` 时保持 `fetchProvider: auto`，同时禁用时改为 `fetchProvider: http`）：

   ```yaml
   - id: web-search-auto
     name: ds-bot/web-search
     disabled: true
   - id: web
     name: '@deepseek-ai/dsh-web'
     config:
       searchProvider: deepseek-official
       fetchProvider: auto
   ```

3. 重新启动 DSH。

想确认结果，可以运行 `npx @deepseek-ai/dsh@0.2.2-rc.5 --profile web --dump-config`，看 `web` 那一行。另外，有的插件会在 DSH 运行时设置搜索 provider，时间在 profile patch 之后。以后关掉这类插件时，也要再检查一下这个设置。

另见插件 README 的 [Web search](../ds-bot/README.md#web-search) 一节和 issue [#128](https://github.com/Fei-Craft/DS-Bot/issues/128)。

## Linux：加载 libghostty-vt.so 报「GLIBC_2.27 not found」

**在哪里：** 在 glibc 低于 2.28 的 Linux 系统上（CentOS 7 自带 glibc 2.17），桌面 AppImage、deb 或本机装的 `dsh web` 启动即失败。动态加载器报告缺少某个 glibc 版本，例如：

```text
libghostty-vt.so: GLIBC_2.27 not found
```

**原因：** DeepSeek Harness 自带的原生库（包括 `libghostty-vt.so`）是按比 CentOS 7 更新的 glibc 符号编译的。DS Bot 是插件，没法重编 DSH 的库，所以没有适配 glibc 2.17 的版本可装。可以用 `ldd --version` 查看本机版本。

**怎么处理：** 改用 Docker 镜像——容器里有自己的、更新的 glibc，宿主 glibc 不再起决定作用。见 [`docker/`](../docker/README.md)（英文）：构建或拉取镜像、发布端口，然后用局域网内任意浏览器打开 UI。注意这几点：

- 容器自带 DSH 和配套原生库。别把宿主机的 `libghostty-vt.so` 复制或挂载进容器，混用会破坏它。
- 需要能跑 Debian Bookworm 镜像的 Docker（或 Podman）。CentOS 7 自带的内核和 Docker 偏旧，如果 Docker 本身就跑不起来，换 Podman 或更新版 Docker。这个组合没有实机验证过——镜像本身是在现代宿主机上由 CI 测过的。
- 数据存在挂载的数据目录（`/data`）里，不是你真实的 `~/.dsh`；容器不会去读写它。
- 停止用 `docker compose down`（或 `docker stop`），会话能正常收尾。
