# Side App 统一侧边栏工作台（Canvas / Reader 与插件生态入口）

2026-11-25（2026-12-03 架构统一收口）

## 1. 目标与定位

DS Bot 聊天右侧始终只保留**唯一一个统一侧边栏容器（`BotPanel`）**，通过可扩展的 **Side App 注册表（`side-apps.js`）** 统一承载内建视图与未来插件界面，不额外分裂出独立的抽屉/浮窗侧边栏形态。

| 能力 | 范围 |
|---|---|
| 统一侧边栏注册表 | 统一登记内建视图（Bot 详情、Browser、Side Chat、桌面工作区 Workspace、Canvas、Reader）与动态插件 Side App（与桌面端 `RIGHT_PANE_TAB_SLOT` 桥接），共用一条标签条、一套宽度/焦点/Esc 契约。 |
| Canvas（内建 Side App） | 打开工作区（含已授权额外项目文件夹）的 `.html` / `.htm`，在 `sandbox="allow-scripts"` 与 `connect-src 'none'` 沙箱 iframe 中交互预览，加载同目录获准资源，支持 Render / Source / Changes 切换与自动刷新。 |
| Reader（内建 Side App） | 打开 `.md` / `.markdown` / `.mdx`，支持大纲目录定位、Read / Source / Changes 视图、同目录安全图片加载、选段「Ask Bot → Add to chat / Send」。MDX 按普通 Markdown 渲染，不执行 JSX。 |
| 工具与聊天卡片 | Bot 在自身私聊中调用 `open_canvas` / `open_reader`，前台会话自动打开侧边栏，聊天区留下可重开卡片（不丢失上下文、换段后按当前工作根重验）。 |

## 2. 统一容器与插件扩展模型

- **单一侧边栏形态**：所有视图共用现有右侧停靠与窄窗自动覆盖/折起规则（`frame-layout.js`），保持与聊天列 420px 最小可用宽度，不引入额外的抽屉或居中浮窗形态。
- **可扩展注册表（`ds-bot/src/client/side-apps.js`）**：
  - `registerSideApp(spec)` 支持动态注册与卸载插件 Side App（声明 `id`、`order`、`width`、`files`、`extensions`、`icon`、`label`、`render`、`pluginId`），保护内建项不被覆写；
  - `attachSideAppView(id, bindings)` 允许内建重视图（Canvas / Reader）在懒加载面板分包时再绑定渲染器与图标，不拖慢冷启动首屏；
  - 桌面端 `RIGHT_PANE_TAB_SLOT` 注入的插件标签自动桥接至统一注册表，为 `ds-bot-plugins` 生态提供一致的右侧栏扩展入口。
- **一份标签列表（`ds-bot/src/client/panel-tabs.js`）**：浏览器页、侧聊、工作区、文件与插件标签都由 `KINDS` 里的一项转成同一形状，标签条不认识具体类型。新增一种页面只需加一项，排序、拖动、右键菜单与关闭回退随之可用。
  - **顺序**：按打开先后排列，可拖动（或 `Alt+←/→`）调整，每个主体各自记住。
  - **关闭**：回到上一个用过的标签；从收起状态点开的文件，关闭后面板重新收起，原有标签不动。「关闭其他 / 关闭右侧」不含侧聊，因为关闭侧聊即删除。
  - **收起**：收起不清空标签，任何入口再打开都恢复原样（`team-core/store.js` 的 `closedPanel`）。聊天右上角的按钮与面板自己的收起按钮在同一位置。
- **文件标签管理**：文件标签键为 `(app, workspaceTag, displayPath)`，重复打开聚焦既有标签，同名文件自动补父目录消歧；每主体最多 8 个文件标签，满时提示关闭；持久化仅存标签标识与模式，正文、Diff 与预览票据仅留内存。

## 3. Canvas 与 Reader 交互

- **Canvas**：仅激活 Render 标签时挂载沙箱 iframe，双帧无白屏切换，支持 Fit / Phone / Tablet 宽度与 Live 暂停/手动刷新；入口 HTML 上限 8 MiB，源码读取上限 4 MiB。
- **Reader**：宽面板常驻目录、窄面板折叠为下拉目录，刷新恢复阅读锚点；关闭原始 HTML 与外部图片自动请求，仅通过会话授权的 `side-app-bytes` 读取同目录图片（MIME 白名单 + 4 MiB 上限）；选段「Ask Bot」默认追加至当前会话输入框（`Add to chat`），保留已有输入内容，次操作显式 `Send`。
- **Changes / Diff**：优先使用宿主在当轮 `write` / `edit` / `apply_patch` 捕获的同会话 `before/after` 基底；外部编辑或基底不可用时降级为标签首次快照或最近一次 `Mark reviewed` 快照。

## 4. 前后端契约与安全边界

- **团队工具**：`open_canvas` / `open_reader`（仅限 Bot 自身私聊，拒绝群聊与外部通道），返回版本化描述 `{v:1, app, sessionId, workspaceTag, displayPath, tab}`。
- **宿主端点（`/api/bot`）**：`side-app-open`、`side-app-read`、`side-app-diff`、`side-app-preview`、`side-app-opened`、`side-app-bytes` 全部列入 `COMPUTER_ONLY_ENDPOINTS`（拒绝配对手机与远程中继），远程状态快照剥离 `sideAppOpens`。
- **路径与多项目文件夹授权**：允许主工作根及当前会话已授权的额外项目文件夹（`extraDirs`），每次请求按 `workspaceTag` 匹配当前有效根并重验 `realpath` 边界、`inData` 数据目录隔离、`privateOwnerOf` 私密 Bot 围栏与扩展名白名单；工作文件夹变更或移除后旧卡片立即返回 `bot/workspace-changed`。
- **句柄级读取绑定（`readVerified` / `verifyOpened`）**：先打开句柄再基于 `fstat({ bigint: true })` 与 `(dev, ino)` 身份比对（Linux 下结合 `/proc/self/fd/<n>` 对象路径证明），分块有界读取（上限+1 字节溢出检测），防 TOCTOU 路径掉包与内存膨胀。
- **Canvas 票据与资源路由（`/api/bot-canvas/<ticket>/<path>`）**：192-bit 内存短效票据（10 分钟滑动续期），限定入口文档同目录子树，拒绝隐藏点目录、敏感凭据文件名、符号链接逃逸与非白名单 MIME；响应强制 `Content-Security-Policy: sandbox allow-scripts; default-src 'none'; ...; connect-src 'none'` 与 `Cache-Control: no-store`。
- **轻量化预览刷新检测（`previewRevision`）**：入口 HTML 按字节哈希；同目录附属资源按稳定排序扫描（最多 400 文件 / 4 层深度），仅对预算内的小型前端文本资源（单文件 ≤ 64 KiB、单次扫描总计 ≤ 512 KiB）做内容哈希，其余大文件与二进制资源按 `size + mtimeMs + ctimeMs` 摘要判定，避免大工作区轮询磁盘 I/O 抖动。
