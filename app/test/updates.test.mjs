import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  compareVersionDesc,
  fetchGitHubReleasesPages,
  isEligibleUpdate,
  isMinimumSystemVersionSatisfied,
  isNewer,
  isRollbackEligible,
  isSameVersion,
  LATEST_RELEASE_API_URL,
  relaunchOptionsForApp,
  RELEASES_URL,
  watchReleases,
  watchUpdates,
} from '../src/updates.mjs'

// electron-updater's AppUpdater, as far as the app uses it. `found` makes the answer of a
// check that finds a version, with the download that autoDownload starts.
class FakeUpdater extends EventEmitter {
  checks = 0
  downloads = 0
  feeds = []
  installs = []
  failCheck = false
  found = null
  // `wait` leaves the check pending, the way a slow answer from the feed would.
  wait = false
  downloadHandler = null
  checkForUpdates() {
    this.checks += 1
    this.emit('checking-for-update')
    if (this.failCheck) {
      const error = new Error('offline')
      this.emit('error', error)
      return Promise.reject(error)
    }
    if (this.wait) return new Promise(() => {})
    const result = this.found?.() ?? { isUpdateAvailable: false, updateInfo: { version: '0.1.7' } }
    this.emit(result.isUpdateAvailable ? 'update-available' : 'update-not-available', result.updateInfo)
    return Promise.resolve(result)
  }
  downloadUpdate(token) {
    this.downloads += 1
    return this.downloadHandler ? this.downloadHandler(token) : Promise.resolve(['installer.exe'])
  }
  setFeedURL(options) { this.feeds.push(options) }
  quitAndInstall(...args) { this.installs.push(args) }
}

const finds = (version, download) => () => ({ isUpdateAvailable: true, updateInfo: { version }, downloadPromise: download() })

const quietLog = () => {
  const lines = []
  return { lines, info: (line) => { lines.push(line) }, error: (line) => { lines.push(line) } }
}

const release = (version, options = {}) => {
  const arch = options.arch ?? 'arm64'
  return {
    tag_name: `v${version}`,
    html_url: options.page ?? `https://github.com/Fei-Craft/DS-Bot/releases/tag/v${version}`,
    draft: options.draft ?? false,
    prerelease: options.prerelease ?? false,
    assets: options.assets ?? [{ name: `DS-Bot-${version}-mac-${arch}.zip` }],
  }
}

const releaseResponse = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
})

describe('isNewer', () => {
  for (const [candidate, current, expected] of [
    ['0.1.8', '0.1.7', true],
    ['v0.2.0', '0.1.9', true],
    ['0.1.7', '0.1.7', false],
    ['0.1.6', '0.1.7', false],
    ['0.2.0', '0.2.0-rc.2', true],
    ['0.2.0-rc.2', '0.2.0', false],
    ['0.2.0-rc.10', '0.2.0-rc.2', true],
    ['0.1.10', '0.1.9', true],
    ['nightly', '0.1.7', false],
  ]) {
    test(`${candidate} compared with ${current}`, () => {
      assert.equal(isNewer(candidate, current), expected)
    })
  }
})

describe('watchReleases', () => {
  test('checks the latest release at once with the GitHub headers, or uses a given feed', async (t) => {
    const calls = []
    const fetch = async (url, options) => {
      calls.push({ url, options })
      return releaseResponse([release('0.1.7')])
    }
    const updates = watchReleases({ current: '0.1.7', arch: 'arm64', fetch, log: quietLog() })
    t.after(updates.stop)
    assert.equal(await updates.latest(), null)
    assert.deepEqual(calls[0], {
      url: 'https://api.github.com/repos/Fei-Craft/DS-Bot/releases?per_page=100',
      options: { headers: { accept: 'application/vnd.github+json', 'user-agent': 'DS-Bot/0.1.7' } },
    })

    const feed = 'http://127.0.0.1:8080/'
    const custom = watchReleases({ current: '0.1.7', arch: 'arm64', fetch, feed, log: quietLog() })
    t.after(custom.stop)
    await custom.latest()
    assert.equal(calls[1].url, feed)
  })

  test('reports a newer release and opens its page only when accepted', async (t) => {
    const page = 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.1.9'
    for (const accepted of [true, false]) {
      const asked = []
      const opened = []
      const updates = watchReleases({
        current: '0.1.7', arch: 'arm64', fetch: async () => releaseResponse([release('0.1.9', { page })]), log: quietLog(),
        ask: async version => { asked.push(version); return accepted },
        open: url => { opened.push(url) },
      })
      t.after(updates.stop)
      assert.deepEqual(await updates.latest(), { version: '0.1.9', page })
      await sleep(0)
      assert.deepEqual(asked, ['0.1.9'])
      assert.deepEqual(opened, accepted ? [page] : [])
    }
  })

  test('ignores the same or an older release', async (t) => {
    for (const version of ['0.1.7', '0.1.6']) {
      const asked = []
      const updates = watchReleases({
        current: '0.1.7', arch: 'arm64', fetch: async () => releaseResponse([release(version)]), log: quietLog(),
        ask: async value => { asked.push(value); return true }, open: () => {},
      })
      t.after(updates.stop)
      assert.equal(await updates.latest(), null)
      assert.deepEqual(asked, [])
    }
  })

  test('asks once per version and asks again for a later version', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    let version = '0.1.9'
    let checks = 0
    const asked = []
    const updates = watchReleases({
      current: '0.1.7',
      arch: 'arm64',
      fetch: async () => { checks += 1; return releaseResponse([release(version)]) },
      ask: async value => { asked.push(value); return false },
      open: () => {},
      log: quietLog(),
    })
    t.after(updates.stop)

    await updates.latest()
    await sleep(0)
    t.mock.timers.tick(4 * 60 * 60_000)
    await updates.latest()
    await sleep(0)
    version = '0.1.10'
    t.mock.timers.tick(4 * 60 * 60_000)
    await updates.latest()
    await sleep(0)

    assert.equal(checks, 3)
    assert.deepEqual(asked, ['0.1.9', '0.1.10'])
  })

  test('reports releases without asking in throwaway runs', async (t) => {
    let opens = 0
    const updates = watchReleases({
      current: '0.1.7', arch: 'arm64', fetch: async () => releaseResponse([release('0.1.9')]),
      ask: undefined, open: () => { opens += 1 }, log: quietLog(),
    })
    t.after(updates.stop)
    assert.equal((await updates.latest()).version, '0.1.9')
    assert.equal(opens, 0)
  })

  test('logs failed requests, invalid JSON, and non-HTTPS release pages without throwing', async (t) => {
    const cases = [
      [async () => releaseResponse({}, 403), 'DS Bot: update check failed: HTTP 403'],
      [async () => { throw new Error('offline') }, 'DS Bot: update check failed: offline'],
      [async () => ({ ok: true, status: 200, json: async () => { throw new Error('bad JSON') } }), 'DS Bot: update check failed: bad JSON'],
      [async () => releaseResponse([release('0.1.9', { page: 'http://github.com/Fei-Craft/DS-Bot' })]), 'DS Bot: update check failed: release page URL is not HTTPS'],
    ]
    for (const [fetch, message] of cases) {
      const log = quietLog()
      const updates = watchReleases({ current: '0.1.7', arch: 'arm64', fetch, log })
      t.after(updates.stop)
      assert.equal(await updates.latest(), null)
      assert.deepEqual(log.lines, [message])
    }
  })

  test('logs a non-array release response once', async (t) => {
    const log = quietLog()
    const updates = watchReleases({
      current: '0.1.7', arch: 'arm64', fetch: async () => releaseResponse({ releases: [] }), log,
    })
    t.after(updates.stop)
    assert.equal(await updates.latest(), null)
    assert.deepEqual(log.lines, ['DS Bot: update check failed: releases response is not an array'])
  })

  test('waits for the matching-architecture zip before asking', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    let attached = false
    const asked = []
    const updates = watchReleases({
      current: '0.1.7',
      arch: 'arm64',
      fetch: async () => releaseResponse([release('0.1.9', { arch: attached ? 'arm64' : 'x64' })]),
      ask: async version => { asked.push(version); return false },
      open: () => {},
      log: quietLog(),
    })
    t.after(updates.stop)

    assert.equal(await updates.latest(), null)
    await sleep(0)
    assert.deepEqual(asked, [])
    attached = true
    t.mock.timers.tick(4 * 60 * 60_000)
    assert.deepEqual(await updates.latest(), {
      version: '0.1.9', page: 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.1.9',
    })
    await sleep(0)
    assert.deepEqual(asked, ['0.1.9'])
  })

  test('a given asset replaces the mac zip: the deb of a Linux install', async (t) => {
    const page = 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.1.9'
    // The deb's file name uses the Debian architecture (x64 → amd64).
    const deb = version => `DS-Bot-${version}-linux-amd64.deb`
    // A release with only the mac zip does not count for a deb install.
    const misses = watchReleases({
      current: '0.1.7', arch: 'x64', asset: deb,
      fetch: async () => releaseResponse([release('0.1.9', { page })]), log: quietLog(),
    })
    t.after(misses.stop)
    assert.equal(await misses.latest(), null)

    const hits = watchReleases({
      current: '0.1.7', arch: 'x64', asset: deb,
      fetch: async () => releaseResponse([release('0.1.9', { page, assets: [{ name: 'DS-Bot-0.1.9-linux-amd64.deb' }] })]),
      log: quietLog(),
    })
    t.after(hits.stop)
    assert.deepEqual(await hits.latest(), { version: '0.1.9', page })
  })

  test('ignores prereleases for a stable installation', async (t) => {
    const updates = watchReleases({
      current: '0.1.7', arch: 'arm64',
      fetch: async () => releaseResponse([release('0.2.0-rc.2', { prerelease: true })]),
      log: quietLog(),
    })
    t.after(updates.stop)
    assert.equal(await updates.latest(), null)
  })

  test('includes prereleases when the installed version is a prerelease', async (t) => {
    const updates = watchReleases({
      current: '0.2.0-rc.1', arch: 'arm64',
      fetch: async () => releaseResponse([release('0.2.0-rc.2', { prerelease: true })]),
      log: quietLog(),
    })
    t.after(updates.stop)
    assert.deepEqual(await updates.latest(), {
      version: '0.2.0-rc.2', page: 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.2.0-rc.2',
    })
  })

  test('ignores draft releases', async (t) => {
    const updates = watchReleases({
      current: '0.1.7', arch: 'arm64',
      fetch: async () => releaseResponse([release('0.1.9', { draft: true })]),
      log: quietLog(),
    })
    t.after(updates.stop)
    assert.equal(await updates.latest(), null)
  })

  test('chooses the highest newer release with a matching zip', async (t) => {
    const updates = watchReleases({
      current: '0.1.7', arch: 'arm64',
      fetch: async () => releaseResponse([release('0.1.9'), release('0.1.10'), release('0.1.8')]),
      log: quietLog(),
    })
    t.after(updates.stop)
    assert.deepEqual(await updates.latest(), {
      version: '0.1.10', page: 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.1.10',
    })
  })

  test('logs a rejected prompt without an unhandled rejection', async (t) => {
    const unhandled = []
    const note = error => { unhandled.push(error) }
    process.on('unhandledRejection', note)
    t.after(() => { process.off('unhandledRejection', note) })
    const log = quietLog()
    const updates = watchReleases({
      current: '0.1.7', arch: 'arm64', fetch: async () => releaseResponse([release('0.1.9')]),
      ask: async () => { throw new Error('dialog failed') }, open: () => {}, log,
    })
    t.after(updates.stop)
    await updates.latest()
    await sleep(20)
    assert.deepEqual(log.lines, ['DS Bot: update 0.1.9 available', 'DS Bot: update 0.1.9 not opened: dialog failed'])
    assert.deepEqual(unhandled, [])
  })

  test('stop clears the interval', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    let checks = 0
    const updates = watchReleases({
      current: '0.1.7', arch: 'arm64',
      fetch: async () => { checks += 1; return releaseResponse([release('0.1.7')]) }, log: quietLog(),
    })
    await updates.latest()
    updates.stop()
    t.mock.timers.tick(4 * 60 * 60_000)
    assert.equal(checks, 1)
  })

  test('reports checking, then current when nothing is newer or available when one is', async (t) => {
    const none = watchReleases({
      current: '0.1.7', arch: 'arm64', fetch: async () => releaseResponse([release('0.1.7')]), log: quietLog(),
    })
    t.after(none.stop)
    assert.deepEqual(none.state(), { phase: 'checking', autoUpdate: true, channel: 'stable' })
    assert.equal(await none.latest(), null)
    assert.deepEqual(none.state(), { phase: 'current', autoUpdate: true, channel: 'stable' })

    const page = 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.1.9'
    const found = watchReleases({
      current: '0.1.7', arch: 'arm64', fetch: async () => releaseResponse([release('0.1.9', { page })]), log: quietLog(),
    })
    t.after(found.stop)
    assert.deepEqual(await found.latest(), { version: '0.1.9', page })
    assert.deepEqual(found.state(), { phase: 'available', version: '0.1.9', page, autoUpdate: true, channel: 'stable' })
  })

  test('a failed check reports failed: HTTP error, bad JSON, non-array, thrown', async (t) => {
    const cases = [
      async () => releaseResponse({}, 503),
      async () => ({ ok: true, status: 200, json: async () => { throw new Error('bad JSON') } }),
      async () => releaseResponse({ releases: [] }),
      async () => { throw new Error('offline') },
    ]
    for (const fetch of cases) {
      const updates = watchReleases({ current: '0.1.7', arch: 'arm64', fetch, log: quietLog() })
      t.after(updates.stop)
      assert.equal(await updates.latest(), null)
      assert.deepEqual(updates.state(), { phase: 'failed', autoUpdate: true, channel: 'stable' })
    }
  })

  test('check() runs the same check as the timer, but not while one is on', async (t) => {
    let calls = 0
    let gate
    const updates = watchReleases({
      current: '0.1.7', arch: 'arm64',
      fetch: () => { calls += 1; return new Promise((resolve) => { gate = resolve }) },
      log: quietLog(),
    })
    t.after(updates.stop)
    assert.deepEqual(updates.state(), { phase: 'checking', autoUpdate: true, channel: 'stable' })
    updates.check()
    assert.equal(calls, 1)
    gate(releaseResponse([release('0.1.7')]))
    await updates.latest()
    assert.deepEqual(updates.state(), { phase: 'current', autoUpdate: true, channel: 'stable' })
    updates.check()
    assert.equal(calls, 2)
    assert.deepEqual(updates.state(), { phase: 'checking', autoUpdate: true, channel: 'stable' })
    gate(releaseResponse([release('0.1.7')]))
    await updates.latest()
    assert.deepEqual(updates.state(), { phase: 'current', autoUpdate: true, channel: 'stable' })
  })

  test('listeners hear every state change until they unsubscribe', async (t) => {
    const updates = watchReleases({
      current: '0.1.7', arch: 'arm64', fetch: async () => releaseResponse([release('0.1.7')]), log: quietLog(),
    })
    t.after(updates.stop)
    const seen = []
    const off = updates.subscribe(state => seen.push(state.phase))
    await updates.latest()
    assert.deepEqual(seen, ['current'])
    updates.check()
    await updates.latest()
    await sleep(0)
    assert.deepEqual(seen, ['current', 'checking', 'current'])
    off()
    updates.check()
    await updates.latest()
    await sleep(0)
    assert.deepEqual(seen, ['current', 'checking', 'current'])
  })

  test('autoUpdate=false skips automatic checks and prompts, still allows manual check(), and toggles cleanly', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    const page = 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.1.9'
    let calls = 0
    const asked = []
    const updates = watchReleases({
      current: '0.1.7', arch: 'arm64', autoUpdate: false,
      fetch: async () => { calls += 1; return releaseResponse([release('0.1.9', { page })]) },
      ask: async version => { asked.push(version); return true },
      open: () => {},
      log: quietLog(),
    })
    t.after(updates.stop)

    assert.equal(calls, 0)
    assert.deepEqual(updates.state(), { phase: 'idle', autoUpdate: false, channel: 'stable' })
    t.mock.timers.tick(8 * 60 * 60_000)
    assert.equal(calls, 0)

    // Manual check works and reports available without popping a prompt.
    updates.check()
    assert.deepEqual(await updates.latest(), { version: '0.1.9', page })
    assert.equal(calls, 1)
    assert.deepEqual(asked, [])
    assert.deepEqual(updates.state(), { phase: 'available', version: '0.1.9', page, autoUpdate: false, channel: 'stable' })

    // Re-enabling starts the timer; turning back off stops it.
    updates.setAutoUpdate(true)
    assert.deepEqual(updates.state(), { phase: 'available', version: '0.1.9', page, autoUpdate: true, channel: 'stable' })
    t.mock.timers.tick(4 * 60 * 60_000)
    await updates.latest()
    assert.equal(calls, 2)
    assert.deepEqual(asked, ['0.1.9'])

    updates.setAutoUpdate(false)
    t.mock.timers.tick(8 * 60 * 60_000)
    assert.equal(calls, 2)
  })

  test('turning autoUpdate on from idle starts an immediate check', async (t) => {
    let calls = 0
    const updates = watchReleases({
      current: '0.1.7', arch: 'arm64', autoUpdate: false,
      fetch: async () => { calls += 1; return releaseResponse([release('0.1.7')]) },
      log: quietLog(),
    })
    t.after(updates.stop)
    assert.equal(calls, 0)
    updates.setAutoUpdate(true)
    assert.equal(calls, 1)
    await updates.latest()
    assert.deepEqual(updates.state(), { phase: 'current', autoUpdate: true, channel: 'stable' })
  })

  test('turning autoUpdate off while a check is in flight suppresses prompt and clears latest', async (t) => {
    const page = 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.1.9'
    let gate
    const asked = []
    const updates = watchReleases({
      current: '0.1.7', arch: 'arm64',
      fetch: () => new Promise(resolve => { gate = resolve }),
      ask: async version => { asked.push(version); return true },
      open: () => {},
      log: quietLog(),
    })
    t.after(updates.stop)
    assert.deepEqual(updates.state(), { phase: 'checking', autoUpdate: true, channel: 'stable' })

    updates.setAutoUpdate(false)
    assert.equal(await updates.latest(), null)
    gate(releaseResponse([release('0.1.9', { page })]))
    await sleep(10)
    assert.deepEqual(asked, [])
    assert.deepEqual(updates.state(), { phase: 'available', version: '0.1.9', page, autoUpdate: false, channel: 'stable' })
  })
})

describe('watchUpdates', () => {
  test('downloads in the background, installs at the quit, and checks at once', (t) => {
    const updater = new FakeUpdater()
    t.after(watchUpdates({ updater, beforeInstall: async () => {}, log: quietLog() }).stop)
    assert.equal(updater.autoDownload, true)
    assert.equal(updater.autoInstallOnAppQuit, true)
    assert.equal(updater.checks, 1)
    assert.deepEqual(updater.feeds, [])
  })

  test('reads a given feed in place of the GitHub releases', (t) => {
    const updater = new FakeUpdater()
    t.after(watchUpdates({ updater, beforeInstall: async () => {}, feed: 'http://127.0.0.1:8080/', log: quietLog() }).stop)
    assert.deepEqual(updater.feeds, [{ provider: 'generic', url: 'http://127.0.0.1:8080/' }])
  })

  test('asks once per downloaded version, and on restart stops the Host before the installer runs', async (t) => {
    const updater = new FakeUpdater()
    const steps = []
    const asked = []
    t.after(watchUpdates({
      updater, log: quietLog(),
      ask: async (version) => { asked.push(version); return true },
      beforeInstall: async () => { await sleep(10); steps.push('host stopped') },
    }).stop)
    updater.quitAndInstall = (...args) => { steps.push(['install', ...args]) }
    updater.emit('update-downloaded', { version: '0.1.9' })
    updater.emit('update-downloaded', { version: '0.1.9' })
    await sleep(50)
    assert.deepEqual(asked, ['0.1.9'])
    assert.deepEqual(steps, ['host stopped', ['install', true, true]])
  })

  test('leaves the update for the next quit when the user says later, or when it may not ask', async (t) => {
    for (const ask of [async () => false, undefined]) {
      const updater = new FakeUpdater()
      const log = quietLog()
      let stopped = false
      t.after(watchUpdates({ updater, ask, log, beforeInstall: async () => { stopped = true } }).stop)
      updater.emit('update-downloaded', { version: '0.1.9' })
      await sleep(20)
      assert.deepEqual(updater.installs, [])
      assert.equal(stopped, false)
      assert.deepEqual(log.lines, ['DS Bot: update 0.1.9 downloaded'])
    }
  })

  test('logs a failed check and does not throw', async (t) => {
    const updater = new FakeUpdater()
    updater.failCheck = true
    const log = quietLog()
    const updates = watchUpdates({ updater, beforeInstall: async () => {}, log })
    t.after(updates.stop)
    assert.equal(await updates.latest(), null)
    assert.deepEqual(log.lines, ['DS Bot: update failed: offline'])
  })

  test('tells what the newest check found and whether its download finished', async (t) => {
    const cases = [
      [null, null],
      [finds('0.1.9', () => Promise.resolve(['installer.exe'])), true],
      [finds('0.1.9', () => Promise.reject(new Error('sha512 checksum mismatch'))), false],
    ]
    for (const [found, downloaded] of cases) {
      const updater = new FakeUpdater()
      updater.found = found
      const updates = watchUpdates({ updater, beforeInstall: async () => {}, log: quietLog() })
      t.after(updates.stop)
      const latest = await updates.latest()
      if (downloaded === null) assert.equal(latest, null)
      else {
        assert.equal(latest.version, '0.1.9')
        assert.equal(await latest.downloaded, downloaded)
      }
    }
  })

  test('a failed download, which electron-updater also reports as an error, is not left unhandled', async (t) => {
    const unhandled = []
    const note = (error) => { unhandled.push(error) }
    process.on('unhandledRejection', note)
    t.after(() => { process.off('unhandledRejection', note) })
    const updater = new FakeUpdater()
    updater.found = finds('0.1.9', () => Promise.reject(new Error('sha512 checksum mismatch')))
    t.after(watchUpdates({ updater, beforeInstall: async () => {}, log: quietLog() }).stop)
    await sleep(20)
    assert.deepEqual(unhandled, [])
  })

  test('installs on request: the Host stops first, then the installer runs and opens the app again', async (t) => {
    const updater = new FakeUpdater()
    const steps = []
    const updates = watchUpdates({ updater, beforeInstall: async () => { steps.push('host stopped') }, log: quietLog() })
    t.after(updates.stop)
    updater.quitAndInstall = (...args) => { steps.push(['install', ...args]) }
    await updates.install()
    assert.deepEqual(steps, ['host stopped', ['install', true, true]])
  })

  test('checks again every few hours until stopped', (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    const updater = new FakeUpdater()
    const { stop } = watchUpdates({ updater, beforeInstall: async () => {}, log: quietLog() })
    t.mock.timers.tick(4 * 60 * 60_000)
    assert.equal(updater.checks, 2)
    stop()
    t.mock.timers.tick(8 * 60 * 60_000)
    assert.equal(updater.checks, 2)
  })

  test('follows the updater events: checking, current, downloading, downloaded', (t) => {
    const updater = new FakeUpdater()
    const updates = watchUpdates({ updater, beforeInstall: async () => {}, log: quietLog() })
    t.after(updates.stop)
    // The first check already answered: nothing newer.
    assert.deepEqual(updates.state(), { phase: 'current', autoUpdate: true, channel: 'stable' })
    updater.emit('checking-for-update')
    assert.deepEqual(updates.state(), { phase: 'checking', autoUpdate: true, channel: 'stable' })
    updater.emit('update-available', { version: '0.1.9' })
    assert.deepEqual(updates.state(), { phase: 'downloading', version: '0.1.9', autoUpdate: true, channel: 'stable' })
    updater.emit('update-downloaded', { version: '0.1.9' })
    assert.deepEqual(updates.state(), { phase: 'downloaded', version: '0.1.9', autoInstall: true, autoUpdate: true, channel: 'stable' })
  })

  test('the download reports its per cent and MB, once per whole per cent', (t) => {
    const updater = new FakeUpdater()
    const updates = watchUpdates({ updater, beforeInstall: async () => {}, log: quietLog() })
    t.after(updates.stop)
    const seen = []
    updates.subscribe(state => seen.push(state))
    // No download, no progress.
    updater.emit('download-progress', { percent: 5, transferred: 1, total: 2 })
    assert.deepEqual(seen, [])
    updater.emit('update-available', { version: '0.1.9' })
    const MB = 1024 * 1024
    updater.emit('download-progress', { percent: 37.4, transferred: 78.2 * MB, total: 212 * MB })
    updater.emit('download-progress', { percent: 37.9, transferred: 79 * MB, total: 212 * MB })
    updater.emit('download-progress', { percent: 38.1, transferred: 80.6 * MB, total: 212 * MB })
    updater.emit('download-progress', { percent: Number.NaN })
    assert.deepEqual(seen.slice(1), [
      { phase: 'downloading', version: '0.1.9', percent: 37, received: 78, total: 212, autoUpdate: true, channel: 'stable' },
      { phase: 'downloading', version: '0.1.9', percent: 38, received: 81, total: 212, autoUpdate: true, channel: 'stable' },
    ])
    updater.emit('update-downloaded', { version: '0.1.9' })
    assert.deepEqual(updates.state(), { phase: 'downloaded', version: '0.1.9', autoInstall: true, autoUpdate: true, channel: 'stable' })
  })

  test('a failed check or download reports failed, unless an update is already downloaded', (t) => {
    const updater = new FakeUpdater()
    const updates = watchUpdates({ updater, beforeInstall: async () => {}, log: quietLog() })
    t.after(updates.stop)
    updater.emit('error', new Error('offline'))
    assert.deepEqual(updates.state(), { phase: 'failed', autoUpdate: true, channel: 'stable' })
    updater.emit('update-available', { version: '0.1.9' })
    updater.emit('error', new Error('sha512 checksum mismatch'))
    assert.deepEqual(updates.state(), { phase: 'failed', autoUpdate: true, channel: 'stable' })
    updater.emit('update-downloaded', { version: '0.1.9' })
    updater.emit('error', new Error('offline'))
    assert.deepEqual(updates.state(), { phase: 'downloaded', version: '0.1.9', autoInstall: true, autoUpdate: true, channel: 'stable' })
  })

  test('check() runs the timer\'s check, but not while checking, downloading or downloaded', (t) => {
    const updater = new FakeUpdater()
    updater.wait = true
    const updates = watchUpdates({ updater, beforeInstall: async () => {}, log: quietLog() })
    t.after(updates.stop)
    // The first check is still on: the updater has not answered it yet.
    assert.deepEqual(updates.state(), { phase: 'checking', autoUpdate: true, channel: 'stable' })
    updates.check()
    assert.equal(updater.checks, 1)
    updater.wait = false
    updater.emit('update-not-available')
    updates.check()
    assert.equal(updater.checks, 2)
    updater.emit('update-available', { version: '0.1.9' })
    updates.check()
    assert.equal(updater.checks, 2)
    updater.emit('update-downloaded', { version: '0.1.9' })
    updates.check()
    assert.equal(updater.checks, 2)
  })

  test('listeners hear every state change until they unsubscribe', (t) => {
    const updater = new FakeUpdater()
    const updates = watchUpdates({ updater, beforeInstall: async () => {}, log: quietLog() })
    t.after(updates.stop)
    const seen = []
    const off = updates.subscribe(state => seen.push(state.phase))
    updater.emit('checking-for-update')
    updater.emit('update-available', { version: '0.1.9' })
    assert.deepEqual(seen, ['checking', 'downloading'])
    off()
    updater.emit('update-downloaded', { version: '0.1.9' })
    assert.deepEqual(seen, ['checking', 'downloading'])
  })

  test('autoUpdate=false disables autoDownload/quit-install, skips checks, and supports manual check + download', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    const updater = new FakeUpdater()
    const asked = []
    updater.found = () => ({ isUpdateAvailable: true, updateInfo: { version: '0.1.9' }, downloadPromise: null })
    updater.downloadHandler = () => {
      updater.emit('update-downloaded', { version: '0.1.9' })
      return Promise.resolve(['installer.exe'])
    }
    const updates = watchUpdates({
      updater, beforeInstall: async () => {}, log: quietLog(), autoUpdate: false,
      ask: async version => { asked.push(version); return true },
    })
    t.after(updates.stop)

    assert.equal(updater.autoDownload, false)
    assert.equal(updater.autoInstallOnAppQuit, false)
    assert.equal(updater.checks, 0)
    assert.deepEqual(updates.state(), { phase: 'idle', autoUpdate: false, channel: 'stable' })

    t.mock.timers.tick(8 * 60 * 60_000)
    assert.equal(updater.checks, 0)

    // Manual check finds an update without downloading.
    updates.check()
    await updates.latest()
    assert.equal(updater.checks, 1)
    assert.equal(updater.downloads, 0)
    assert.deepEqual(updates.state(), { phase: 'available', version: '0.1.9', canDownload: true, autoUpdate: false, channel: 'stable' })

    // Manual download downloads without popping the restart prompt or arming quit-install.
    updates.download()
    await sleep(0)
    assert.equal(updater.downloads, 1)
    assert.deepEqual(asked, [])
    assert.deepEqual(updates.state(), { phase: 'downloaded', version: '0.1.9', autoInstall: false, autoUpdate: false, channel: 'stable' })

    // Re-enabling updates flags for future runs, while keeping autoInstall false for this download.
    updates.setAutoUpdate(true)
    assert.equal(updater.autoDownload, true)
    assert.equal(updater.autoInstallOnAppQuit, true)
    assert.deepEqual(updates.state(), { phase: 'downloaded', version: '0.1.9', autoInstall: false, autoUpdate: true, channel: 'stable' })
  })

  test('turning autoUpdate off cancels an active background download and disarms quit-install', async (t) => {
    let cancelled = 0
    const updater = new FakeUpdater()
    updater.found = () => ({
      isUpdateAvailable: true,
      updateInfo: { version: '0.1.9' },
      cancellationToken: { cancel: () => { cancelled += 1 } },
      downloadPromise: new Promise(() => {}),
    })
    const updates = watchUpdates({ updater, beforeInstall: async () => {}, log: quietLog() })
    t.after(updates.stop)
    await sleep(0)
    assert.deepEqual(updates.state(), { phase: 'downloading', version: '0.1.9', autoUpdate: true, channel: 'stable' })

    updates.setAutoUpdate(false)
    assert.equal(cancelled, 1)
    assert.equal(updater.autoDownload, false)
    assert.equal(updater.autoInstallOnAppQuit, false)
    assert.deepEqual(updates.state(), { phase: 'available', version: '0.1.9', canDownload: true, autoUpdate: false, channel: 'stable' })
  })

  test('turning autoUpdate off after an automatic download disarms autoInstallOnAppQuit', (t) => {
    const updater = new FakeUpdater()
    const updates = watchUpdates({ updater, beforeInstall: async () => {}, log: quietLog() })
    t.after(updates.stop)
    updater.emit('update-downloaded', { version: '0.1.9' })
    assert.deepEqual(updates.state(), { phase: 'downloaded', version: '0.1.9', autoInstall: true, autoUpdate: true, channel: 'stable' })

    updates.setAutoUpdate(false)
    assert.equal(updater.autoInstallOnAppQuit, false)
    assert.deepEqual(updates.state(), { phase: 'downloaded', version: '0.1.9', autoInstall: false, autoUpdate: false, channel: 'stable' })

    // Turning it back on restores autoInstall because electron-updater registered its quit handler
    // when autoInstallOnAppQuit was true at download time.
    updates.setAutoUpdate(true)
    assert.equal(updater.autoInstallOnAppQuit, true)
    assert.deepEqual(updates.state(), { phase: 'downloaded', version: '0.1.9', autoInstall: true, autoUpdate: true, channel: 'stable' })

    // Monotonicity: once BaseUpdater registered its quit handler, a later download while
    // autoUpdate is off does not unregister it; re-enabling still reports autoInstall=true.
    updates.setAutoUpdate(false)
    updater.emit('update-downloaded', { version: '0.1.10' })
    assert.deepEqual(updates.state(), { phase: 'downloaded', version: '0.1.10', autoInstall: false, autoUpdate: false, channel: 'stable' })
    updates.setAutoUpdate(true)
    assert.deepEqual(updates.state(), { phase: 'downloaded', version: '0.1.10', autoInstall: true, autoUpdate: true, channel: 'stable' })
  })

  test('manual download waits for cancelled background download cleanup before invoking downloadUpdate', async (t) => {
    const updater = new FakeUpdater()
    let finishCleanup
    // Model real AppUpdater.downloadPromise: stays occupied until async cleanup settles.
    let internalLock = null
    updater.found = () => {
      let rejectDownload
      const promise = new Promise((_resolve, reject) => { rejectDownload = reject })
      internalLock = promise
      const cleanup = promise.catch(() => {}).finally(() => { internalLock = null })
      return {
        isUpdateAvailable: true,
        updateInfo: { version: '0.1.9' },
        cancellationToken: {
          cancel: () => {
            finishCleanup = async () => {
              rejectDownload(new Error('cancelled'))
              await cleanup
            }
          },
        },
        downloadPromise: promise,
      }
    }
    updater.downloadHandler = () => {
      if (internalLock !== null) return internalLock
      updater.emit('update-downloaded', { version: '0.1.9' })
      return Promise.resolve(['installer.exe'])
    }

    const updates = watchUpdates({ updater, beforeInstall: async () => {}, log: quietLog() })
    t.after(updates.stop)
    await sleep(0)
    assert.deepEqual(updates.state(), { phase: 'downloading', version: '0.1.9', autoUpdate: true, channel: 'stable' })

    // Cancel background download; cleanup is still pending.
    updates.setAutoUpdate(false)
    assert.equal(await updates.latest(), null, 'disabling clears latest() so fail/offerUpdate never acts on stale download')
    assert.deepEqual(updates.state(), { phase: 'available', version: '0.1.9', canDownload: true, autoUpdate: false, channel: 'stable' })

    // User immediately clicks manual Download before cleanup completes.
    updates.download()
    assert.deepEqual(updates.state(), { phase: 'downloading', version: '0.1.9', autoUpdate: false, channel: 'stable' })
    // Stale progress from cancelled background download is ignored during cleanup.
    updater.emit('download-progress', { percent: 91, transferred: 91 * 1024 * 1024, total: 100 * 1024 * 1024 })
    assert.equal(updates.state().percent, undefined)
    assert.equal(updater.downloads, 0, 'waits until cleanup frees AppUpdater.downloadPromise')

    await finishCleanup()
    await sleep(10)
    assert.equal(updater.downloads, 1)
    assert.deepEqual(updates.state(), { phase: 'downloaded', version: '0.1.9', autoInstall: false, autoUpdate: false, channel: 'stable' })
  })

  test('disabling autoUpdate mid-check cancels a newly started download, and manual download is not cancelled by toggles', async (t) => {
    let resolveCheck
    let cancelled = 0
    const updater = new FakeUpdater()
    updater.checkForUpdates = () => {
      updater.checks += 1
      return new Promise(resolve => { resolveCheck = resolve })
    }
    const updates = watchUpdates({ updater, beforeInstall: async () => {}, log: quietLog() })
    t.after(updates.stop)

    updates.setAutoUpdate(false)
    let rejectBg
    const bgPromise = new Promise((_res, rej) => { rejectBg = rej })
    resolveCheck({
      isUpdateAvailable: true,
      updateInfo: { version: '0.1.9' },
      cancellationToken: { cancel: () => { cancelled += 1; rejectBg(new Error('cancelled')) } },
      downloadPromise: bgPromise,
    })
    await sleep(10)
    assert.equal(cancelled, 1)
    assert.deepEqual(updates.state(), { phase: 'available', version: '0.1.9', canDownload: true, autoUpdate: false, channel: 'stable' })

    // Start manual download that rejects without emitting an error event.
    let rejectManual
    updater.downloadHandler = () => new Promise((_res, rej) => { rejectManual = rej })
    updates.download()
    await sleep(0)
    assert.deepEqual(updates.state(), { phase: 'downloading', version: '0.1.9', autoUpdate: false, channel: 'stable' })
    // Toggling autoUpdate on and back off does not cancel a manual download.
    updates.setAutoUpdate(true)
    updates.setAutoUpdate(false)
    assert.deepEqual(updates.state(), { phase: 'downloading', version: '0.1.9', autoUpdate: false, channel: 'stable' })

    rejectManual(new Error('network reset'))
    await sleep(10)
    assert.deepEqual(updates.state(), { phase: 'failed', autoUpdate: false, channel: 'stable' })
  })

  test('enabling autoUpdate from idle or failed runs check even when checkForUpdates settles without events', async (t) => {
    const updater = new FakeUpdater()
    updater.checkForUpdates = () => { updater.checks += 1; return Promise.resolve(null) }
    const updates = watchUpdates({ updater, beforeInstall: async () => {}, log: quietLog(), autoUpdate: false, channel: 'stable' })
    t.after(updates.stop)
    assert.deepEqual(updates.state(), { phase: 'idle', autoUpdate: false, channel: 'stable' })

    updates.setAutoUpdate(true)
    assert.equal(updater.checks, 1)
    assert.deepEqual(updates.state(), { phase: 'checking', autoUpdate: true, channel: 'stable' })
    await updates.latest()
    assert.deepEqual(updates.state(), { phase: 'current', autoUpdate: true, channel: 'stable' })
  })
})

describe('update channels and anti-rollback', () => {
  test('isEligibleUpdate enforces monotonic channel progression and allows same-core stable promotion', () => {
    // Stable channel never installs prereleases and accepts newer stable releases.
    assert.equal(isEligibleUpdate('0.4.10-alpha.6', '0.4.10-alpha.5', 'stable'), false)
    assert.equal(isEligibleUpdate('0.4.11-alpha.1', '0.4.10', 'stable'), false)
    assert.equal(isEligibleUpdate('0.4.10-alpha.6', '0.4.10', 'stable'), false)
    assert.equal(isEligibleUpdate('0.4.7-alpha.1', '0.4.6', 'stable'), false)
    assert.equal(isEligibleUpdate('0.4.7', '0.4.6', 'stable'), true)
    // Stable user opting into alpha receives newer alpha immediately.
    assert.equal(isEligibleUpdate('0.4.7-alpha.1', '0.4.6', 'alpha'), true)
    // Alpha user advances monotonically across alphas.
    assert.equal(isEligibleUpdate('0.4.7-alpha.2', '0.4.7-alpha.1', 'alpha'), true)
    assert.equal(isEligibleUpdate('0.4.8-alpha.1', '0.4.7-alpha.3', 'alpha'), true)
    // Standard SemVer: 0.4.10-alpha.5 < 0.4.10, so the same-core stable promotion is an
    // upgrade on both channels (not a same-core rollback).
    assert.equal(isEligibleUpdate('0.4.10', '0.4.10-alpha.5', 'stable'), true)
    assert.equal(isEligibleUpdate('0.4.10', '0.4.10-alpha.5', 'alpha'), true)
    assert.equal(isEligibleUpdate('0.4.7', '0.4.7-alpha.3', 'alpha'), true)
    assert.equal(isEligibleUpdate('0.4.7', '0.4.7-alpha.3', 'stable'), true)
    // Higher-core stable and higher prerelease crossings stay eligible.
    assert.equal(isEligibleUpdate('0.4.11', '0.4.10-alpha.5', 'stable'), true)
    assert.equal(isEligibleUpdate('0.4.11', '0.4.10-alpha.5', 'alpha'), true)
    assert.equal(isEligibleUpdate('0.4.10-alpha.6', '0.4.10-alpha.5', 'alpha'), true)
    assert.equal(isEligibleUpdate('0.4.11-alpha.1', '0.4.10-alpha.5', 'alpha'), true)
    assert.equal(isEligibleUpdate('0.4.11-alpha.1', '0.4.10', 'alpha'), true)
    assert.equal(isEligibleUpdate('0.4.8', '0.4.7-alpha.3', 'stable'), true)
    assert.equal(isEligibleUpdate('0.4.8', '0.4.7-alpha.3', 'alpha'), true)
    // Strict anti-downgrade on both channels: lower core, older prerelease, same version.
    assert.equal(isEligibleUpdate('0.4.9', '0.4.10-alpha.5', 'stable'), false)
    assert.equal(isEligibleUpdate('0.4.9', '0.4.10-alpha.5', 'alpha'), false)
    assert.equal(isEligibleUpdate('0.4.10-alpha.6', '0.4.10', 'alpha'), false)
    assert.equal(isEligibleUpdate('0.4.10-alpha.4', '0.4.10-alpha.5', 'alpha'), false)
    assert.equal(isEligibleUpdate('0.4.10', '0.4.10', 'stable'), false)
    assert.equal(isEligibleUpdate('0.4.10', '0.4.10', 'alpha'), false)
  })

  test('watchReleases switches channels dynamically and ignores stale responses', async (t) => {
    const releases = [
      release('0.4.7-alpha.2', { prerelease: true }),
      release('0.4.6'),
    ]
    const updates = watchReleases({
      current: '0.4.6',
      arch: 'arm64',
      channel: 'stable',
      fetch: async () => releaseResponse(releases),
      log: quietLog(),
    })
    t.after(updates.stop)
    assert.equal(await updates.latest(), null)
    assert.deepEqual(updates.state(), { phase: 'current', autoUpdate: true, channel: 'stable' })

    updates.setChannel('alpha')
    const found = await updates.latest()
    assert.equal(found?.version, '0.4.7-alpha.2')
    assert.equal(updates.state().channel, 'alpha')
    assert.equal(updates.state().phase, 'available')

    updates.setChannel('stable')
    assert.equal(await updates.latest(), null)
    assert.equal(updates.state().channel, 'stable')
    assert.equal(updates.state().phase, 'current')
  })

  test('watchUpdates syncs electron-updater channel/allowPrerelease, disables allowDowngrade, and allows same-core stable promotion', async (t) => {
    const updater = new FakeUpdater()
    updater.currentVersion = '0.4.7-alpha.3'
    let _channel = 'latest'
    Object.defineProperty(updater, 'channel', {
      enumerable: true,
      get() { return _channel },
      set(val) {
        _channel = val
        // Reproduce electron-updater side effect: setting channel flips allowDowngrade=true.
        updater.allowDowngrade = true
      },
    })
    updater.isUpdateAvailable = async (info) => info.version !== updater.currentVersion

    const updates = watchUpdates({
      updater,
      current: '0.4.7-alpha.3',
      channel: 'alpha',
      beforeInstall: async () => {},
      log: quietLog(),
    })
    t.after(updates.stop)
    assert.equal(updater.allowPrerelease, true)
    assert.equal(updater.channel, 'alpha')
    assert.equal(updater.allowDowngrade, false)
    assert.equal(await updater.isUpdateAvailable({ version: '0.4.7' }), true, 'same-core stable promotion is eligible on alpha (SemVer 0.4.7-alpha.3 < 0.4.7)')
    assert.equal(await updater.isUpdateAvailable({ version: '0.4.8-alpha.1' }), true)
    assert.equal(await updater.isUpdateAvailable({ version: '0.4.6' }), false, 'lower-core stable stays blocked as a downgrade')

    updates.setChannel('stable')
    assert.equal(updater.allowPrerelease, false)
    assert.equal(updater.channel, 'latest')
    assert.equal(updater.allowDowngrade, false, 'allowDowngrade must remain false after channel switch')
    assert.equal(await updater.isUpdateAvailable({ version: '0.4.7' }), true, 'same-core stable promotion is eligible when returning from alpha')
    assert.equal(await updater.isUpdateAvailable({ version: '0.4.8' }), true, 'next-core stable is eligible')
    assert.equal(await updater.isUpdateAvailable({ version: '0.4.8-alpha.1' }), false, 'prereleases stay blocked on stable')
  })

  test('switching from alpha to stable disarms already-downloaded alpha (quit + explicit install) and cancels in-flight manual download', async (t) => {
    const updater = new FakeUpdater()
    updater.currentVersion = '0.4.6'
    let quitInstalled = 0
    updater.quitAndInstall = () => { quitInstalled += 1 }
    const updates = watchUpdates({
      updater,
      current: '0.4.6',
      channel: 'alpha',
      beforeInstall: async () => {},
      log: quietLog(),
    })
    t.after(updates.stop)

    // 1. Download an alpha update while on alpha channel.
    updater.emit('update-downloaded', { version: '0.4.7-alpha.2' })
    assert.equal(updates.state().phase, 'downloaded')
    assert.equal(updater.autoInstallOnAppQuit, true)

    // 2. Switch back to stable: UI leaves downloaded, quit-install is disarmed, and install() refuses.
    updates.setChannel('stable')
    assert.equal(updater.autoInstallOnAppQuit, false, 'electron-updater quit handler must be disarmed after opting out of alpha')
    await updates.install()
    assert.equal(quitInstalled, 0, 'explicit install() must refuse disarmed alpha')

    // Toggling autoUpdate off and back on must NOT re-arm the disarmed alpha download.
    updates.setAutoUpdate(false)
    updates.setAutoUpdate(true)
    assert.equal(updater.autoInstallOnAppQuit, false)

    // 3. A racing late update-downloaded event for an ineligible alpha is ignored and keeps quit-install disarmed.
    updater.emit('update-downloaded', { version: '0.4.7-alpha.3' })
    assert.notEqual(updates.state().phase, 'downloaded')
    assert.equal(updater.autoInstallOnAppQuit, false)

    // 4. An eligible stable update later re-arms quit-install cleanly.
    updater.emit('update-downloaded', { version: '0.4.7' })
    assert.equal(updates.state().phase, 'downloaded')
    assert.equal(updates.state().version, '0.4.7')
    assert.equal(updater.autoInstallOnAppQuit, true)

    // 5. In-progress manual download is cancelled with a CancellationToken when switching channels.
    const manualUpdater = new FakeUpdater()
    manualUpdater.currentVersion = '0.4.6'
    let receivedToken = null
    let rejectManual
    manualUpdater.found = () => ({ isUpdateAvailable: true, updateInfo: { version: '0.4.7-alpha.4' }, downloadPromise: null })
    manualUpdater.downloadHandler = (token) => {
      receivedToken = token
      return new Promise((_res, rej) => { rejectManual = rej })
    }
    const manual = watchUpdates({
      updater: manualUpdater,
      current: '0.4.6',
      channel: 'alpha',
      autoUpdate: false,
      beforeInstall: async () => {},
      log: quietLog(),
    })
    t.after(manual.stop)
    manual.check()
    await manual.latest()
    assert.equal(manual.state().phase, 'available')
    manual.download()
    await sleep(0)
    assert.equal(manual.state().phase, 'downloading')
    assert.ok(receivedToken, 'downloadUpdate must receive a cancellation token')
    assert.equal(receivedToken.cancelled, false)

    manualUpdater.found = () => ({ isUpdateAvailable: false, updateInfo: { version: '0.4.6' } })
    manual.setChannel('stable')
    assert.equal(receivedToken.cancelled, true, 'switching channels must cancel in-progress manual download')
    rejectManual(new Error('cancelled'))
    await manual.latest()
    assert.equal(manual.state().channel, 'stable')
    assert.equal(manual.state().phase, 'current')
  })

  test('watchReleases falls back to /releases/latest on both stable and alpha channels when 100 page-1 entries have no eligible asset', async (t) => {
    const stableUrls = []
    const prereleases = Array.from({ length: 100 }, (_, i) => release(`0.4.9-alpha.${i + 1}`, { prerelease: true }))
    const stableRelease = release('0.4.8', { page: 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.4.8' })
    const stableFetch = async (url) => {
      stableUrls.push(String(url))
      if (String(url).endsWith('/releases/latest')) return releaseResponse(stableRelease)
      return releaseResponse(prereleases)
    }
    const updates = watchReleases({ current: '0.4.7', arch: 'arm64', channel: 'stable', fetch: stableFetch, ask: async () => false, log: quietLog() })
    t.after(updates.stop)
    const found = await updates.latest()
    assert.equal(found?.version, '0.4.8')
    assert.deepEqual(stableUrls, [
      'https://api.github.com/repos/Fei-Craft/DS-Bot/releases?per_page=100',
      'https://api.github.com/repos/Fei-Craft/DS-Bot/releases/latest',
    ])

    const alphaUrls = []
    const missingAssets = Array.from({ length: 100 }, (_, i) => release(`0.4.9-alpha.${i + 1}`, { prerelease: true, assets: [] }))
    const alphaFetch = async (url) => {
      alphaUrls.push(String(url))
      if (String(url).endsWith('/releases/latest')) return releaseResponse(stableRelease)
      return releaseResponse(missingAssets)
    }
    const alphaUpdates = watchReleases({ current: '0.4.7', arch: 'arm64', channel: 'alpha', fetch: alphaFetch, ask: async () => false, log: quietLog() })
    t.after(alphaUpdates.stop)
    assert.equal((await alphaUpdates.latest())?.version, '0.4.8')
    assert.deepEqual(alphaUrls, [
      'https://api.github.com/repos/Fei-Craft/DS-Bot/releases?per_page=100',
      'https://api.github.com/repos/Fei-Craft/DS-Bot/releases/latest',
    ])

    // Alpha channel: 100 eligible prereleases on page 1 (up to 0.4.14-alpha.101) must still consult
    // /releases/latest when no valid current-or-newer stable appeared on page 1, so off-page 0.4.14 wins.
    const alphaFullUrls = []
    const page1Alphas = Array.from({ length: 100 }, (_, i) => release(`0.4.14-alpha.${101 - i}`, { prerelease: true }))
    const offPageStable0414 = release('0.4.14', { page: 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.4.14' })
    const alphaFullFetch = async (url) => {
      alphaFullUrls.push(String(url))
      if (String(url).endsWith('/releases/latest')) return releaseResponse(offPageStable0414)
      return releaseResponse(page1Alphas)
    }
    const alphaFullUpdates = watchReleases({ current: '0.4.14-alpha.1', arch: 'arm64', channel: 'alpha', fetch: alphaFullFetch, ask: async () => false, log: quietLog() })
    t.after(alphaFullUpdates.stop)
    assert.equal((await alphaFullUpdates.latest())?.version, '0.4.14')
    assert.deepEqual(alphaFullUrls, [
      'https://api.github.com/repos/Fei-Craft/DS-Bot/releases?per_page=100',
      'https://api.github.com/repos/Fei-Craft/DS-Bot/releases/latest',
    ])
  })

  test('watchReleases does not let a rejected non-HTTPS stable entry on page 1 block /releases/latest fallback', async (t) => {
    const prereleases = Array.from({ length: 99 }, (_, i) => release(`0.4.14-alpha.${i + 1}`, { prerelease: true }))
    const offPageStable0414 = release('0.4.14', { page: 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.4.14' })

    // Stable channel: a rejected non-HTTPS stable entry (0.4.13) on page 1 must NOT block /releases/latest fallback.
    for (const currentVer of ['0.4.12', '0.4.13']) {
      const insecureUrls = []
      const badStable0413 = release('0.4.13', { page: 'http://insecure.example/releases/v0.4.13' })
      const pageWithBadStable = [badStable0413, ...prereleases]
      const insecureFetch = async (url) => {
        insecureUrls.push(String(url))
        if (String(url).endsWith('/releases/latest')) return releaseResponse(offPageStable0414)
        return releaseResponse(pageWithBadStable)
      }
      const insecureUpdates = watchReleases({ current: currentVer, arch: 'arm64', channel: 'stable', fetch: insecureFetch, ask: async () => false, log: quietLog() })
      t.after(insecureUpdates.stop)
      assert.equal((await insecureUpdates.latest())?.version, '0.4.14', `current=${currentVer}: non-HTTPS stable entry must not block /releases/latest`)
      assert.deepEqual(insecureUrls, [
        'https://api.github.com/repos/Fei-Craft/DS-Bot/releases?per_page=100',
        'https://api.github.com/repos/Fei-Craft/DS-Bot/releases/latest',
      ])
    }
  })

  test('setChannel waits for an in-flight electron-updater check instead of reusing its stale promise', async (t) => {
    class ReuseFakeUpdater extends FakeUpdater {
      channel = 'latest'
      checkForUpdatesPromise = null
      actualChannels = []
      firstGate = null
      checkForUpdates() {
        this.checks += 1
        if (this.checkForUpdatesPromise !== null) return this.checkForUpdatesPromise
        const startedChannel = this.channel
        this.actualChannels.push(startedChannel)
        this.emit('checking-for-update')
        const doCheck = async () => {
          if (startedChannel === 'latest') {
            await new Promise((resolve) => { this.firstGate = resolve })
            const info = { version: '0.4.12' }
            this.emit('update-not-available', info)
            return { isUpdateAvailable: false, updateInfo: info }
          }
          const info = { version: '0.4.14-alpha.1' }
          this.emit('update-available', info)
          return {
            isUpdateAvailable: true,
            updateInfo: info,
            downloadPromise: Promise.resolve(['installer.exe']),
          }
        }
        const promise = doCheck().then(
          (result) => {
            this.checkForUpdatesPromise = null
            return result
          },
          (error) => {
            this.checkForUpdatesPromise = null
            throw error
          },
        )
        this.checkForUpdatesPromise = promise
        return promise
      }
    }

    const updater = new ReuseFakeUpdater()
    updater.currentVersion = '0.4.12'
    const updates = watchUpdates({
      updater,
      current: '0.4.12',
      channel: 'stable',
      beforeInstall: async () => {},
      log: quietLog(),
    })
    t.after(updates.stop)

    const seen = []
    updates.subscribe((state) => { seen.push({ phase: state.phase, channel: state.channel, version: state.version }) })
    assert.deepEqual(updater.actualChannels, ['latest'])
    assert.deepEqual(updates.state(), { phase: 'checking', autoUpdate: true, channel: 'stable' })

    // Switch to alpha while the stable check is still pending.
    updates.setChannel('alpha')
    assert.equal(updates.state().channel, 'alpha')
    assert.equal(updates.state().phase, 'checking')

    // Now the stale stable check settles with update-not-available.
    updater.firstGate()
    const latest = await updates.latest()
    assert.deepEqual(updater.actualChannels, ['latest', 'alpha'], 'must run a fresh check on alpha instead of reusing stable promise')
    assert.equal(latest?.version, '0.4.14-alpha.1')
    assert.equal(await latest.downloaded, true)
    assert.equal(updates.state().channel, 'alpha')
    assert.equal(updates.state().phase, 'downloading')
    assert.equal(updates.state().version, '0.4.14-alpha.1')
    assert.equal(seen.some((entry) => entry.channel === 'alpha' && entry.phase === 'current'), false, 'stale stable update-not-available must not flash current on alpha')

    // Stopping while a channel switch is waiting for an in-flight check must not start another check.
    const stopUpdater = new ReuseFakeUpdater()
    stopUpdater.currentVersion = '0.4.12'
    const stoppedUpdates = watchUpdates({
      updater: stopUpdater,
      current: '0.4.12',
      channel: 'stable',
      beforeInstall: async () => {},
      log: quietLog(),
    })
    stoppedUpdates.setChannel('alpha')
    stoppedUpdates.stop()
    stopUpdater.firstGate()
    await stoppedUpdates.latest()
    await sleep(10)
    assert.deepEqual(stopUpdater.actualChannels, ['latest'], 'stopped watcher must not launch queued check after in-flight settles')
  })

  test('setChannel preserves an eligible downloaded update across failure, no-update, and older candidates, and upgrades only on strictly newer releases', async (t) => {
    const setupDownloaded = () => {
      const updater = new FakeUpdater()
      updater.currentVersion = '0.4.12'
      updater.isUpdateAvailable = async (info) => info.version !== updater.currentVersion
      const updates = watchUpdates({
        updater,
        current: '0.4.12',
        channel: 'stable',
        beforeInstall: async () => {},
        log: quietLog(),
      })
      t.after(updates.stop)
      updater.emit('update-available', { version: '0.4.13', releaseNotes: '- Stable bugfix' })
      updater.emit('update-downloaded', { version: '0.4.13', releaseNotes: '- Stable bugfix' })
      assert.deepEqual(updates.state(), {
        phase: 'downloaded',
        version: '0.4.13',
        autoInstall: true,
        notes: '• Stable bugfix',
        autoUpdate: true,
        channel: 'stable',
      })
      return { updater, updates }
    }

    // 1. Alpha check fails: ready 0.4.13 must stay downloaded with its notes intact.
    {
      const { updater, updates } = setupDownloaded()
      await updates.latest()
      const phases = []
      updates.subscribe((state) => { phases.push(state.phase) })
      updater.failCheck = true
      updates.setChannel('alpha')
      await updates.latest()
      assert.deepEqual(updates.state(), {
        phase: 'downloaded',
        version: '0.4.13',
        autoInstall: true,
        notes: '• Stable bugfix',
        autoUpdate: true,
        channel: 'alpha',
      })
      assert.equal(phases.includes('checking'), false, 'must not overwrite downloaded with checking')
      assert.equal(phases.includes('failed'), false, 'must not overwrite downloaded with failed')
    }

    // 2. Alpha check finds no update: ready 0.4.13 must stay downloaded.
    {
      const { updater, updates } = setupDownloaded()
      await updates.latest()
      updater.found = () => ({ isUpdateAvailable: false, updateInfo: { version: '0.4.12' } })
      updates.setChannel('alpha')
      await updates.latest()
      assert.deepEqual(updates.state(), {
        phase: 'downloaded',
        version: '0.4.13',
        autoInstall: true,
        notes: '• Stable bugfix',
        autoUpdate: true,
        channel: 'alpha',
      })
    }

    // 3. Alpha feed advertises older 0.4.13-alpha.5: must stay downloaded at 0.4.13 and cancel unwanted download.
    {
      const { updater, updates } = setupDownloaded()
      await updates.latest()
      let olderCancelled = 0
      updater.found = () => ({
        isUpdateAvailable: true,
        updateInfo: { version: '0.4.13-alpha.5', releaseNotes: '- Older alpha' },
        cancellationToken: { cancel: () => { olderCancelled += 1 } },
        downloadPromise: Promise.resolve(['older.exe']),
      })
      updates.setChannel('alpha')
      assert.equal(await updater.isUpdateAvailable({ version: '0.4.13-alpha.5' }), false, 'older alpha must not beat downloaded 0.4.13')
      assert.equal(await updater.isUpdateAvailable({ version: '0.4.13' }), false, 'same version must not re-download')
      assert.equal(await updater.isUpdateAvailable({ version: '0.4.14-alpha.1' }), true, 'strictly newer alpha must be eligible')
      assert.equal(await updates.latest(), null)
      assert.equal(olderCancelled, 1, 'unwanted download for older alpha must be cancelled')
      assert.deepEqual(updates.state(), {
        phase: 'downloaded',
        version: '0.4.13',
        autoInstall: true,
        notes: '• Stable bugfix',
        autoUpdate: true,
        channel: 'alpha',
      })
    }

    // 4. Alpha feed advertises strictly newer 0.4.14-alpha.1: upgrades cleanly out of downloaded.
    {
      const { updater, updates } = setupDownloaded()
      await updates.latest()
      updater.found = () => ({
        isUpdateAvailable: true,
        updateInfo: { version: '0.4.14-alpha.1', releaseNotes: '- New alpha feature' },
        downloadPromise: Promise.resolve(['alpha.exe']),
      })
      updates.setChannel('alpha')
      const latest = await updates.latest()
      assert.equal(latest?.version, '0.4.14-alpha.1')
      assert.equal(await latest.downloaded, true)
      assert.deepEqual(updates.state(), {
        phase: 'downloading',
        version: '0.4.14-alpha.1',
        notes: '• New alpha feature',
        autoUpdate: true,
        channel: 'alpha',
      })
      updater.emit('update-downloaded', { version: '0.4.14-alpha.1', releaseNotes: '- New alpha feature' })
      assert.deepEqual(updates.state(), {
        phase: 'downloaded',
        version: '0.4.14-alpha.1',
        autoInstall: true,
        notes: '• New alpha feature',
        autoUpdate: true,
        channel: 'alpha',
      })
    }
  })

  test('late ineligible alpha update-available event after switching back to stable is ignored', async (t) => {
    for (const autoUpdate of [true, false]) {
      const updater = new FakeUpdater()
      updater.currentVersion = '0.4.12'
      const updates = watchUpdates({
        updater,
        current: '0.4.12',
        channel: 'alpha',
        autoUpdate,
        beforeInstall: async () => {},
        log: quietLog(),
      })
      t.after(updates.stop)
      await updates.latest()

      updates.setChannel('stable')
      await updates.latest()
      assert.deepEqual(updates.state(), { phase: 'current', autoUpdate, channel: 'stable' })

      updater.emit('update-available', { version: '0.4.14-alpha.1', releaseNotes: '- Leaked alpha' })
      assert.deepEqual(updates.state(), { phase: 'current', autoUpdate, channel: 'stable' })

      // Eligible stable update-available still works normally.
      updater.emit('update-available', { version: '0.4.13', releaseNotes: '- Stable release' })
      assert.equal(updates.state().version, '0.4.13')
      assert.equal(updates.state().phase, autoUpdate ? 'downloading' : 'available')
    }
  })

  test('failed upgrade download restores staged downloaded state on macOS and falls back to available (disarmed) on electron-updater', async (t) => {
    // 1. Staging-preserving updater (macOS): 0.4.13 stays staged on disk when 0.4.14-alpha.1 fails mid-download.
    {
      const updater = new FakeUpdater()
      updater.currentVersion = '0.4.12'
      let stagedVersion = null
      updater.getStagedVersion = () => stagedVersion
      const updates = watchUpdates({
        updater,
        current: '0.4.12',
        channel: 'stable',
        autoUpdate: true,
        beforeInstall: async () => {},
        log: quietLog(),
      })
      t.after(updates.stop)
      await updates.latest()

      stagedVersion = '0.4.13'
      updater.emit('update-downloaded', { version: '0.4.13', releaseNotes: '- Stable bugfix' })
      assert.equal(updates.state().phase, 'downloaded')

      updater.found = () => ({
        isUpdateAvailable: true,
        updateInfo: { version: '0.4.14-alpha.1', releaseNotes: '- Alpha upgrade' },
        downloadPromise: new Promise(() => {}),
      })
      updates.setChannel('alpha')
      await updates.latest()
      assert.equal(updates.state().phase, 'downloading')
      assert.equal(updates.state().version, '0.4.14-alpha.1')

      // Alpha upgrade fails mid-download: macOS still has 0.4.13 staged on disk, so restore downloaded 0.4.13.
      updater.emit('error', new Error('network reset'))
      assert.deepEqual(updates.state(), {
        phase: 'downloaded',
        version: '0.4.13',
        autoInstall: true,
        notes: '• Stable bugfix',
        autoUpdate: true,
        channel: 'alpha',
      })
      assert.equal(updater.autoInstallOnAppQuit, true)
    }

    // 2. Non-staging updater (Windows/Linux electron-updater): starting 0.4.14-alpha.1 wiped 0.4.13 on disk,
    // so a mid-download error disarms quit-install and falls back to `available` for 0.4.14-alpha.1 (not bare `failed`).
    {
      const updater = new FakeUpdater()
      updater.currentVersion = '0.4.12'
      const updates = watchUpdates({
        updater,
        current: '0.4.12',
        channel: 'stable',
        autoUpdate: true,
        beforeInstall: async () => {},
        log: quietLog(),
      })
      t.after(updates.stop)
      await updates.latest()

      updater.emit('update-downloaded', { version: '0.4.13', releaseNotes: '- Stable bugfix' })
      assert.equal(updater.autoInstallOnAppQuit, true)

      updater.found = () => ({
        isUpdateAvailable: true,
        updateInfo: { version: '0.4.14-alpha.1', releaseNotes: '- Alpha upgrade' },
        downloadPromise: new Promise(() => {}),
      })
      updates.setChannel('alpha')
      await updates.latest()
      assert.equal(updates.state().phase, 'downloading')

      updater.emit('error', new Error('network reset'))
      assert.deepEqual(updates.state(), {
        phase: 'available',
        version: '0.4.14-alpha.1',
        canDownload: true,
        notes: '• Alpha upgrade',
        autoUpdate: true,
        channel: 'alpha',
      })
      assert.equal(updater.autoInstallOnAppQuit, false, 'quit-install must be disarmed after prior installer was wiped')

      // Manual retry download succeeds and re-arms quit-install cleanly.
      updates.download()
      assert.equal(updates.state().phase, 'downloading')
      updater.emit('update-downloaded', { version: '0.4.14-alpha.1', releaseNotes: '- Alpha upgrade' })
      assert.equal(updates.state().phase, 'downloaded')
      assert.equal(updates.state().version, '0.4.14-alpha.1')
      assert.equal(updater.autoInstallOnAppQuit, true)
    }
  })

  test('late ineligible update-downloaded event never erases a newer eligible downloaded update or disarms quit-install', async (t) => {
    const updater = new FakeUpdater()
    updater.currentVersion = '0.4.12'
    const updates = watchUpdates({
      updater,
      current: '0.4.12',
      channel: 'alpha',
      autoUpdate: true,
      beforeInstall: async () => {},
      log: quietLog(),
    })
    t.after(updates.stop)
    await updates.latest()

    // Download alpha first, then switch back to stable (disarming alpha), then finish downloading stable 0.4.13.
    updater.emit('update-downloaded', { version: '0.4.14-alpha.1', releaseNotes: '- Alpha' })
    updates.setChannel('stable')
    await updates.latest()
    assert.equal(updater.autoInstallOnAppQuit, false)

    updater.emit('update-downloaded', { version: '0.4.13', releaseNotes: '- Stable release' })
    assert.deepEqual(updates.state(), {
      phase: 'downloaded',
      version: '0.4.13',
      autoInstall: true,
      notes: '• Stable release',
      autoUpdate: true,
      channel: 'stable',
    })
    assert.equal(updater.autoInstallOnAppQuit, true)

    // A late cancelled/raced alpha update-downloaded arrives after 0.4.13 is ready: must be discarded.
    updater.emit('update-downloaded', { version: '0.4.14-alpha.1', releaseNotes: '- Stale alpha' })
    assert.deepEqual(updates.state(), {
      phase: 'downloaded',
      version: '0.4.13',
      autoInstall: true,
      notes: '• Stable release',
      autoUpdate: true,
      channel: 'stable',
    })
    assert.equal(updater.autoInstallOnAppQuit, true)
  })

  test('channel switch times out a hung previous check instead of wedging forever, and stop() cancels active downloads', async (t) => {
    const updater = new FakeUpdater()
    updater.currentVersion = '0.4.12'
    let calls = 0
    const cancelCalls = []
    updater.checkForUpdates = () => {
      calls += 1
      if (calls === 1) return new Promise(() => {}) // Hung old-channel request
      const token = { cancelled: false, cancel() { this.cancelled = true; cancelCalls.push('cancelled') } }
      const info = { version: '0.4.14-alpha.1', releaseNotes: '- Recovered alpha' }
      updater.emit('update-available', info)
      return Promise.resolve({
        isUpdateAvailable: true,
        updateInfo: info,
        cancellationToken: token,
        downloadPromise: new Promise(() => {}),
      })
    }
    const log = quietLog()
    const updates = watchUpdates({
      updater,
      current: '0.4.12',
      channel: 'stable',
      autoUpdate: true,
      inFlightWaitMs: 25,
      beforeInstall: async () => {},
      log,
    })
    t.after(updates.stop)

    updates.setChannel('alpha')
    const latest = await updates.latest()
    assert.equal(calls, 2, 'must proceed with alpha check after bounded wait on hung stable check')
    assert.equal(latest?.version, '0.4.14-alpha.1')
    assert.equal(updates.state().phase, 'downloading')
    assert.equal(updates.state().version, '0.4.14-alpha.1')

    // stop() cancels the active download token symmetrically with mac-updater.
    updates.stop()
    assert.deepEqual(cancelCalls, ['cancelled'])
  })

  test('memoizing electron-updater timeout does not leave downloads stuck after cancelling the reused check', async (t) => {
    const updater = new FakeUpdater()
    updater.currentVersion = '0.4.12'
    let memoizedPromise = null
    let resolveSlowStable
    let freshCheckCount = 0
    let stableCancelCount = 0
    let alphaDownloadedResolve
    const alphaDownloaded = new Promise((resolve) => { alphaDownloadedResolve = resolve })

    updater.checkForUpdates = () => {
      // Mirrors electron-updater AppUpdater.checkForUpdates(): returns the exact same in-flight
      // checkForUpdatesPromise until the upstream request settles and clears the slot.
      if (memoizedPromise !== null) return memoizedPromise
      freshCheckCount += 1
      if (freshCheckCount === 1) {
        const p = new Promise((resolve) => {
          resolveSlowStable = () => {
            memoizedPromise = null
            const info = { version: '0.4.13', releaseNotes: '- Stable release' }
            let rejectDownload
            const downloadPromise = new Promise((_res, rej) => { rejectDownload = rej })
            const cancellationToken = {
              cancelled: false,
              cancel() {
                if (this.cancelled) return
                this.cancelled = true
                stableCancelCount += 1
                // electron-updater emits update-cancelled (never 'error') on download cancellation.
                updater.emit('update-cancelled', info)
                rejectDownload(new Error('Cancelled'))
              },
            }
            updater.emit('update-available', info)
            resolve({ isUpdateAvailable: true, updateInfo: info, cancellationToken, downloadPromise })
          }
        })
        memoizedPromise = p
        return p
      }
      // Fresh alpha check after the timed-out stable check and its cancellation settle.
      const info = { version: '0.4.14-alpha.1', releaseNotes: '- Alpha release' }
      const p = Promise.resolve().then(() => {
        memoizedPromise = null
        updater.emit('update-available', info)
        const downloadPromise = Promise.resolve().then(() => {
          updater.emit('update-downloaded', info)
          alphaDownloadedResolve()
          return ['alpha.exe']
        })
        return {
          isUpdateAvailable: true,
          updateInfo: info,
          cancellationToken: { cancelled: false, cancel() { this.cancelled = true } },
          downloadPromise,
        }
      })
      memoizedPromise = p
      return p
    }

    const updates = watchUpdates({
      updater,
      current: '0.4.12',
      channel: 'stable',
      autoUpdate: true,
      inFlightWaitMs: 25,
      beforeInstall: async () => {},
      log: quietLog(),
    })
    t.after(updates.stop)

    // Switch to alpha while the slow stable check is still pending; bounded wait times out.
    updates.setChannel('alpha')
    const afterTimeout = await updates.latest()
    assert.equal(afterTimeout, null, 'reused memoized promise must not be adopted as the alpha check')
    assert.equal(updates.state().phase, 'failed', 'timeout on reused promise must leave a retryable state, not stuck checking/downloading')
    assert.equal(freshCheckCount, 1)

    // Now the old stable check finally resolves with 0.4.13 (eligible on alpha too):
    // watchUpdates must cancel the obsolete download once, ignore the stale update-available,
    // never get stuck in 'downloading', and automatically run a fresh alpha check once cleared.
    resolveSlowStable()
    await alphaDownloaded
    await updates.latest()

    assert.equal(stableCancelCount, 1, 'obsolete stable download must be cancelled exactly once')
    assert.equal(freshCheckCount, 2, 'fresh alpha check must run automatically once the memoized promise clears')
    assert.deepEqual(updates.state(), {
      phase: 'downloaded',
      version: '0.4.14-alpha.1',
      autoInstall: true,
      notes: '• Alpha release',
      autoUpdate: true,
      channel: 'alpha',
    })
  })

  test('onError emitted during active background download cancellation does not clobber state to failed', async (t) => {
    const updater = new FakeUpdater()
    updater.currentVersion = '0.4.12'
    let rejectBgDownload
    const bgDownload = new Promise((_res, rej) => { rejectBgDownload = rej })
    updater.checkForUpdates = async () => {
      const info = { version: '0.4.13' }
      updater.emit('update-available', info)
      return {
        isUpdateAvailable: true,
        updateInfo: info,
        cancellationToken: {
          cancelled: false,
          cancel() {
            this.cancelled = true
            // Simulate a late non-cancel error arriving while cancellation cleanup is still pending.
            updater.emit('error', new Error('late socket reset during cancel'))
            rejectBgDownload(new Error('Cancelled'))
          },
        },
        downloadPromise: bgDownload,
      }
    }
    const updates = watchUpdates({
      updater,
      current: '0.4.12',
      channel: 'stable',
      autoUpdate: true,
      beforeInstall: async () => {},
      log: quietLog(),
    })
    t.after(updates.stop)
    await updates.latest()
    assert.equal(updates.state().phase, 'downloading')

    updates.setAutoUpdate(false)
    await bgDownload.catch(() => {})
    assert.deepEqual(updates.state(), {
      phase: 'available',
      version: '0.4.13',
      canDownload: true,
      autoUpdate: false,
      channel: 'stable',
    })
  })

  test('double channel switch, stop(), and cancelled-download wait during hung check timeout do not clobber shared state or strand downloading', async (t) => {
    const flush = () => new Promise((resolve) => { setImmediate(resolve) })
    const makeWarnLog = () => {
      const log = quietLog()
      log.warns = []
      log.warn = (line) => { log.warns.push(line) }
      return log
    }
    t.mock.timers.enable({ apis: ['setTimeout'] })

    // 1. Double channel switch (stable -> alpha -> stable) before inFlightWaitMs expires on a hung memoized check.
    {
      const updater = new FakeUpdater()
      updater.currentVersion = '0.4.12'
      let memoizedPromise = null
      let resolveSlowStable
      let freshCheckCount = 0
      let checkCallCount = 0
      let staleCancelCount = 0
      let resolveRecovered
      const recovered = new Promise((resolve) => { resolveRecovered = resolve })

      updater.checkForUpdates = () => {
        checkCallCount += 1
        if (memoizedPromise !== null) return memoizedPromise
        freshCheckCount += 1
        if (freshCheckCount === 1) {
          memoizedPromise = new Promise((resolve) => {
            resolveSlowStable = () => {
              memoizedPromise = null
              const info = { version: '0.4.13', releaseNotes: '- Stale stable' }
              let rejectDownload
              const downloadPromise = new Promise((_res, rej) => { rejectDownload = rej })
              const cancellationToken = {
                cancelled: false,
                cancel() {
                  if (this.cancelled) return
                  this.cancelled = true
                  staleCancelCount += 1
                  updater.emit('update-cancelled', info)
                  rejectDownload(new Error('Cancelled'))
                },
              }
              updater.emit('update-available', info)
              resolve({ isUpdateAvailable: true, updateInfo: info, cancellationToken, downloadPromise })
            }
          })
          return memoizedPromise
        }
        const info = { version: '0.4.15', releaseNotes: '- Fresh stable' }
        memoizedPromise = Promise.resolve().then(() => {
          memoizedPromise = null
          updater.emit('update-available', info)
          const downloadPromise = Promise.resolve().then(() => {
            updater.emit('update-downloaded', info)
            resolveRecovered()
            return ['stable.exe']
          })
          return {
            isUpdateAvailable: true,
            updateInfo: info,
            cancellationToken: { cancelled: false, cancel() { this.cancelled = true } },
            downloadPromise,
          }
        })
        return memoizedPromise
      }

      const log = makeWarnLog()
      const updates = watchUpdates({
        updater,
        current: '0.4.12',
        channel: 'stable',
        autoUpdate: true,
        inFlightWaitMs: 100,
        beforeInstall: async () => {},
        log,
      })
      t.after(updates.stop)
      const transitions = []
      updates.subscribe((state) => { transitions.push({ phase: state.phase, version: state.version, channel: state.channel }) })

      updates.setChannel('alpha')
      await flush()
      t.mock.timers.tick(40)
      updates.setChannel('stable')
      await flush()

      // First (superseded) switch's timer fires at t=100; it must exit without touching shared state or calling checkForUpdates.
      t.mock.timers.tick(70)
      await flush()
      assert.equal(log.warns.length, 0, 'superseded switch coroutine must not log or mark timeout')
      assert.equal(checkCallCount, 1, 'superseded switch coroutine must not issue checkForUpdates')
      assert.equal(updates.state().phase, 'checking')

      // Active switch's timer fires at t=140; it times out, sees the reused memoized promise, and restores inFlightCheck.
      t.mock.timers.tick(40)
      const afterTimeout = await updates.latest()
      assert.equal(afterTimeout, null)
      assert.equal(log.warns.length, 1)
      assert.equal(freshCheckCount, 1)
      assert.equal(updates.state().phase, 'failed')

      // Now the hung stable check resolves with 0.4.13 (eligible on stable): its update-available must be ignored,
      // its download cancelled once, and a fresh stable check triggered automatically.
      resolveSlowStable()
      await recovered
      await updates.latest()
      assert.equal(staleCancelCount, 1, 'obsolete download must be cancelled once')
      assert.equal(freshCheckCount, 2, 'follow-up check must run automatically once reused promise clears')
      assert.equal(
        transitions.some((entry) => entry.phase === 'downloading' && entry.version === '0.4.13'),
        false,
        'stale update-available from timed-out check must not transition state to downloading',
      )
      assert.deepEqual(updates.state(), {
        phase: 'downloaded',
        version: '0.4.15',
        autoInstall: true,
        notes: '• Fresh stable',
        autoUpdate: true,
        channel: 'stable',
      })
    }

    // 2. stop() while waiting on a hung check prevents the waking coroutine from logging, mutating, or re-checking,
    // and still cancels a late download when the hung check eventually resolves.
    {
      const updater = new FakeUpdater()
      updater.currentVersion = '0.4.12'
      let resolveHung
      let checkCalls = 0
      let lateCancelled = 0
      updater.checkForUpdates = () => {
        checkCalls += 1
        return new Promise((resolve) => { resolveHung = resolve })
      }
      const log = makeWarnLog()
      const updates = watchUpdates({
        updater,
        current: '0.4.12',
        channel: 'stable',
        autoUpdate: true,
        inFlightWaitMs: 100,
        beforeInstall: async () => {},
        log,
      })
      updates.setChannel('alpha')
      await flush()
      updates.stop()
      t.mock.timers.tick(150)
      await flush()
      assert.equal(log.warns.length, 0)
      assert.equal(checkCalls, 1)
      resolveHung({
        isUpdateAvailable: true,
        updateInfo: { version: '0.4.13' },
        cancellationToken: { cancel() { lateCancelled += 1 } },
        downloadPromise: Promise.resolve(['late.exe']),
      })
      await flush()
      assert.equal(lateCancelled, 1)
    }

    // 3. A subsequent coroutine observing a previously timed-out rawCheck (even after inFlightCheck cleared)
    // recovers the original entry via WeakMap, stays guarded against stale events, and chains a follow-up check.
    {
      const updater = new FakeUpdater()
      updater.currentVersion = '0.4.12'
      let resolveFirst
      const firstPromise = new Promise((resolve) => { resolveFirst = resolve })
      let call = 0
      let firstCancelled = 0
      let resolveFollowUp
      const followUpDone = new Promise((resolve) => { resolveFollowUp = resolve })

      updater.checkForUpdates = () => {
        call += 1
        if (call === 1) return firstPromise
        if (call === 2) {
          const error = new Error('transient')
          updater.emit('error', error)
          return Promise.reject(error)
        }
        if (call === 3) return firstPromise
        const info = { version: '0.4.16' }
        updater.emit('update-not-available', info)
        resolveFollowUp()
        return Promise.resolve({ isUpdateAvailable: false, updateInfo: info })
      }

      const updates = watchUpdates({
        updater,
        current: '0.4.12',
        channel: 'stable',
        autoUpdate: true,
        inFlightWaitMs: 100,
        beforeInstall: async () => {},
        log: makeWarnLog(),
      })
      t.after(updates.stop)
      const phases = []
      updates.subscribe((state) => { phases.push(state.phase) })

      updates.setChannel('alpha')
      await flush()
      t.mock.timers.tick(100)
      await updates.latest()
      assert.equal(call, 2)
      assert.equal(updates.state().phase, 'failed')

      // inFlightCheck is now null (call 2 settled); call 3 unexpectedly receives firstPromise again.
      updates.setChannel('stable')
      await updates.latest()
      assert.equal(call, 3)
      assert.equal(updates.state().phase, 'failed')

      const staleInfo = { version: '0.4.13' }
      let rejectStaleDownload
      const staleDownloadPromise = new Promise((_res, rej) => { rejectStaleDownload = rej })
      updater.emit('update-available', staleInfo)
      resolveFirst({
        isUpdateAvailable: true,
        updateInfo: staleInfo,
        cancellationToken: {
          cancel() {
            firstCancelled += 1
            updater.emit('update-cancelled', staleInfo)
            rejectStaleDownload(new Error('Cancelled'))
          },
        },
        downloadPromise: staleDownloadPromise,
      })
      await followUpDone
      await updates.latest()
      assert.equal(firstCancelled, 1)
      assert.equal(call, 4)
      assert.equal(phases.includes('downloading'), false)
      assert.equal(updates.state().phase, 'current')
    }

    // 4. Superseded switch coroutine waking from a hung cancellation wait must not clear `cancelling` for the active switch.
    {
      const updater = new FakeUpdater()
      updater.currentVersion = '0.4.12'
      let finishCancel
      updater.found = () => ({
        isUpdateAvailable: true,
        updateInfo: { version: '0.4.13' },
        cancellationToken: { cancel() {} },
        downloadPromise: new Promise((_res, rej) => { finishCancel = () => rej(new Error('Cancelled')) }),
      })
      const log = makeWarnLog()
      const updates = watchUpdates({
        updater,
        current: '0.4.12',
        channel: 'stable',
        autoUpdate: true,
        inFlightWaitMs: 100,
        beforeInstall: async () => {},
        log,
      })
      t.after(updates.stop)
      await updates.latest()
      assert.equal(updater.checks, 1)

      updater.found = () => ({ isUpdateAvailable: false, updateInfo: { version: '0.4.12' } })
      updates.setChannel('alpha')
      await flush()
      t.mock.timers.tick(40)
      updates.setChannel('stable')
      await flush()

      // First switch's cancel wait expires at t=100; active switch still waits until t=140.
      t.mock.timers.tick(70)
      await flush()
      assert.equal(log.warns.length, 0)
      assert.equal(updater.checks, 1)
      updater.emit('error', new Error('late cancel noise'))
      assert.equal(log.lines.length, 0, 'cancelling guard must remain active after superseded coroutine wakes')

      finishCancel()
      await updates.latest()
      assert.equal(updater.checks, 2)
      assert.equal(updates.state().phase, 'current')
    }
  })

  test('non-staging updater with autoUpdate=false preserves intact downloaded payload across available, channel switch back, and silent rejection', async (t) => {
    const setupManualDownloaded = (notes = '- Stable bugfix') => {
      const updater = new FakeUpdater()
      updater.currentVersion = '0.4.12'
      updater.isUpdateAvailable = async (info) => info.version !== updater.currentVersion
      const updates = watchUpdates({
        updater,
        current: '0.4.12',
        channel: 'stable',
        autoUpdate: false,
        beforeInstall: async () => {},
        log: quietLog(),
      })
      t.after(updates.stop)
      updater.emit('update-downloaded', { version: '0.4.13', ...(notes ? { releaseNotes: notes } : {}) })
      return { updater, updates }
    }

    // 1. stable (downloaded 0.4.13) -> alpha (available 0.4.14-alpha.1) -> stable restores downloaded 0.4.13 without re-downloading.
    {
      const { updater, updates } = setupManualDownloaded()
      updater.found = () => ({ isUpdateAvailable: true, updateInfo: { version: '0.4.14-alpha.1', releaseNotes: '- Alpha preview' }, downloadPromise: null })
      updates.setChannel('alpha')
      await updates.latest()
      assert.deepEqual(updates.state(), {
        phase: 'available',
        version: '0.4.14-alpha.1',
        canDownload: true,
        notes: '• Alpha preview',
        autoUpdate: false,
        channel: 'alpha',
      })
      assert.equal(await updater.isUpdateAvailable({ version: '0.4.13' }), false)
      assert.equal(await updater.isUpdateAvailable({ version: '0.4.14-alpha.1' }), true)

      updater.found = () => ({ isUpdateAvailable: false, updateInfo: { version: '0.4.12' } })
      updates.setChannel('stable')
      await updates.latest()
      assert.equal(updater.downloads, 0)
      assert.deepEqual(updates.state(), {
        phase: 'downloaded',
        version: '0.4.13',
        autoInstall: false,
        notes: '• Stable bugfix',
        autoUpdate: false,
        channel: 'stable',
      })
      await updates.install()
      assert.deepEqual(updater.installs, [[true, true]])
    }

    // 2. Switching back to stable while offline still restores intact downloaded 0.4.13 instead of failed.
    {
      const { updater, updates } = setupManualDownloaded()
      updater.found = () => ({ isUpdateAvailable: true, updateInfo: { version: '0.4.14-alpha.1' }, downloadPromise: null })
      updates.setChannel('alpha')
      await updates.latest()
      assert.equal(updates.state().phase, 'available')

      updater.failCheck = true
      updates.setChannel('stable')
      await updates.latest()
      assert.deepEqual(updates.state(), {
        phase: 'downloaded',
        version: '0.4.13',
        autoInstall: false,
        notes: '• Stable bugfix',
        autoUpdate: false,
        channel: 'stable',
      })
    }

    // 3. Re-checking from `available` when checkForUpdates rejects WITHOUT emitting `error`
    // restores intact downloaded 0.4.13 on both non-staging and staging updaters (and restores on update-not-available).
    for (const withStaging of [false, true]) {
      const { updater, updates } = setupManualDownloaded()
      if (withStaging) updater.getStagedVersion = () => '0.4.13'
      updater.found = () => ({ isUpdateAvailable: true, updateInfo: { version: '0.4.14-alpha.1' }, downloadPromise: null })
      updates.setChannel('alpha')
      await updates.latest()
      assert.equal(updates.state().phase, 'available')

      updater.checkForUpdates = () => {
        updater.checks += 1
        updater.emit('checking-for-update')
        return Promise.reject(new Error('silent rejection without error event'))
      }
      updates.check()
      await updates.latest()
      assert.deepEqual(updates.state(), {
        phase: 'downloaded',
        version: '0.4.13',
        autoInstall: false,
        notes: '• Stable bugfix',
        autoUpdate: false,
        channel: 'alpha',
      })
    }

    // 4. Re-checking from `available` when the newer alpha disappears restores intact downloaded 0.4.13 instead of `current`,
    // and restoring a download with no release notes does not inherit the alpha release's notes.
    {
      const { updater, updates } = setupManualDownloaded('')
      updater.found = () => ({ isUpdateAvailable: true, updateInfo: { version: '0.4.14-alpha.1', releaseNotes: '- Alpha only' }, downloadPromise: null })
      updates.setChannel('alpha')
      await updates.latest()
      assert.equal(updates.state().phase, 'available')

      updater.found = () => ({ isUpdateAvailable: false, updateInfo: { version: '0.4.12' } })
      updates.check()
      await updates.latest()
      assert.deepEqual(updates.state(), {
        phase: 'downloaded',
        version: '0.4.13',
        autoInstall: false,
        autoUpdate: false,
        channel: 'alpha',
      })
    }

    // 5. Once a non-staging updater actually starts downloading 0.4.14-alpha.1, the prior 0.4.13 payload is invalidated
    // and must not be restored on failure or after switching back to stable.
    {
      const { updater, updates } = setupManualDownloaded()
      updater.found = () => ({ isUpdateAvailable: true, updateInfo: { version: '0.4.14-alpha.1' }, downloadPromise: null })
      updates.setChannel('alpha')
      await updates.latest()

      let rejectDownload
      updater.downloadHandler = () => new Promise((_res, rej) => { rejectDownload = rej })
      updates.download()
      await new Promise((resolve) => { setImmediate(resolve) })
      assert.equal(updates.state().phase, 'downloading')

      rejectDownload(new Error('disk full'))
      await new Promise((resolve) => { setImmediate(resolve) })
      assert.deepEqual(updates.state(), {
        phase: 'available',
        version: '0.4.14-alpha.1',
        canDownload: true,
        autoUpdate: false,
        channel: 'alpha',
      })
      assert.equal(updater.autoInstallOnAppQuit, false)
      await updates.install()
      assert.deepEqual(updater.installs, [])

      updater.found = () => ({ isUpdateAvailable: true, updateInfo: { version: '0.4.13' }, downloadPromise: null })
      updates.setChannel('stable')
      await updates.latest()
      assert.equal(updates.state().phase, 'available')
      assert.equal(updates.state().version, '0.4.13')
    }
  })

  test('timed-out download cancellation waits for settle before re-checking instead of reusing old downloadPromise', async (t) => {
    const updater = new FakeUpdater()
    updater.currentVersion = '0.4.12'
    let activeDownloadPromise = null
    let rejectOldDownload
    let oldCancelCalls = 0
    let checkCalls = 0
    let alphaDownloadedResolve
    const alphaDownloaded = new Promise((resolve) => { alphaDownloadedResolve = resolve })

    updater.checkForUpdates = async () => {
      checkCalls += 1
      if (checkCalls === 1) {
        const info = { version: '0.4.13', releaseNotes: '- Stable' }
        const cancellationToken = {
          cancelled: false,
          cancel() {
            if (this.cancelled) return
            this.cancelled = true
            oldCancelCalls += 1
            // Simulate slow socket/stream teardown: downloadPromise does not reject immediately.
          },
        }
        activeDownloadPromise = new Promise((_res, rej) => { rejectOldDownload = rej })
        updater.emit('update-available', info)
        return { isUpdateAvailable: true, updateInfo: info, cancellationToken, downloadPromise: activeDownloadPromise }
      }
      // Mirror electron-updater@6.8.10 AppUpdater.downloadUpdate(): if activeDownloadPromise is still
      // non-null, a second check would reuse the stale promise instead of starting a new download!
      const info = { version: '0.4.14-alpha.1', releaseNotes: '- Alpha' }
      updater.emit('update-available', info)
      if (activeDownloadPromise !== null) {
        return {
          isUpdateAvailable: true,
          updateInfo: info,
          cancellationToken: { cancelled: false, cancel() { this.cancelled = true } },
          downloadPromise: activeDownloadPromise,
        }
      }
      const nextDownload = Promise.resolve().then(() => {
        updater.emit('update-downloaded', info)
        alphaDownloadedResolve()
        return ['alpha.exe']
      })
      return {
        isUpdateAvailable: true,
        updateInfo: info,
        cancellationToken: { cancelled: false, cancel() { this.cancelled = true } },
        downloadPromise: nextDownload,
      }
    }

    const updates = watchUpdates({
      updater,
      current: '0.4.12',
      channel: 'stable',
      autoUpdate: true,
      inFlightWaitMs: 25,
      beforeInstall: async () => {},
      log: quietLog(),
    })
    t.after(updates.stop)

    await updates.latest()
    assert.equal(updates.state().phase, 'downloading')
    assert.equal(updates.state().version, '0.4.13')

    // Switch channel while old download takes longer than inFlightWaitMs to tear down.
    updates.setChannel('alpha')
    const afterTimeout = await updates.latest()
    assert.equal(afterTimeout, null)
    assert.equal(oldCancelCalls, 1)
    assert.equal(checkCalls, 1, 'must NOT issue a competing check while cancelled downloadPromise is still unsettled')
    assert.equal(updates.state().phase, 'failed', 'must leave a retryable non-busy state after cancellation wait timeout')

    // Now the old cancelled download finally settles with update-cancelled (no error event).
    activeDownloadPromise = null
    updater.emit('update-cancelled', { version: '0.4.13' })
    rejectOldDownload(new Error('Cancelled'))

    await alphaDownloaded
    await updates.latest()
    assert.equal(checkCalls, 2, 'must automatically trigger the alpha check once the cancelled download settles')
    assert.deepEqual(updates.state(), {
      phase: 'downloaded',
      version: '0.4.14-alpha.1',
      autoInstall: true,
      notes: '• Alpha',
      autoUpdate: true,
      channel: 'alpha',
    })
  })

  test('manual download timing out on a pending cancellation does not call downloadUpdate or strand downloading', async (t) => {
    const updater = new FakeUpdater()
    updater.currentVersion = '0.4.12'
    let rejectOldDownload
    let downloadUpdateCalls = 0
    updater.checkForUpdates = async () => {
      const info = { version: '0.4.13' }
      const downloadPromise = new Promise((_res, rej) => { rejectOldDownload = rej })
      updater.emit('update-available', info)
      return {
        isUpdateAvailable: true,
        updateInfo: info,
        cancellationToken: { cancelled: false, cancel() { this.cancelled = true } },
        downloadPromise,
      }
    }
    updater.downloadHandler = async () => {
      downloadUpdateCalls += 1
      return ['ok.exe']
    }

    const updates = watchUpdates({
      updater,
      current: '0.4.12',
      channel: 'stable',
      autoUpdate: true,
      inFlightWaitMs: 25,
      beforeInstall: async () => {},
      log: quietLog(),
    })
    t.after(updates.stop)
    await updates.latest()
    assert.equal(updates.state().phase, 'downloading')

    // Turning autoUpdate off cancels the background download and moves to 'available' while teardown hangs.
    updates.setAutoUpdate(false)
    assert.equal(updates.state().phase, 'available')

    // Manual download while cancellation is still hung must time out cleanly without calling downloadUpdate().
    updates.download()
    assert.equal(updates.state().phase, 'downloading')
    await sleep(60)
    assert.equal(downloadUpdateCalls, 0, 'manual download must not reuse stale downloadPromise before cancel settles')
    assert.equal(updates.state().phase, 'failed', 'manual download timeout must not leave state stuck in downloading')

    rejectOldDownload(new Error('Cancelled'))
    await sleep(10)
  })

  test('non-staging upgrade disarms autoInstallOnAppQuit immediately and blocks install() until new package completes', async (t) => {
    const updater = new FakeUpdater()
    updater.currentVersion = '0.4.12'
    let beforeInstallCalls = 0
    const updates = watchUpdates({
      updater,
      current: '0.4.12',
      channel: 'stable',
      autoUpdate: true,
      beforeInstall: async () => { beforeInstallCalls += 1 },
      log: quietLog(),
    })
    t.after(updates.stop)
    await updates.latest()

    updater.emit('update-downloaded', { version: '0.4.13', releaseNotes: '- Stable' })
    assert.equal(updates.state().phase, 'downloaded')
    assert.equal(updater.autoInstallOnAppQuit, true)

    // Starting 0.4.14-alpha.1 download on non-staging updater wipes 0.4.13 pending cache immediately.
    updater.found = () => ({
      isUpdateAvailable: true,
      updateInfo: { version: '0.4.14-alpha.1', releaseNotes: '- Alpha upgrade' },
      downloadPromise: new Promise(() => {}),
    })
    updates.setChannel('alpha')
    await updates.latest()
    assert.equal(updates.state().phase, 'downloading')
    assert.equal(updates.state().version, '0.4.14-alpha.1')
    assert.equal(updater.autoInstallOnAppQuit, false, 'autoInstallOnAppQuit must be disarmed immediately on beginUpgrade')

    // A delayed/stale install() call arriving mid-upgrade must not run beforeInstall() or quitAndInstall().
    await updates.install()
    assert.equal(beforeInstallCalls, 0)
    assert.deepEqual(updater.installs, [])

    // Toggling autoUpdate on while the old payload is invalidated must not prematurely re-arm autoInstallOnAppQuit.
    updates.setAutoUpdate(false)
    assert.equal(updater.autoInstallOnAppQuit, false)

    // Once the newer package completes downloading, quit-install and install() become eligible again.
    updates.setAutoUpdate(true)
    updater.emit('update-downloaded', { version: '0.4.14-alpha.1', releaseNotes: '- Alpha upgrade' })
    assert.equal(updates.state().phase, 'downloaded')
    assert.equal(updater.autoInstallOnAppQuit, true)
    await updates.install()
    assert.equal(beforeInstallCalls, 1)
    assert.deepEqual(updater.installs, [[true, true]])
  })

  test('cancelling a manual download wrapper does not clobber an unsettled underlying cancellation wait', async (t) => {
    const updater = new FakeUpdater()
    updater.currentVersion = '0.4.12'
    let activeDownloadPromise = null
    let rejectOldDownload
    let checkCalls = 0
    let reusedOld = false
    let manualCalls = 0
    let alphaDownloadedResolve
    const alphaDownloaded = new Promise((resolve) => { alphaDownloadedResolve = resolve })

    updater.checkForUpdates = async () => {
      checkCalls += 1
      if (checkCalls === 1) {
        const info = { version: '0.4.13' }
        activeDownloadPromise = new Promise((_res, rej) => { rejectOldDownload = rej })
        updater.emit('update-available', info)
        return {
          isUpdateAvailable: true,
          updateInfo: info,
          cancellationToken: { cancelled: false, cancel() { this.cancelled = true } },
          downloadPromise: activeDownloadPromise,
        }
      }
      const info = { version: '0.4.14-alpha.1' }
      updater.emit('update-available', info)
      if (activeDownloadPromise !== null) {
        reusedOld = true
        return {
          isUpdateAvailable: true,
          updateInfo: info,
          cancellationToken: { cancelled: false, cancel() { this.cancelled = true } },
          downloadPromise: activeDownloadPromise,
        }
      }
      const nextDownload = Promise.resolve().then(() => {
        updater.emit('update-downloaded', info)
        alphaDownloadedResolve()
        return ['alpha.exe']
      })
      return {
        isUpdateAvailable: true,
        updateInfo: info,
        cancellationToken: { cancelled: false, cancel() { this.cancelled = true } },
        downloadPromise: nextDownload,
      }
    }
    updater.downloadHandler = async () => {
      manualCalls += 1
      return ['manual.exe']
    }

    const updates = watchUpdates({
      updater,
      current: '0.4.12',
      channel: 'stable',
      autoUpdate: true,
      inFlightWaitMs: 25,
      beforeInstall: async () => {},
      log: quietLog(),
    })
    t.after(updates.stop)
    await updates.latest()
    assert.equal(updates.state().phase, 'downloading')

    // 1) Turn autoUpdate off -> cancels old download (still unsettled) and moves to 'available'.
    updates.setAutoUpdate(false)
    assert.equal(updates.state().phase, 'available')

    // 2) User clicks manual download (enters outer wrapper awaiting old cancel), then immediately switches channel.
    //    setChannel cancels the wrapper; cancelBackgroundDownload MUST chain the prior unsettled cancel.
    updates.download()
    assert.equal(updates.state().phase, 'downloading')
    updates.setChannel('alpha')
    updates.setAutoUpdate(true)

    await updates.latest()
    await sleep(40)
    assert.equal(manualCalls, 0)
    assert.equal(reusedOld, false, 'must NOT reuse unsettled old downloadPromise after wrapper cancelled')
    assert.equal(checkCalls, 1, 'must still wait for original downloadPromise to settle before checking')
    assert.equal(updates.state().phase, 'failed')

    // 3) Once original download settles, recovery check runs cleanly and downloads 0.4.14-alpha.1.
    activeDownloadPromise = null
    updater.emit('update-cancelled', { version: '0.4.13' })
    rejectOldDownload(new Error('Cancelled'))

    await alphaDownloaded
    await updates.latest()
    assert.equal(reusedOld, false)
    assert.equal(checkCalls, 2)
    assert.equal(updates.state().phase, 'downloaded')
    assert.equal(updates.state().version, '0.4.14-alpha.1')
  })

  test('install() locks out competing upgrades during beforeInstall(), invokes onInstallAborted on channel opt-out, and skips recovery on stop()', async (t) => {
    // 1. Alpha -> Stable opt-out during beforeInstall(): disarms alpha, aborts quitAndInstall, and calls onInstallAborted once.
    {
      const updater = new FakeUpdater()
      updater.currentVersion = '0.4.12'
      let beforeInstallEnteredResolve
      const beforeInstallEntered = new Promise((resolve) => { beforeInstallEnteredResolve = resolve })
      let releaseBeforeInstall
      const beforeInstallGate = new Promise((resolve) => { releaseBeforeInstall = resolve })
      let abortedCalls = 0
      const updates = watchUpdates({
        updater,
        current: '0.4.12',
        channel: 'alpha',
        autoUpdate: true,
        beforeInstall: async () => {
          beforeInstallEnteredResolve()
          await beforeInstallGate
        },
        onInstallAborted: () => { abortedCalls += 1 },
        log: quietLog(),
      })
      t.after(updates.stop)
      await updates.latest()

      updater.emit('update-downloaded', { version: '0.4.14-alpha.1' })
      assert.equal(updates.state().phase, 'downloaded')
      assert.equal(updater.autoInstallOnAppQuit, true)

      const installPromise = updates.install()
      await beforeInstallEntered
      const checksBeforeSwitch = updater.checks

      updates.setChannel('stable')
      assert.equal(updater.checks, checksBeforeSwitch, 'must not start a network check while beforeInstall is shutting down Host')
      assert.equal(updater.autoInstallOnAppQuit, false)

      releaseBeforeInstall()
      const installed = await installPromise
      assert.equal(installed, false)
      assert.deepEqual(updater.installs, [], 'must not install opted-out alpha package after beforeInstall')
      assert.equal(abortedCalls, 1, 'must invoke onInstallAborted so desktop shell relaunches instead of stranding without Host')
    }

    // 2. Stable -> Alpha during beforeInstall(): 0.4.13 stays eligible, competing upgrade download is locked out, install proceeds.
    {
      const updater = new FakeUpdater()
      updater.currentVersion = '0.4.12'
      let beforeInstallEnteredResolve
      const beforeInstallEntered = new Promise((resolve) => { beforeInstallEnteredResolve = resolve })
      let releaseBeforeInstall
      const beforeInstallGate = new Promise((resolve) => { releaseBeforeInstall = resolve })
      let abortedCalls = 0
      const updates = watchUpdates({
        updater,
        current: '0.4.12',
        channel: 'stable',
        autoUpdate: true,
        beforeInstall: async () => {
          beforeInstallEnteredResolve()
          await beforeInstallGate
        },
        onInstallAborted: () => { abortedCalls += 1 },
        log: quietLog(),
      })
      t.after(updates.stop)
      await updates.latest()

      updater.emit('update-downloaded', { version: '0.4.13' })
      const installPromise = updates.install()
      await beforeInstallEntered

      updater.found = () => ({
        isUpdateAvailable: true,
        updateInfo: { version: '0.4.14-alpha.1' },
        downloadPromise: new Promise(() => {}),
      })
      updates.setChannel('alpha')
      assert.equal(updates.state().phase, 'downloaded', 'must not start overwriting intact 0.4.13 payload during beforeInstall')

      releaseBeforeInstall()
      const installed = await installPromise
      assert.equal(installed, true)
      assert.deepEqual(updater.installs, [[true, true]])
      assert.equal(abortedCalls, 0)
    }

    // 3. stop() during beforeInstall(): aborts quitAndInstall without invoking onInstallAborted.
    {
      const updater = new FakeUpdater()
      updater.currentVersion = '0.4.12'
      let beforeInstallEnteredResolve
      const beforeInstallEntered = new Promise((resolve) => { beforeInstallEnteredResolve = resolve })
      let releaseBeforeInstall
      const beforeInstallGate = new Promise((resolve) => { releaseBeforeInstall = resolve })
      let abortedCalls = 0
      const updates = watchUpdates({
        updater,
        current: '0.4.12',
        channel: 'stable',
        autoUpdate: true,
        beforeInstall: async () => {
          beforeInstallEnteredResolve()
          await beforeInstallGate
        },
        onInstallAborted: () => { abortedCalls += 1 },
        log: quietLog(),
      })
      t.after(updates.stop)
      await updates.latest()

      updater.emit('update-downloaded', { version: '0.4.13' })
      const installPromise = updates.install()
      await beforeInstallEntered
      updates.stop()
      releaseBeforeInstall()
      const installed = await installPromise
      assert.equal(installed, false)
      assert.deepEqual(updater.installs, [])
      assert.equal(abortedCalls, 0, 'must not trigger relaunch recovery when watcher was stopped during shutdown')
    }
  })

  test('enabling autoUpdate during a manual non-staging upgrade keeps autoInstallOnAppQuit disarmed, and stray update-cancelled recovers', async (t) => {
    const updater = new FakeUpdater()
    updater.currentVersion = '0.4.12'
    const updates = watchUpdates({
      updater,
      current: '0.4.12',
      channel: 'stable',
      autoUpdate: false,
      beforeInstall: async () => {},
      log: quietLog(),
    })
    t.after(updates.stop)

    // 1) Downloaded 0.4.13 with autoUpdate=false (disarmed is false, intact is true).
    updater.emit('update-downloaded', { version: '0.4.13' })
    assert.equal(updates.state().phase, 'downloaded')
    assert.equal(updater.autoInstallOnAppQuit, false)

    // 2) Switch to alpha (available only), then start manual upgrade download -> beginUpgrade sets intact=false (disarmed stays false).
    updater.found = () => ({ isUpdateAvailable: true, updateInfo: { version: '0.4.14-alpha.1' }, downloadPromise: null })
    updates.setChannel('alpha')
    await updates.latest()
    assert.equal(updates.state().phase, 'available')

    updater.downloadHandler = () => new Promise(() => {})
    updates.download()
    await new Promise((resolve) => { setImmediate(resolve) })
    assert.equal(updates.state().phase, 'downloading')

    // 3) Enabling autoUpdate mid-upgrade exercises syncQuitInstall() -> isQuitInstallDisarmed() with !intact & !disarmed.
    updates.setAutoUpdate(true)
    assert.equal(updater.autoInstallOnAppQuit, false, 'syncQuitInstall must not re-arm autoInstallOnAppQuit while prior payload is !intact')

    // 4) External/unexpected update-cancelled (cancelling === null) must recover instead of stranding downloading.
    updater.emit('update-cancelled', { version: '0.4.14-alpha.1' })
    assert.equal(updates.state().phase, 'available')
    assert.equal(updates.state().version, '0.4.14-alpha.1')
    assert.equal(updater.autoInstallOnAppQuit, false)
  })

  test('relaunchOptionsForApp uses persistent $APPIMAGE on Linux AppImage and defaults elsewhere', () => {
    assert.deepEqual(
      relaunchOptionsForApp({
        platform: 'linux',
        env: { APPIMAGE: '/home/user/Applications/DS-Bot.AppImage' },
        argv: ['/tmp/.mount_DS-Bot123/ds-bot', '--foo', 'bar', '--', 'extra'],
      }),
      { execPath: '/home/user/Applications/DS-Bot.AppImage', args: ['--foo', 'bar', '--', 'extra'] },
    )
    assert.deepEqual(
      relaunchOptionsForApp({
        platform: 'linux',
        env: { APPIMAGE: '/opt/DS-Bot.AppImage' },
        argv: ['/tmp/.mount_DS-Bot123/ds-bot'],
      }),
      { execPath: '/opt/DS-Bot.AppImage', args: [] },
    )
    assert.deepEqual(
      relaunchOptionsForApp({
        platform: 'linux',
        env: { APPIMAGE: '/opt/DS-Bot.AppImage' },
        argv: null,
      }),
      { execPath: '/opt/DS-Bot.AppImage', args: [] },
    )
    assert.equal(
      relaunchOptionsForApp({ platform: 'linux', env: { APPIMAGE: '' }, argv: ['/usr/bin/ds-bot'] }),
      undefined,
    )
    assert.equal(
      relaunchOptionsForApp({ platform: 'linux', env: { APPIMAGE: '   ' }, argv: ['/usr/bin/ds-bot'] }),
      undefined,
    )
    assert.equal(
      relaunchOptionsForApp({ platform: 'linux', env: {}, argv: ['/usr/bin/ds-bot'] }),
      undefined,
    )
    assert.equal(
      relaunchOptionsForApp({ platform: 'darwin', env: { APPIMAGE: '/ignored' }, argv: ['/Applications/DS Bot.app/Contents/MacOS/DS Bot'] }),
      undefined,
    )
    assert.equal(
      relaunchOptionsForApp({ platform: 'win32', env: { APPIMAGE: '/ignored' }, argv: ['C:\\DS Bot\\DS Bot.exe'] }),
      undefined,
    )
  })

  test('disarmQuitInstall and shouldInstallOnQuit suppress autoInstallOnAppQuit across late events while preserving normal quit', () => {
    const updater = new FakeUpdater()
    let asked = 0
    const updates = watchUpdates({
      updater,
      current: '0.4.12',
      beforeInstall: async () => {},
      ask: async () => { asked += 1; return false },
      log: quietLog(),
    })

    updater.emit('update-downloaded', { version: '0.4.13' })
    assert.equal(updater.autoInstallOnAppQuit, true, 'normal download arms quit-install')
    assert.equal(updates.state().autoInstall, true)
    assert.equal(asked, 1)

    // Disarming for internal relaunch immediately clears autoInstallOnAppQuit and state.autoInstall.
    updates.disarmQuitInstall()
    assert.equal(updater.autoInstallOnAppQuit, false, 'disarmQuitInstall must clear autoInstallOnAppQuit immediately')
    assert.equal(updates.state().autoInstall, false)

    // A late update-downloaded event or autoUpdate toggle must never re-arm quit-install or prompt.
    updater.emit('update-downloaded', { version: '0.4.14' })
    assert.equal(updater.autoInstallOnAppQuit, false, 'late update-downloaded must not re-arm after disarmQuitInstall')
    assert.equal(updates.state().autoInstall, false)
    assert.equal(asked, 1, 'late update-downloaded after disarmQuitInstall must not pop restart prompt')

    updates.setAutoUpdate(false)
    updates.setAutoUpdate(true)
    assert.equal(updater.autoInstallOnAppQuit, false, 'setAutoUpdate(true) must not re-arm after disarmQuitInstall')
    updates.stop()

    // Normal user quit (stop() without disarmQuitInstall) must keep autoInstallOnAppQuit armed.
    const normalUpdater = new FakeUpdater()
    const normalUpdates = watchUpdates({
      updater: normalUpdater,
      current: '0.4.12',
      beforeInstall: async () => {},
      shouldInstallOnQuit: () => true,
      log: quietLog(),
    })
    normalUpdater.emit('update-downloaded', { version: '0.4.13' })
    assert.equal(normalUpdater.autoInstallOnAppQuit, true)
    normalUpdates.stop()
    assert.equal(normalUpdater.autoInstallOnAppQuit, true, 'normal stop() must preserve autoInstallOnAppQuit for user quit')

    // shouldInstallOnQuit returning false prevents arming even before disarmQuitInstall() is called.
    const gatedUpdater = new FakeUpdater()
    let allowQuitInstall = false
    const gatedUpdates = watchUpdates({
      updater: gatedUpdater,
      current: '0.4.12',
      beforeInstall: async () => {},
      shouldInstallOnQuit: () => allowQuitInstall,
      log: quietLog(),
    })
    assert.equal(gatedUpdater.autoInstallOnAppQuit, false)
    gatedUpdater.emit('update-downloaded', { version: '0.4.13' })
    assert.equal(gatedUpdater.autoInstallOnAppQuit, false, 'shouldInstallOnQuit=false must block arming on download')
    assert.equal(gatedUpdates.state().autoInstall, false)
    allowQuitInstall = true
    gatedUpdates.stop()
  })
})

describe('version rollback', () => {
  test('isRollbackEligible allows strictly older SemVer versions and rejects same/newer/invalid', () => {
    assert.equal(isRollbackEligible('0.4.14', '0.4.15'), true)
    assert.equal(isRollbackEligible('0.4.15', '0.4.16-alpha.3'), true)
    assert.equal(isRollbackEligible('0.4.16-alpha.2', '0.4.16-alpha.3'), true)
    assert.equal(isRollbackEligible('0.4.15-alpha.1', '0.4.15'), true)
    assert.equal(isRollbackEligible('0.4.15', '0.4.15'), false)
    assert.equal(isRollbackEligible('0.4.16', '0.4.15'), false)
    assert.equal(isRollbackEligible('0.4.16', '0.4.16-alpha.3'), false)
    assert.equal(isRollbackEligible('not-a-version', '0.4.15'), false)
    assert.equal(isSameVersion('v0.4.15', '0.4.15'), true)
    assert.equal(compareVersionDesc('0.4.15', '0.4.14'), -1)
    assert.equal(compareVersionDesc('0.4.14', '0.4.15'), 1)
  })

  test('watchReleases lists eligible older versions with pagination fallback and opens verified release pages', async () => {
    const opened = []
    const fetchedUrls = []
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      tag_name: `v0.4.16-alpha.${105 - i}`,
      draft: false,
      prerelease: true,
      published_at: '2026-12-25T00:00:00Z',
      html_url: `https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.4.16-alpha.${105 - i}`,
      assets: [{ name: `DS-Bot-0.4.16-alpha.${105 - i}-mac-arm64.zip` }],
    }))
    const latestStable = {
      tag_name: 'v0.4.15',
      draft: false,
      prerelease: false,
      published_at: '2026-12-20T00:00:00Z',
      html_url: 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.4.15',
      body: '## Highlights\n- Fixed startup timing.',
      assets: [{ name: 'DS-Bot-0.4.15-mac-arm64.zip' }],
    }
    const page2 = [
      {
        tag_name: 'v0.4.14',
        draft: false,
        prerelease: false,
        published_at: '2026-12-19T00:00:00Z',
        html_url: 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.4.14',
        assets: [{ name: 'DS-Bot-0.4.14-mac-arm64.zip' }],
      },
      {
        tag_name: 'v0.4.13',
        draft: true,
        prerelease: false,
        html_url: 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.4.13',
        assets: [{ name: 'DS-Bot-0.4.13-mac-arm64.zip' }],
      },
      {
        tag_name: 'v0.4.12',
        draft: false,
        prerelease: false,
        html_url: 'http://insecure.example/v0.4.12',
        assets: [{ name: 'DS-Bot-0.4.12-mac-arm64.zip' }],
      },
    ]
    const fakeFetch = async (url) => {
      fetchedUrls.push(url)
      if (url === RELEASES_URL) return { ok: true, status: 200, json: async () => page1 }
      if (url === LATEST_RELEASE_API_URL) return { ok: true, status: 200, json: async () => latestStable }
      if (url === `${RELEASES_URL}&page=2`) return { ok: true, status: 200, json: async () => page2 }
      return { ok: false, status: 404, json: async () => ({}) }
    }
    const watcher = watchReleases({
      current: '0.4.16-alpha.102',
      arch: 'arm64',
      fetch: fakeFetch,
      open: url => opened.push(url),
      autoUpdate: false,
      log: quietLog(),
    })
    const res = await watcher.listVersions()
    assert.equal(res.supported, true)
    assert.equal(res.canInstall, false)
    assert.ok(fetchedUrls.includes(LATEST_RELEASE_API_URL), 'must query /releases/latest on full alpha page')
    assert.ok(fetchedUrls.includes(`${RELEASES_URL}&page=2`), 'must query page=2 when page 1 lacks stable older releases')
    assert.equal(res.versions[0].version, '0.4.16-alpha.101')
    assert.ok(res.versions.some(v => v.version === '0.4.15' && v.prerelease === false))
    assert.ok(res.versions.some(v => v.version === '0.4.14' && v.prerelease === false))
    assert.equal(res.versions.some(v => v.version === '0.4.16-alpha.102'), false)
    assert.equal(res.versions.some(v => v.version === '0.4.16-alpha.105'), false)
    assert.equal(res.versions.some(v => v.version === '0.4.13'), false, 'drafts excluded')
    assert.equal(res.versions.some(v => v.version === '0.4.12'), false, 'non-HTTPS html_url excluded')

    await watcher.openVersion('0.4.15')
    assert.deepEqual(opened, ['https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.4.15'])
    await assert.rejects(() => watcher.openVersion('0.4.16-alpha.102'), /older/u)
    await assert.rejects(() => watcher.openVersion('0.4.16-alpha.105'), /older/u)
    watcher.stop()
  })

  test('watchUpdates rollback downloads without arming quit-install, persists prefs on install, restores on abort, and supports cancel', async () => {
    const updater = new FakeUpdater()
    let discarded = 0
    let stagedRollback = null
    updater.getStagedRollbackVersion = () => stagedRollback
    updater.discardRollback = () => { discarded += 1; stagedRollback = null }
    updater.listVersions = async () => ({
      supported: true,
      canInstall: true,
      versions: [{ version: '0.4.14', tag: 'v0.4.14', prerelease: false, canInstall: true }],
    })
    let resolveDownload
    updater.downloadRollback = async (version, token) => {
      updater.emit('download-progress', { percent: 45.7, transferred: 45 * 1024 * 1024, total: 100 * 1024 * 1024 })
      await new Promise((resolve, reject) => {
        resolveDownload = resolve
        token?.onCancel?.(() => reject(Object.assign(new Error('cancelled'), { name: 'AbortError' })))
      })
      if (token?.cancelled) return []
      stagedRollback = version
      updater.emit('update-downloaded', { version, isRollback: true })
      return ['/tmp/staged']
    }

    let asked = 0
    const prefsEvents = []
    let failBeforeInstall = false
    let failQuitAndInstall = false
    let quitInstalled = 0
    updater.quitAndInstall = () => {
      if (failQuitAndInstall) throw new Error('quitAndInstall failed')
      quitInstalled += 1
    }
    const updates = watchUpdates({
      updater,
      current: '0.4.15',
      autoUpdate: true,
      beforeInstall: async () => {
        if (failBeforeInstall) throw new Error('stop host failed')
      },
      onBeforeRollbackInstall: (version) => {
        prefsEvents.push(['commit', version])
        return () => { prefsEvents.push(['undo', version]) }
      },
      ask: async () => { asked += 1; return true },
      log: quietLog(),
    })

    // Rejects same or newer targets.
    assert.throws(() => updates.rollback('0.4.15'), /older/u)
    assert.throws(() => updates.rollback('0.4.16'), /older/u)

    // Start rollback -> streams progress, never arms autoInstallOnAppQuit.
    updates.rollback('0.4.14')
    for (let i = 0; i < 20 && updates.state().percent === 0; i += 1) await sleep(5)
    assert.equal(updates.state().phase, 'downloading')
    assert.equal(updates.state().action, 'rollback')
    assert.equal(updates.state().version, '0.4.14')
    assert.equal(updates.state().percent, 45)
    assert.equal(updater.autoInstallOnAppQuit, false)

    // Toggling autoUpdate during rollback must not cancel rollback or arm quit-install.
    updates.setAutoUpdate(false)
    assert.equal(updates.state().phase, 'downloading')
    assert.equal(updates.state().action, 'rollback')
    updates.setAutoUpdate(true)
    assert.equal(updater.autoInstallOnAppQuit, false)

    // Finish rollback download -> ready, autoInstall=false, never triggers ask().
    resolveDownload()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(updates.state().phase, 'downloaded')
    assert.equal(updates.state().action, 'rollback')
    assert.equal(updates.state().version, '0.4.14')
    assert.equal(updates.state().autoInstall, false)
    assert.equal(updater.autoInstallOnAppQuit, false)
    assert.equal(asked, 0)

    // A stray update-cancelled after rollback finished downloading must not clear the ready rollback.
    updater.emit('update-cancelled', { version: '0.4.14' })
    assert.equal(updates.state().phase, 'downloaded')
    assert.equal(updates.state().action, 'rollback')
    assert.equal(updates.state().version, '0.4.14')

    // If beforeInstall fails, onBeforeRollbackInstall is never called so prefs are never mutated.
    failBeforeInstall = true
    await assert.rejects(() => updates.install(), /stop host failed/u)
    assert.deepEqual(prefsEvents, [])
    assert.equal(quitInstalled, 0)

    // If quitAndInstall fails after onBeforeRollbackInstall commits, its undo restores prefs.
    failBeforeInstall = false
    failQuitAndInstall = true
    await assert.rejects(() => updates.install(), /quitAndInstall failed/u)
    assert.deepEqual(prefsEvents, [['commit', '0.4.14'], ['undo', '0.4.14']])
    assert.equal(quitInstalled, 0)
    failQuitAndInstall = false

    // Cancelling staged rollback discards it cleanly and restores idle.
    updates.cancelRollback()
    assert.equal(discarded, 2)
    assert.equal(updates.state().phase, 'idle')
    assert.equal(await updates.install(), false)

    // Re-download and succeed on install.
    updates.rollback('0.4.14')
    await Promise.resolve()
    resolveDownload()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(await updates.install(), true)
    assert.deepEqual(prefsEvents, [['commit', '0.4.14'], ['undo', '0.4.14'], ['commit', '0.4.14']])
    assert.equal(quitInstalled, 1)
    assert.equal(updater.allowDowngrade, false, 'allowDowngrade must remain false')
    updates.stop()
  })

  test('isMinimumSystemVersionSatisfied compares numeric OS core tuples across Linux distro and dirty kernel suffixes', () => {
    assert.equal(isMinimumSystemVersionSatisfied({ minimumSystemVersion: '999.0.0' }, '6.6.105+'), false)
    assert.equal(isMinimumSystemVersionSatisfied({ minimumSystemVersion: '1.0.0' }, '6.6.105+'), true)
    assert.equal(isMinimumSystemVersionSatisfied({ minimumSystemVersion: '6.6.105' }, '6.6.105+'), true)
    assert.equal(isMinimumSystemVersionSatisfied({ minimumSystemVersion: '6.8.0' }, '6.8.0-45-generic'), true)
    assert.equal(isMinimumSystemVersionSatisfied({ minimumSystemVersion: '6.8.1' }, '6.8.0-45-generic'), false)
    assert.equal(isMinimumSystemVersionSatisfied({ minimumSystemVersion: '6.6.105' }, '6.6.105-microsoft-standard-WSL2'), true)
    assert.equal(isMinimumSystemVersionSatisfied({ minimumSystemVersion: '999.0.0' }, '25.3.0'), false)
    assert.equal(isMinimumSystemVersionSatisfied({ minimumSystemVersion: '10.15' }, '25.3.0'), true)
    assert.equal(isMinimumSystemVersionSatisfied({}, '6.6.105+'), true)
  })

  test('watchUpdates.rollback refuses a reused timed-out forward check promise and keeps late forward events suppressed', async () => {
    const updater = new FakeUpdater()
    let memoized = null
    let resolveForward
    let checkCalls = 0
    let forwardEventsHandled = 0
    updater.checkForUpdates = () => {
      checkCalls += 1
      if (memoized !== null) return memoized
      memoized = new Promise((resolve) => {
        resolveForward = () => {
          memoized = null
          const info = { version: '0.4.16' }
          updater.emit('update-available', info)
          resolve({ isUpdateAvailable: true, updateInfo: info })
        }
      })
      return memoized
    }
    const updates = watchUpdates({
      updater,
      current: '0.4.15',
      autoUpdate: false,
      inFlightWaitMs: 20,
      beforeInstall: async () => {},
      log: quietLog(),
    })
    updates.subscribe((state) => {
      if (state.phase === 'available' && state.version === '0.4.16') forwardEventsHandled += 1
    })

    // Start a stuck forward check, then request rollback -> wait times out, updater returns same memoized promise.
    updates.check()
    await sleep(5)
    updates.rollback('0.4.14')
    for (let i = 0; i < 40 && updates.state().phase === 'downloading'; i += 1) {
      await sleep(10)
    }

    assert.equal(checkCalls, 2)
    assert.equal(updates.state().phase, 'failed')
    assert.equal(updates.state().action, 'rollback')
    assert.equal(updates.state().version, '0.4.14')
    assert.equal(updater.allowDowngrade, false)

    // Late resolution of the timed-out forward check must stay suppressed and never clobber state.
    resolveForward()
    await sleep(15)
    assert.equal(forwardEventsHandled, 0, 'late events from timed-out forward check must stay suppressed')
    updates.stop()
  })

  test('isRollbackEligible enforces compatibility floor (>= 0.4.5) and rejects schema-3 / pre-update-prefs releases', () => {
    assert.equal(isRollbackEligible('0.4.5', '0.4.15'), true)
    assert.equal(isRollbackEligible('0.4.14', '0.4.15'), true)
    assert.equal(isRollbackEligible('0.4.3', '0.4.15'), false)
    assert.equal(isRollbackEligible('0.3.10', '0.4.15'), false)
    assert.equal(isRollbackEligible('0.4.5-alpha.1', '0.4.15'), false)
  })

  test('macOS staged forward update survives cancelled or failed rollback and is restored instead of falsely reporting current', async () => {
    const updater = new FakeUpdater()
    let stagedForward = null
    let stagedRollback = null
    let rejectRollback = null
    updater.getStagedVersion = () => stagedForward
    updater.getStagedRollbackVersion = () => stagedRollback
    updater.discardRollback = () => { stagedRollback = null }
    updater.isUpdateAvailable = async (info) => {
      if (stagedForward && !isNewer(info?.version, stagedForward)) return false
      return true
    }
    updater.checkForUpdates = async () => {
      if (stagedForward === '0.5.1') {
        updater.emit('update-not-available', { version: '0.5.1' })
        return { isUpdateAvailable: false, updateInfo: { version: '0.5.1' } }
      }
      stagedForward = '0.5.1'
      updater.emit('update-available', { version: '0.5.1' })
      updater.emit('update-downloaded', { version: '0.5.1' })
      return { isUpdateAvailable: true, updateInfo: { version: '0.5.1' } }
    }
    updater.downloadRollback = async (_version, token) => {
      await new Promise((_resolve, reject) => {
        rejectRollback = reject
        token?.onCancel?.(() => reject(Object.assign(new Error('cancelled'), { name: 'AbortError' })))
      })
    }

    const updates = watchUpdates({
      updater,
      current: '0.5.0',
      autoUpdate: true,
      beforeInstall: async () => {},
      log: quietLog(),
    })
    await updates.latest()
    assert.equal(updates.state().phase, 'downloaded')
    assert.equal(updates.state().version, '0.5.1')

    // 1. Start rollback, then cancel while downloading -> staged forward 0.5.1 is restored immediately.
    updates.rollback('0.4.15')
    await Promise.resolve()
    assert.equal(updates.state().phase, 'downloading')
    assert.equal(updates.state().action, 'rollback')
    updates.cancelRollback()
    assert.equal(updates.state().phase, 'downloaded')
    assert.equal(updates.state().version, '0.5.1')
    assert.equal(updates.state().action, undefined)
    assert.equal(updater.autoInstallOnAppQuit, true)

    // 2. Start rollback, emit 'error' before rejecting (as mac-updater does) -> shows rollback failed,
    //    clears readyDownload.upgrading immediately, and next check restores 0.5.1 (never 'current').
    rejectRollback = null
    updates.rollback('0.4.15')
    for (let i = 0; i < 20 && rejectRollback === null; i += 1) await sleep(5)
    assert.ok(rejectRollback !== null)
    const err = new Error('network reset')
    updater.emit('error', err)
    rejectRollback(err)
    await sleep(15)
    assert.equal(updates.state().phase, 'failed')
    assert.equal(updates.state().action, 'rollback')
    assert.equal(updates.state().version, '0.4.15')
    assert.equal(updater.autoInstallOnAppQuit, false, 'must keep quit-install disarmed while UI shows failed rollback instead of silently installing hidden 0.5.1 on quit')
    assert.equal(await updates.install(), false, 'must not install hidden staged forward update while UI shows failed rollback')

    updates.check()
    await updates.latest()
    assert.equal(updates.state().phase, 'downloaded')
    assert.equal(updates.state().version, '0.5.1')
    assert.equal(updates.state().action, undefined)
    assert.equal(updater.autoInstallOnAppQuit, true, 'must re-arm quit-install once UI restores downloaded 0.5.1')
    updates.stop()
  })

  test('racing forward update-downloaded event during active rollback is ignored without corrupting cancel token or UI', async () => {
    const updater = new FakeUpdater()
    let rollbackCancelled = false
    let resolveRollback
    updater.downloadRollback = async (version, token) => {
      await new Promise((resolve, reject) => {
        resolveRollback = () => {
          updater.emit('update-downloaded', { version, isRollback: true })
          resolve(['/tmp/rb'])
        }
        token?.onCancel?.(() => {
          rollbackCancelled = true
          reject(Object.assign(new Error('cancelled'), { name: 'AbortError' }))
        })
      })
    }
    const updates = watchUpdates({
      updater,
      current: '0.4.12',
      autoUpdate: false,
      beforeInstall: async () => {},
      log: quietLog(),
    })

    // Start rollback to 0.4.8; while downloading, a racing forward 0.4.13 update-downloaded arrives.
    updates.rollback('0.4.8')
    await Promise.resolve()
    updater.emit('update-downloaded', { version: '0.4.13' })

    // Rollback UI and cancel token must remain intact, and quit-install must stay false.
    assert.equal(updates.state().phase, 'downloading')
    assert.equal(updates.state().action, 'rollback')
    assert.equal(updates.state().version, '0.4.8')
    assert.equal(updater.autoInstallOnAppQuit, false)

    // Cancelling must still reach the rollback's cancellation token.
    updates.cancelRollback()
    assert.equal(rollbackCancelled, true)
    assert.equal(updates.state().phase, 'idle')

    // Even once rollback is downloaded, a stray forward update-downloaded must not overwrite rollback UI.
    rollbackCancelled = false
    updates.rollback('0.4.8')
    await Promise.resolve()
    resolveRollback()
    await sleep(10)
    assert.equal(updates.state().phase, 'downloaded')
    assert.equal(updates.state().action, 'rollback')
    assert.equal(updates.state().version, '0.4.8')

    updater.emit('update-downloaded', { version: '0.4.13' })
    assert.equal(updates.state().phase, 'downloaded')
    assert.equal(updates.state().action, 'rollback')
    assert.equal(updates.state().version, '0.4.8')
    assert.equal(updater.autoInstallOnAppQuit, false)
    updates.stop()
  })

  test('watchReleases.listVersions({ fresh: true }) bypasses in-flight request and ignores stale overlapping locale writes', async () => {
    const deferred = []
    const fetchStub = async () => new Promise((resolve) => {
      deferred.push((releases) => resolve({ ok: true, status: 200, json: async () => releases }))
    })
    const release = (version, body) => ({
      tag_name: `v${version}`,
      draft: false,
      prerelease: false,
      published_at: '2026-04-01T00:00:00Z',
      html_url: `https://github.com/Fei-Craft/DS-Bot/releases/tag/v${version}`,
      body,
      assets: [{ name: `DS-Bot-${version}-mac-arm64.zip` }],
    })
    const watcher = watchReleases({
      current: '0.5.0',
      arch: 'arm64',
      autoUpdate: false,
      fetch: fetchStub,
      locale: 'en',
      log: quietLog(),
    })

    // 1. Start an initial fetch, then explicitly request { fresh: true } while it is still in flight.
    const first = watcher.listVersions({ fresh: false, locale: 'en' })
    const second = watcher.listVersions({ fresh: true, locale: 'en' })
    assert.equal(deferred.length, 2, 'fresh: true must not coalesce onto an already in-flight fetch')

    // 2. Newer request (gen 2) finishes first with fresh data; slower older request (gen 1) finishes second.
    deferred[1]([release('0.4.15', '- Fresh release notes')])
    const freshRes = await second
    assert.equal(freshRes.versions[0].version, '0.4.15')
    assert.equal(freshRes.versions[0].summary, '• Fresh release notes')

    deferred[0]([release('0.4.14', '- Stale older notes')])
    await first

    // Cached entry must stay on gen 2 (0.4.15), not be overwritten by the slower gen 1 response.
    const cached = await watcher.listVersions({ fresh: false, locale: 'en' })
    assert.equal(deferred.length, 2, 'cached fresh result must be reused without extra fetch')
    assert.equal(cached.versions[0].version, '0.4.15')
    assert.equal(cached.versions[0].summary, '• Fresh release notes')
    watcher.stop()
  })

  test('late update-cancelled after cancelRollback leaves idle state instead of flipping to failed', async () => {
    const updater = new FakeUpdater()
    let rejectDownload
    updater.downloadRollback = async (_version, token) => {
      await new Promise((_resolve, reject) => {
        rejectDownload = reject
        token?.onCancel?.(() => reject(Object.assign(new Error('cancelled'), { name: 'AbortError' })))
      })
    }
    const updates = watchUpdates({
      updater,
      current: '0.4.15',
      autoUpdate: false,
      beforeInstall: async () => {},
      log: quietLog(),
    })

    updates.rollback('0.4.14')
    await Promise.resolve()
    assert.equal(updates.state().phase, 'downloading')
    assert.equal(updates.state().action, 'rollback')

    // User cancels rollback -> download settles and cancelling clears back to null; phase is 'idle'.
    updates.cancelRollback()
    assert.equal(updates.state().phase, 'idle')
    await sleep(10)

    // Underlying updater emits a late async 'update-cancelled' after promise teardown.
    updater.emit('update-cancelled', { version: '0.4.14' })
    assert.equal(updates.state().phase, 'idle', 'late update-cancelled must not flip idle to failed')
    assert.ok(typeof rejectDownload === 'function')
    updates.stop()
  })

  test('setChannel and setAutoUpdate during rollback install handoff do not abort rollback or restore prefs', async () => {
    const updater = new FakeUpdater()
    updater.downloadRollback = async (version) => {
      updater.emit('update-downloaded', { version, isRollback: true })
      return ['/tmp/rb']
    }
    let releaseBeforeInstall
    const beforeInstallEntered = new Promise((resolve) => {
      updater._enterBeforeInstall = resolve
    })
    const beforeInstallGate = new Promise((resolve) => { releaseBeforeInstall = resolve })
    const prefsEvents = []
    let quitInstalled = 0
    updater.quitAndInstall = () => { quitInstalled += 1 }

    const updates = watchUpdates({
      updater,
      current: '0.4.16-alpha.2',
      channel: 'alpha',
      autoUpdate: true,
      beforeInstall: async () => {
        updater._enterBeforeInstall()
        await beforeInstallGate
      },
      onBeforeRollbackInstall: async (version) => {
        prefsEvents.push(['commit', version])
        return async () => { prefsEvents.push(['undo', version]) }
      },
      log: quietLog(),
    })

    updates.rollback('0.4.15')
    await sleep(10)
    assert.equal(updates.state().phase, 'downloaded')
    assert.equal(updates.state().action, 'rollback')

    const installPromise = updates.install()
    await beforeInstallEntered
    assert.equal(updates.isInstallingRollback(), true)

    // Channel/autoUpdate calls during rollback handoff must be ignored so rollback completes cleanly.
    updates.setChannel('stable')
    updates.setAutoUpdate(false)
    assert.equal(updates.state().phase, 'downloaded')
    assert.equal(updates.state().action, 'rollback')

    releaseBeforeInstall()
    assert.equal(await installPromise, true)
    assert.deepEqual(prefsEvents, [['commit', '0.4.15']])
    assert.equal(quitInstalled, 1)

    // After quitAndInstall commits (async Electron shutdown in progress), installing stays locked:
    // late cancelRollback / setChannel / setAutoUpdate / rollback / duplicate install are all ignored.
    assert.equal(updates.isInstallingRollback(), true)
    let discarded = 0
    updater.discardRollback = () => { discarded += 1 }
    updates.cancelRollback()
    updates.setChannel('stable')
    updates.setAutoUpdate(false)
    assert.equal(await updates.install(), false)
    assert.equal(discarded, 0, 'cancelRollback during async shutdown must not discard staged rollback')
    assert.equal(quitInstalled, 1, 'duplicate install during async shutdown must not re-enter quitAndInstall')
    updates.stop()
  })

  test('aborted fetchGitHubReleasesPages during page-2 lookup rejects instead of returning truncated page 1', async () => {
    const controller = new AbortController()
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      tag_name: `v0.4.16-alpha.${105 - i}`,
      draft: false,
      prerelease: true,
      html_url: `https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.4.16-alpha.${105 - i}`,
      assets: [{ name: `DS-Bot-0.4.16-alpha.${105 - i}-mac-arm64.zip` }],
    }))
    let page2Hit
    const page2Started = new Promise(resolve => { page2Hit = resolve })
    const fakeFetch = async (url, init) => {
      if (url === RELEASES_URL) return { ok: true, status: 200, json: async () => page1 }
      page2Hit()
      return await new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })))
      })
    }
    const pending = fetchGitHubReleasesPages({ current: '0.4.16-alpha.102', fetch: fakeFetch, signal: controller.signal })
    await page2Started
    controller.abort()
    await assert.rejects(() => pending, { name: 'AbortError' })
  })

  test('failing onBeforeRollbackInstall after beforeInstall stopped Host invokes onInstallAborted to recover app', async () => {
    const updater = new FakeUpdater()
    updater.downloadRollback = async (version) => {
      updater.emit('update-downloaded', { version, isRollback: true })
      return ['/tmp/rb']
    }
    let aborted = 0
    let quitInstalled = 0
    updater.quitAndInstall = () => { quitInstalled += 1 }
    const updates = watchUpdates({
      updater,
      current: '0.4.15',
      autoUpdate: false,
      beforeInstall: async () => {},
      onBeforeRollbackInstall: async () => { throw new Error('ENOSPC') },
      onInstallAborted: () => { aborted += 1 },
      log: quietLog(),
    })
    updates.rollback('0.4.14')
    await sleep(10)
    assert.equal(updates.state().phase, 'downloaded')

    await assert.rejects(() => updates.install(), /ENOSPC/u)
    assert.equal(quitInstalled, 0)
    assert.equal(aborted, 1, 'must invoke onInstallAborted after Host was stopped so desktop shell relaunches cleanly')
    updates.stop()
  })

  test('watchReleases.listVersions rejects non-HTTPS non-loopback custom feed URLs and untrusted redirects', async () => {
    const badFeed = watchReleases({
      current: '0.5.0',
      arch: 'arm64',
      feed: 'http://evil.example/releases.json',
      autoUpdate: false,
      fetch: async () => { throw new Error('should not fetch untrusted feed') },
      log: quietLog(),
    })
    await assert.rejects(() => badFeed.listVersions({ fresh: true }), /HTTPS/u)
    badFeed.stop()

    const badRedirect = watchReleases({
      current: '0.5.0',
      arch: 'arm64',
      feed: 'https://updates.example/releases.json',
      autoUpdate: false,
      fetch: async () => ({
        ok: true,
        status: 200,
        url: 'http://evil.example/hijacked.json',
        json: async () => [],
      }),
      log: quietLog(),
    })
    await assert.rejects(() => badRedirect.listVersions({ fresh: true }), /untrusted URL/u)
    badRedirect.stop()
  })
})
