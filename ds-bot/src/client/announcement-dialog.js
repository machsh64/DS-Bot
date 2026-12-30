// Shared centered modal for official remote announcements across desktop and DSH plugin.
// Renders through the canonical Dialog carrier (`ui/dialog.js`), reuses `--bt-*` tokens
// exclusively, installs its stylesheet lazily on first mount, and supports multi-notice
// queues without closing and reopening the dialog surface.
import { createElement as h, useEffect, useId, useMemo, useRef, useState } from 'react'
import { MAIN_LOOK } from '../shared/characters.js'
import { safeHttpsUrl } from '../shared/release-notes.js'
import {
  selectAnnouncementLocale,
  splitAnnouncementParagraphs,
} from '../shared/announcements.js'
import { language, t } from './i18n.js'
import { ArrowUpRightIcon, ChevronLeftIcon, ChevronRightIcon, CloseIcon } from './icons.js'
import { toTraditional } from './locales/zh-tw.js'
import { BotMark } from './mark.js'
import { SPRING_SHAPE } from './motion.js'
import { ESCAPE_PRIORITY } from './overlay-hooks.js'
import { installStyles } from './style-install.js'
import { useStableBusyWidth } from './ui/controls.js'
import { Dialog } from './ui/dialog.js'
import { useScrollFade } from './ui/scroll-fade.js'

const STYLE_TAG = 'announcement-dialog'

export const ANNOUNCEMENT_CSS = `
.bt-ui-dialog-mask[data-leaving]>.bt-an-dialog{animation:bt-dialog-sink .16s ease forwards}
.bt-an-dialog{position:relative;z-index:1;width:min(460px,100%);max-height:min(640px,calc(100vh - 48px));background:var(--bt-main);color:var(--bt-ink);border:.5px solid var(--bt-line-2);border-radius:16px;box-shadow:var(--bt-dialog-shadow);display:flex;flex-direction:column;overflow:hidden;font-family:var(--bt-font);outline:none;animation:bt-dialog-rise ${SPRING_SHAPE.duration}ms ${SPRING_SHAPE.easing}}
.bt-an-head{flex:none;display:flex;align-items:center;gap:12px;padding:18px 16px 14px 20px}
.bt-an-mark{flex:none;display:inline-flex;align-items:center;justify-content:center}
.bt-an-head-copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px}
.bt-an-title-row{display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-width:0}
.bt-an-title{margin:0;font-size:15px;line-height:21px;font-weight:600;color:var(--bt-ink);overflow-wrap:anywhere}
.bt-an-badge{flex:none;display:inline-flex;align-items:center;height:18px;padding:0 6px;border-radius:4px;font-size:11px;line-height:16px;font-weight:500}
.bt-an-badge[data-severity=warning]{background:color-mix(in srgb,var(--bt-warn) 14%,transparent);color:var(--bt-warn)}
.bt-an-badge[data-severity=critical]{background:var(--bt-danger-soft);color:var(--bt-danger)}
.bt-an-sub{font-size:12px;line-height:16px;color:var(--bt-ink-3);font-variant-numeric:tabular-nums}
.bt-an-close{flex:none}
.bt-an-body{flex:1;min-height:0;overflow-y:auto;overflow-anchor:none;padding:2px 20px 16px;display:flex;flex-direction:column;gap:12px;scrollbar-width:thin;scrollbar-color:var(--bt-line-2) transparent}
.bt-an-body[data-fade=top]{-webkit-mask-image:linear-gradient(to bottom,transparent,#000 18px);mask-image:linear-gradient(to bottom,transparent,#000 18px)}
.bt-an-body[data-fade=bottom]{-webkit-mask-image:linear-gradient(to top,transparent,#000 18px);mask-image:linear-gradient(to top,transparent,#000 18px)}
.bt-an-body[data-fade=both]{-webkit-mask-image:linear-gradient(to bottom,transparent,#000 18px,#000 calc(100% - 18px),transparent);mask-image:linear-gradient(to bottom,transparent,#000 18px,#000 calc(100% - 18px),transparent)}
.bt-an-p{margin:0;font-size:14px;line-height:22px;color:var(--bt-ink);overflow-wrap:anywhere;white-space:pre-line}
.bt-an-list{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:9px}
.bt-an-item{display:flex;align-items:flex-start;gap:10px;font-size:14px;line-height:22px;color:var(--bt-ink)}
.bt-an-dot{flex:none;width:6px;height:6px;margin-top:8px;border-radius:50%;corner-shape:round;background:var(--bt-accent)}
.bt-an-dot[data-severity=warning]{background:var(--bt-warn)}
.bt-an-dot[data-severity=critical]{background:var(--bt-danger)}
.bt-an-item-text{flex:1;min-width:0;overflow-wrap:anywhere}
.bt-an-note{margin:2px 0 0;font-size:12px;line-height:18px;color:var(--bt-ink-3);overflow-wrap:anywhere}
.bt-an-empty{margin:8px 0 4px;font-size:13px;line-height:20px;color:var(--bt-ink-2)}
.bt-an-foot{flex:none;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px 12px;padding:12px 20px 16px;border-top:1px solid var(--bt-line)}
.bt-an-foot-left{display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-width:0}
.bt-an-foot-right{display:flex;align-items:center;gap:8px;flex:none}
.bt-an-pager{display:inline-flex;align-items:center;gap:2px}
.bt-an-pager-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:none;border-radius:6px;background:transparent;color:var(--bt-ink-2);cursor:pointer;transition:background-color .12s ease,color .12s ease}
.bt-an-pager-btn:hover:not(:disabled){background:var(--bt-hover);color:var(--bt-ink)}
.bt-an-pager-btn:disabled{opacity:.35;cursor:default}
.bt-an-pager-btn:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-an-pager-count{font-size:12px;line-height:16px;color:var(--bt-ink-2);font-variant-numeric:tabular-nums;padding:0 4px}
.bt-an-action{display:inline-flex;align-items:center;gap:4px;height:32px;padding:0 10px;border-radius:8px;font-size:13px;line-height:18px;font-weight:500;color:var(--bt-accent);text-decoration:none;transition:background-color .12s ease,color .12s ease;white-space:nowrap}
.bt-an-action:hover{background:var(--bt-accent-soft);color:var(--bt-accent)}
.bt-an-action:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-an-action svg{width:13px;height:13px;flex:none}
.bt-an-ok{flex:none;white-space:nowrap;height:36px;padding:0 20px;font-size:14px;line-height:20px;font-weight:500}
@media (prefers-reduced-motion:reduce){.bt-an-dialog,.bt-ui-dialog-mask[data-leaving]>.bt-an-dialog{animation:none}}
`

function ensureAnnouncementStyles() {
  if (typeof document === 'undefined' || !document.head) return
  if (document.querySelector(`style[data-plugin="ds-bot"][data-announcement-style="${STYLE_TAG}"]`)) return
  const style = installStyles(ANNOUNCEMENT_CSS, STYLE_TAG)
  style.dataset.announcementStyle = STYLE_TAG
}

function localizeBlock(entry, loc) {
  const picked = selectAnnouncementLocale(entry, loc)
  if (picked === null) return null
  const wantsTraditional = /^zh-(tw|hk|mo|hant)/iu.test(String(loc ?? ''))
  if (wantsTraditional && picked.locale.toLowerCase() === 'zh') {
    return {
      ...picked,
      title: toTraditional(picked.title),
      ...(picked.body ? { body: toTraditional(picked.body) } : {}),
      ...(Array.isArray(picked.items) ? { items: picked.items.map(toTraditional) } : {}),
      ...(picked.footer ? { footer: toTraditional(picked.footer) } : {}),
      ...(picked.action ? { action: { ...picked.action, label: toTraditional(picked.action.label) } } : {}),
    }
  }
  return picked
}

function severityLabel(severity) {
  if (severity === 'critical') return t('Urgent')
  if (severity === 'warning') return t('Important')
  return null
}

export function AnnouncementDialog({
  mode = 'auto',
  announcements = [],
  enabled = true,
  disabledByEnv = null,
  leaving = false,
  onDismiss = null,
  onRefresh = null,
  onClose,
}) {
  ensureAnnouncementStyles()
  const titleId = useId()
  const dialogRef = useRef(null)
  const bodyRef = useRef(null)
  const locale = language()

  const manualDisabled = mode === 'manual' && (Boolean(disabledByEnv) || enabled === false)
  const list = !manualDisabled && Array.isArray(announcements) ? announcements : []
  const [currentId, setCurrentId] = useState(null)
  const lastIndexRef = useRef(0)
  const [checking, setChecking] = useState(false)
  const checkBtnStable = useStableBusyWidth(checking)
  const visitedIdsRef = useRef(new Set())
  const dismissedIdsRef = useRef(new Set())
  const prevModeRef = useRef(mode)
  useEffect(() => {
    if (prevModeRef.current !== mode) {
      prevModeRef.current = mode
      setCurrentId(null)
      lastIndexRef.current = 0
      visitedIdsRef.current = new Set()
      dismissedIdsRef.current = new Set()
    }
  }, [mode])

  const resolvedIndex = currentId !== null ? list.findIndex(item => item?.id === currentId) : -1
  const clampedIndex = list.length === 0
    ? 0
    : (resolvedIndex >= 0 ? resolvedIndex : Math.min(lastIndexRef.current, list.length - 1))

  const entry = list[clampedIndex] ?? null
  const selectIndex = (nextIndex) => {
    const safe = list.length === 0 ? 0 : Math.max(0, Math.min(nextIndex, list.length - 1))
    lastIndexRef.current = safe
    setCurrentId(list[safe]?.id ?? null)
  }
  useEffect(() => {
    if (mode === 'auto' && !leaving && entry?.id) {
      visitedIdsRef.current.add(entry.id)
    }
  }, [mode, entry?.id, leaving])
  const block = useMemo(
    () => (entry ? localizeBlock(entry, locale) : null),
    [entry, locale],
  )
  const paragraphs = useMemo(
    () => splitAnnouncementParagraphs(block?.body),
    [block?.body],
  )
  const actionHref = block?.action ? safeHttpsUrl(block.action.url) : undefined
  const sevBadge = entry ? severityLabel(entry.severity) : null
  const hasMore = clampedIndex < list.length - 1

  useScrollFade(bodyRef, {
    active: !leaving,
    syncKey: `${entry?.id ?? ''}:${clampedIndex}:${list.length}:${locale}`,
  })

  const dismissSingle = (id) => {
    if (mode !== 'auto' || !id || dismissedIdsRef.current.has(id)) return
    visitedIdsRef.current.add(id)
    dismissedIdsRef.current.add(id)
    void onDismiss?.(id)
  }

  const flushDismissed = (extraId = null) => {
    if (mode !== 'auto') return
    if (extraId) visitedIdsRef.current.add(extraId)
    const pending = [...visitedIdsRef.current].filter(id => !dismissedIdsRef.current.has(id))
    if (pending.length === 0) return
    for (const id of pending) dismissedIdsRef.current.add(id)
    void onDismiss?.(pending.length === 1 ? pending[0] : pending)
  }

  const handleClose = () => {
    if (leaving) return
    flushDismissed(entry?.id ?? null)
    onClose?.()
  }

  const handlePrimary = () => {
    if (leaving) return
    if (mode === 'auto' && entry) {
      if (hasMore) {
        dismissSingle(entry.id)
        selectIndex(clampedIndex + 1)
        return
      }
      flushDismissed(entry.id)
      onClose?.()
      return
    }
    onClose?.()
  }

  const handleRefresh = () => {
    if (leaving || checking || typeof onRefresh !== 'function') return
    checkBtnStable.capture()
    setChecking(true)
    void Promise.resolve(onRefresh())
      .catch(() => {})
      .finally(() => setChecking(false))
  }

  const titleText = block?.title || (mode === 'manual' ? t('Announcements') : t('Official announcement'))
  const subtitle = entry?.publishedAt || ''

  const emptyMessage = disabledByEnv
    ? t('Turned off by {env}.', { env: disabledByEnv })
    : enabled === false
      ? t('Official notices are turned off.')
      : t('No active announcements right now.')

  const showPager = list.length > 1
  const canRefresh = mode === 'manual' && typeof onRefresh === 'function' && enabled !== false && !disabledByEnv

  return h(Dialog, {
    open: true,
    leaving,
    dialogRef,
    initialFocusRef: dialogRef,
    ariaLabelledBy: titleId,
    escapePriority: ESCAPE_PRIORITY.SHORTCUTS,
    focusTrap: true,
    variant: 'modal',
    scrim: 'blur',
    className: 'bt-an-dialog',
    onClose: handleClose,
    header: h('div', { className: 'bt-an-head' },
      h('span', { className: 'bt-an-mark', 'aria-hidden': true },
        h(BotMark, { look: MAIN_LOOK, bot: { id: 'announcement' }, size: 36, state: 'idle' })),
      h('div', { className: 'bt-an-head-copy' },
        h('div', { className: 'bt-an-title-row' },
          h('h2', { id: titleId, className: 'bt-an-title' }, titleText),
          sevBadge
            ? h('span', { className: 'bt-an-badge', 'data-severity': entry.severity }, sevBadge)
            : null),
        subtitle ? h('span', { className: 'bt-an-sub' }, subtitle) : null),
      h('button', {
        type: 'button',
        className: 'bt-icon-btn bt-an-close',
        'aria-label': t('Close'),
        onClick: handleClose,
      }, h(CloseIcon))),
  },
  h('div', { ref: bodyRef, className: 'bt-an-body' },
    entry && block
      ? [
          ...paragraphs.map((text, idx) => h('p', { key: `${entry.id}-p-${idx}`, className: 'bt-an-p' }, text)),
          Array.isArray(block.items) && block.items.length > 0
            ? h('ul', { key: `${entry.id}-list`, className: 'bt-an-list' },
                block.items.map((item, idx) => h('li', { key: `${entry.id}-i-${idx}`, className: 'bt-an-item' },
                  h('span', { className: 'bt-an-dot', 'data-severity': entry.severity, 'aria-hidden': true }),
                  h('span', { className: 'bt-an-item-text' }, item))))
            : null,
          block.footer ? h('p', { key: `${entry.id}-note`, className: 'bt-an-note' }, block.footer) : null,
        ]
      : h('p', { className: 'bt-an-empty' }, emptyMessage)),
  h('div', { className: 'bt-an-foot' },
    h('div', { className: 'bt-an-foot-left' },
      showPager
        ? h('div', { className: 'bt-an-pager' },
            h('button', {
              type: 'button',
              className: 'bt-an-pager-btn',
              disabled: clampedIndex === 0,
              'aria-label': t('Previous announcement'),
              onClick: () => {
                if (mode === 'auto' && !leaving && entry?.id) visitedIdsRef.current.add(entry.id)
                selectIndex(clampedIndex - 1)
              },
            }, h(ChevronLeftIcon)),
            h('span', { className: 'bt-an-pager-count' }, `${clampedIndex + 1} / ${list.length}`),
            h('button', {
              type: 'button',
              className: 'bt-an-pager-btn',
              disabled: clampedIndex >= list.length - 1,
              'aria-label': t('Next announcement'),
              onClick: () => {
                if (mode === 'auto' && !leaving && entry?.id) visitedIdsRef.current.add(entry.id)
                selectIndex(clampedIndex + 1)
              },
            }, h(ChevronRightIcon)))
        : null,
      canRefresh
        ? h('button', {
            ref: checkBtnStable.ref,
            type: 'button',
            className: 'bt-soft bt-soft-sm',
            style: checkBtnStable.style,
            disabled: checking,
            'aria-busy': checking || undefined,
            onClick: handleRefresh,
          }, checking ? t('Checking…') : t('Check now'))
        : null,
      !showPager && !canRefresh && actionHref
        ? h('a', {
            className: 'bt-an-action',
            href: actionHref,
            target: '_blank',
            rel: 'noopener noreferrer',
          }, block.action.label, h(ArrowUpRightIcon))
        : null),
    h('div', { className: 'bt-an-foot-right' },
      actionHref && (showPager || canRefresh)
        ? h('a', {
            className: 'bt-an-action',
            href: actionHref,
            target: '_blank',
            rel: 'noopener noreferrer',
          }, block.action.label, h(ArrowUpRightIcon))
        : null,
      h('button', {
        type: 'button',
        className: 'bt-send bt-an-ok',
        onClick: handlePrimary,
      }, mode === 'auto' && hasMore ? t('Next') : t('Got it')))))
}
