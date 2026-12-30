# Known issues

English | [中文](known-issues.zh.md)

## Figma remote MCP cannot be connected directly

Figma's remote MCP server (`https://mcp.figma.com/mcp`) only allows clients approved in the Figma MCP catalog and rejects Dynamic Client Registration from unlisted clients with `HTTP 403 Forbidden` ([#1217](https://github.com/Fei-Craft/DS-Bot/issues/1217)). Custom Figma OAuth apps cannot request the `mcp:connect` scope either, so Figma is not listed in the built-in Connectors catalog.

**Workaround (official local MCP server):**

1. In the **Figma desktop app**, enable the Dev Mode local MCP server (requires a Dev or Full seat; listens at `http://127.0.0.1:3845/mcp` by default).
2. In DS Bot, open **Settings → Connectors → Custom → Address**, enter a **Name** (for example, `Figma`) and **Server address** `http://127.0.0.1:3845/mcp`, leave **Sign in** off, and click **Add**.

## Kiro CLI models are missing behind a local proxy (macOS)

If `kiro-cli chat --list-models` shows the expected models only when you set a proxy in the terminal, configure DS Bot to start Kiro with that same proxy ([#3032](https://github.com/Fei-Craft/DS-Bot/issues/3032)).

1. Open **Settings → Models → Local agents → Custom agents → Add agent**.
2. Enter the following values. Replace `7890` with your local HTTP proxy's port. Arguments are saved in the agent settings, so use a local proxy URL without credentials.

   | Field | Value |
   | --- | --- |
   | Name | Kiro (local proxy) |
   | Command | `/usr/bin/env` |
   | Arguments | `HTTP_PROXY=http://127.0.0.1:7890 HTTPS_PROXY=http://127.0.0.1:7890 NO_PROXY=127.0.0.1,localhost,::1 kiro-cli acp` |

   `NO_PROXY` lets Kiro reach DS Bot's local team tools directly.
   If your proxy bypass list already includes other hosts, keep them in the comma-separated list alongside the three loopback addresses.
   If your environment uses lowercase variables, add `http_proxy=http://127.0.0.1:7890`, `https_proxy=http://127.0.0.1:7890`, and `no_proxy=127.0.0.1,localhost,::1` before `kiro-cli`, matching your port and full bypass list in both cases.

3. Save the agent and select **Kiro (local proxy)** for the Bot. The built-in **Kiro CLI** entry uses its own launch settings.
4. Pick a model from the custom agent's list and send a message to check model access. Then ask the Bot to call `list_bots` and confirm the tool returns the team roster.

## A Bot session will not open (`tool/result is outside an open turn` or out-of-step orphan `tool/result`)

If a session fails to load with `tool/result is outside an open turn` or `tool/result does not match an open turn and step`, an older version may have written tool-result replacements after closing a turn ([#2649](https://github.com/Fei-Craft/DS-Bot/issues/2649)) or left orphan `tool/result` rows between turns ([#2666](https://github.com/Fei-Craft/DS-Bot/issues/2666)). DS Bot quarantines the session read-only without modifying the original log. To inspect and recover the history:

1. Quit DS Bot and any DSH instances using the same data folder.
2. Create a new empty folder outside any DSH installation or npm project, and open a terminal in that folder. With Node.js 24 or later, run the command below there so npm does not reuse a locally installed `ds-bot`:

   ```sh
   # Optional: run fail-all diagnostics to list every violation before repairing
   npm exec --legacy-peer-deps --package=ds-bot \
     --package=@deepseek-ai/cordis@4.3.0 \
     --package=@deepseek-ai/dsh-error@0.4.0-rc.1 \
     --package=@deepseek-ai/dsh-scope@0.4.0-rc.1 \
     --package=@deepseek-ai/dsh-session@0.4.0-rc.1 \
     --package=@deepseek-ai/dsh-session-format-catalog@0.4.0-rc.1 \
     -- ds-bot repair-session --check "/path/to/session.v4.jsonl.zstd"

   # Write a validated repaired copy without touching the original
   npm exec --legacy-peer-deps --package=ds-bot \
     --package=@deepseek-ai/cordis@4.3.0 \
     --package=@deepseek-ai/dsh-error@0.4.0-rc.1 \
     --package=@deepseek-ai/dsh-scope@0.4.0-rc.1 \
     --package=@deepseek-ai/dsh-session@0.4.0-rc.1 \
     --package=@deepseek-ai/dsh-session-format-catalog@0.4.0-rc.1 \
     -- ds-bot repair-session "/path/to/session.v4.jsonl.zstd" "/path/to/repaired.zstd"
   ```

   This installs the listed DSH libraries only for offline repair, without changing your installed plugin or DSH. Use the raw log path reported in the error and a new output path (or pass `--in-place "/path/to/session.v4.jsonl.zstd"` to save a SHA-256-verified `.corrupt-*.bak` backup beside the file before replacing it). The command repairs post-turn replacement blocks, prunes unreferenced orphan `tool/result` clusters, renumbers `seq` and all event references, and validates the result through DSH's strict v4 reader before writing. Unrecoverable damage is refused with the full violation list.
3. Keep the original (or `.corrupt-*.bak` backup) somewhere outside the session store. Put the repaired copy at the original path with the original filename. If the session has a cached projection, move its JSON file in `storages/session_projcache/sessions/` aside as well so DSH rebuilds it. Then restart DS Bot.

## Archived Bot sessions still use disk space

Archiving a session does not delete its log ([#2508](https://github.com/Fei-Craft/DS-Bot/issues/2508)). Earlier parts of a Bot or group chat can be archived and still be needed for history, search or recovery. DS Bot has no automatic disk cleanup for archived sessions.

**Offline workaround (DSH 0.2.2-rc.5 JSONL layout):** Move only individual sessions you recognize as discarded and can verify are no longer referenced. If in doubt, leave them in place.

1. Identify the data root used by the affected host or Space. Quit DS Bot Desktop completely (including the tray), and stop all DSH processes, services or containers using that data, including other profiles that share it. Closing a browser tab is not enough. Make an offline backup of the matching `sessions/`, `storages/` and Bot data directory (`bot/` by default; the plugin's `home` can override it).
2. Look up the exact session ID in `global.archivedSessionIds` in that root's `storages/workspace.json`. The list can also contain archived Classic sessions; it is not a list of Bot logs to remove. Check the ID against the entire Bot `state.json`, including keys and values: current sessions, earlier parts, group member sessions, legacy tasks and pending switches can all keep an archive in use. Also keep sessions referenced by pending work, deliveries or handoffs in `coordination.sqlite`, by schedules, or by other sessions or consumers of the same data. Absence from `state.json` alone is not proof that a session is safe to move.
3. Under `sessions/<project-key>/`, find the unique directory for that ID containing `session.v4.jsonl.zstd` (or `session.v4.jsonl` for uncompressed storage). If the match is missing or ambiguous, or the layout differs, skip it. Move just that session directory, including all its files, to a private backup location outside DSH storage, preserving the relative path. Do not move the project directory or edit `workspace.json`, Bot state or databases. Use another drive to free space on the DSH drive; moving within the same drive does not free space.
4. Restart the same host and check current chats, earlier parts, group history and scheduled work. DSH can retain the archive entry, but cannot reopen its history while the files are absent. To undo the move, stop every host sharing the data again, return the directory to its original path, and restart. Keep the backup until you are sure you will not need the history; deleting the last copy is irreversible.

## "@Name" shows as a file in a message that is not sent yet

**Where:** DSH Web / DSH Desktop plugin mode only (the standalone desktop app is unaffected because its own frontend renders waiting messages without DSH's file-reference parser). Occurs on your own message while it waits: just after you press Send, or while it waits in the queue for a Bot that is busy.

**What you see:** DeepSeek Harness draws the "@" part of that message as a file reference, with a file icon. In these cases it also cuts the name:

| You type | Shown while waiting |
| --- | --- |
| `@New Bot please check` (a name with a space) | a file "New", then "Bot please check" |
| `@Anvil你看下` (no space after the name) | a file "Anvil你看下" |
| `@Anvil，帮我查` (punctuation after the name) | a file "Anvil，帮我查" |

**What is not affected:** who answers. DS Bot reads "@Name" by its own rule, so the Bot you named is called. When the message is sent, it shows the Bot's mark and name as usual.

**Tip:** put a space after the name (`@Anvil 你看下`). Then a name without a space shows as the Bot while it waits, too.

**Why:** DeepSeek Harness draws these waiting rows itself and reads "@" up to the next space. A plugin cannot change how they are drawn yet.

## DS Bot does not load: "disabling profile plugin row "bot""

**Where:** DSH Web (or Desktop) starts, but DS Bot is not there. The log has this line:

```text
dsh: disabling profile plugin row "bot": its declared peer dependencies cannot be validated: Cannot read properties of undefined (reading 'startsWith')
```

Installing another version of DS Bot does not help.

**Why:** before it loads a plugin, DeepSeek Harness checks each plugin row of the profile. This message means a row has the id `bot` but no package name. DS Bot adds its own row with the name `ds-bot`, so the row without a name most likely comes from a file in the profile folder, such as an override `- id: bot` in `cordis.patch.yml` that no longer matches DS Bot's row. We could not reproduce this, so we do not know yet how such a row is left behind.

**What to do:** the profile folder is `~/.dsh/profiles/web/` (Windows: `C:\Users\<user>\.dsh\profiles\web\`), or `profiles/web/` in `DSH_HOME` when it is set. For Desktop, use `profiles/desktop/` instead.

1. Quit DSH.
2. Open `cordis.patch.yml` in the profile folder. Look for a row with `id: bot` that has no `name: ds-bot` line, and remove that row. Keep a copy of the file first.
3. Check that `package.json` in the same folder lists `ds-bot` under `dependencies`. If it does not, add DS Bot again: `npx @deepseek-ai/dsh@0.2.2-rc.5 plugin --profile web add ds-bot`.
4. Start DSH again.

To see where the row comes from, run `npx @deepseek-ai/dsh@0.2.2-rc.5 --profile web --dump-config`. It prints every plugin row with the file that supplied it. If you report the problem, copy only the rows with `id: bot` and the file names; leave out keys and paths you do not want to share.

Deleting the whole profile folder also fixes it, but it removes the profile's other plugins and its settings, such as models. The Bot team is in `~/.dsh/bot/` and is not affected either way.

## Web search fails everywhere after turning off "web-search-auto"

**Where:** every session, Bot chats and normal Agent chats alike, after you turn off the `web-search-auto` row in the sidebar's Plugins page or with `disabled: true` in the profile's `cordis.patch.yml`. Each `web_search` call returns:

```text
Error: configured web provider "auto" is not registered
```

The error code is `WEB_PROVIDER_CONFIGURED_MISSING`.

The standalone desktop app reconciles both `web-search-auto` (`searchProvider`) and `web-fetch-auto` (`fetchProvider`) on its next launch when its own base bundles supply a `web` row (`app/src/search-patch.mjs`). Restart the app first. The manual recovery below is for plugin hosts, or when no usable base selection exists.

**Why:** DS Bot's `cordis.patch.yml` sets `searchProvider: auto` (`web-search-auto`) and `fetchProvider: auto` (`web-fetch-auto`) on the `web` row whether or not those plugin rows are enabled, and DeepSeek Harness does not fall back to another provider when the configured one is missing.

**What to do:** the profile folder is the same as in the entry above.

1. Quit DSH.
2. Open `cordis.patch.yml` in the profile folder. Next to the row that turns off `web-search-auto` (or `web-fetch-auto`), add a `web` row that names another provider. Because this row replaces the whole config of `web`, restate both `searchProvider` and `fetchProvider` (keep `fetchProvider: auto` unless you also disabled `web-fetch-auto`, in which case set `fetchProvider: http`):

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

3. Start DSH again.

To check the result, run `npx @deepseek-ai/dsh@0.2.2-rc.5 --profile web --dump-config` and look at the `web` row. Another plugin can also set the search provider while DSH runs, after the profile patch. If you turn such a plugin off later, check this setting again.

See also [Web search](../ds-bot/README.md#web-search) in the plugin README and issue [#128](https://github.com/Fei-Craft/DS-Bot/issues/128).

## Linux: "GLIBC_2.27 not found" loading libghostty-vt.so

**Where:** on a Linux system whose glibc is older than 2.28 (CentOS 7 ships glibc 2.17), the desktop AppImage or deb, or a host-installed `dsh web`, fails at start. The loader reports a missing glibc version, for example:

```text
libghostty-vt.so: GLIBC_2.27 not found
```

**Why:** DeepSeek Harness ships native libraries, including `libghostty-vt.so`, built against newer glibc symbols than CentOS 7 provides. DS Bot is a plugin and cannot rebuild DSH's libraries, so there is no glibc-2.17 build to install. Check your version with `ldd --version`.

**What to do:** run the Docker image instead — the container has its own, newer glibc, so the host's glibc no longer decides. See [`docker/`](../docker/README.md): build or pull the image, publish the port, and open the UI from any browser on the LAN. Keep these points in mind:

- The container brings its own DSH and its own native libraries. Do not copy or mount the host's `libghostty-vt.so` into the container — mixing them breaks it.
- The container needs a Docker (or Podman) new enough to run a Debian Bookworm image. CentOS 7's stock kernel and Docker are old; if Docker itself fails, Podman or a newer Docker engine is the route. This exact combination is untested — the image itself is covered by CI on a modern host.
- Data lives in the mounted data directory (`/data`), not your real `~/.dsh`; the container never reads or writes it.
- Stop with `docker compose down` (or `docker stop`), which flushes sessions cleanly.
