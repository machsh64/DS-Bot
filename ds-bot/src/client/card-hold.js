import { useLayoutEffect, useRef } from 'react'

// Tells the docks which waiting cards the transcript draws, so a card shows in one place. A card
// is known by its own id: the id of its call may be on other calls too.
// A layout effect: an untouched dock drops its copy before the first paint.
export function useShownCards(actions, sessionId, shownIds) {
  const key = JSON.stringify(shownIds)
  useLayoutEffect(() => {
    const ids = JSON.parse(key)
    if (ids.length === 0 || !actions.noteCards) return undefined
    actions.noteCards(sessionId, ids, 1)
    return () => actions.noteCards(sessionId, ids, -1)
  }, [sessionId, key])
}

// Keep an edited dock card in place when its history cell mounts. Only the
// request's identity is shared; drafts and secret values stay in the component.
export function useDockHold(sessionId, kind, requestId, actions, inline) {
  const release = useRef(null)
  const note = actions.noteHeldCard
  useLayoutEffect(() => () => {
    const stop = release.current
    release.current = null
    stop?.()
  }, [sessionId, kind, requestId, note, inline])
  return () => {
    if (inline || release.current || !note) return
    release.current = () => note(sessionId, kind, requestId, -1)
    note(sessionId, kind, requestId, 1)
  }
}
