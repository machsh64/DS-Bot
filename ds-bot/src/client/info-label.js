// A row name with its description folded behind a small button: nothing extra to read
// until asked, and still reachable by touch, keyboard and screen readers.
import { createElement as h, useState } from 'react'
import { t } from './i18n.js'
import { InfoIcon } from './icons-more.js'

export function InfoLabel({ label, info }) {
  const [open, setOpen] = useState(false)
  return h('span', { className: 'bt-info' },
    h('span', { className: 'bt-info-head' },
      label,
      info ? h('button', { type: 'button', className: 'bt-info-btn', 'aria-label': `${label} · ${t('Details')}`, title: t('Details'), 'aria-expanded': open, onClick: () => setOpen(!open) }, h(InfoIcon)) : null),
    info && open ? h('span', { className: 'bt-set-hint bt-info-text' }, info) : null)
}
