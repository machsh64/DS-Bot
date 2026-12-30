// Edge scroll-fade measurement and React hook (`measureScrollFade`, `useScrollFade`).
// Kept independent from heavy popover/menu carriers so `select-menu.js` and settings
// strips can apply scroll-edge masks without pulling menu code into eager bundles.
import { useLayoutEffect } from 'react'
import { measureScrollFade } from './scroll-fade-measure.js'

export { measureScrollFade }

// Keeps `data-fade` (vertical) or `data-fade-x` (horizontal) synced on a scrollable element
// so CSS can apply edge fade masks only where clipped content exists. Re-measures on scroll,
// element/child resize, DOM child/text mutations, and `syncKey` changes (e.g. element tag swap).
export function useScrollFade(ref, { axis = 'y', active = true, threshold = 2, syncKey = null } = {}) {
  useLayoutEffect(() => {
    if (!active) return undefined
    const el = ref?.current
    if (!el) return undefined
    const attr = axis === 'x' ? 'data-fade-x' : 'data-fade'
    let disposed = false
    let raf = null
    let pending = false
    let lastAttr = null
    const sync = () => {
      if (disposed) return
      const next = measureScrollFade(el, axis, threshold)
      if (next === lastAttr) return
      lastAttr = next
      if (next) {
        if (typeof el.getAttribute !== 'function' || el.getAttribute(attr) !== next) {
          el.setAttribute?.(attr, next)
        }
      } else if (typeof el.hasAttribute !== 'function' || el.hasAttribute(attr)) {
        el.removeAttribute?.(attr)
      }
    }
    const schedule = () => {
      if (disposed || pending) return
      pending = true
      if (typeof requestAnimationFrame === 'function') {
        const id = requestAnimationFrame(() => {
          pending = false
          raf = null
          sync()
        })
        if (pending) raf = id
      } else {
        queueMicrotask(() => {
          pending = false
          sync()
        })
      }
    }
    const observed = new WeakSet()
    let resizeObserver = null
    const observeChildren = () => {
      if (!resizeObserver) return
      for (const child of el.children ?? []) {
        if (!child || typeof child !== 'object' || observed.has(child)) continue
        observed.add(child)
        resizeObserver.observe(child)
      }
    }
    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(schedule)
      resizeObserver.observe(el)
      observeChildren()
    }
    let mutationObserver = null
    if (typeof MutationObserver === 'function') {
      mutationObserver = new MutationObserver((records) => {
        if (!Array.isArray(records) || records.some(record => record?.type === 'childList' && record.target === el)) {
          observeChildren()
        }
        schedule()
      })
      mutationObserver.observe(el, { childList: true, subtree: true, characterData: true })
    }
    sync()
    el.addEventListener?.('scroll', schedule, { passive: true })
    return () => {
      disposed = true
      pending = false
      if (raf !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
      raf = null
      el.removeEventListener?.('scroll', schedule)
      resizeObserver?.disconnect()
      mutationObserver?.disconnect()
    }
  }, [ref, axis, active, threshold, syncKey])
}
