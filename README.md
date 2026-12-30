<p align="center"><a href="https://dsbot.app"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/logo-dark.svg"><img src="docs/images/logo.svg" alt="DS Bot" width="260"></picture></a></p>

# DS Bot

**Website: [dsbot.app](https://dsbot.app)** · English | [中文](README.zh.md) · [Docs](docs/README.md) · [Vision](docs/vision.md) · [Known issues](docs/known-issues.md) · [Contributing](CONTRIBUTING.md)

![version](https://img.shields.io/badge/version-v0.4.15-blue) ![DSH](https://img.shields.io/badge/DSH-0.4.0--rc.1-4D6BFE) ![license](https://img.shields.io/badge/license-Apache_2.0-green)

DS Bot is an open-source project built on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH), available as a standalone desktop app or as a DSH plugin. It turns DSH into a team of long-lived bots that you create, talk to and work with.

## Sponsors

<table>
<tr>
<td width="180" align="center"><a href="https://modelgo.ai/?utm_source=dsbot&utm_medium=sponsorship&utm_content=readme&campaign_id=dsbot&ad_group_id=readme"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/sponsors/modelgo-dark.svg"><img src="docs/images/sponsors/modelgo.svg" alt="ModelGo" width="150"></picture></a></td>
<td>ModelGo is an all-in-one AI model platform for developers, teams, and enterprises. Access popular models like Claude, GPT, Gemini, and DeepSeek, along with the latest image, audio, and video models. Sign up to get 47% off DeepSeek V4.1 Flash, plus a bonus of up to $25 on your first top-up. Sign up now: <a href="https://modelgo.ai/?utm_source=dsbot&utm_medium=sponsorship&utm_content=readme&campaign_id=dsbot&ad_group_id=readme">ModelGo website</a></td>
</tr>
</table>

<h2></h2>

![Say one sentence to Chief, and it sets up the bots and the group chat](docs/images/team.png)

## Install

**Desktop app (Windows, macOS, Linux)**

The desktop app bundles a pinned DSH, so you do not need to install DSH first. Download the package for your system from [dsbot.app](https://dsbot.app) or [Releases](https://github.com/Fei-Craft/DS-Bot/releases/latest), open it, and configure a model in Settings (it can also copy your existing bot team from DSH).

If your OS warns about an unsigned app: on Windows select **More info** → **Run anyway**; on macOS open **System Settings** → **Privacy & Security** and select **Open Anyway**.

**As a plugin in DSH**

First install DSH and configure at least one model in it. DS Bot uses the models from DSH.

- **DSH Desktop**: In the sidebar, select **Plugins** → **Add plugin**, enter `ds-bot` (in mainland China, set **Registry** to **Mainland China mirror**), then select **Install** and **Enable now**.
- **DSH Web** (needs Node.js 24.22.3+ or 26.13.1+, and pnpm):

```sh
npx @deepseek-ai/dsh@0.4.0-rc.1 plugin --profile web add ds-bot
npx @deepseek-ai/dsh@0.4.0-rc.1 web
```

**Docker (NAS, Linux server)**

See [`docker/README.md`](docker/README.md).

## Setup

The easiest way to set up other bots and group chats is to just talk to your Main Bot.

**Settings** opens the full settings view starting on **Overview** (items needing attention, your team, and last 7 days' usage), with an input bar at the top where you can search or say what you want to change in your own words, see every change listed, and apply or undo them together. Prefer a minimal bar? Turn off **Always open full settings** under **Settings → General**, or press `⌘K` / `Ctrl+K` from any page to jump straight to a setting, bot, group chat, or model. **General** switches between **General** and **Shortcuts** tabs, while other multi-section domains scroll as one page with top anchors:

- **Account**: DS Bot Cloud Account and DSH account
- **General** & **Appearance** (General · Shortcuts; live preview, 8 UI languages, themes, layout and motion)
- **Models**: Providers · Local agents · Bot models · DeepSeek services
- **Team**: Bots · Group chats · Scheduled tasks
- **Connect**: Connectors · IM · Phone · API
- **Tools**: Computer use · Browser · Capabilities · Secrets · Web search
- **Plugins**: Built-in plugins (such as Bot Browser), plugin catalog, and UI/theme extensions
- **Usage** & **About DS Bot** (includes **Privacy** and **Feedback**)

In the standalone desktop app, you can sign in to a **ChatGPT** or **SpaceXSI** plan for bot models without an API key (requires OS-backed secure storage). Open **Settings → Models → Providers**, choose **OpenAI** or **SpaceXSI Plan** (or add it under **Add a provider**), and sign in. See [Models](ds-bot/README.md#models) for details.

> **Note on web search and fetch**: DS Bot selects its `auto` providers (`web-search-auto` and `web-fetch-auto`) for the whole profile. If you disable either one, select another registered provider in that profile too. See [Web search](ds-bot/README.md#web-search) and the [recovery steps](docs/known-issues.md#web-search-fails-everywhere-after-turning-off-web-search-auto).

## Features

### Bot

Each bot is a long-lived identity with one continuous conversation—no session lists or manual session switching. When context fills up, DS Bot condenses or rolls to a fresh part automatically while earlier history stays readable and searchable. Come back after a long break with something new, and the Bot opens a fresh part by itself; go on with earlier work, and it stays where it is (8 hours by default, in **Settings → General → Advanced**). Each bot keeps its own saved profile (model, thinking level, instructions, working folder and permission preset), separate from the host's DSH profile.

**Work mode** defaults to **Work directly**. Select **Router** on a built-in model Bot to keep talking while independent tasks run in separate Worker Sessions. Confirming a mode change starts a fresh part and keeps earlier history. In **Settings → General → Workers**, choose a team default and name profiles for different models or local agents. A Bot can override the default.

Each Worker runs in a separate DSH Session. A local agent profile uses the CLI's own session through the existing adapter; follow-ups continue that task rather than sharing the Router's history. Up to 4 Workers per Bot and 8 per team run at once. Additional work queues until a slot opens. A single batch accepts 2–16 tasks; split larger batches. Starting a new chat part does not cancel work or change who receives the result.

Use the island above the chat or **Details → Workers** to inspect, revise or stop one task. All active tasks and the latest 25 results are available immediately; choose **Load more** for older results. In a private chat, ordinary results appear under the latest turn when they arrive, without another model call. A Worker can ask the Router for a decision, and the Router can summarize a batch once all results arrive. Work started in a group returns to that group. File measurements verify the write, not the Worker's conclusions.

Type `/new-part` when a bot is idle to start a clean context without a handoff note (in a group chat, `/new-part` resets all idle members or `/new-part @Bot` targets specific ones; chat history, group notice, shared to-dos, scheduled tasks, and long-term memory stay intact). `/new-part` is not offered in IM. In the phone app, type `/new-part` in a Bot's own chat, or Start a new part in Bot details; a group's `/new-part` is run from the computer. All other messages to a bot continue its active conversation; assign unrelated work to separate bots or groups.

Each bot can have its own working folder, extra folders, and permission preset—just tell it when to switch folders. Slow shell commands move to native background jobs automatically, new messages queue or steer cleanly while a bot is busy, and you can delegate parallel work across multiple bots or type `/side` to ask a side question. Bots also maintain long-term memory, render interactive charts/tables/forms in replies, run scheduled tasks (`/scheduled-task` opens a chat's tasks), and can be organized into collapsible sidebar sections.

![Bot details: model, memory, usage](docs/images/details.png)

### Main bot

The Main Bot is your chief. It has elevated rights to create and manage other bots and group chats (only you delete bots or change Main Bot status). A new team starts with a Main Bot named **Chief**—talk to it whenever you want to build out your team or ask how something works.

You can rename Chief or change its avatar in **Settings → Team → Bots** without changing its Main Bot role.

### Group chats

Every group chat has an admin that answers your messages by default. Type `@Name` in your message to call a member directly, or use **+ → Reference a chat** to attach another chat as context. In a Bot's own group reply, `@Name` is display-only—Bots assign in-group tasks with `delegate_work` (and from outside a group, call `post_to_group` with `intent: "request"`).

Select a group in **Settings → Team → Group chats** to set or remove its avatar. Without a photo, the group shows its members' avatars.

When you mention several members in one message, they run in parallel and report progress. Members share a group memory, working folder, task board (`group_task`), and to-do list (`group_todo`). For larger projects, a group can run a **Goal** (`/goal`): the admin aligns with you on completion criteria, splits the work into stages, and verifies evidence before moving on.

Each bot keeps a separate conversation history per group apart from its private chat with you. Because a bot's first turn in a new group includes a short brief from its private chat, ask bots to post project updates and task assignments inside the relevant group to keep project context together.

![Group chat: the admin, Chief, hands the work to Writer and Coder](docs/images/group.png)

### Private bot

Turn on **Private** in a bot's settings and assign it a separate working folder for sensitive work. Other bots cannot read its folder, memory or chat history, and sending messages out or writing outside its folder requires your approval. Even after deletion, its records and folder stay protected until you release them in Settings.

A private bot cannot be a Main Bot or join group chats. This isolates it from other bots in your team, not as an OS sandbox: shell and network access still apply, and its model provider receives the conversation.

### Local agents

Connect coding-agent CLIs already installed on your computer directly as bots—including Claude Code, Codex CLI, Cursor CLI, GitHub Copilot, Devin CLI, OpenCode, Gemini CLI, Antigravity, Kimi CLI, Kilo CLI, Kiro CLI, Qwen Code, and more (24 built-in CLIs plus custom CLIs). A local-agent bot uses the CLI's own sign-in, plan, models, tools and context, while still participating in private chats, group chats, handoffs and memory.

Because it uses the CLI's own tools, shared capabilities and connectors in DS Bot are not passed into it, and switching between model and local-agent modes starts a fresh conversation part. Only CLIs that reject MCP servers altogether run without team tools. Note that Cursor CLI saves the last chosen model as its own global default (`~/.cursor`); keep **CLI default** if you do not want to change your terminal default.

### Browser

Each bot has its own isolated browser with separate logins, and in the desktop app can import cookies and supported `localStorage` from files or local browsers (including Chrome/Edge, Safari, Brave, Arc, Firefox and Zen). **Bot Browser** is built in and enabled by default; in **Settings → Plugins** you can toggle it off (falling back to read-only sidebar `read_browser`/`open_browser`) or add another browser plugin, and **Settings → Tools → Browser** manages per-site action grants. Posting, uploading, downloading and deleting require approval unless preauthorized; logins, CAPTCHAs and payments hand control back to you.

In the desktop app, Bot Browser shares the embedded sidebar panel (keeping `read_browser`/`open_browser` available). In DSH Desktop plugin mode (without the desktop app CDP relay), Bot Browser runs in an external Chromium window and hides sidebar `read_browser`/`open_browser` until toggled off; DSH Web has no embedded browser panel. Only the desktop app persists panel sign-ins across restarts and supports cookie import.

### Computer use

Enable **Settings → Tools → Computer use** to let bots operate desktop apps within your limits. Set a per-bot access level (view only, background, or foreground) and allowed apps, with an on-screen indicator to pause or take over at any time; sensitive apps such as system settings and password managers are never granted.

All bots share your desktop, so only one bot can hold an app or the foreground pointer at a time. On Windows, Chrome/Electron apps often need **foreground** and elevated apps cannot be controlled; macOS requires macOS 14+ with Accessibility and Screen Recording permissions; Linux supports X11 (Wayland is limited).

### Connectors, capabilities and plugins

- **Settings → Extensions → Connectors**: Connect GitHub, X, Gmail, QQ Mail, 163 and other mailboxes, and remote MCP servers (OAuth browser sign-in or static headers/keys), or import configs from Claude Desktop, Cursor and VS Code. Credentials stay in encrypted/protected secrets (`Settings → Tools → Secrets`, including optional 1Password CLI integration), and outbound emails require confirmation by default.
- **Settings → Tools → Capabilities**: Manage shared MCP servers, skills and packs for the team. Each bot can set an item to **Always on** (loaded every turn), **In catalog** (listed in a compact index and loaded on demand via `use_pack` / `drop_pack`), or **Off**. Local commands added by a bot require your approval before they run.
- **Settings → Extensions → Plugins**: Manage built-in plugins (such as Bot Browser), browse the plugin catalog, and enable UI or theme extensions. See [`docs/plugin-development.md`](docs/plugin-development.md).
- **Code Mode**: Bots combine tool calls in one script, and tools they rarely need are looked up on demand. It is on by default (**Layered**); each Bot can use another mode or **Off**. To turn it off for every Bot without a mode of its own, set `config.codeMode.enabled: false` on the active profile's `bot` row (`cordis.patch.yml`) and restart. See [`docs/plans/2026-12-21-code-mode-v3.md`](docs/plans/2026-12-21-code-mode-v3.md).

### Web search & DeepSeek services

- **Web search & fetch**: The `auto` providers (`web-search-auto` and `web-fetch-auto`) use the asking conversation's own model route and key (never borrowing another route's key), try DeepSeek's official Search API on matching routes, and fall back to keyless search and tiered HTTP/browser fetch. To use DeepSeek's official Search and Fetch APIs across all models, turn on **Use the new Web Search API** under **Settings → Tools → Web search**.
- **DeepSeek services** (**Settings → Models → DeepSeek services**): With a DeepSeek API key in **Settings → Models → Providers**, you can independently opt into document/image OCR (`read_document`), DeepSeek text-to-speech, and DeepSeek dictation for any model. Each switch is off by default and billed to your own API key.

### Office files

Bots can create, inspect and edit Word (`.docx`), PowerPoint (`.pptx`) and Excel (`.xlsx`) files directly, and render pages to images to verify layout. The desktop app ships the full offline runtime; DSH Web can inspect and edit existing documents, while creating from scratch and page rendering require the desktop app or DSH Desktop.

### Local API & MCP

Other agents on this computer (Claude Desktop, Cursor, Codex, Antigravity, or your own scripts) can call your Bots and group chats through the unified local API gateway. Open **Settings → Connect → API**, turn it on (off by default, bound to `127.0.0.1:17830`), and create scoped, revocable Bearer tokens. Each token is shown once and stored as a salted hash; private Bots stay excluded unless explicitly confirmed per token.

The gateway serves versioned `/v1/*` REST + SSE endpoints, Streamable HTTP MCP (`/mcp`), an optional OpenAI-compatible adapter (`/compat/openai/v1/*`), and the `ds-bot` CLI (`ds-bot mcp` stdio bridge, `ds-bot send`, `ds-bot bots`, `ds-bot groups`, `ds-bot run`, `ds-bot event`, `ds-bot health`, `ds-bot doctor`, `ds-bot repair-session`). Existing `mcp.json` setups and `npx -p ds-bot ds-bot-mcp` commands migrate automatically. See the [design](docs/plans/2026-11-21-external-api.md).

### Mobile app & browser remote

Control your running bot team from iOS, Android, or a browser over an end-to-end encrypted link (Noise IK)—either through a Relay Server (outbound only, no public IP or open ports) or over direct transports (LAN, Tailscale, SSH tunnel). Open **Settings → Connect → Phone**, enable phone access, and scan the QR code in the mobile app (Android APK in [Releases](https://github.com/Fei-Craft/DS-Bot/releases/latest); see [`mobile/README.md`](mobile/README.md) for iOS).

For **browser remote (preview)**, pick **Open in a browser** or **Copy browser link** on the same pairing screen to use the mobile interface without installing an app; remove it from the paired-device list to revoke access. Browser storage is AES-GCM encrypted with a non-extractable key in IndexedDB, but the browser still executes the Relay Server's page—only use a trusted server (sensitive operations require the phone app or computer, and there are no background notifications). Self-hosted relay deployment (`mobile/` `npm run export:web` + `DSBOT_LINK_WEB_DIR`) and security limits are in [`link/README.md`](link/README.md) and [`docs/plans/2026-11-17-web-remote.md`](docs/plans/2026-11-17-web-remote.md).

### IM

In **Settings → Connect → IM**, link any bot or group chat to WeChat, Feishu, DingTalk, WeCom, QQ, Telegram, Discord or Slack. Chat, `@` bots in groups, and answer question/approval cards directly from your messaging app while your computer is running.

WeChat supports private chat with the QR-paired account only; WeChat and QQ enforce platform reply windows; WeChat, QQ and DingTalk use numbered replies instead of card buttons; secret cards cannot be submitted from IM apps.

### Usage & appearance

In **Settings → Usage**, track token usage by time range, bot and model. In **Settings → Appearance**, pick themes, accent colors, bubble or flat message layout with width sliders, interface motion tiers, and avatar animation levels—all with live preview across 8 supported languages.

![Usage page](docs/images/usage.png)

## Data & privacy

All data stays on your computer: in the data folder chosen for the desktop app (`~/.ds-bot` by default), or in `bot/` and `sessions/` inside your DSH home folder (`~/.dsh` by default) for the plugin. Uninstalling the app or plugin does not delete your data.

Optional anonymous telemetry is gated behind a one-time notice before anything is sent, and can be changed, inspected (raw JSON of the last 20 payloads), or disabled anytime in **Settings → About DS Bot → Privacy** (or via `DS_BOT_TELEMETRY_DISABLED=1` / `DO_NOT_TRACK=1`). Chats, memories, secrets, file paths, Bot names, private Bots, error messages, and IP addresses are never collected. Upstream DSH official API session-log upload and feedback session upload are disabled by default in DS Bot, with private Bots permanently excluded. See [`docs/plans/2026-11-25-telemetry-and-privacy.md`](docs/plans/2026-11-25-telemetry-and-privacy.md) and [`telemetry/`](telemetry/).

## Documentation & development

- Documentation index and architecture map: [`docs/README.md`](docs/README.md)
- AI coding agent instructions: [`AGENTS.md`](AGENTS.md)
- Plugin internals and configuration: [`ds-bot/README.md`](ds-bot/README.md)
- Desktop app internals and packaging: [`app/README.md`](app/README.md)
- Security model: [`SECURITY_MODEL.md`](SECURITY_MODEL.md)
- Development setup, tests and workflow: [`CONTRIBUTING.md`](CONTRIBUTING.md)
- Version history: [`CHANGELOG.md`](CHANGELOG.md)

## Acknowledgments

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness): DS Bot is built on the DSH plugin system and Sessions. Model Bots use its agent loop and model service; local-agent Bots use their CLI's tools and model access. Auxiliary model calls run outside the agent loop, while web search/fetch and DeepSeek OCR, TTS and ASR make direct service requests.
- [esbuild](https://esbuild.github.io/): bundles the plugin's interface code.
- Thanks to these projects for the ideas they published. DS Bot learned from their designs and does not contain their code:
  - [AgentMemoryRepo](https://github.com/AgentMemoryRepo/agentmemoryrepo): the Markdown format of Bot memory.
  - [OpenAI Codex](https://github.com/openai/codex): checkpoints that keep the user's messages next to the summary, and message anchors for chat search.
  - [OpenMausBot](https://github.com/milind-soni/OpenMausBot): group chat rounds and @mention relays.
  - [Hermes Agent](https://github.com/NousResearch/hermes-agent) and [Hermes Bot Mode](https://github.com/NousResearch/Hermes-Bot-Mode): one session per member per group chat, and handoffs that carry the earlier user messages.
  - [OpenCode](https://github.com/sst/opencode), [goose](https://github.com/block/goose), [pi](https://github.com/badlogic/pi-mono) and [Gemini CLI](https://github.com/google-gemini/gemini-cli): when to condense a long chat, and what a handoff note holds.
  - [obelisk](https://github.com/tommy0103/obelisk): chat search with a SQLite full-text index.
- Everyone who tries DS Bot, asks questions and reports bugs.

## License

[Apache License 2.0](LICENSE). Provided "as is", without any warranty. Third-party code and its license are listed in [NOTICE](NOTICE).

## Disclaimer

DS Bot is an independent community project. **It is not an official DeepSeek product**, and it is not affiliated with, endorsed by or sponsored by DeepSeek. "DeepSeek", "DeepSeek Harness" and the other names are trademarks of their owners. They are used here only to say what this plugin works with.

Bots use your own model quota, and they read and write files and run commands when you ask them to. Check important actions yourself.
