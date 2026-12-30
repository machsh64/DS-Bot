// The Chromium the desktop browser tests drive: BROWSER_EXECUTABLE_PATH when set, else
// Playwright's own build, else an installed Chrome-compatible browser.
// Without any of them a local run may skip. CI must not: a skipped test there still reports green.
import { existsSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { resolveBrowserLaunchCandidates } from '../../../ds-bot/src/host/browser/executable.js'

export const NO_TEST_BROWSER = 'No Chromium for the browser tests. Run "npx playwright-core install --only-shell chromium" in app/.'

export function isCiEnvironment(env = process.env) {
  const raw = env?.CI
  if (typeof raw !== 'string') return Boolean(raw)
  const trimmed = raw.trim()
  return trimmed !== '' && !/^(?:0|false)$/iu.test(trimmed)
}

// Returns null only when a local run has no browser. A browser that is there but fails to start throws.
export async function launchTestBrowser({
  env = process.env,
  exists = existsSync,
  launch = options => chromium.launch(options),
} = {}) {
  const executablePath = env.BROWSER_EXECUTABLE_PATH?.trim()
  const found = resolveBrowserLaunchCandidates({ executablePath, playwrightExecutablePath: chromium.executablePath(), env, exists })
  const linuxRootArgs = process.platform === 'linux' && process.getuid?.() === 0
    ? { args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] }
    : {}
  if (found.ok) {
    let firstError = null
    for (const candidate of found.candidates) {
      try {
        return await launch({ headless: true, executablePath: candidate.executablePath, ...linuxRootArgs })
      } catch (err) {
        firstError ??= err
      }
    }
    throw firstError
  }
  if (executablePath) throw new Error(`BROWSER_EXECUTABLE_PATH does not exist: ${executablePath}`)
  if (isCiEnvironment(env) || env.DSB_REQUIRE_BROWSER === '1') throw new Error(NO_TEST_BROWSER)
  return null
}
