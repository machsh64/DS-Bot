import { createElement as h } from 'react'

export const lineIcon = (paths, className) => function LineIcon() {
  return h('svg', { className, width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    paths.map((item, index) => (Array.isArray(item)
      ? h('path', { key: index, d: item[0], className: item[1] })
      : h('path', { key: index, d: item }))))
}
