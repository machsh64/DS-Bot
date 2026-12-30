// Reordering the panel's tabs with the pointer. The held tab follows the pointer, the ones
// it passes step aside on the list spring, and on release every tab glides from where it is
// on screen to its new place, so letting go mid-move never jumps.
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { SPRING_LIST, glideHome, reducedMotion, stopGlide } from './motion.js'
import { ESCAPE_PRIORITY, useEscape } from './overlay-hooks.js'

const SLOP = 4
const EDGE = 28
const TRACK = 'translate'

export function usePanelTabDrag({ box, capsule, spot, order, activeKey, onMove }) {
  const live = useRef(null)
  const landing = useRef(null)
  const now = useRef(null)
  const [dragging, setDragging] = useState(false)
  // Escape puts the tab back; the panel under it stays open.
  useEscape(() => live.current?.cancel(), dragging, { priority: ESCAPE_PRIORITY.MENU })
  now.current = { order, activeKey, onMove }
  const nodesOf = () => new Map([...(box.current?.querySelectorAll('[data-key].bt-ptab-wrap') ?? [])].map(node => [node.dataset.key, node]))

  // After the new order is laid out: from the place on screen to the place in the row.
  useLayoutEffect(() => {
    const from = landing.current
    if (from === null) return
    landing.current = null
    for (const [key, node] of nodesOf()) {
      const by = (from.get(key) ?? node.offsetLeft) - node.offsetLeft
      if (Math.abs(by) > 0.5 && !reducedMotion()) glideHome(node, by, SPRING_LIST, x => ({ translate: `${x}px` }), { track: TRACK })
    }
  })
  useEffect(() => () => live.current?.stop(), [])

  const start = (key, event) => {
    if (event.button !== 0 || event.pointerType === 'touch' || event.target.closest?.('.bt-ptab-x')) return
    const row = box.current
    const pointer = event.pointerId
    const startX = event.clientX
    const startScroll = row.scrollLeft
    let clientX = startX
    let frame = 0
    let items = null
    let target = key

    const begin = () => {
      const nodes = nodesOf()
      items = now.current.order.filter(item => nodes.has(item)).map((item) => {
        const node = nodes.get(item)
        stopGlide(node, TRACK)
        return { key: item, node, left: node.offsetLeft, width: node.offsetWidth }
      })
      const held = items.find(item => item.key === key)
      if (!held) return false
      held.node.dataset.dragged = ''
      row.dataset.dragging = ''
      setDragging(true)
      return true
    }
    const place = () => {
      const from = items.findIndex(item => item.key === key)
      const held = items[from]
      const first = items[0].left
      const end = items.at(-1).left + items.at(-1).width
      const by = Math.max(first - held.left, Math.min(clientX - startX + row.scrollLeft - startScroll, end - held.left - held.width))
      const left = held.left + by
      const right = left + held.width
      // It takes a neighbour's place once its leading edge is past that neighbour's middle.
      let to = from
      while (to > 0 && left < items[to - 1].left + items[to - 1].width / 2) to -= 1
      if (to === from) while (to < items.length - 1 && right > items[to + 1].left + items[to + 1].width / 2) to += 1
      target = items[to].key
      const gap = items.length > 1 ? items[1].left - items[0].left - items[0].width : 0
      items.forEach((item, index) => {
        const aside = index > from && index <= to ? -(held.width + gap) : index < from && index >= to ? held.width + gap : 0
        item.shift = index === from ? by : aside
        item.node.style.translate = item.shift === 0 ? '' : `${item.shift}px`
      })
      // The highlight belongs to the active tab and goes where it goes.
      const active = items.find(item => item.key === now.current.activeKey)
      if (active && capsule.current) {
        capsule.current.style.translate = active.shift === 0 ? '' : `${active.shift}px`
        capsule.current.style.transition = active.key === key ? 'none' : getComputedStyle(active.node).transition
      }
    }
    // Held near an end of a row that overflows, the row scrolls, faster the closer it is.
    const scroll = () => {
      const rect = row.getBoundingClientRect()
      const pull = clientX < rect.left + EDGE ? (clientX - rect.left - EDGE) / EDGE : clientX > rect.right - EDGE ? (clientX - rect.right + EDGE) / EDGE : 0
      if (pull !== 0) {
        row.scrollLeft += Math.max(-1, Math.min(1, pull)) * 10
        place()
      }
      frame = requestAnimationFrame(scroll)
    }
    const onPointerMove = (move) => {
      if (move.pointerId !== pointer) return
      clientX = move.clientX
      if (items === null) {
        if (Math.abs(clientX - startX) < SLOP) return
        if (!begin()) { stop(); return }
        frame = requestAnimationFrame(scroll)
      }
      place()
    }
    const stop = (moved = false, swallowClick = false) => {
      live.current = null
      cancelAnimationFrame(frame)
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('blur', onBlur)
      if (items === null) return
      setDragging(false)
      const origin = row.getBoundingClientRect().left - row.scrollLeft + row.clientLeft
      const seen = new Map(items.map(item => [item.key, item.node.getBoundingClientRect().left - origin]))
      const active = items.find(item => item.key === now.current.activeKey)
      const activeBy = active ? seen.get(active.key) - active.left : 0
      if (moved && active && spot.current && capsule.current) {
        spot.current = { ...spot.current, left: spot.current.left + activeBy, right: spot.current.right - activeBy }
      }
      if (capsule.current) {
        capsule.current.style.translate = ''
        capsule.current.style.transition = ''
        if (!moved && Math.abs(activeBy) > 0.5 && !reducedMotion()) {
          glideHome(capsule.current, activeBy, SPRING_LIST, x => ({ translate: `${x}px` }), { track: TRACK })
        }
      }
      delete row.dataset.dragging
      for (const item of items) { delete item.node.dataset.dragged; item.node.style.translate = '' }
      landing.current = seen
      items = null
      if (swallowClick) {
        // The click that follows pointerup belongs to the drag, not to the tab.
        const swallow = (click) => { click.stopPropagation(); click.preventDefault() }
        window.addEventListener('click', swallow, { capture: true, once: true })
        setTimeout(() => window.removeEventListener('click', swallow, true), 0)
      }
    }
    const drop = (to, swallowClick = false) => { const dragged = items !== null; const moved = dragged && to !== key; stop(moved, swallowClick); if (dragged) now.current.onMove(key, to) }
    const onUp = (up) => { if (up.pointerId === pointer) drop(target, true) }
    const onCancel = (cancel) => { if (cancel.pointerId === pointer) drop(key, false) }
    const onBlur = () => drop(key, false)
    live.current?.stop()
    live.current = { stop, cancel: () => drop(key) }
    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('blur', onBlur)
  }
  return key => ({ onPointerDown: event => start(key, event) })
}
