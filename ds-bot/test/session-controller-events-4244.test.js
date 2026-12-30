import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { install as installChatIndex } from '../src/host/chat-index.js'
import { install as installParts } from '../src/host/parts.js'
import { fakeContext } from './fake-ctx.js'

// #4244: DSH removed the deprecated sessionController.page() alias in favour of the
// identical events(). History reads (partLines -> eventsBackwards -> sessionController)
// must go through events(); with only events() present they must still read history.
test('partLines reads history through sessionController.events() when page() is gone', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-session-controller-events-'))
  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const events = [
    { seq: 0, time: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] } },
  ]
  // The DSH master sessionController: events() only, no page() alias.
  ctx.sessionController = {
    async events() {
      return { records: events.map(event => ({ event })), hasMore: false }
    },
  }
  const rt = {
    home,
    ctx,
    config: { heldBackStartupDelayMs: null },
    state: {},
    warn: (...args) => assert.fail(args.join(' ')),
    readOnly: () => undefined,
    save: async () => {},
  }
  installChatIndex(rt)
  installParts(rt)
  const lines = []
  for await (const line of rt.partLines('s1', AbortSignal.timeout(10_000))) lines.push(line)
  assert.deepEqual(lines.map(line => line.text), ['User: hello'])
})
