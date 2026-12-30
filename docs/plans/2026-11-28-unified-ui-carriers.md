# Unified Frontend UI Carrier Architecture

Date: 2026-11-28

## Problem

As DS Bot expanded across `ds-bot/src/client/` and `app/ui/src/`, feature work repeatedly re-implemented overlapping request cards, top status banners, sliders, modals, switches, and settings layouts instead of composing from shared carriers.

## Solution: Single Canonical Carrier per Product Family

All shared carriers live in `ds-bot/src/client/ui/index.js` and are consumed by both the DSH plugin (`ds-bot/src/client/`) and the desktop app (`app/ui/src/`). Refer directly to `ds-bot/src/client/ui/index.js` for the authoritative list of exported carriers, tokens (`LAYER` / `--bt-z-*`), and motion primitives.

### Built-in Invariants

1. **Motion baked into carriers**: Canonical carriers (`DynamicIsland`, `DeepView`, `Slider`, `Dialog`, `PopoverMenu`, `Switch`, `Segmented`) compose `motion.js` springs and `useLinger` exit timing out of the box.
2. **Frameless window drag band**: `Dialog` owns `data-bt-dialog-mask`, frameless top drag band clearance, Escape priority (`useEscape`), and optional focus trapping (`useModalFocusTrap`).
3. **One top surface & one card**: `DynamicIsland` hosts all top status/notice/progress pods; `DeepView` / `DeepViewRow` hosts all request, approval, settled, and `show_view` blueprint cards inside the transcript tail (`IntoTranscript` / `RequestTail`).

## CI Enforcement

Enforced automatically by `ds-bot/scripts/ui-architecture-guard.mjs`, `ds-bot/scripts/composer-slot-guard.mjs`, `ds-bot/scripts/style-debt.mjs`, `ds-bot/test/ui-standard-guards.test.js`, `app/test/composer-slot-guard.test.mjs`, and `.github/workflows/pr-merge-guard.yml` (ratchet-down-only baselines).
