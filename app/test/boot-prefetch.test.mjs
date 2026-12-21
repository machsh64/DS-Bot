import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { SESSION_STORAGE, STORAGE } from '../../ds-bot/src/client/storage.js'
import { predictInitialDmSession } from '../ui/src/boot-prefetch.js'

const memoryStorage = (entries = {}) => {
  const map = new Map(Object.entries(entries))
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: (key) => { map.delete(key) },
  }
}

const sampleState = {
  mainBotId: 'bot-main',
  bots: [
    { id: 'bot-main', sessionId: 'sess-main-1', parts: ['sess-main-0', 'sess-main-1'] },
    { id: 'bot-two', sessionId: 'sess-two-2', parts: ['sess-two-1', 'sess-two-2'] },
  ],
  rooms: [
    { id: 'room-1', sessionId: 'sess-room-1', ownParts: ['sess-room-1'] },
  ],
}

test('predictInitialDmSession respects STORAGE.surface and SESSION_STORAGE.desktopSession', () => {
  const prevLocal = globalThis.localStorage
  const prevSession = globalThis.sessionStorage
  try {
    // 1. Agent surface skips DM prefetch.
    globalThis.localStorage = memoryStorage({ [STORAGE.surface]: 'agent' })
    globalThis.sessionStorage = memoryStorage({})
    assert.equal(predictInitialDmSession(sampleState), null)

    // 2. Saved bot in sessionStorage prefetches that bot's current part instead of mainBot.
    globalThis.localStorage = memoryStorage({ [STORAGE.surface]: 'team' })
    globalThis.sessionStorage = memoryStorage({ [SESSION_STORAGE.desktopSession]: 'bot-two' })
    assert.equal(predictInitialDmSession(sampleState), 'sess-two-2')

    // 3. Saved historical part id resolves to that bot's latest part.
    globalThis.sessionStorage = memoryStorage({ [SESSION_STORAGE.desktopSession]: 'sess-two-1' })
    assert.equal(predictInitialDmSession(sampleState), 'sess-two-2')

    // 4. Saved room skips DM prefetch.
    globalThis.sessionStorage = memoryStorage({ [SESSION_STORAGE.desktopSession]: 'room-1' })
    assert.equal(predictInitialDmSession(sampleState), null)

    // 5. No saved session falls back to mainBotId.
    globalThis.sessionStorage = memoryStorage({})
    assert.equal(predictInitialDmSession(sampleState), 'sess-main-1')
  } finally {
    globalThis.localStorage = prevLocal
    globalThis.sessionStorage = prevSession
  }
})

test('team.js storage key literals stay aligned with STORAGE and SESSION_STORAGE', () => {
  const teamSrc = readFileSync(resolve(import.meta.dirname, '..', 'ui', 'src', 'team.js'), 'utf8')
  const shownMatch = teamSrc.match(/SHOWN_SESSION_KEY\s*=\s*['"]([^'"]+)['"]/)
  const tabsMatch = teamSrc.match(/WORKSPACE_TABS_STORAGE_KEY\s*=\s*['"]([^'"]+)['"]/)
  assert.equal(shownMatch?.[1], SESSION_STORAGE.desktopSession)
  assert.equal(tabsMatch?.[1], STORAGE.workspaceTabs)
})
