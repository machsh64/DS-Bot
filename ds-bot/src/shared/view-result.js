// Pure `show_view` result-text helpers kept separate from `view-in-place.js`
// so cold-start transcript code (`cells.js`) can inspect settled `show_view`
// results without pulling full in-place replay/snapshot code into eager JS.
export function viewRevisionOf(text) {
  const found = /, revision: (\d+)\)\s*$/.exec(typeof text === 'string' ? text : '')
  return found === null ? undefined : Number(found[1])
}

// Every accepted show_view call returns a message starting with "The view is on screen".
// Any non-empty tool result that does not (or an error result) was refused by the host
// and must neither advance replay snapshots nor draw a card.
export const isViewShownResult = text => typeof text === 'string' && /^The view is on screen(?:\.|;|$)/.test(text.trim())

export function isRefusedViewResult(text, isError = false) {
  if (isError === true) return true
  if (typeof text !== 'string') return false
  const trimmed = text.trim()
  if (trimmed === '') return false
  return !isViewShownResult(trimmed)
}
