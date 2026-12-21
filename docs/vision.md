# The vision of DS Bot

English | [中文](vision.zh.md)

This file says what DS Bot is meant to be and why. For how to use it, see the [README](../README.md); for the designs that are decided, see [docs/plans/](plans/) (written in Chinese); for how to take part, see [CONTRIBUTING](../CONTRIBUTING.md).

## What DS Bot is

DS Bot is a persistent team of Bots, built on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH). It is open source under the Apache 2.0 license. The user can chat with one Bot, or work with a team with clear roles: one or more Main Bots organize the work, every Bot does its own part and talks to the others, and the user can see at any time who is doing what. Bots keep working over time and have a long-term memory.

## Product forms

| Form | What it is |
|---|---|
| The DS Bot desktop app (primary) | Opens straight into DS Bot's own frontend (`app/ui/`), with a pinned DSH engine, its own profile and data folder, DSH team import, and DS Bot's plugin ecosystem |
| The `ds-bot` plugin & Docker | Standard DSH plugin for DSH Desktop and DSH Web, plus a self-hostable Docker image (`docker/`) for NAS and Linux servers |
| Remote surfaces | iOS / Android app (`mobile/`), browser remote, IM bridges, and Local API / MCP—all controlling the user's running host team |

Every form runs the same `ds-bot` core. The desktop app owns its profile and interface directly, keeping DSH strictly as the underlying engine (remaining engine/plugin-mode limits are tracked in [DSH concessions](plans/2026-10-13-dsh-concessions.md)).

## Ten core requirements

1. **Built on DSH, independent of each other, one continuous chat per Bot.** Every Bot is built on DSH, independent of the others, and always has one continuous conversation (including Bots backed by a local agent CLI): no session list, no manual session switching, and no parallel sessions inside one Bot (users can type `/new-part` when idle for a clean part inside the same continuous conversation). When context fills up, DS Bot moves to a fresh part automatically while earlier history stays continuously readable and searchable. Slow shell commands continue as DSH native background jobs so quick turns stay responsive; parallel multi-step work comes from multiple Bots working together, never from splitting one Bot into multiple sessions.
2. **Reliable.** Bots work reliably: they stay aligned with the goal, act on evidence, stay inside their task, and their results can be checked. After long work, an idle-time review can propose reusable skills or project rules; the user approves changes before they are saved.
3. **Memory and persistence.** Bots keep working over time, that is, they have a long-term memory. A Bot can read the other public Bots' memories but not change them (only a Main Bot can change another public Bot's memory). Private memory stays with its Bot and the user. A Bot manages its own memory, and the user can manage each Bot's memory too. A group chat shares one memory among its members.
4. **Levels of rights.** A Main Bot has the highest rights: it creates and changes other Bots. Other Bots can change themselves but not other Bots, and only the user deletes a Bot. There can be more than one Main Bot. Bots can call on each other subject to privacy and approval checks.
5. **Group chats.** Group chats are the core form of Bots working together in DS Bot. Bots in a group call on each other, and a group can have an admin Bot. The admin manages the group, adds and removes members, and by default answers the user's messages.
6. **Working folders.** Each Bot can have its own working folder, and a group chat can set one folder for all its members. A Bot can set its own working folder, so one sentence from the user is enough.
7. **Browser.** Each Bot has its own browser, and the browsers do not affect each other. The desktop app supports importing cookies and supported localStorage from files or local browsers.
8. **Interface and motion.** DS Bot has a polished interface with smooth motion.
9. **A standalone app.** DS Bot is meant to be a standalone app and does not make too many concessions to DSH.
10. **Local agents.** DS Bot can bring local agent CLIs in as Bots that call on each other. These use the CLI's own model access, tools and context, not DSH's model-provider implementation.

## Principles for trade-offs

- **Correct Bot behavior comes first.** Where a DSH mode or limit does not fit Bots, DS Bot does not pile up complexity to stay compatible. Remaining engine or plugin-mode concessions are tracked in [DSH concessions](plans/2026-10-13-dsh-concessions.md) and retired as upstream or DS Bot ownership closes them.
- **Data stays on the user's computer.** Teams, chats and memory live in DS Bot's data folder on the user's computer.
- **Done means checked.** Behavior is covered by tests; interface changes are looked at for real.

## Who sets the direction

The maintainer decides the direction of the product, changes to decided designs, the rules for working together, releases and the architecture. Anyone can do the rest of the work; see [CONTRIBUTING](../CONTRIBUTING.md#how-we-work).
