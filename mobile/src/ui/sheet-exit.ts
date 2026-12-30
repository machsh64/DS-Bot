// A bottom sheet is a native window that stays up while its panel slides away. iOS refuses
// to present anything over a window that is leaving, and Android stacks the two, so what a
// sheet's row leads to (a page, a reader, a question) waits here until the window is gone.
let up = 0
let waiting: (() => void)[] = []

/** A sheet's window is up; the returned call, good once, says that it has gone. */
export function sheetUp(): () => void {
  up += 1
  let gone = false
  return () => {
    if (gone) return
    gone = true
    up -= 1
    if (up > 0) return
    const due = waiting
    waiting = []
    // One that fails must not take the others with it, nor fail unseen.
    for (const run of due) {
      try { run() } catch (failure) { setTimeout(() => { throw failure }) }
    }
  }
}

/** Runs once no sheet is up: at once when none is. The caller closes its own sheet. */
export function afterSheets(run: () => void): void {
  if (up === 0) run()
  else waiting.push(run)
}
