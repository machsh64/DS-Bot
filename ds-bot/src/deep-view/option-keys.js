// Lightweight option-key shortcut registry shared by DS Bot's QuestionCard,
// Inbox, and Deep View OptionsInput so eager cold-start chunks never pull the
// full Deep View renderer or chart/diagram vendors.
import { useEffect, useRef, useSyncExternalStore } from 'react'

export const keyLetter = index => String.fromCharCode(65 + index)

const isTypingTarget = node => (typeof HTMLInputElement !== 'undefined' && node instanceof HTMLInputElement)
  || (typeof HTMLTextAreaElement !== 'undefined' && node instanceof HTMLTextAreaElement)
  || (typeof HTMLSelectElement !== 'undefined' && node instanceof HTMLSelectElement)
  || (typeof HTMLElement !== 'undefined' && node instanceof HTMLElement && node.isContentEditable)

// ArrowUp, ArrowDown, Home and End walk a list's rows. In a text row the keys stay with
// the text until the caret is at its edge.
export function stepListFocus(event, selector) {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false
  const { target } = event
  if (event.nativeEvent?.isComposing || event.isComposing) return false
  if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') {
    const atEdge = event.key === 'ArrowUp' ? target.selectionEnd === 0 : event.key === 'ArrowDown' && target.selectionStart === target.value.length
    if (!atEdge) return false
  }
  const rows = [...event.currentTarget.querySelectorAll(selector)]
  const at = rows.indexOf(target)
  if (rows.length < 2 || at === -1) return false
  event.preventDefault()
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 : (at + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length
  rows[next].focus()
  return true
}

const keyCards = (() => {
  let count = 0
  const listeners = new Set()
  return {
    subscribe: (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    getSnapshot: () => count,
    set: (change) => {
      count = change(count)
      for (const fn of listeners) fn()
    },
  }
})()

export function useOptionKeys(count, onPick, ownRef) {
  const pick = useRef(onPick)
  pick.current = onPick
  const listening = useSyncExternalStore(keyCards.subscribe, keyCards.getSnapshot, keyCards.getSnapshot)
  useEffect(() => {
    if (count === 0 || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
    keyCards.set(value => value + 1)
    const onKey = (event) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.key.length !== 1) return
      if (isTypingTarget(event.target) || isTypingTarget(document.activeElement)) return
      if (document.querySelector?.('[role="dialog"], [aria-modal="true"]') !== null) return
      if (keyCards.getSnapshot() !== 1) return
      const index = event.key.toUpperCase().charCodeAt(0) - 65
      if (index >= 0 && index < count) {
        event.preventDefault()
        pick.current(index)
      } else if (index === count && ownRef?.current) {
        event.preventDefault()
        ownRef.current.focus()
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      keyCards.set(value => value - 1)
    }
  }, [count, ownRef])
  return count > 0 && listening <= 1
}
