import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { app, paths, state } from './helpers/fake-electron.mjs'
import { startApp, waitFor } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

test('--updated startup error writes redacted [main] log, releases lock, and exits 1', async () => {
  process.argv.push('--updated')
  const fakeSecret = ['sk', '1234567890abcdef1234567890abcdef'].join('-')
  const homeLeak = join(homedir(), 'private-handoff-dir', 'boom.js')
  app.requestSingleInstanceLock = () => {
    const err = new Error(`lock probe blew up at ${homeLeak} token=${fakeSecret}`)
    err.stack = `Error: lock probe blew up at ${homeLeak} token=${fakeSecret}\n    at probe (${homeLeak}:12:3)`
    throw err
  }

  await startApp()
  await waitFor(() => state.exits.length > 0, 'exit with status 1 on handoff startup exception')

  assert.deepEqual(state.exits, [1])
  assert.ok((state.lockReleased ?? 0) >= 1, 'must release single-instance lock before exiting on startup error')

  const logPath = join(paths.userData, 'logs', 'main.log')
  assert.equal(existsSync(logPath), true)
  const logText = readFileSync(logPath, 'utf8')
  assert.match(logText, /^\d{4}-\d{2}-\d{2}T[^\n]+ \[main\] DS Bot: update handoff startup failed:/mu)
  assert.doesNotMatch(logText, /\] undefined\b/u, 'LogFile.write must never emit literal undefined body')
  assert.equal(logText.includes(fakeSecret), false, 'error details written via LogFile.write must be redacted')
  assert.equal(logText.includes(homedir()), false, 'home directory paths in stack trace must be redacted')
})
