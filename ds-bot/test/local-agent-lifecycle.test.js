import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { install } from '../src/host/local-agents/index.js'
import { refreshSearchDirs } from '../src/host/local-agents/discover.js'

test('disposing during initial CLI discovery drains the scan without touching an inactive context', async () => {
  const root = new Context()
  let live = 0
  root.provide('llm', {
    registerAdapter() {
      live++
      return Object.assign(() => { live-- }, { replace() {} })
    },
  })
  await root.plugin(Object.assign(ctx => {
    install({ ctx, state: {}, teamTools: [], load: async () => {} })
  }, { inject: ['llm'] }))
  await root.fiber.dispose()
  await refreshSearchDirs()
  assert.equal(live, 0)
})

test('local-agents registers its teardown with rt.registerShutdownDrain and unregisters once settled', async () => {
  const root = new Context()
  const drains = []
  root.provide('llm', {
    listProviders: () => [],
    registerAdapter() {
      return Object.assign(() => {}, { replace() {} })
    },
  })
  await root.plugin(Object.assign(ctx => {
    install({
      ctx,
      state: {},
      teamTools: [],
      load: async () => {},
      registerShutdownDrain: (fn) => {
        drains.push(fn)
        return () => {
          const idx = drains.indexOf(fn)
          if (idx !== -1) drains.splice(idx, 1)
        }
      },
    })
  }, { inject: ['llm'] }))
  assert.equal(drains.length, 1, 'local-agents registers its shutdown drain')
  await root.fiber.dispose()
  await Promise.resolve()
  assert.equal(drains.length, 0, 'local-agents unregisters its shutdown drain after teardown settles')
})

test('shutdown drain disposes an object-shaped adapter registration handle once', async () => {
  const root = new Context()
  const drains = []
  let disposed = 0
  root.provide('llm', {
    listProviders: () => [],
    registerAdapter() {
      return { replace() {}, dispose() { disposed += 1 } }
    },
  })
  await root.plugin(Object.assign(ctx => {
    install({
      ctx,
      state: { bots: { bot: { model: 'local-codex-cli/default' } } },
      teamTools: [],
      load: async () => {},
      registerShutdownDrain: (fn) => {
        drains.push(fn)
        return () => {
          const idx = drains.indexOf(fn)
          if (idx !== -1) drains.splice(idx, 1)
        }
      },
    }, { refreshSearchDirs: async () => {}, findExecutable: () => undefined })
  }, { inject: ['llm'] }))
  assert.equal(drains.length, 1, 'local-agents registers its shutdown drain')
  await drains[0]()
  assert.equal(disposed, 1, 'object-shaped registration dispose() runs during the shutdown drain')
  await root.fiber.dispose()
  assert.equal(disposed, 1, 'context teardown reuses the settled drain instead of disposing twice')
})
