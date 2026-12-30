import { createElement as h, useMemo, useState } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { ChevronRightIcon } from '../../../ds-bot/src/client/icons.js'
import { Collapse } from '../../../ds-bot/src/client/motion.js'

const JSON_BLOCK_MAX_CHARS = 20_000

// Lightweight collapsible JSON block for non-text/non-attachment content blocks (`row.rest`).
export function JsonBlock({ label, payload, defaultOpen = false, truncatedLabel }) {
  const [open, setOpen] = useState(defaultOpen)
  const body = useMemo(() => {
    if (!open) return ''
    let serialized
    try { serialized = JSON.stringify(payload, null, 2) ?? String(payload) } catch { serialized = String(payload) }
    if (serialized.length > JSON_BLOCK_MAX_CHARS) {
      const footer = typeof truncatedLabel === 'function'
        ? truncatedLabel(serialized.length)
        : t('… ({count} chars total)', { count: serialized.length })
      return `${serialized.slice(0, JSON_BLOCK_MAX_CHARS)}\n${footer}`
    }
    return serialized
  }, [open, payload, truncatedLabel])
  return h('div', { className: 'dsb-json-block', 'data-open': open || undefined },
    h('button', {
      type: 'button',
      className: 'dsb-json-toggle',
      'aria-expanded': open,
      onClick: () => setOpen(value => !value),
    },
    h('span', { className: 'dsb-json-chev', 'aria-hidden': true }, h(ChevronRightIcon)),
    label ?? t('Content')),
    h(Collapse, { open }, open ? h('pre', { className: 'dsb-json-body' }, body) : null))
}
