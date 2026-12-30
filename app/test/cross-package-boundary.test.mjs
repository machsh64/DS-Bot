// Scope: enforces static and string-literal dynamic relative ESM imports across `app/ui/src` and `ds-bot/src/*`.
// Non-literal dynamic imports and bare package specifiers are outside this static relative-import boundary.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { test } from 'node:test'
import { extractRelativeImports } from '../../ds-bot/scripts/host-cycles.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..', '..')
const PLUGIN_ROOT = join(REPO_ROOT, 'ds-bot')
const APP_UI_SRC = join(REPO_ROOT, 'app', 'ui', 'src')

// Ratchet-down baseline of internal `ds-bot/src/*` targets imported by `app/ui/src/**`.
// Removing a dependency must also shrink this list; adding a new internal cross-package
// dependency fails CI unless explicitly reviewed and added (or routed through an explicit
// shared barrel like `ui/index.js`, `team-core/index.js`, or `src/shared/`).
const ALLOWED_CROSS_PACKAGE_TARGETS = [
  'ds-bot/src/client/about.js',
  'ds-bot/src/client/announcement-dialog.js',
  'ds-bot/src/client/agent-badge.js',
  'ds-bot/src/client/agent-new.js',
  'ds-bot/src/client/agent-terminals.js',
  'ds-bot/src/client/api-page.js',
  'ds-bot/src/client/api.js',
  'ds-bot/src/client/appearance-page.js',
  'ds-bot/src/client/appearance.js',
  'ds-bot/src/client/approval-card.js',
  'ds-bot/src/client/approval-helpers.js',
  'ds-bot/src/client/approval-match.js',
  'ds-bot/src/client/approval-notices.js',
  'ds-bot/src/client/at-menu.js',
  'ds-bot/src/client/avatar/live.js',
  'ds-bot/src/client/avatar/stage.js',
  'ds-bot/src/client/bot-browsers.js',
  'ds-bot/src/client/bot-completions.js',
  'ds-bot/src/client/bot-models-page.js',
  'ds-bot/src/client/bot-settings.js',
  'ds-bot/src/client/browser-pane.js',
  'ds-bot/src/client/browser-settings.js',
  'ds-bot/src/client/btw.js',
  'ds-bot/src/client/capability-settings.js',
  'ds-bot/src/client/cell-empty.js',
  'ds-bot/src/client/cells.js',
  'ds-bot/src/client/changes-card.js',
  'ds-bot/src/client/cloud-account.js',
  'ds-bot/src/client/command-actions.js',
  'ds-bot/src/client/composer.js',
  'ds-bot/src/client/computer.js',
  'ds-bot/src/client/connectors-page.js',
  'ds-bot/src/client/connectors.js',
  'ds-bot/src/client/context-menu.js',
  'ds-bot/src/client/create-bot.js',
  'ds-bot/src/client/deep-view-blueprint.js',
  'ds-bot/src/client/diagnostics.js',
  'ds-bot/src/client/draft-keep.js',
  'ds-bot/src/client/dsh-primitives.js',
  'ds-bot/src/client/earlier-cache.js',
  'ds-bot/src/client/enter-key.js',
  'ds-bot/src/client/error-boundary.js',
  'ds-bot/src/client/error-toast.js',
  'ds-bot/src/client/exchange.js',
  'ds-bot/src/client/feedback.js',
  'ds-bot/src/client/file-save.js',
  'ds-bot/src/client/file-target.js',
  'ds-bot/src/client/fold.js',
  'ds-bot/src/client/folder-menu.js',
  'ds-bot/src/client/frame-layout.js',
  'ds-bot/src/client/goal-model.js',
  'ds-bot/src/client/goal.js',
  'ds-bot/src/client/group-activity.js',
  'ds-bot/src/client/group-search.js',
  'ds-bot/src/client/group-settings.js',
  'ds-bot/src/client/handoff-card.js',
  'ds-bot/src/client/header.js',
  'ds-bot/src/client/i18n.js',
  'ds-bot/src/client/icons.js',
  'ds-bot/src/client/im-page.js',
  'ds-bot/src/client/inbox.js',
  'ds-bot/src/client/kept-private.js',
  'ds-bot/src/client/learning-card.js',
  'ds-bot/src/client/learning-state.js',
  'ds-bot/src/client/local-agents-page.js',
  'ds-bot/src/client/locales/zh-tw.js',
  'ds-bot/src/client/mark.js',
  'ds-bot/src/client/markdown-blocks.js',
  'ds-bot/src/client/member-model.js',
  'ds-bot/src/client/member-status.js',
  'ds-bot/src/client/memo.js',
  'ds-bot/src/client/memory-panel.js',
  'ds-bot/src/client/message-jump.js',
  'ds-bot/src/client/model-menu.js',
  'ds-bot/src/client/motion-rest.js',
  'ds-bot/src/client/motion.js',
  'ds-bot/src/client/mouse-navigation.js',
  'ds-bot/src/client/new-chat.js',
  'ds-bot/src/client/new-part-model.js',
  'ds-bot/src/client/notification-watcher.js',
  'ds-bot/src/client/notifications.js',
  'ds-bot/src/client/opening-model.js',
  'ds-bot/src/client/opening.js',
  'ds-bot/src/client/overlay-boundary.js',
  'ds-bot/src/client/overlay-hooks.js',
  'ds-bot/src/client/overlays.js',
  'ds-bot/src/client/palette.js',
  'ds-bot/src/client/paste-card.js',
  'ds-bot/src/client/permission-picker.js',
  'ds-bot/src/client/phone-page.js',
  'ds-bot/src/client/plugins-page.js',
  'ds-bot/src/client/privacy-page.js',
  'ds-bot/src/client/providers-page.js',
  'ds-bot/src/client/question-draft.js',
  'ds-bot/src/client/questions.js',
  'ds-bot/src/client/queue-dock.js',
  'ds-bot/src/client/reaction-key.js',
  'ds-bot/src/client/reading.js',
  'ds-bot/src/client/release-notes-dialog.js',
  'ds-bot/src/client/reload-action.js',
  'ds-bot/src/client/reload-recovery.js',
  'ds-bot/src/client/request-registry.js',
  'ds-bot/src/client/rpc-error.js',
  'ds-bot/src/client/schedules.js',
  'ds-bot/src/client/secret-card.js',
  'ds-bot/src/client/select-menu.js',
  'ds-bot/src/client/send-request.js',
  'ds-bot/src/client/services-settings.js',
  'ds-bot/src/client/session-history.js',
  'ds-bot/src/client/session-log.js',
  'ds-bot/src/client/session-recovery-card.js',
  'ds-bot/src/client/settings-home.js',
  'ds-bot/src/client/settings-overview.js',
  'ds-bot/src/client/shortcuts-model.js',
  'ds-bot/src/client/shortcuts-page.js',
  'ds-bot/src/client/side-app-card.js',
  'ds-bot/src/client/side-app-icons.js',
  'ds-bot/src/client/side-app-opens.js',
  'ds-bot/src/client/side-apps.js',
  'ds-bot/src/client/side-model.js',
  'ds-bot/src/client/sidebar.js',
  'ds-bot/src/client/sources.js',
  'ds-bot/src/client/speech.js',
  'ds-bot/src/client/storage.js',
  'ds-bot/src/client/style-install.js',
  'ds-bot/src/client/surface.js',
  'ds-bot/src/client/team-core/drafts.js',
  'ds-bot/src/client/team-core/index.js',
  'ds-bot/src/client/team-core/store.js',
  'ds-bot/src/client/text-annotation.js',
  'ds-bot/src/client/text.js',
  'ds-bot/src/client/theme-css.js',
  'ds-bot/src/client/themes.js',
  'ds-bot/src/client/todo-island.js',
  'ds-bot/src/client/transcript-compaction.js',
  'ds-bot/src/client/transcript-grouping.js',
  'ds-bot/src/client/transcript-tail.js',
  'ds-bot/src/client/turn-error.js',
  'ds-bot/src/client/turn-reasoning.js',
  'ds-bot/src/client/ui/controls.js',
  'ds-bot/src/client/ui/deep-view-blocks.js',
  'ds-bot/src/client/ui/deep-view.js',
  'ds-bot/src/client/ui/dialog.js',
  'ds-bot/src/client/ui/island.js',
  'ds-bot/src/client/ui/layers.js',
  'ds-bot/src/client/ui/popover.js',
  'ds-bot/src/client/usage-page.js',
  'ds-bot/src/client/user-message.js',
  'ds-bot/src/client/voice-settings.js',
  'ds-bot/src/client/voice.js',
  'ds-bot/src/client/widget-cell.js',
  'ds-bot/src/client/worker-result.js',
  'ds-bot/src/host/computer/catalog.js',
  'ds-bot/src/shared/appearance.js',
  'ds-bot/src/shared/characters.js',
  'ds-bot/src/shared/closed-cards.js',
  'ds-bot/src/shared/conversation-order.js',
  'ds-bot/src/shared/engine-bundles.js',
  'ds-bot/src/shared/file-chunks.js',
  'ds-bot/src/shared/inks.js',
  'ds-bot/src/shared/lru.js',
  'ds-bot/src/shared/mentions.js',
  'ds-bot/src/shared/new-part-syntax.js',
  'ds-bot/src/shared/secret-mask.js',
  'ds-bot/src/shared/theme-css.js',
]

function listJsFiles(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listJsFiles(full))
    else if (entry.isFile() && /\.(m?js)$/.test(entry.name)) out.push(full)
  }
  return out
}

test('app/ui/src does not add unreviewed internal ds-bot/src/* imports (ratchet-down boundary)', () => {
  const actual = new Set()
  for (const file of listJsFiles(APP_UI_SRC)) {
    const source = readFileSync(file, 'utf8')
    for (const spec of extractRelativeImports(source, PLUGIN_ROOT, { includeDynamic: true })) {
      const abs = resolve(dirname(file), spec)
      const rel = relative(REPO_ROOT, abs).replaceAll('\\', '/')
      if (rel.startsWith('ds-bot/src/')) actual.add(rel)
    }
  }
  const allowed = new Set(ALLOWED_CROSS_PACKAGE_TARGETS)
  const added = [...actual].filter(target => !allowed.has(target)).sort()
  const removed = [...allowed].filter(target => !actual.has(target)).sort()
  assert.deepEqual(
    added,
    [],
    `Unreviewed new cross-package imports from app/ui/src into ds-bot/src/:\n${added.map(t => `  + ${t}`).join('\n')}`,
  )
  assert.deepEqual(
    removed,
    [],
    `Stale entries remain in ALLOWED_CROSS_PACKAGE_TARGETS (remove them to ratchet down):\n${removed.map(t => `  - ${t}`).join('\n')}`,
  )
})

test('ds-bot/src/client never imports from app/ui/src', () => {
  const violations = []
  for (const file of listJsFiles(join(PLUGIN_ROOT, 'src', 'client'))) {
    const source = readFileSync(file, 'utf8')
    for (const spec of extractRelativeImports(source, PLUGIN_ROOT, { includeDynamic: true })) {
      const abs = resolve(dirname(file), spec)
      const rel = relative(REPO_ROOT, abs).replaceAll('\\', '/')
      if (rel.startsWith('app/')) {
        violations.push(`${relative(REPO_ROOT, file).replaceAll('\\', '/')} -> ${rel}`)
      }
    }
  }
  assert.deepEqual(violations, [], `Reverse dependency from ds-bot/src/client into app/:\n${violations.join('\n')}`)
})
