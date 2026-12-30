import { useLayoutEffect } from 'react'
import { liveSprings, reducedEffects, reducedMotion } from '../../../ds-bot/src/client/motion.js'
import { atTail, createTailEase } from './tail-ease.js'

// `deps` are those of the observer that keeps the scroller at its end, which has to run first.
// `scrollTo` may be new on every render and is left out: a rerun would end the glide.
export function useTailEase(scrollerRef, sessionId, scrollTo, deps) {
  useLayoutEffect(() => {
    const node = scrollerRef.current
    const column = node?.querySelector?.(':scope > .dsb-column')
    if (!column || typeof ResizeObserver !== 'function' || typeof node.addEventListener !== 'function') return undefined
    const ease = createTailEase(node, {
      liveSprings,
      still: () => reducedMotion() || reducedEffects(),
      scrollTo: top => scrollTo(node, top),
    })
    const onScroll = () => { if (!atTail(node)) ease.release() }
    const observer = new ResizeObserver(ease.sync)
    node.addEventListener('scroll', onScroll, { passive: true })
    observer.observe(column)
    observer.observe(node)
    return () => {
      observer.disconnect()
      node.removeEventListener('scroll', onScroll)
      ease.clear()
    }
  }, [scrollerRef, sessionId, ...deps])
}
