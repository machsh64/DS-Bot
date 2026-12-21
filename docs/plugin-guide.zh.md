# DS Bot 插件开发指南（以侧边栏 App 为核心）

这份指南面向第三方开发者，说明如何为 **DS Bot 桌面应用** 与 **DS Bot 服务端宿主** 编写插件。核心聚焦**右侧边栏 App（Side App）插件**的完整接口、分发方式、Props 契约、样式与安全边界，同时覆盖宿主原生插件（`ds-bot/plugin-sdk`）、主题插件、标准 DSH Web 插件兼容桥以及运行期能力（MCP / Skill / Pack）、连接器与本地 Agent CLI。

- 面向 Agent / 工程排障的底层参考：[DS Bot Plugin & Extension Development Reference](plugin-development.md)
- 视觉与主题变量规范：[DS Bot UI 设计标准](design/ui-standard.md)
- 安全信任边界：[安全模型](../SECURITY_MODEL.md)
- English version: [DS Bot Plugin Developer Guide](plugin-guide.md)

---

## 1. 扩展面速查与选型

根据你要扩展的能力选择最轻的一层。**硬规则：不要修改或 patch DeepSeek Harness（`@deepseek-ai/dsh*`）源码**，所有扩展都应建立在公开插槽、SDK 或运行时能力之上。

| 目标场景 | 推荐形态 | 入口位置 / 协议 | 生效方式 |
|---|---|---|---|
| **在右侧栏新增自定义工作区标签（侧边栏 App）** | 桌面 UI 插件（本地目录或 npm 包 `dsBot.ui`） | 注册 `sidebar.right.pane.tab` 插槽 | 热重载（设置 → 插件，本地代码首次需用户授权） |
| **侧边栏 App + 自定义后端工具 / HTTP 接口** | 全栈 npm / DSH Profile Bundle | `package.json` 同时声明 `main` 与 `dsBot.ui` | 启用 Bundle 后生效（Host 重载 + UI 同步） |
| **复用已有标准 DSH Web 前端插件** | DSH Web 插件（`dsh.client`） | `package.json` 声明 `dsh.client.platform: "web"` + `exports["./client"]` | 桌面端自动通过兼容桥懒加载 |
| **自定义配色主题（零 JS）** | 纯数据主题插件 | `<DSH_HOME>/ui-plugins/<slug>/manifest.json` | 热重载（无需代码授权，自动做 CSSOM 净化） |
| **给 Bot 接工具、系统提示词、主动投递或替换浏览器槽位** | 宿主原生插件（`ds-bot/plugin-sdk`） | `defineBotPlugin` / `defineBrowserProvider` + `ctx.dsBotPlugins` | 启用后生效（受执行等级、同意指纹与 Kill-list 门控） |
| **给指定 Bot 快速补 MCP / Skill / Pack** | 运行期团队能力（Capabilities） | `save_capability` / `attach_capability` 或设置 → 能力 | 下一轮对话生效（`stdio` 需用户审批） |
| **全团队共享 SaaS / OAuth 服务** | 团队连接器（Connectors） | 设置 → 连接器 | 登录或保存密钥后立即生效 |
| **让 Bot 走外部本地编程 CLI** | 自定义本地 Agent CLI（ACP） | 设置 → 模型与 Agent | 下一轮对话生效 |

---

## 2. 核心：开发侧边栏 App（Side App）插件

### 2.1 侧边栏容器架构与公开边界

DS Bot 桌面应用右侧只有一个统一面板容器（`BotPanel`），顶部的标签条（`PanelStrip`）统一承载 Bot 详情、内置浏览器、侧边对话、工作区文件/终端、文件型 Side App（内置 Canvas 与 Reader），以及第三方插件注册的侧边栏 App 标签。

设计侧边栏 App 时需要了解以下运行时约束：

- **公共扩展口 vs 内核私有注册表**：
  - **第三方公开扩展口**是桌面端 UI 插件运行时的 **`sidebar.right.pane.tab`** 插槽（`app/ui/src/slots.js`）。注册后，桌面应用会通过 `app/ui/src/lazy-client/right-plugin-bridge.js`（`syncPluginSideApps`）自动将其桥接到统一 Side App 注册表，以 `plugin:<id>` 的形式出现在右侧栏 `+` 菜单和标签栏中。
  - 核心内部的 `ds-bot/src/client/side-apps.js`（`registerSideApp` / `attachSideAppView` 以及按文件扩展名打开的内置 Canvas / Reader，上限 8 个文件标签）目前**不**在 `ds-bot/package.json#exports` 中对外导出。第三方插件请勿依赖源码相对路径，一律通过 `sidebar.right.pane.tab` 注册。
- **宽度与布局约束**：
  - 面板始终为左侧对话区保留至少 **`420px`**（`SIDE_MIN_CHAT = 420`）；可用空间不足时，右侧面板自动退化为全宽浮层覆盖（`data-overlay`）。
  - 可通过 `meta.width` 声明期望宽度 `{ min, initial, max }`，面板会在合法区间内自动裁切。
- **运行环境差异**：
  - **DS Bot 独立桌面应用**：完整支持本地 `<DSH_HOME>/ui-plugins/`、Bundle `dsBot.ui` 及标准 `dsh.client` 插件。
  - **DSH Desktop / DSH Web 插件态**：界面由 DSH 自身前端托管；如果你的插件需要同时运行在 DSH Web 中，可采用标准 DSH Web `dsh.client` 打包格式（见第 2.2 节路径 3），DS Bot 桌面端同样通过兼容桥加载。

### 2.2 三种分发与发现方式

桌面端引擎（`app/engine/ui-plugins.js`）通过 `/api/ui-plugins/manifest` 发现并向渲染进程下发桌面 UI 插件，支持以下三种来源：

#### 方式 A：本地即放即用目录（开发调试首选）

在 `<DSH_HOME>/ui-plugins/<folder>/` 下创建目录，放入 `manifest.json`（或 `package.json`）与 ESM 入口文件（`.js` 或 `.mjs`）。

`manifest.json` 字段说明：

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `id` | `string` | 否 | 插件短 ID，默认取目录名；须匹配 `/^[a-z0-9][a-z0-9._-]{0,63}$/i`，运行时最终 ID 为 `local:<id>` |
| `name` | `string` | 否 | 显示名称，默认取目录名 |
| `version` | `string` | 否 | 版本号，用于 Kill-list 匹配与状态展示 |
| `entry` | `string` | 与 `theme` 二选一 | 相对插件目录的 `.js` / `.mjs` 入口（禁止路径穿越、绝对路径或逃出目录的软链） |
| `pages` | `string[]` | 否 | 按页面懒加载触发条件（空数组表示应用就绪后立即激活；支持如 `'classic-chat'`、`'settings'` 等页面标识） |
| `inject` | `string[]` | 否 | 依赖的 UI 运行时服务名，全部就绪后才调用 `apply(ctx)` |
| `theme` | `object \| string` | 与 `entry` 二选一 | 内联主题对象或相对路径 `.json` 文件（详见第 3.2 节） |

> **安全门禁（重要）**：本地目录中的 ESM 代码插件默认 **fail-closed**。首次发现或目录内任何文件内容变化导致内容哈希（`contentHash`）漂移时，引擎都会阻止加载，直到用户在 **设置 → 插件** 中显式点击同意授权（授权记录保存在 `<botHome>/ui-plugin-consent.json`）。静态文件服务同时受 Host 会话 Cookie 与目录逃逸检查保护，仅允许分发 `.js`、`.mjs`、`.css`、`.json`、`.svg`、`.png`、`.jpg`、`.jpeg`、`.webp`、`.gif`、`.woff`、`.woff2`、`.ttf`。

#### 方式 B：npm / DSH Profile Bundle 声明 `dsBot.ui`（推荐正式发布）

在已安装并启用的 DSH Profile Bundle（或 `cordis.patch.yml` 自定义插件包）的 `package.json` 中增加 `dsBot.ui` 字段：

```json
{
  "name": "ds-bot-sideapp-example",
  "version": "1.0.0",
  "type": "module",
  "main": "./host.js",
  "dsBot": {
    "ui": {
      "name": "Example Side App",
      "entry": "./ui/side-app.js",
      "inject": ["react"],
      "pages": []
    }
  }
}
```

也可以简写为 `"dsBot": { "ui": "./ui/side-app.js" }`。同一份 npm 包既可以作为 Host 服务端插件运行，又会自动把 `./ui/side-app.js` 暴露给 DS Bot 桌面端渲染进程（仍受 Kill-list 保护）。

#### 方式 C：标准 DSH Web `dsh.client` 插件自动兼容

如果第三方包没有声明 `dsBot.ui`，但遵循标准 DSH Web 规范（`package.json` 含 `"dsh": { "client": { "platform": "web" } }` 且 `"exports": { "./client": "./client.js" }`），桌面端会按需懒加载兼容桥 `app/ui/src/dsh-client-bridge.js`：

- 自动注入 `--dsw-*` 到 `--bt-*` 的 CSS 变量桥；
- 提供兼容的 `dshCtx`（`slots`、`locale`、`connection`、`remote`、`theme`、`layout`、`uiSession`、`sessions`、`workspaces`、`effect`、`inject`、`plugin`、`on`/`once`/`emit`）；
- 兼容桥零冷启动体积开销，仅在检测到 `kind: 'dsh-client'` 插件时动态导入。

### 2.3 插件入口 `apply(ctx)` 运行时 API

ESM 入口文件需要默认导出或具名导出 `apply(ctx)` 函数（支持同步或异步，可返回清理函数）：

```js
export function apply(ctx) {
  // 注册插槽、样式、服务或副作用
  return () => {
    // 可选：额外清理逻辑（ctx 自身注册的资源会自动撤销）
  }
}
```

`ctx` 由 `app/ui/src/plugin-runtime.js` 创建并冻结，所有通过 `ctx` 注册的插槽、样式、主题、服务与副作用都会在插件卸载、停用、出错或热重载时**自动按逆序清理**：

| API | 签名与用途 |
|---|---|
| `ctx.id` / `ctx.retryCount` | 当前插件完整 ID（如 `local:hello-side-app`）与重试次数 |
| `ctx.get(name)` / `ctx.has(name)` | 读取运行时共享服务。常用内置服务：`react`、`slots`、`locale`，以及外部插件激活前自动准备的 `uiSession`、`sessions`、`workspaces` |
| `ctx.provide(name, value)` | 向其他 UI 插件提供自定义服务，返回撤销函数 |
| `ctx.slot(spec, Component)` | 注册 UI 插槽（`ctx.slots.register` 的简写），自动绑定 `pluginId` 与卸载清理 |
| `ctx.slots.inject(slotName, cb)` | 监听某插槽声明后执行安装回调（支持返回 disposer 或 generator） |
| `ctx.style(cssText)` | 挂载插件样式。经过**离线 CSSOM 净化**（自动剥离 `@import` 与任何远程 URL 请求），通过 `document.adoptedStyleSheets` 挂载，卸载自动移除 |
| `ctx.theme(id, themeDef)` | 注册配色主题（自带 CSS 净化） |
| `ctx.shape(id, shapeDef)` | 注册外观形状预设 |
| `ctx.effect(fn)` | 注册副作用，若 `fn()` 返回函数则在卸载时自动执行 |

> **不要自己打包一份 React！** 请直接从 `const React = ctx.get('react')` 获取宿主提供的 React 实例与 Hooks（包含 `createElement`、`Fragment`、`useState`、`useEffect`、`useLayoutEffect`、`useMemo`、`useCallback`、`useRef`、`useSyncExternalStore`），避免多份 React 导致的 Hooks 冲突，也能让插件体积保持极小。

### 2.4 注册 `sidebar.right.pane.tab` 与组件 Props 契约

调用 `ctx.slot(...)` 注册一个侧边栏 App：

```js
ctx.slot({
  name: 'sidebar.right.pane.tab',
  id: 'task-notes', // 最终标签 ID 为 "plugin:task-notes"
  meta: {
    label: 'Task Notes',        // 字符串或 () => string（支持动态 i18n）
    icon: NotesIcon,            // 可选 React 组件，14–16px SVG，stroke="currentColor"；缺省回退 FileIcon
    width: { min: 320, initial: 460, max: 840 }, // 可选：自定义侧边栏宽度范围
    teamOnly: false,            // 可选：为 true 时仅在 Bot / 群聊模式显示，经典 Agent 模式隐藏
  },
}, TaskNotesPane)
```

注册完成后，你的侧边栏 App 会自动获得以下行为：

1. **菜单入口**：出现在右侧栏顶部 `+` 菜单及详情抽屉菜单中；点击即打开 `plugin:<id>` 标签。
2. **标签管理**：自动以可关闭标签（`closable: true`）显示在 `PanelStrip` 中，共享面板拖拽调宽与平滑过渡。
3. **错误隔离**：宿主在 `WorkspacePaneBody` 中用 `SlotErrorBoundary` 包裹你的组件。即使组件渲染抛错，也只会显示该标签页的错误回退与**重试**按钮，不会拖垮聊天主界面。

你的组件会收到以下 **5 个精确 Props**：

| Prop | 类型 | 说明 |
|---|---|---|
| `sessionId` | `string \| null` | 当前所在对话的 Session ID（Bot 私聊、群聊或经典模式会话）；切对话时会更新 |
| `team` | `object` | 当前团队只读快照与状态源（如 `roster`、Bot/群聊信息等） |
| `actions` | `object` | DS Bot 客户端动作集（如 `openFile`、`openFiles`、`openBrowser`、`browserOpenUrl`、`reportError` 等） |
| `visible` | `boolean` | 仅当右侧栏处于展开可见状态**且**当前选中本插件标签时为 `true`（`WorkspacePaneBody` 当前向 `visible` 与 `active` 均传入 `panelVisible && activeTab === 'plugin:<id>'`） |
| `active` | `boolean` | 当前插件标签是否处于可见且选中状态（当前与 `visible` 取值一致） |

**生命周期最佳实践**：
- 轮询、定时器、动画、订阅刷新等重操作，一律以 `visible && active` 为门控条件。切到其他标签或收起面板时两者都会变为 `false`。宿主保持该标签挂载（仅 `hidden`），组件状态在切回后仍在，不要在 `visible` / `active` 重新变为 `true` 时无条件覆盖未保存输入。
- 切换 `sessionId` 时注意清理旧会话的异步请求（使用 `AbortController` 或取消标志位），防止竞态回写。
- 如需读取宿主数据或自定义后端接口，使用同源相对路径 `fetch('/api/...')`（自动携带当前桌面端会话认证），不要硬编码端口或绕过主机权限边界。

### 2.5 完整最小示例（零构建可直接运行）

下面示例无需 Vite/Webpack 打包，直接放入 `<DSH_HOME>/ui-plugins/session-inspector/` 即可运行。

**`<DSH_HOME>/ui-plugins/session-inspector/manifest.json`**

```json
{
  "id": "session-inspector",
  "name": "Session Inspector",
  "version": "0.1.0",
  "entry": "./index.js",
  "inject": ["react"]
}
```

**`<DSH_HOME>/ui-plugins/session-inspector/index.js`**

```js
const STYLE = `
.si-root {
  display: flex;
  flex-direction: column;
  gap: 12px;
  height: 100%;
  padding: 16px;
  box-sizing: border-box;
  overflow: auto;
  color: var(--bt-ink);
  font-family: var(--bt-font);
  font-size: 13px;
}
.si-card {
  padding: 12px 14px;
  border-radius: 12px;
  background: var(--bt-card);
  border: 1px solid var(--bt-line);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.si-label {
  font-size: 11px;
  color: var(--bt-ink-3);
}
.si-mono {
  font-family: var(--bt-mono);
  font-size: 12px;
  word-break: break-all;
}
.si-btn {
  align-self: flex-start;
  height: 30px;
  padding: 0 12px;
  border: 0;
  border-radius: 999px;
  background: var(--bt-accent);
  color: var(--bt-accent-ink);
  font: inherit;
  cursor: pointer;
}
`

export function apply(ctx) {
  const React = ctx.get('react')
  const h = React.createElement

  ctx.style(STYLE)

  function InspectorIcon() {
    return h('svg', {
      width: 14, height: 14, viewBox: '0 0 20 20',
      fill: 'none', stroke: 'currentColor', strokeWidth: 1.6,
      strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
    },
      h('rect', { x: 3, y: 4, width: 14, height: 12, rx: 2.5 }),
      h('path', { d: 'M7 9h6M7 12h4' }))
  }

  function InspectorPane({ sessionId, team, actions, visible, active }) {
    const [note, setNote] = React.useState('')
    const [savedAt, setSavedAt] = React.useState(null)

    const loadedKeyRef = React.useRef(null)

    React.useEffect(() => {
      if (!visible || !active) return undefined
      // 仅在面板可见且本标签激活、且会话发生切换时读取已保存备注，避免切回标签覆盖未保存输入
      const key = `session-inspector:${sessionId ?? 'none'}`
      if (loadedKeyRef.current === key) return undefined
      loadedKeyRef.current = key
      try {
        setNote(localStorage.getItem(key) ?? '')
      } catch {
        setNote('')
      }
      setSavedAt(null)
      return undefined
    }, [sessionId, visible, active])

    const save = () => {
      try {
        localStorage.setItem(`session-inspector:${sessionId ?? 'none'}`, note)
        setSavedAt(new Date().toLocaleTimeString())
      } catch (err) {
        actions?.reportError?.(err, 'session-inspector')
      }
    }

    const botCount = Array.isArray(team?.roster?.bots) ? team.roster.bots.length : 0

    return h('div', { className: 'si-root' },
      h('div', { className: 'si-card' },
        h('div', { className: 'si-label' }, 'Active Session'),
        h('div', { className: 'si-mono' }, sessionId || '(none)'),
        h('div', { className: 'si-label' }, `Team Bots: ${botCount}`)),
      h('div', { className: 'si-card' },
        h('label', { className: 'si-label', htmlFor: 'si-note' }, 'Session Scratchpad'),
        h('textarea', {
          id: 'si-note',
          rows: 5,
          value: note,
          onChange: e => setNote(e.target.value),
          style: {
            width: '100%', boxSizing: 'border-box', padding: '8px',
            borderRadius: '8px', border: '1px solid var(--bt-line-2)',
            background: 'var(--bt-main)', color: 'var(--bt-ink)', font: 'inherit',
          },
        }),
        h('button', { type: 'button', className: 'si-btn', onClick: save }, 'Save Note'),
        savedAt ? h('div', { className: 'si-label' }, `Saved at ${savedAt}`) : null))
  }

  ctx.slot({
    name: 'sidebar.right.pane.tab',
    id: 'session-inspector',
    meta: {
      label: 'Inspector',
      icon: InspectorIcon,
      width: { min: 320, initial: 420, max: 760 },
      teamOnly: false,
    },
  }, InspectorPane)
}
```

**调试与热重载流程**：
1. 把上述两个文件放到 `<DSH_HOME>/ui-plugins/session-inspector/`（`<DSH_HOME>` 可在 **设置 → 插件** 的本地插件目录提示中查看）。
2. 打开 **设置 → 插件**，刷新或授权刚发现的本地插件。
3. 回到任意对话，点击右侧栏 `+` 按钮选择 **Inspector** 即可打开标签页。
4. 修改代码后，在 **设置 → 插件** 点击刷新/重试（由于内容哈希变化，本地 ESM 插件会重新提示确认授权，随后自动带缓存破坏参数热重载）。

### 2.6 样式、性能与安全注意事项

- **始终使用 `--bt-*` 语义变量**：如 `--bt-main`、`--bt-sidebar`、`--bt-card`、`--bt-ink`、`--bt-ink-2`、`--bt-ink-3`、`--bt-line`、`--bt-line-2`、`--bt-hover`、`--bt-active`、`--bt-accent`、`--bt-accent-ink`、`--bt-danger`、`--bt-green`、`--bt-font`、`--bt-mono`。不要写死 `#fff` / `#000`，确保在所有内置主题与深浅色模式下都自然融入。
- **CSS 净化限制**：`ctx.style()` 会剥离 `@import` 以及加载外部远程文件的 `url(...)`（如远程字体、远程背景图），所有静态资源应内联或放在插件目录内随包提供。
- **控制加载体积**：不要在插件入口同步引入巨型依赖；重型图表或编辑器库应在组件首次挂载时再动态 `import()`，配合 `pages` 字段保持桌面应用冷启动轻快。
- **不可覆盖内置 ID**：`details`、`browser`、`side`、`workspace`、`canvas`、`reader` 属于保留 ID；第三方侧边栏标签统一带 `plugin:` 前缀隔离。

---

## 3. 桌面端其他 UI 插槽与纯主题插件

### 3.1 桌面端全部宿主插槽清单（`app/ui/src/slots.js`）

除侧边栏 App 之外，桌面端 UI 运行时还开放了以下兼容插槽：

| 插槽名 | 类型 (`kind`) | 作用域 (`scope`) | 用途 |
|---|---|---|---|
| `sidebar.right.pane.tab` | `keyed` | `session` | **右侧边栏 App 标签页（核心推荐）** |
| `tool.call.toolview` | `keyed` | `session` | 自定义工具调用卡片渲染器（按工具名 `key` 匹配） |
| `conversation.chat.node` | `keyed` | `session` | 自定义对话消息节点渲染器 |
| `conversation.chat.markdown.fence` | `hoc` | `session` | 包装/增强 Markdown 代码围栏渲染 |
| `conversation.input.right` | `list` | `session` | 输入框右侧操作区（注意保持克制，不堆叠按钮） |
| `settings.section` | `list` | `root` | 设置对话框新增侧栏分区 |
| `settings.section.icon` | `list` (inline) | `root` | 设置分区图标 |
| `settings.general.item` | `list` | `root` | 设置 → 常规页追加设置行 |
| `settings.action` | `list` | `root` | 设置页操作项 |
| `shell.overlay` | `list` | `root` | 全局弹层 / 对话框覆盖层 |
| `sidebar.panellist` | `list` | `root` | 左侧栏面板列表 |
| `sidebar.entry` | `list` | `root` | 左侧栏入口项 |
| `sidebar.footer.action` | `list` | `root` | 左侧栏底部操作按钮 |
| `sidebar.settings` | `single` | `root` | 左侧栏设置入口覆盖 |
| `main` | `keyed` | `root` | 主视图页面 |

### 3.2 纯数据主题插件（无需 JS）

如果只想定制配色与视觉风格，在 `<DSH_HOME>/ui-plugins/my-theme/manifest.json` 中提供 `theme` 对象即可（无需 `entry`，也不需要代码授权）：

```json
{
  "id": "my-theme",
  "name": "Matcha Paper",
  "theme": {
    "id": "matcha-paper",
    "label": "Matcha Paper",
    "light": {
      "bg": "#f8faf5",
      "sidebar": "#eff4ea",
      "bubble": "#ffffff",
      "card": "#ffffff",
      "text": "#1b2418",
      "user": "#2f6f44",
      "userText": "#ffffff",
      "accent": "#2f6f44"
    },
    "dark": {
      "bg": "#141914",
      "sidebar": "#1b221b",
      "bubble": "#1e261e",
      "card": "#202920",
      "text": "#ebf2e8",
      "user": "#3d8b57",
      "userText": "#ffffff",
      "accent": "#52b272"
    }
  }
}
```

- `light` 与 `dark` 均需提供 8 个 `#rrggbb` 颜色键：`bg`、`sidebar`、`bubble`、`card`、`text`、`user`、`userText`、`accent`。
- 可选附加 `css` 字段（最大 `64 KB`），会经过离线 CSSOM 净化并禁止加载远程文件。

---

## 4. 服务端宿主插件（`ds-bot/plugin-sdk`）与全栈组合

当你的侧边栏 App 需要后台能力（访问本地数据、给 Bot 新增工具、监听事件、主动向 Bot 投递消息，或替换团队互斥槽位如浏览器后端）时，可以使用 `ds-bot` 公开导出的 **`ds-bot/plugin-sdk`**（以及同义别名 `ds-bot/browser-provider`）。

### 4.1 宿主插件注册方式

在 DSH / Cordis 插件的 `apply(ctx)` 中注入 `dsBotPlugins`（可选注入）并调用 `defineBotPlugin`：

```js
import { defineBotPlugin } from 'ds-bot/plugin-sdk'

export const name = 'my-dsbot-plugin'

export function apply(ctx) {
  ctx.inject?.(['dsBotPlugins'], (c) => {
    const plugins = c.get?.('dsBotPlugins') ?? c.dsBotPlugins
    if (!plugins) return

    const descriptor = defineBotPlugin({
      id: 'my-org.status-board',
      name: 'Status Board',
      description: 'Provides status tools and pairs with a Side App dashboard.',
      category: 'tools', // 'browser' | 'tools' | 'productivity' | 'dev' | 'data' | 'other'
      execution: 'trusted-worker',
      mount(host) {
        const tool = host.defineTool({
          name: 'status_board_ping',
          description: 'Return current board status.',
          parameters: { type: 'object', properties: {}, additionalProperties: false },
          async execute() {
            return JSON.stringify({ ok: true, at: new Date().toISOString() })
          },
        })
        host.registerTool(tool)
        host.addSystemPrompt('You can inspect the live Status Board with status_board_ping.')

        host.onDispose(() => {
          // 清理定时任务、连接或句柄
        })
      },
    })

    const dispose = plugins.registerPlugin(descriptor)
    c.on('dispose', () => dispose())
  })
}
```

如果开发的是浏览器互斥槽位提供方，请使用 `defineBrowserProvider(...)` 并注册到 `ctx.dsBotBrowser`（会固定 `slot: 'browser'`、提供方提示词并替换团队当前激活的浏览器后端）。

### 4.2 `mount(host)` 提供的宿主 API

| 属性 / 方法 | 说明 |
|---|---|
| `host.ctx` / `host.rt` | Cordis 上下文与 DS Bot 宿主运行时实例 |
| `host.defineTool(spec)` | 构造符合 DSH 规范的工具定义（未提供 `output` 时自动填充默认文本输出渲染器） |
| `host.registerTool(def)` | 注册团队工具并返回撤销函数；**禁止覆盖 DS Bot 核心内置工具名** |
| `host.unregisterTool(name)` | 仅允许注销本插件自己注册的工具 |
| `host.addSystemPrompt(text)` | 注入插件专属系统提示词片段（仅在 Bot 拥有该插件工具时生效） |
| `host.onDispose(fn)` | 注册卸载回调，按后进先出顺序清理 |
| `host.pluginDataDir(botId?)` | 返回隔离的插件持久化数据目录 `<botHome>/plugin-data/<pluginId>[/<botId>]` |
| `host.resolveSessionContext(execOrSessionId)` | 解析 `{ sessionId, botId, botName, roomId, roomName }` |
| `host.deliver({ text, botId \| roomId \| sessionId, mode?, silent?, requestId? })` | 主动向指定 Bot 或群聊投递消息（`mode: 'queue' \| 'steer'`，`silent: true` 仅支持 Bot 静默备注）；严格校验目标属于当前团队，禁止向任意会话转发 |

### 4.3 全栈组合：一个包同时交付 Host + Side App

只需在同一个 npm 包中同时声明 `main` 与 `dsBot.ui`：

1. `main`（例如 `./host.js`）通过 `ds-bot/plugin-sdk` 注册 Bot 工具，或通过 Cordis HTTP 路由暴露插件自己的 `/api/<plugin-slug>/...` 接口（务必复用宿主鉴权与工作区路径边界校验）。
2. `dsBot.ui`（例如 `./ui/side-app.js`）注册 `sidebar.right.pane.tab` 插槽，界面内请求同源接口并响应 `sessionId`、`visible`、`active`。
3. 如需让工具触发侧边栏视图，也可以在工具返回值中给出明确引导或结合 `actions` 在桌面端交互。

### 4.4 插件安全模型（Host 与 UI 共通）

- **执行等级（Execution Tiers）**：`data`、`declarative`、`sandboxed-ui`、`trusted-worker`。真实运行宿主代码的 DSH Bundle 强制要求归类为 `trusted-worker`，不能伪装为低权限等级。
- **同意指纹（Consent Fingerprint）**：基于内容哈希、版本、执行等级、声明能力与槽位生成；任何升级或内容变动都会使旧授权失效并要求重新确认。
- **Kill-list 熔断**：注册表内嵌的 Kill-list 在离线本地缓存下生效，命中后同时阻断已运行实例与未来激活。
- **环境变量净化**：子进程 MCP / 插件启动时不会继承宿主的敏感环境变量，需要凭据时统一通过 `$DSH_SECRET_<NAME>` 占位符注入。

---

## 5. 其他扩展方式速览

如果你的需求不需要自定义桌面 UI，往往有更轻的官方扩展层可用：

### 5.1 运行期团队能力（Capabilities：MCP / Skill / Pack）

无需打包发布或重启引擎，Bot 或用户可在运行期直接通过 `save_capability` / `attach_capability` 或 **设置 → 能力** 创建和挂载：
- `kind: 'mcp'`（`stdio` 或 `streamable-http`）：本地 `stdio` MCP 必须经用户在设置页审批后才会挂载；支持在 `env` / `args` / `headers` / `url` 中使用 `$DSH_SECRET_<NAME>` 引用密钥。
- `kind: 'skill'`：内联技能说明。
- `kind: 'pack'`：将多个 MCP 与 Skill 打包为一键挂载组合。

### 5.2 团队连接器（Connectors）

面向全团队复用的外部 SaaS MCP（如 GitHub、邮件、Slack、Notion 或自定义 HTTP/stdio MCP），通过 **设置 → 连接器** 统一配置 OAuth 或密钥，并支持按 Bot 粒度关闭（`offFor`）与只读策略门控。

### 5.3 自定义本地 Agent CLI（ACP）

如果你已有遵循 ACP 协议的本地命令行 Agent，可在 **设置 → 模型与 Agent** 中新增自定义本地 Agent，使任意 Bot 直接路由到该 CLI 执行回合，同时继续复用 DS Bot 的团队工具与审批流。

### 5.4 插件注册表与分发

可通过远程注册表 JSON（Registry Schema v1）分发 DSH Bundle、MCP 插件与元数据，用户在 **设置 → 插件** 或通过 `plugin_manager` 工具浏览、安装、启用与卸载（所有变更操作均受人工审批门控）。

更多底层字段、Schema 转换规则（`plainToolSchema`）、工作目录规范与恢复流程，请参阅 [DS Bot Plugin & Extension Development Reference](plugin-development.md) 与 [Bot 插件体系设计](plans/2026-11-22-bot-plugins.md)、[Side App 工作台设计](plans/2026-11-25-side-app-workbench.md)。
