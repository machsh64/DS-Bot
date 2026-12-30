// The files a message presents, as rows. User messages draw them on the first screen, so they
// stay apart from the card rows in deep-view-row.js, which the desktop window loads on demand.
import { createElement as h, Fragment, useState } from 'react'
import { ChevronDownIcon, ChevronUpIcon, FileIcon } from '../icons.js'
import { t } from '../i18n.js'

const baseNameOf = path => String(path ?? '').split(/[\\/]/).filter(Boolean).at(-1) || String(path ?? '')

export function DeepViewFileRows({
  files = [],
  collapseAt = 3,
  onOpen = null,
  actions = null,
  renderImage = null,
  variant = 'list',
  ariaLabel = undefined,
  className = '',
  dataAttrs = null,
  moreCount = 0,
  onMore = null,
}) {
  const [expanded, setExpanded] = useState(false)
  const list = Array.isArray(files) ? files : []
  if (list.length === 0) return null

  if (variant === 'chips') {
    const shown = collapseAt > 0 && !expanded ? list.slice(0, collapseAt) : list
    const hiddenCount = moreCount > 0 ? moreCount : Math.max(0, list.length - shown.length)
    return h('div', { className: ['bt-changes-files', className].filter(Boolean).join(' ') },
      shown.map((file, index) => h('button', {
        key: file.key ?? `${file.index ?? index}:${file.path}`,
        type: 'button',
        className: 'bt-changes-file bt-changes-file-btn',
        'data-bt-changes-file': file.path,
        title: file.path,
        onClick: () => onOpen?.(file, index),
      }, file.name ?? file.path)),
      hiddenCount > 0
        ? h('button', {
            type: 'button',
            className: 'bt-changes-file bt-changes-more bt-changes-file-btn',
            onClick: () => (typeof onMore === 'function' ? onMore() : setExpanded(true)),
          }, t('and {count} more', { count: hiddenCount }))
        : null)
  }

  const collapsible = Number.isFinite(collapseAt) && collapseAt > 0 && list.length > collapseAt
  const visibleFiles = collapsible && !expanded ? list.slice(0, collapseAt) : list

  return h('div', {
    className: ['dsb-deliverables', className].filter(Boolean).join(' '),
    role: ariaLabel ? 'region' : undefined,
    'aria-label': ariaLabel,
    ...dataAttrs,
  },
  visibleFiles.map((file, index) => {
    const name = file.name || baseNameOf(file.path)
    const key = file.key ?? `${file.path ?? name}:${index}`
    const rowActions = typeof actions === 'function' ? (actions(file, index) ?? []).filter(Boolean) : []
    const canOpen = typeof onOpen === 'function' && file.canOpen !== false
    const iconNode = file.icon
      ? file.icon
      : h('span', { className: 'dsb-deliverable-icon', 'aria-hidden': true }, h(FileIcon))
    const card = h('div', { key, className: 'dsb-deliverable' },
      iconNode,
      h('span', { className: 'dsb-deliverable-text' },
        canOpen
          ? h('button', {
              type: 'button',
              className: 'dsb-deliverable-link',
              title: file.path || name,
              'aria-label': t('Open {name}', { name }),
              onClick: () => onOpen(file, index),
            }, name)
          : h('span', { className: 'dsb-deliverable-name', title: file.path || name }, name),
        file.description ? h('span', { className: 'dsb-deliverable-desc' }, file.description) : null),
      rowActions.length > 0
        ? h('div', { className: 'dsb-deliverable-actions' }, rowActions.map((act, actIdx) => (
            typeof act.render === 'function'
              ? h(Fragment, { key: act.key ?? actIdx }, act.render())
              : h('button', {
                  key: act.key ?? actIdx,
                  type: 'button',
                  className: 'bt-icon-btn dsb-deliverable-act',
                  'data-deliverable-action': act.dataAction,
                  'aria-label': act.label,
                  title: act.title ?? act.label,
                  onClick: act.onClick,
                }, act.icon)
          )))
        : null)
    return typeof renderImage === 'function' && file.image === true
      ? renderImage(file, card, index)
      : card
  }),
  collapsible
    ? h('button', {
        type: 'button',
        className: 'dsb-deliverables-toggle',
        'aria-expanded': expanded,
        onClick: () => setExpanded(value => !value),
      },
      h('span', null, expanded ? t('Show fewer files') : t('Show all {count} files', { count: list.length })),
      expanded ? h(ChevronUpIcon) : h(ChevronDownIcon))
    : null)
}
