import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { app, paths, state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { startApp, waitFor } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

test('--updated launch that exhausts lock retries exits cleanly with diagnostic log and without booting Host', async () => {
  process.argv.push('--updated')
  process.env.DS_BOT_LOCK_WAIT_MS = '60'
  process.env.DS_BOT_LOCK_RETRY_MS = '15'

  const markerPath = join(paths.userData, 'update-handoff.json')
  writeFileSync(markerPath, JSON.stringify({ pid: process.pid + 1, at: Date.now(), reason: 'update' }))

  let attempts = 0
  app.requestSingleInstanceLock = () => {
    attempts += 1
    return false
  }

  await startApp()
  await waitFor(() => state.exits.length > 0, 'exit cleanly after lock retries exhaust')

  assert.deepEqual(state.exits, [0])
  assert.ok(attempts >= 2, `expected multiple retry attempts before giving up, got ${String(attempts)}`)
  assert.equal(state.windows.length, 0, 'must not open any window when lock is not acquired')
  assert.equal(state.tray, undefined, 'must not create tray when lock is not acquired')
  assert.equal(hostState.starts, 0, 'must not start Host when lock is not acquired')
  assert.equal(existsSync(markerPath), false, 'must clear stale handoff marker on exhaustion')

  const logPath = join(paths.userData, 'logs', 'main.log')
  assert.equal(existsSync(logPath), true, 'must write a diagnostic log entry before exiting')
  const logText = readFileSync(logPath, 'utf8')
  assert.match(logText, /^\d{4}-\d{2}-\d{2}T[^\n]+ \[main\] DS Bot [^\n]*single-instance lock remained busy/mu)
  assert.match(logText, /argv:update/u)
  assert.doesNotMatch(logText, /\] undefined\b/u, 'LogFile.write must pass source="main" and message body separately')
})
