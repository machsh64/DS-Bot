// node:test runs t.after hooks in the order they were added, so a test that adds "remove the
// folder" first removes it while the host it starts later still has the database open, which
// Windows refuses. This runs the cleanups of one test last-added first.
const stacks = new WeakMap()

export function cleanup(t, fn) {
  let stack = stacks.get(t)
  if (stack === undefined) {
    stack = []
    stacks.set(t, stack)
    t.after(async () => {
      const errors = []
      while (stack.length > 0) {
        try { await stack.pop()() } catch (error) { errors.push(error) }
      }
      if (errors.length > 0) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'cleanup failed')
    })
  }
  stack.push(fn)
}
