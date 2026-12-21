# DS Bot Plugin Developer Guide (Side Apps & Extensions)

This guide is for third-party developers extending **DS Bot Desktop** and the **DS Bot Host**. Its centerpiece is building **Side App** plugins for the unified right-hand panel, alongside host-side native plugins (`ds-bot/plugin-sdk`), theme plugins, standard DSH Web `dsh.client` compatibility, live capabilities (MCP / Skill / Pack), team connectors, and custom local agent CLIs.

- Machine-oriented engineering reference: [DS Bot Plugin & Extension Development Reference](plugin-development.md)
- Visual & token standard: [UI Design Standard](design/ui-standard.md)
- Security trust boundaries: [Security Model](../SECURITY_MODEL.md)
- 中文版本：[DS Bot 插件开发指南](plugin-guide.zh.md)

---

## 1. Choosing the Right Extension Surface

Pick the narrowest layer that fits your goal. **Hard rule: never patch DeepSeek Harness (`@deepseek-ai/dsh*`) internals.** Build strictly on documented slots, SDK exports, and runtime capabilities.

| Goal | Recommended Surface | Entry / Contract | Activation |
|---|---|---|---|
| **Add a custom right-panel Side App tab** | Desktop UI plugin (local folder or npm `dsBot.ui`) | Register the `sidebar.right.pane.tab` slot | Hot-reloadable via **Settings → Plugins** (local code requires explicit user consent) |
| **Side App UI + backend tools / HTTP routes** | Full-stack npm / DSH Profile Bundle | `package.json` with both `main` and `dsBot.ui` | Active once bundle is enabled |
| **Reuse an existing DSH Web client plugin** | Standard DSH Web plugin (`dsh.client`) | `package.json` `dsh.client.platform: "web"` + `exports["./client"]` | Automatically lazy-loaded via desktop compatibility bridge |
| **Custom color theme (no JS)** | Data-only theme plugin | `<DSH_HOME>/ui-plugins/<slug>/manifest.json` | Hot-reloadable (no code consent needed; offline CSSOM-sanitized) |
| **Register Bot tools, prompts, delivery, or browser slot backend** | Host native plugin (`ds-bot/plugin-sdk`) | `defineBotPlugin` / `defineBrowserProvider` + `ctx.dsBotPlugins` | Gated by execution tier, consent fingerprint, and kill list |
| **Attach runtime MCP / Skill / Pack to Bots** | Live Team Capabilities | `save_capability` / `attach_capability` or **Settings → Capabilities** | Next turn (`stdio` MCP requires user approval) |
| **Share OAuth / API SaaS across the team** | Team Connectors | **Settings → Connectors** | Immediate after sign-in / secret setup |
| **Route Bots to an external ACP CLI** | Custom Local Agent CLI | **Settings → Models & Agents** | Next turn |

---

## 2. Core Guide: Building a Side App Plugin

### 2.1 Architecture & Public vs. Internal Boundaries

DS Bot Desktop renders a single unified right-hand panel (`BotPanel`) whose top tab strip (`PanelStrip`) holds Bot details, the built-in browser, side chats, workspace files/terminal, built-in file Side Apps (Canvas and Reader), and third-party Side App plugin tabs.

Key runtime boundaries to know up front:

- **Public extension API vs. internal registry**:
  - The **public third-party Side App extension point** is the desktop UI runtime slot **`sidebar.right.pane.tab`** (`app/ui/src/slots.js`). Desktop automatically bridges every entry registered on that slot into the unified Side App registry via `app/ui/src/lazy-client/right-plugin-bridge.js` (`syncPluginSideApps`) under the tab ID `plugin:<id>`, exposing it in the right panel's `+` menu and tab strip.
  - The internal file-app registry (`ds-bot/src/client/side-apps.js`: `registerSideApp` / `attachSideAppView`, used by built-in Canvas & Reader with an 8-tab file cap) is **not** exported in `ds-bot/package.json#exports`. Third-party plugins should always target `sidebar.right.pane.tab` instead of deep internal imports.
- **Width & responsive layout rules**:
  - The panel always reserves at least **`420px`** for the conversation column (`SIDE_MIN_CHAT = 420`). On narrow viewports where that room is unavailable, the panel automatically switches to full-width overlay mode (`data-overlay`).
  - You can provide preferred width hints via `meta.width` (`{ min, initial, max }`), clamped safely by the panel.
- **Standalone Desktop vs. DSH Plugin mode**:
  - **DS Bot Desktop** supports local `<DSH_HOME>/ui-plugins/` drop-ins, profile bundle `dsBot.ui`, and standard DSH Web `dsh.client` plugins.
  - **DSH Desktop / DSH Web plugin mode** uses DSH's own web frontend; if you need one frontend to run in both DSH Web and DS Bot Desktop, ship a standard `dsh.client` bundle (Path C below).

### 2.2 Three Discovery & Distribution Paths

The desktop engine (`app/engine/ui-plugins.js`) discovers UI plugins and serves them through `/api/ui-plugins/manifest` and `/api/ui-plugins/files/<id>/...`:

#### Path A: Local Drop-in Folder (Fastest for Local Development)

Create `<DSH_HOME>/ui-plugins/<folder>/` with a `manifest.json` (or `package.json`) and an ESM `.js` / `.mjs` entry.

`manifest.json` fields:

| Field | Type | Required | Description |
|---|---|---|---|
| `id` | `string` | No | Short slug (defaults to folder name); must match `/^[a-z0-9][a-z0-9._-]{0,63}$/i`. Runtime ID becomes `local:<id>` |
| `name` | `string` | No | Display name (defaults to folder name) |
| `version` | `string` | No | Optional version used for status & kill-list checks |
| `entry` | `string` | `entry` or `theme` | Relative path to `.js` or `.mjs` inside the plugin folder (no traversal, absolute paths, or escaping symlinks) |
| `pages` | `string[]` | No | Lazy page activation triggers (empty array activates once the app finishes initial paint; supports page IDs such as `'classic-chat'` or `'settings'`) |
| `inject` | `string[]` | No | UI runtime service names required before `apply(ctx)` runs |
| `theme` | `object \| string` | `entry` or `theme` | Inline theme definition or relative `.json` path (see §3.2) |

> **Security gate**: Local drop-in ESM code plugins **fail closed**. On first discovery—and whenever any file change alters the plugin's `contentHash`—loading is blocked until the user explicitly approves it in **Settings → Plugins** (stored in `<botHome>/ui-plugin-consent.json`). Static file serving enforces Host session auth, realpath containment, and an allowlisted MIME set (`.js`, `.mjs`, `.css`, `.json`, `.svg`, `.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.woff`, `.woff2`, `.ttf`).

#### Path B: npm / DSH Profile Bundle with `dsBot.ui` (Recommended for Distribution)

Add `dsBot.ui` to an enabled DSH/Bot profile bundle's `package.json`:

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

Shorthand `"dsBot": { "ui": "./ui/side-app.js" }` is also supported. This lets a single npm package ship both host-side backend logic and a desktop Side App UI (still checked against the kill list).

#### Path C: Standard DSH Web `dsh.client` Compatibility Bridge

If an enabled third-party package omits `dsBot.ui` but declares standard DSH Web metadata (`"dsh": { "client": { "platform": "web" } }` and `"exports": { "./client": "./client.js" }`), DS Bot Desktop automatically lazy-loads `app/ui/src/dsh-client-bridge.js`:

- Bridges `--dsw-*` design tokens to DS Bot's `--bt-*` variables;
- Exposes a Cordis-compatible `dshCtx` (`slots`, `locale`, `connection`, `remote`, `theme`, `layout`, `uiSession`, `sessions`, `workspaces`, `effect`, `inject`, `plugin`, `on`/`once`/`emit`);
- Incurs zero cold-start bundle bytes when no `dsh-client` plugin is present.

### 2.3 The `apply(ctx)` Runtime Contract

Export an `apply(ctx)` function (named or default export; sync or async; may return a cleanup function):

```js
export function apply(ctx) {
  // Register slots, styles, services, or effects
  return () => {
    // Optional extra teardown (resources registered via ctx are auto-disposed)
  }
}
```

Every registration made through `ctx` (`app/ui/src/plugin-runtime.js`) is tracked and automatically disposed in reverse order on unload, deactivation, error, or hot reload:

| Member | Description |
|---|---|
| `ctx.id` / `ctx.retryCount` | Full plugin ID (e.g. `local:session-inspector`) and retry counter |
| `ctx.get(name)` / `ctx.has(name)` | Read shared UI services. Built-in services: `react`, `slots`, `locale`, plus lazily prepared `uiSession`, `sessions`, `workspaces` |
| `ctx.provide(name, value)` | Provide a service to other UI plugins; returns a disposer |
| `ctx.slot(spec, Component)` | Register a UI slot (shorthand for `ctx.slots.register`) with auto-disposal |
| `ctx.slots.inject(slotName, cb)` | Run a callback when a slot is declared (supports disposer or generator) |
| `ctx.style(cssText)` | Mount plugin CSS through an **offline CSSOM sanitizer** (strips `@import` and remote `url(...)` loads) via `document.adoptedStyleSheets`, auto-removed on dispose |
| `ctx.theme(id, themeDef)` | Register a color theme (CSS-sanitized) |
| `ctx.shape(id, shapeDef)` | Register a shape preset |
| `ctx.effect(fn)` | Run a side effect and track its returned cleanup function |

> **Do not bundle your own copy of React.** Use `const React = ctx.get('react')` (`createElement`, `Fragment`, `useState`, `useEffect`, `useLayoutEffect`, `useMemo`, `useCallback`, `useRef`, `useSyncExternalStore`) to avoid duplicate-React Hook errors and keep plugins lightweight.

### 2.4 Registering `sidebar.right.pane.tab` & Component Props

Register your Side App tab on `sidebar.right.pane.tab`:

```js
ctx.slot({
  name: 'sidebar.right.pane.tab',
  id: 'task-notes', // Panel tab ID becomes "plugin:task-notes"
  meta: {
    label: 'Task Notes',        // string or () => string
    icon: NotesIcon,            // optional React SVG icon (14–16px, stroke="currentColor"); falls back to FileIcon
    width: { min: 320, initial: 460, max: 840 }, // optional panel width constraints
    teamOnly: false,            // optional: true hides the tab in Classic Agent mode
  },
}, TaskNotesPane)
```

What DS Bot Desktop wires automatically:

1. **Menu entry**: Appears in the right panel's `+` menu and DetailsDrawer menu.
2. **Tab management**: Opens as a closable tab (`closable: true`) inside `PanelStrip` with shared panel resizing.
3. **Fault isolation**: `WorkspacePaneBody` wraps your component in `SlotErrorBoundary`. Render crashes stay isolated to your tab with a built-in Retry action.

Your component receives these **5 props**:

| Prop | Type | Meaning |
|---|---|---|
| `sessionId` | `string \| null` | Active conversation session ID (Bot DM, group chat, or Classic session) |
| `team` | `object` | Live team snapshot / store facade (`roster`, Bots, rooms, etc.) |
| `actions` | `object` | DS Bot client actions (`openFile`, `openFiles`, `openBrowser`, `browserOpenUrl`, `reportError`, etc.) |
| `visible` | `boolean` | `true` only when the right panel is open **and** this plugin tab is currently selected (`WorkspacePaneBody` currently passes `panelVisible && activeTab === 'plugin:<id>'` to both `visible` and `active`) |
| `active` | `boolean` | Whether this plugin tab is currently visible and selected (currently identical to `visible`) |

**Lifecycle best practices**:
- Gate polling, timers, and expensive subscriptions on `visible && active`. Both are `false` when another right-panel tab is selected, not only when the panel is hidden. The host keeps the tab mounted (`hidden`), so React state survives a tab switch — do not reload saved drafts on every `visible` / `active` rising edge.
- Cancel in-flight async work when `sessionId` changes (`AbortController` or cancellation flag).
- Talk to host routes over same-origin relative `fetch('/api/...')` so the authenticated desktop session cookie applies automatically.

### 2.5 Minimal Zero-Build Starter Example

Drop these two files into `<DSH_HOME>/ui-plugins/session-inspector/` with no build step required.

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

**Local dev & hot-reload workflow**:
1. Save both files under `<DSH_HOME>/ui-plugins/session-inspector/`.
2. Open **Settings → Plugins**, refresh, and approve the newly discovered local plugin.
3. Return to any conversation and click `+` in the right panel to open **Inspector**.
4. After editing code, reload/retry from **Settings → Plugins** (content-hash drift prompts re-approval for local code plugins, then cache-busts and reloads cleanly).

### 2.6 Styling, Performance & Security Guidelines

- **Use `--bt-*` semantic tokens exclusively** (`--bt-main`, `--bt-sidebar`, `--bt-card`, `--bt-ink`, `--bt-ink-2`, `--bt-ink-3`, `--bt-line`, `--bt-line-2`, `--bt-hover`, `--bt-active`, `--bt-accent`, `--bt-accent-ink`, `--bt-danger`, `--bt-green`, `--bt-font`, `--bt-mono`) so your Side App adapts to every theme and light/dark mode.
- **No remote CSS fetches**: `ctx.style()` strips `@import` and remote `url(...)` references; bundle local assets inside your plugin folder.
- **Stay lazy**: Dynamically `import()` heavy chart/editor libraries inside your component rather than at top level, and declare `pages` when your plugin only applies to specific screens.
- **Reserved IDs**: Built-in panel IDs (`details`, `browser`, `side`, `workspace`, `canvas`, `reader`) cannot be overridden; plugin tabs are namespaced as `plugin:<id>`.

---

## 3. Other Desktop UI Slots & Data-Only Themes

### 3.1 All Host UI Slots (`app/ui/src/slots.js`)

| Slot Name | Kind | Scope | Purpose |
|---|---|---|---|
| `sidebar.right.pane.tab` | `keyed` | `session` | **Right-hand Side App tabs (recommended primary surface)** |
| `tool.call.toolview` | `keyed` | `session` | Custom tool-call renderer cards (keyed by tool name) |
| `conversation.chat.node` | `keyed` | `session` | Custom chat message node renderer |
| `conversation.chat.markdown.fence` | `hoc` | `session` | Wrap/enhance Markdown fenced code blocks |
| `conversation.input.right` | `list` | `session` | Composer right action area (keep minimal) |
| `settings.section` | `list` | `root` | Add a Settings section |
| `settings.section.icon` | `list` (inline) | `root` | Settings section icon |
| `settings.general.item` | `list` | `root` | Add a row to **Settings → General** |
| `settings.action` | `list` | `root` | Settings page action item |
| `shell.overlay` | `list` | `root` | Global modal / overlay |
| `sidebar.panellist` | `list` | `root` | Left sidebar panel list |
| `sidebar.entry` | `list` | `root` | Left sidebar entry |
| `sidebar.footer.action` | `list` | `root` | Left sidebar footer action |
| `sidebar.settings` | `single` | `root` | Left sidebar settings trigger override |
| `main` | `keyed` | `root` | Main content view |

### 3.2 Pure JSON Theme Plugin (Zero JS)

Place a `manifest.json` under `<DSH_HOME>/ui-plugins/my-theme/` with `theme` only (no `entry`, no code consent required):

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

Both `light` and `dark` require all 8 `#rrggbb` keys (`bg`, `sidebar`, `bubble`, `card`, `text`, `user`, `userText`, `accent`). An optional `css` string (max `64 KB`) is offline CSSOM-sanitized and blocked from loading remote files.

---

## 4. Host Native Plugins (`ds-bot/plugin-sdk`) & Full-Stack Bundles

When your Side App also needs backend tools, prompts, proactive Bot delivery, persistent server storage, or an exclusive team slot (such as `browser`), import from **`ds-bot/plugin-sdk`** (or its alias `ds-bot/browser-provider`).

### 4.1 Registering a Host Plugin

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
          // Release timers, sockets, or handles
        })
      },
    })

    const dispose = plugins.registerPlugin(descriptor)
    c.on('dispose', () => dispose())
  })
}
```

For browser slot providers, use `defineBrowserProvider(...)` and register on `ctx.dsBotBrowser`.

### 4.2 `mount(host)` API Reference

| Member | Description |
|---|---|
| `host.ctx` / `host.rt` | Cordis context and DS Bot host runtime |
| `host.defineTool(spec)` | Build a DSH tool definition (fills a default text output renderer if `output` is omitted) |
| `host.registerTool(def)` | Register a team tool and return an unregister disposer; **cannot override built-in DS Bot core tools** |
| `host.unregisterTool(name)` | Unregister a tool owned by this plugin |
| `host.addSystemPrompt(text)` | Inject a plugin-scoped system prompt section (active only for Bots that have the plugin's tools) |
| `host.onDispose(fn)` | Register LIFO teardown callbacks |
| `host.pluginDataDir(botId?)` | Isolated storage path under `<botHome>/plugin-data/<pluginId>[/<botId>]` |
| `host.resolveSessionContext(execOrSessionId)` | Resolve `{ sessionId, botId, botName, roomId, roomName }` |
| `host.deliver({ text, botId \| roomId \| sessionId, mode?, silent?, requestId? })` | Deliver a message to a team Bot or group (`mode: 'queue' \| 'steer'`, `silent: true` for Bot notes only); strictly confined to sessions owned by the current Bot team |

### 4.3 Pairing Host + Side App in One Package

Combine `"main": "./host.js"` and `"dsBot": { "ui": { "entry": "./ui/side-app.js", ... } }` in one `package.json`:
1. The host module registers Bot tools and/or authenticated HTTP routes under its own namespace (enforcing workspace boundary checks on any file access).
2. The `dsBot.ui` module registers a `sidebar.right.pane.tab` panel that talks to those routes over same-origin `fetch()` and reacts to `sessionId`, `visible`, and `active`.

### 4.4 Security Model Summary

- **Execution Tiers**: `data`, `declarative`, `sandboxed-ui`, `trusted-worker`. Executable DSH bundles must declare `trusted-worker`.
- **Consent Fingerprints**: Computed over content hash, version, tier, capabilities, and slot; any drift invalidates prior consent.
- **Kill-list Circuit Breaker**: Offline-first local cache fed by registry kill lists stops both running instances and future activations.
- **Environment Scrubbing**: Child MCP/plugin processes do not inherit sensitive host env vars; pass credentials strictly via `$DSH_SECRET_<NAME>`.

---

## 5. Other Extension Layers at a Glance

- **Live Team Capabilities (`save_capability` / `attach_capability`)**: Author runtime `mcp` (`stdio` with user approval, or `streamable-http`), inline `skill`, or `pack` bundles per Bot with `$DSH_SECRET_*` secret references.
- **Team Connectors (**Settings → Connectors**)**: Shared OAuth / API-key MCP integrations (GitHub, Mail, Slack, Notion, custom HTTP/stdio) with per-Bot `offFor` masks and optional `readOnly` gates.
- **Custom Local Agent CLIs (**Settings → Models & Agents**)**: Route any Bot to an external ACP-compatible CLI while retaining DS Bot's team tools and approval flow.
- **Plugin Registry & `plugin_manager`**: Distribute DSH bundles and MCP presets via Registry Schema v1 catalogs; all install/enable/remove mutations require human approval.

For low-level schemas (`plainToolSchema`), workspace storage conventions, and internal runtime details, see [DS Bot Plugin & Extension Development Reference](plugin-development.md), [Bot Plugin Architecture](plans/2026-11-22-bot-plugins.md), and [Side App Workbench Design](plans/2026-11-25-side-app-workbench.md).
