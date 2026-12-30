// Real-contract tests for channel-aware electron-updater resolution (NsisUpdater /
// AppImageUpdater with GitHubProvider and GenericProvider against a loopback HTTP server).
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import electronUpdater from 'electron-updater'
import {
  githubApiUrl,
  installChannelAwareProvider,
  parseGitHubAtomEntries,
  parseYamlUpdateInfo,
} from '../src/updater-channel-provider.mjs'
import { watchUpdates } from '../src/updates.mjs'

const { AppImageUpdater, NsisUpdater } = electronUpdater

function quietLog() {
  return { info() {}, warn() {}, error() {}, debug() {} }
}

function makeYml({
  version,
  file,
  sha512 = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==',
  releaseDate = '2026-12-14T00:00:00.000Z',
  stagingPercentage,
  minimumSystemVersion,
}) {
  const lines = [
    `version: ${version}`,
    'files:',
    `  - url: ${file}`,
    `    sha512: ${sha512}`,
    '    size: 123456',
    `path: ${file}`,
    `sha512: ${sha512}`,
    `releaseDate: '${releaseDate}'`,
  ]
  if (stagingPercentage !== undefined) lines.push(`stagingPercentage: ${stagingPercentage}`)
  if (minimumSystemVersion !== undefined) lines.push(`minimumSystemVersion: '${minimumSystemVersion}'`)
  lines.push('')
  return lines.join('\n')
}

function makeAtom(entries) {
  const body = entries.map(({ tag, title = tag, content = '' }) => [
    '  <entry>',
    `    <id>tag:github.com,2008:Repository/1/${tag}</id>`,
    `    <link rel="alternate" type="text/html" href="https://github.com/Fei-Craft/DS-Bot/releases/tag/${tag}"/>`,
    `    <title>${title}</title>`,
    `    <content type="html">${content}</content>`,
    '  </entry>',
  ].join('\n')).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom">\n  <title>Release notes from DS-Bot</title>\n${body}\n</feed>\n`
}

class LoopbackHttpExecutor {
  async request(options) {
    const protocol = options.protocol || 'http:'
    const host = options.hostname || '127.0.0.1'
    const port = options.port ? `:${options.port}` : ''
    const path = options.path || '/'
    const url = `${protocol}//${host}${port}${path}`
    const response = await fetch(url, {
      method: options.method || 'GET',
      headers: options.headers || {},
    })
    const text = await response.text()
    if (!response.ok) {
      const error = new Error(`HTTP ${response.status} for ${url}`)
      error.statusCode = response.status
      throw error
    }
    return text
  }
}

async function startFixtureServer(t, handler) {
  const requests = []
  const server = createServer((req, res) => {
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1')
    requests.push({ path: parsed.pathname, query: parsed.search, accept: req.headers.accept ?? '' })
    handler(parsed, req, res)
  })
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  t.after(() => new Promise((resolve) => { server.close(resolve) }))
  const { port } = server.address()
  return { port, origin: `http://127.0.0.1:${port}`, requests }
}

function createUpdater({ UpdaterClass = NsisUpdater, version, platform = 'win32', configDir, appUpdateYml }) {
  const userDataPath = join(configDir, 'userData')
  const configPath = join(configDir, 'app-update.yml')
  if (appUpdateYml) writeFileSync(configPath, appUpdateYml)
  const appAdapter = {
    version,
    name: 'DS Bot',
    isPackaged: true,
    appUpdateConfigPath: configPath,
    userDataPath,
    baseCachePath: join(configDir, 'cache'),
    whenReady: () => Promise.resolve(),
    onQuit: () => {},
  }
  const updater = new UpdaterClass(null, appAdapter)
  updater.httpExecutor = new LoopbackHttpExecutor()
  updater.logger = quietLog()
  updater._testOnlyOptions = { platform, isUseDifferentialDownload: false }
  updater.autoDownload = false
  return updater
}

function githubConfigYml() {
  return [
    'provider: github',
    'owner: Fei-Craft',
    'repo: DS-Bot',
    'updaterCacheDirName: ds-bot-updater',
    '',
  ].join('\n')
}

function createGitHubConfigUpdater(t, { UpdaterClass = NsisUpdater, version, platform = 'win32', port }) {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-updater-channel-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const updater = createUpdater({ UpdaterClass, version, platform, configDir: dir, appUpdateYml: githubConfigYml() })
  // Override setFeedURL so GitHubProvider uses the loopback server for both baseUrl and baseApiUrl
  // while keeping production host semantics (`options.host` unset -> github.com).
  const origSetFeedURL = updater.setFeedURL.bind(updater)
  updater.setFeedURL = (options) => {
    origSetFeedURL(options)
    if (updater.clientPromise) {
      updater.clientPromise = updater.clientPromise.then((client) => {
        if (client?.options?.provider === 'github') {
          client.baseUrl = new URL(`http://127.0.0.1:${port}/`)
          client.baseApiUrl = new URL(`http://127.0.0.1:${port}/`)
        }
        return client
      })
    }
  }
  return updater
}

describe('updater-channel-provider', () => {
  test('parseGitHubAtomEntries decodes real GitHub Atom entry tags, titles, and HTML notes', () => {
    const atom = makeAtom([
      {
        tag: 'v0.4.13-alpha.3',
        title: 'v0.4.13-alpha.3 (Alpha)',
        content: '&lt;ul&gt;&lt;li&gt;Fix &amp; polish&lt;/li&gt;&lt;/ul&gt;',
      },
      {
        tag: 'v0.4.12',
        title: 'v0.4.12',
        content: 'No content.',
      },
    ])
    assert.deepEqual(parseGitHubAtomEntries(atom), [
      { tag: 'v0.4.13-alpha.3', version: '0.4.13-alpha.3', title: 'v0.4.13-alpha.3 (Alpha)', notes: '<ul><li>Fix & polish</li></ul>' },
      { tag: 'v0.4.12', version: '0.4.12', title: 'v0.4.12', notes: '' },
    ])
  })

  test('GitHub alpha channel picks a newer stable release even when an older alpha was published later', async (t) => {
    const { port } = await startFixtureServer(t, (url, _req, res) => {
      if (url.pathname === '/repos/Fei-Craft/DS-Bot/releases') {
        res.writeHead(200, { 'content-type': 'application/json' })
        // Mimics the real repo timeline where v0.4.10-alpha.6 published after v0.4.10.
        res.end(JSON.stringify([
          {
            tag_name: 'v0.4.10-alpha.6',
            name: 'v0.4.10-alpha.6 (Alpha)',
            draft: false,
            prerelease: true,
            body: '- Alpha 6 notes',
            assets: [{ name: 'alpha.yml' }, { name: 'DS-Bot-0.4.10-alpha.6-win-x64.exe' }],
          },
          {
            tag_name: 'v0.4.10',
            name: 'v0.4.10',
            draft: false,
            prerelease: false,
            body: '- Stable 0.4.10 highlight',
            assets: [{ name: 'latest.yml' }, { name: 'DS-Bot-0.4.10-win-x64.exe' }],
          },
        ]))
        return
      }
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/download/v0.4.10/latest.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' })
        res.end(makeYml({ version: '0.4.10', file: 'DS-Bot-0.4.10-win-x64.exe' }))
        return
      }
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/download/v0.4.10-alpha.6/alpha.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' })
        res.end(makeYml({ version: '0.4.10-alpha.6', file: 'DS-Bot-0.4.10-alpha.6-win-x64.exe' }))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    // User on 0.4.10-alpha.5 on alpha channel must promote directly to 0.4.10 (not 0.4.10-alpha.6).
    const updaterA = createGitHubConfigUpdater(t, { version: '0.4.10-alpha.5', port })
    const watcherA = watchUpdates({ updater: updaterA, current: '0.4.10-alpha.5', channel: 'alpha', autoUpdate: false, beforeInstall: async () => {}, log: quietLog() })
    t.after(watcherA.stop)
    watcherA.check()
    await watcherA.latest()
    assert.equal(watcherA.state().phase, 'available')
    assert.equal(watcherA.state().version, '0.4.10')
    assert.match(watcherA.state().notes ?? '', /Stable 0\.4\.10 highlight/u)

    // Verify electron-updater's native resolveFiles points at the stable tag's installer.
    const resolvedFiles = updaterA.updateInfoAndProvider.provider.resolveFiles(updaterA.updateInfoAndProvider.info)
    assert.equal(resolvedFiles[0].url.pathname, '/Fei-Craft/DS-Bot/releases/download/v0.4.10/DS-Bot-0.4.10-win-x64.exe')

    // User already on 0.4.10-alpha.6 on alpha channel must also see and promote to 0.4.10.
    const updaterB = createGitHubConfigUpdater(t, { version: '0.4.10-alpha.6', port })
    const watcherB = watchUpdates({ updater: updaterB, current: '0.4.10-alpha.6', channel: 'alpha', autoUpdate: false, beforeInstall: async () => {}, log: quietLog() })
    t.after(watcherB.stop)
    watcherB.check()
    await watcherB.latest()
    assert.equal(watcherB.state().phase, 'available')
    assert.equal(watcherB.state().version, '0.4.10')
  })

  test('GitHub alpha channel skips an incomplete alpha release missing this platform yml and falls back to the next highest complete release', async (t) => {
    const { port } = await startFixtureServer(t, (url, _req, res) => {
      if (url.pathname === '/repos/Fei-Craft/DS-Bot/releases') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([
          {
            tag_name: 'v0.4.14-alpha.1',
            draft: false,
            prerelease: true,
            // Only macOS asset uploaded; Windows alpha.yml failed to publish.
            assets: [{ name: 'DS-Bot-0.4.14-alpha.1-mac-arm64.zip' }],
          },
          {
            tag_name: 'v0.4.13',
            draft: false,
            prerelease: false,
            body: '- Complete stable 0.4.13',
            assets: [{ name: 'latest.yml' }, { name: 'DS-Bot-0.4.13-win-x64.exe' }],
          },
        ]))
        return
      }
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/download/v0.4.13/latest.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' })
        res.end(makeYml({ version: '0.4.13', file: 'DS-Bot-0.4.13-win-x64.exe' }))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    const updater = createGitHubConfigUpdater(t, { version: '0.4.13-alpha.3', port })
    const watcher = watchUpdates({ updater, current: '0.4.13-alpha.3', channel: 'alpha', autoUpdate: false, beforeInstall: async () => {}, log: quietLog() })
    t.after(watcher.stop)
    watcher.check()
    await watcher.latest()
    assert.equal(watcher.state().phase, 'available')
    assert.equal(watcher.state().version, '0.4.13')
  })

  test('GitHub alpha channel falls back to releases.atom + /releases/latest on API 403 rate limit and still picks highest SemVer', async (t) => {
    const { port } = await startFixtureServer(t, (url, _req, res) => {
      if (url.pathname.startsWith('/repos/')) {
        res.writeHead(403, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ message: 'API rate limit exceeded' }))
        return
      }
      if (url.pathname === '/Fei-Craft/DS-Bot/releases.atom') {
        res.writeHead(200, { 'content-type': 'application/atom+xml' })
        // Put broken 0.4.14-alpha.1 and older 0.4.12-alpha.2 ahead of 0.4.12 stable.
        res.end(makeAtom([
          { tag: 'v0.4.14-alpha.1', title: 'v0.4.14-alpha.1', content: '&lt;p&gt;Missing win build&lt;/p&gt;' },
          { tag: 'v0.4.12-alpha.2', title: 'v0.4.12-alpha.2', content: '&lt;p&gt;Older alpha&lt;/p&gt;' },
          { tag: 'v0.4.12', title: 'v0.4.12', content: '&lt;ul&gt;&lt;li&gt;Atom stable notes&lt;/li&gt;&lt;/ul&gt;' },
        ]))
        return
      }
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/latest') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ tag_name: 'v0.4.12' }))
        return
      }
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/download/v0.4.12/latest.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' })
        res.end(makeYml({ version: '0.4.12', file: 'DS-Bot-0.4.12-win-x64.exe' }))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    const updater = createGitHubConfigUpdater(t, { version: '0.4.12-alpha.1', port })
    const watcher = watchUpdates({ updater, current: '0.4.12-alpha.1', channel: 'alpha', autoUpdate: false, beforeInstall: async () => {}, log: quietLog() })
    t.after(watcher.stop)
    watcher.check()
    await watcher.latest()
    assert.equal(watcher.state().phase, 'available')
    assert.equal(watcher.state().version, '0.4.12')
    assert.match(watcher.state().notes ?? '', /Atom stable notes/u)
  })

  test('GitHub stable channel promotes from alpha to same-core stable and does not leak alpha release notes when >10 alphas push stable out of Atom', async (t) => {
    const { port } = await startFixtureServer(t, (url, _req, res) => {
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/latest') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ tag_name: 'v0.4.12' }))
        return
      }
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/download/v0.4.12/latest.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' })
        res.end(makeYml({ version: '0.4.12', file: 'DS-Bot-0.4.12-win-x64.exe' }))
        return
      }
      if (url.pathname === '/Fei-Craft/DS-Bot/releases.atom') {
        res.writeHead(200, { 'content-type': 'application/atom+xml' })
        const alphaOnly = Array.from({ length: 10 }, (_, i) => ({
          tag: `v0.4.13-alpha.${10 - i}`,
          title: `v0.4.13-alpha.${10 - i} (Alpha)`,
          content: '&lt;ul&gt;&lt;li&gt;ALPHA ONLY SECRET NOTES&lt;/li&gt;&lt;/ul&gt;',
        }))
        res.end(makeAtom(alphaOnly))
        return
      }
      if (url.pathname === '/repos/Fei-Craft/DS-Bot/releases/tags/v0.4.12') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ tag_name: 'v0.4.12', name: 'v0.4.12', body: '- Real stable 0.4.12 notes' }))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    const updater = createGitHubConfigUpdater(t, { version: '0.4.12-alpha.1', port })
    const watcher = watchUpdates({ updater, current: '0.4.12-alpha.1', channel: 'stable', autoUpdate: false, beforeInstall: async () => {}, log: quietLog() })
    t.after(watcher.stop)
    watcher.check()
    await watcher.latest()
    assert.equal(watcher.state().phase, 'available')
    assert.equal(watcher.state().version, '0.4.12')
    assert.match(watcher.state().notes ?? '', /Real stable 0\.4\.12 notes/u)
    assert.doesNotMatch(watcher.state().notes ?? '', /ALPHA ONLY/u)
  })

  test('GitHub stable channel refuses downgrade from higher alpha without fetching latest.yml, and alpha reports current cleanly when up to date', async (t) => {
    const { port, requests } = await startFixtureServer(t, (url, _req, res) => {
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/latest') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ tag_name: 'v0.4.12' }))
        return
      }
      if (url.pathname === '/repos/Fei-Craft/DS-Bot/releases') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([
          {
            tag_name: 'v0.4.13-alpha.3',
            draft: false,
            prerelease: true,
            assets: [{ name: 'alpha.yml' }],
          },
          {
            tag_name: 'v0.4.12',
            draft: false,
            prerelease: false,
            assets: [{ name: 'latest.yml' }],
          },
        ]))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    const stableUpdater = createGitHubConfigUpdater(t, { version: '0.4.13-alpha.3', port })
    const stableWatcher = watchUpdates({ updater: stableUpdater, current: '0.4.13-alpha.3', channel: 'stable', autoUpdate: false, beforeInstall: async () => {}, log: quietLog() })
    t.after(stableWatcher.stop)
    stableWatcher.check()
    await stableWatcher.latest()
    assert.equal(stableWatcher.state().phase, 'current')
    assert.equal(requests.some(r => r.path.endsWith('.yml')), false, 'must not fetch latest.yml when latest stable is older than current alpha')

    const alphaUpdater = createGitHubConfigUpdater(t, { version: '0.4.13-alpha.3', port })
    const alphaWatcher = watchUpdates({ updater: alphaUpdater, current: '0.4.13-alpha.3', channel: 'alpha', autoUpdate: false, beforeInstall: async () => {}, log: quietLog() })
    t.after(alphaWatcher.stop)
    alphaWatcher.check()
    await alphaWatcher.latest()
    assert.equal(alphaWatcher.state().phase, 'current')
  })

  test('Linux AppImageUpdater uses alpha-linux.yml and latest-linux.yml on GitHubProvider', async (t) => {
    const { port } = await startFixtureServer(t, (url, _req, res) => {
      if (url.pathname === '/repos/Fei-Craft/DS-Bot/releases') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([
          {
            tag_name: 'v0.4.13-alpha.3',
            draft: false,
            prerelease: true,
            assets: [{ name: 'alpha-linux.yml' }, { name: 'DS-Bot-0.4.13-alpha.3-linux-x86_64.AppImage' }],
          },
          {
            tag_name: 'v0.4.12',
            draft: false,
            prerelease: false,
            assets: [{ name: 'latest-linux.yml' }, { name: 'DS-Bot-0.4.12-linux-x86_64.AppImage' }],
          },
        ]))
        return
      }
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/download/v0.4.13-alpha.3/alpha-linux.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' })
        res.end(makeYml({ version: '0.4.13-alpha.3', file: 'DS-Bot-0.4.13-alpha.3-linux-x86_64.AppImage' }))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    const origArch = process.env.TEST_UPDATER_ARCH
    const origAppImage = process.env.APPIMAGE
    process.env.TEST_UPDATER_ARCH = 'x64'
    process.env.APPIMAGE = '/tmp/DS-Bot-0.4.12-linux-x86_64.AppImage'
    t.after(() => {
      if (origArch === undefined) delete process.env.TEST_UPDATER_ARCH
      else process.env.TEST_UPDATER_ARCH = origArch
      if (origAppImage === undefined) delete process.env.APPIMAGE
      else process.env.APPIMAGE = origAppImage
    })

    const updater = createGitHubConfigUpdater(t, { UpdaterClass: AppImageUpdater, version: '0.4.12', platform: 'linux', port })
    const watcher = watchUpdates({ updater, current: '0.4.12', channel: 'alpha', autoUpdate: false, beforeInstall: async () => {}, log: quietLog() })
    t.after(watcher.stop)
    watcher.check()
    await watcher.latest()
    assert.equal(watcher.state().phase, 'available')
    assert.equal(watcher.state().version, '0.4.13-alpha.3')
  })

  test('GitHub stable channel falls back to Releases API when /releases/latest lacks this platform yml', async (t) => {
    const { port } = await startFixtureServer(t, (url, _req, res) => {
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/latest') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ tag_name: 'v0.4.14' }))
        return
      }
      if (url.pathname === '/repos/Fei-Craft/DS-Bot/releases') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([
          {
            tag_name: 'v0.4.14',
            draft: false,
            prerelease: false,
            // Missing latest.yml on Windows.
            assets: [{ name: 'DS-Bot-0.4.14-mac-arm64.zip' }],
          },
          {
            tag_name: 'v0.4.13',
            draft: false,
            prerelease: false,
            body: '- Complete 0.4.13 stable',
            assets: [{ name: 'latest.yml' }, { name: 'DS-Bot-0.4.13-win-x64.exe' }],
          },
        ]))
        return
      }
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/download/v0.4.13/latest.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' })
        res.end(makeYml({ version: '0.4.13', file: 'DS-Bot-0.4.13-win-x64.exe' }))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    const updater = createGitHubConfigUpdater(t, { version: '0.4.12', port })
    const watcher = watchUpdates({ updater, current: '0.4.12', channel: 'stable', autoUpdate: false, beforeInstall: async () => {}, log: quietLog() })
    t.after(watcher.stop)
    watcher.check()
    await watcher.latest()
    assert.equal(watcher.state().phase, 'available')
    assert.equal(watcher.state().version, '0.4.13')
  })

  test('GenericProvider alpha channel compares alpha.yml and latest.yml and picks whichever is higher SemVer (and survives missing alpha.yml)', async (t) => {
    let mode = 'stable-newer'
    const { origin } = await startFixtureServer(t, (url, _req, res) => {
      if (url.pathname === '/alpha.yml') {
        if (mode === 'no-alpha') {
          res.writeHead(404)
          res.end('missing')
          return
        }
        const ver = mode === 'alpha-newer' ? '0.4.13-alpha.1' : '0.4.12-alpha.1'
        res.writeHead(200, { 'content-type': 'text/yaml' })
        res.end(makeYml({ version: ver, file: `DS-Bot-${ver}-win-x64.exe` }))
        return
      }
      if (url.pathname === '/latest.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' })
        res.end(makeYml({ version: '0.4.12', file: 'DS-Bot-0.4.12-win-x64.exe' }))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    const dir = mkdtempSync(join(tmpdir(), 'dsb-generic-channel-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const updater = createUpdater({ version: '0.4.12-alpha.1', configDir: dir })
    const watcher = watchUpdates({
      updater,
      current: '0.4.12-alpha.1',
      channel: 'alpha',
      feed: origin,
      autoUpdate: false,
      beforeInstall: async () => {},
      log: quietLog(),
    })
    t.after(watcher.stop)

    // 1. latest.yml (0.4.12) beats alpha.yml (0.4.12-alpha.1) on alpha channel.
    mode = 'stable-newer'
    watcher.check()
    await watcher.latest()
    assert.equal(watcher.state().phase, 'available')
    assert.equal(watcher.state().version, '0.4.12')

    // 2. alpha.yml missing (404) still resolves latest.yml (0.4.12).
    mode = 'no-alpha'
    watcher.check()
    await watcher.latest()
    assert.equal(watcher.state().phase, 'available')
    assert.equal(watcher.state().version, '0.4.12')

    // 3. alpha.yml (0.4.13-alpha.1) beats latest.yml (0.4.12) on alpha channel.
    mode = 'alpha-newer'
    watcher.check()
    await watcher.latest()
    assert.equal(watcher.state().phase, 'available')
    assert.equal(watcher.state().version, '0.4.13-alpha.1')

    // 4. Switching to stable ignores alpha.yml (0.4.13-alpha.1) and picks latest.yml (0.4.12).
    watcher.setChannel('stable')
    await watcher.latest()
    assert.equal(watcher.state().channel, 'stable')
    assert.equal(watcher.state().phase, 'available')
    assert.equal(watcher.state().version, '0.4.12')
  })

  test('installChannelAwareProvider uninstall restores original methods cleanly', async (t) => {
    const { origin } = await startFixtureServer(t, (_url, _req, res) => {
      res.writeHead(200, { 'content-type': 'text/yaml' })
      res.end(makeYml({ version: '0.4.12', file: 'DS-Bot-0.4.12-win-x64.exe' }))
    })
    const dir = mkdtempSync(join(tmpdir(), 'dsb-uninstall-channel-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const updater = createUpdater({ version: '0.4.11', configDir: dir })
    updater.setFeedURL({ provider: 'generic', url: origin })
    const origMethod = updater.getUpdateInfoAndProvider
    const uninstall = installChannelAwareProvider(updater, { currentVersion: '0.4.11', getChannel: () => 'alpha', log: quietLog() })
    assert.notEqual(updater.getUpdateInfoAndProvider, origMethod)
    await updater.getUpdateInfoAndProvider()
    const client = await updater.clientPromise
    assert.equal(client.__dsbChannelPatched, true)
    uninstall()
    assert.equal(updater.getUpdateInfoAndProvider, origMethod)
    assert.equal(Object.hasOwn(updater, 'getUpdateInfoAndProvider'), false, 'uninstall must restore prototype method via delete')
    assert.equal(client.__dsbChannelPatched, undefined)
  })

  test('githubApiUrl normalizes explicit host: github.com to api.github.com and preserves GHE /api/v3 hosts', () => {
    const ghExplicit = {
      options: { provider: 'github', host: 'github.com', owner: 'Fei-Craft', repo: 'DS-Bot' },
      baseApiUrl: new URL('https://github.com/'),
    }
    assert.equal(githubApiUrl(ghExplicit, '/repos/Fei-Craft/DS-Bot/releases?per_page=100').href, 'https://api.github.com/repos/Fei-Craft/DS-Bot/releases?per_page=100')

    const ghe = {
      options: { provider: 'github', host: 'git.corp.internal', owner: 'Fei-Craft', repo: 'DS-Bot' },
      baseApiUrl: new URL('https://git.corp.internal/'),
    }
    assert.equal(githubApiUrl(ghe, '/api/v3/repos/Fei-Craft/DS-Bot/releases?per_page=100').href, 'https://git.corp.internal/api/v3/repos/Fei-Craft/DS-Bot/releases?per_page=100')
  })

  test('parseGitHubAtomEntries handles multiple <link> tags, CDATA sections, and rejects unsafe tags', () => {
    const atom = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<feed xmlns="http://www.w3.org/2005/Atom">',
      '  <entry>',
      '    <link rel="self" href="https://github.com/Fei-Craft/DS-Bot/releases.atom"/>',
      '    <link href="https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.5.0" rel="alternate"/>',
      '    <title><![CDATA[v0.5.0 <Stable & Ready>]]></title>',
      '    <content type="html"><![CDATA[<ul><li>Literal &amp; preserved</li></ul>]]></content>',
      '  </entry>',
      '  <entry>',
      '    <link rel="alternate" href="https://github.com/Fei-Craft/DS-Bot/releases/tag/..%2Fevil"/>',
      '    <title>Evil</title>',
      '  </entry>',
      '</feed>',
    ].join('\n')
    assert.deepEqual(parseGitHubAtomEntries(atom), [
      {
        tag: 'v0.5.0',
        version: '0.5.0',
        title: 'v0.5.0 <Stable & Ready>',
        notes: '<ul><li>Literal &amp; preserved</li></ul>',
      },
    ])
  })

  test('mid-flight setChannel during an active checkForUpdates waits and re-runs on the newly selected channel', async (t) => {
    let releaseAlphaGate
    const alphaGate = new Promise((resolve) => { releaseAlphaGate = resolve })
    const { port } = await startFixtureServer(t, async (url, _req, res) => {
      if (url.pathname === '/repos/Fei-Craft/DS-Bot/releases') {
        await alphaGate
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([
          {
            tag_name: 'v0.4.13-alpha.1',
            draft: false,
            prerelease: true,
            assets: [{ name: 'alpha.yml' }],
          },
          {
            tag_name: 'v0.4.12',
            draft: false,
            prerelease: false,
            assets: [{ name: 'latest.yml' }],
          },
        ]))
        return
      }
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/download/v0.4.13-alpha.1/alpha.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' })
        res.end(makeYml({ version: '0.4.13-alpha.1', file: 'DS-Bot-0.4.13-alpha.1-win-x64.exe' }))
        return
      }
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/latest') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ tag_name: 'v0.4.12' }))
        return
      }
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/download/v0.4.12/latest.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' })
        res.end(makeYml({ version: '0.4.12', file: 'DS-Bot-0.4.12-win-x64.exe' }))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    const updater = createGitHubConfigUpdater(t, { version: '0.4.12-alpha.1', port })
    const watcher = watchUpdates({ updater, current: '0.4.12-alpha.1', channel: 'alpha', autoUpdate: false, beforeInstall: async () => {}, log: quietLog() })
    t.after(watcher.stop)

    // Start an alpha check that blocks on the Releases API, then switch to stable mid-flight.
    watcher.check()
    await new Promise(resolve => setTimeout(resolve, 25))
    watcher.setChannel('stable')
    releaseAlphaGate()
    await watcher.latest()

    assert.equal(watcher.state().channel, 'stable')
    assert.equal(watcher.state().phase, 'available')
    assert.equal(watcher.state().version, '0.4.12')
  })

  test('security & error propagation: skips version-mismatched yml, ignores YAML tag override, surfaces 5xx and double-failure instead of hiding errors', async (t) => {
    let scenario = 'mismatch-and-tag-override'
    const { port, requests } = await startFixtureServer(t, (url, _req, res) => {
      if (scenario === 'mismatch-and-tag-override') {
        if (url.pathname === '/repos/Fei-Craft/DS-Bot/releases') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify([
            { tag_name: 'v0.4.14-alpha.1', draft: false, prerelease: true, assets: [{ name: 'alpha.yml' }] },
            { tag_name: 'v0.4.13', draft: false, prerelease: false, assets: [{ name: 'latest.yml' }] },
          ]))
          return
        }
        if (url.pathname === '/Fei-Craft/DS-Bot/releases/download/v0.4.14-alpha.1/alpha.yml') {
          // Manifest claims wrong version 0.4.12 -> must be skipped.
          res.writeHead(200, { 'content-type': 'text/yaml' })
          res.end(makeYml({ version: '0.4.12', file: 'DS-Bot-0.4.12-win-x64.exe' }))
          return
        }
        if (url.pathname === '/Fei-Craft/DS-Bot/releases/download/v0.4.13/latest.yml') {
          // Malicious `tag:` field in YAML must NOT override the verified release tag v0.4.13.
          res.writeHead(200, { 'content-type': 'text/yaml' })
          res.end(`${makeYml({ version: '0.4.13', file: 'DS-Bot-0.4.13-win-x64.exe' })}tag: v0.1.0-evil\n`)
          return
        }
      } else if (scenario === 'yml-500') {
        if (url.pathname === '/repos/Fei-Craft/DS-Bot/releases') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify([
            { tag_name: 'v0.4.14-alpha.1', draft: false, prerelease: true, assets: [{ name: 'alpha.yml' }] },
            { tag_name: 'v0.4.13', draft: false, prerelease: false, assets: [{ name: 'latest.yml' }] },
          ]))
          return
        }
        if (url.pathname === '/Fei-Craft/DS-Bot/releases/download/v0.4.14-alpha.1/alpha.yml') {
          res.writeHead(500)
          res.end('server error')
          return
        }
        if (url.pathname === '/Fei-Craft/DS-Bot/releases/download/v0.4.13/latest.yml') {
          res.writeHead(200, { 'content-type': 'text/yaml' })
          res.end(makeYml({ version: '0.4.13', file: 'DS-Bot-0.4.13-win-x64.exe' }))
          return
        }
      } else if (scenario === 'api-and-atom-fail') {
        if (url.pathname === '/repos/Fei-Craft/DS-Bot/releases') {
          res.writeHead(403)
          res.end('rate limited')
          return
        }
        if (url.pathname === '/Fei-Craft/DS-Bot/releases.atom') {
          // Captive portal HTML masquerading as HTTP 200 -> must NOT be treated as an empty Atom feed.
          res.writeHead(200, { 'content-type': 'text/html' })
          res.end('<html><body>Captive portal login</body></html>')
          return
        }
        if (url.pathname === '/Fei-Craft/DS-Bot/releases/latest') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ tag_name: 'v0.4.12' }))
          return
        }
      }
      res.writeHead(404)
      res.end('not found')
    })

    // 1. Version mismatch skipped; verified tag preserved against YAML `tag:` injection.
    scenario = 'mismatch-and-tag-override'
    const u1 = createGitHubConfigUpdater(t, { version: '0.4.12', port })
    const w1 = watchUpdates({ updater: u1, current: '0.4.12', channel: 'alpha', autoUpdate: false, beforeInstall: async () => {}, log: quietLog() })
    t.after(w1.stop)
    w1.check()
    await w1.latest()
    assert.equal(w1.state().phase, 'available')
    assert.equal(w1.state().version, '0.4.13')
    assert.equal(u1.updateInfoAndProvider.info.tag, 'v0.4.13')
    assert.equal(requests.some(r => r.path === '/repos/Fei-Craft/DS-Bot/releases' && r.query === '?per_page=100'), true)

    // 2. Transient 500 on top candidate fails instead of silently installing older 0.4.13.
    scenario = 'yml-500'
    const u2 = createGitHubConfigUpdater(t, { version: '0.4.12', port })
    const w2 = watchUpdates({ updater: u2, current: '0.4.12', channel: 'alpha', autoUpdate: false, beforeInstall: async () => {}, log: quietLog() })
    t.after(w2.stop)
    w2.check()
    await w2.latest()
    assert.equal(w2.state().phase, 'failed')

    // 3. API 403 + captive portal Atom + /releases/latest returning current version fails instead of reporting current.
    scenario = 'api-and-atom-fail'
    const u3 = createGitHubConfigUpdater(t, { version: '0.4.12', port })
    const w3 = watchUpdates({ updater: u3, current: '0.4.12', channel: 'alpha', autoUpdate: false, beforeInstall: async () => {}, log: quietLog() })
    t.after(w3.stop)
    w3.check()
    await w3.latest()
    assert.equal(w3.state().phase, 'failed')
  })

  test('GenericProvider supports subpath + query string and surfaces non-404 errors without masking alpha.yml failures', async (t) => {
    let failAlphaWith500 = false
    const { origin, requests } = await startFixtureServer(t, (url, _req, res) => {
      if (url.pathname === '/mirror/win/alpha.yml') {
        if (failAlphaWith500) {
          res.writeHead(500)
          res.end('internal error')
          return
        }
        res.writeHead(200, { 'content-type': 'text/yaml' })
        res.end(makeYml({ version: '0.4.12-alpha.1', file: 'DS-Bot-0.4.12-alpha.1-win-x64.exe' }))
        return
      }
      if (url.pathname === '/mirror/win/latest.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' })
        res.end(makeYml({ version: '0.4.12', file: 'DS-Bot-0.4.12-win-x64.exe' }))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    const dir = mkdtempSync(join(tmpdir(), 'dsb-generic-subpath-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const updater = createUpdater({ version: '0.4.12-alpha.1', configDir: dir })
    const watcher = watchUpdates({
      updater,
      current: '0.4.12-alpha.1',
      channel: 'alpha',
      feed: `${origin}/mirror/win?token=abc`,
      autoUpdate: false,
      beforeInstall: async () => {},
      log: quietLog(),
    })
    t.after(watcher.stop)

    watcher.check()
    await watcher.latest()
    assert.equal(watcher.state().phase, 'available')
    assert.equal(watcher.state().version, '0.4.12')
    assert.ok(requests.some(r => r.path === '/mirror/win/latest.yml' && r.query === '?token=abc'))

    // When alpha.yml returns 500, check must fail instead of silently serving latest.yml.
    failAlphaWith500 = true
    watcher.check()
    await watcher.latest()
    assert.equal(watcher.state().phase, 'failed')
  })

  test('Linux arm64 AppImageUpdater requests alpha-linux-arm64.yml and latest-linux-arm64.yml', async (t) => {
    const { port, requests } = await startFixtureServer(t, (url, _req, res) => {
      if (url.pathname === '/repos/Fei-Craft/DS-Bot/releases') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([
          { tag_name: 'v0.4.13-alpha.1', draft: false, prerelease: true, assets: [{ name: 'alpha-linux-arm64.yml' }] },
        ]))
        return
      }
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/download/v0.4.13-alpha.1/alpha-linux-arm64.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' })
        res.end(makeYml({ version: '0.4.13-alpha.1', file: 'DS-Bot-0.4.13-alpha.1-linux-arm64.AppImage' }))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    const origArch = process.env.TEST_UPDATER_ARCH
    const origAppImage = process.env.APPIMAGE
    process.env.TEST_UPDATER_ARCH = 'arm64'
    process.env.APPIMAGE = '/tmp/DS-Bot-0.4.12-linux-arm64.AppImage'
    t.after(() => {
      if (origArch === undefined) delete process.env.TEST_UPDATER_ARCH
      else process.env.TEST_UPDATER_ARCH = origArch
      if (origAppImage === undefined) delete process.env.APPIMAGE
      else process.env.APPIMAGE = origAppImage
    })

    const updater = createGitHubConfigUpdater(t, { UpdaterClass: AppImageUpdater, version: '0.4.12', platform: 'linux', port })
    const watcher = watchUpdates({ updater, current: '0.4.12', channel: 'alpha', autoUpdate: false, beforeInstall: async () => {}, log: quietLog() })
    t.after(watcher.stop)
    watcher.check()
    await watcher.latest()
    assert.equal(watcher.state().phase, 'available')
    assert.equal(watcher.state().version, '0.4.13-alpha.1')
    assert.ok(requests.some(r => r.path === '/Fei-Craft/DS-Bot/releases/download/v0.4.13-alpha.1/alpha-linux-arm64.yml'))
  })

  test('GitHub alpha channel fails closed on top candidate 5xx or malformed YAML without falling back to Atom or /releases/latest', async (t) => {
    let failureMode = 'malformed-yaml'
    const { port, requests } = await startFixtureServer(t, (url, _req, res) => {
      if (url.pathname === '/repos/Fei-Craft/DS-Bot/releases') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([
          { tag_name: 'v0.4.15-alpha.1', draft: false, prerelease: true, assets: [{ name: 'alpha.yml' }] },
          { tag_name: 'v0.4.14', draft: false, prerelease: false, assets: [{ name: 'latest.yml' }] },
        ]))
        return
      }
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/download/v0.4.15-alpha.1/alpha.yml') {
        if (failureMode === 'malformed-yaml') {
          res.writeHead(200, { 'content-type': 'text/yaml' })
          res.end('version: 0.4.15-alpha.1\nfiles: [unterminated\n')
          return
        }
        res.writeHead(502, { 'content-type': 'text/plain' })
        res.end('bad gateway')
        return
      }
      // Atom and /releases/latest both point at older usable v0.4.14 (v0.4.15-alpha.1 outside Atom window).
      if (url.pathname === '/Fei-Craft/DS-Bot/releases.atom') {
        res.writeHead(200, { 'content-type': 'application/atom+xml' })
        res.end(makeAtom([{ tag: 'v0.4.14', title: 'v0.4.14', content: 'Older stable in Atom' }]))
        return
      }
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/latest') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ tag_name: 'v0.4.14' }))
        return
      }
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/download/v0.4.14/latest.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' })
        res.end(makeYml({ version: '0.4.14', file: 'DS-Bot-0.4.14-win-x64.exe' }))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    for (const mode of ['malformed-yaml', 'http-502']) {
      failureMode = mode
      const before = requests.length
      const updater = createGitHubConfigUpdater(t, { version: '0.4.13', port })
      const watcher = watchUpdates({ updater, current: '0.4.13', channel: 'alpha', autoUpdate: false, beforeInstall: async () => {}, log: quietLog() })
      t.after(watcher.stop)
      watcher.check()
      await watcher.latest()
      const newReqs = requests.slice(before)
      assert.equal(watcher.state().phase, 'failed', `${mode}: must fail closed instead of offering older release`)
      assert.equal(newReqs.some(r => r.path.endsWith('/releases.atom')), false, `${mode}: must not fall back to releases.atom`)
      assert.equal(newReqs.some(r => r.path.endsWith('/releases/latest')), false, `${mode}: must not fall back to /releases/latest`)
      assert.equal(newReqs.some(r => r.path.includes('/v0.4.14/')), false, `${mode}: must not fetch lower runner-up manifest`)
    }
  })

  test('GenericProvider and GitHubProvider filter candidates through native stagingPercentage and minimumSystemVersion before selecting winner', async (t) => {
    // 1. GenericProvider: newer latest.yml excluded by stagingPercentage: 0 (or deterministic bucket)
    // and minimumSystemVersion must fall through to fully available alpha.yml.
    let genericMode = 'staging-zero'
    const { origin: genericOrigin } = await startFixtureServer(t, (url, _req, res) => {
      if (url.pathname === '/latest.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' })
        if (genericMode === 'staging-zero') {
          res.end(makeYml({ version: '0.4.13', file: 'DS-Bot-0.4.13-win-x64.exe', stagingPercentage: 0 }))
        } else if (genericMode === 'staging-bucket') {
          res.end(makeYml({ version: '0.4.13', file: 'DS-Bot-0.4.13-win-x64.exe', stagingPercentage: 10 }))
        } else {
          res.end(makeYml({ version: '0.4.13', file: 'DS-Bot-0.4.13-win-x64.exe', minimumSystemVersion: '999.0.0' }))
        }
        return
      }
      if (url.pathname === '/alpha.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' })
        res.end(makeYml({ version: '0.4.13-alpha.2', file: 'DS-Bot-0.4.13-alpha.2-win-x64.exe', minimumSystemVersion: '1.0.0' }))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    for (const mode of ['staging-zero', 'staging-bucket', 'min-os']) {
      genericMode = mode
      const dir = mkdtempSync(join(tmpdir(), `dsb-generic-native-${mode}-`))
      t.after(() => rmSync(dir, { recursive: true, force: true }))
      const updater = createUpdater({ version: '0.4.13-alpha.1', configDir: dir })
      if (mode === 'staging-bucket') {
        // Pin deterministic UUID with last 4 bytes = 0xf0000000 (~93.75% bucket -> excluded from 10% rollout).
        updater.stagingUserIdPromise = { value: Promise.resolve('00000000-0000-4000-8000-0000f0000000') }
      }
      const watcher = watchUpdates({
        updater,
        current: '0.4.13-alpha.1',
        channel: 'alpha',
        feed: genericOrigin,
        autoUpdate: false,
        beforeInstall: async () => {},
        log: quietLog(),
      })
      t.after(watcher.stop)
      watcher.check()
      await watcher.latest()
      assert.equal(watcher.state().phase, 'available', `${mode}: must offer runner-up alpha.yml`)
      assert.equal(watcher.state().version, '0.4.13-alpha.2', `${mode}: must skip ineligible latest.yml`)
    }

    // 2. GitHubProvider alpha + stable: skips candidates rejected by stagingPercentage or minimumSystemVersion.
    const { port: ghPort, requests: ghRequests } = await startFixtureServer(t, (url, _req, res) => {
      if (url.pathname === '/repos/Fei-Craft/DS-Bot/releases') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([
          { tag_name: 'v0.4.14', draft: false, prerelease: false, body: '- Staged 0.4.14', assets: [{ name: 'latest.yml' }] },
          { tag_name: 'v0.4.14-alpha.2', draft: false, prerelease: true, body: '- Future OS alpha', assets: [{ name: 'alpha.yml' }] },
          { tag_name: 'v0.4.14-alpha.1', draft: false, prerelease: true, body: '- Eligible alpha', assets: [{ name: 'alpha.yml' }] },
          { tag_name: 'v0.4.13', draft: false, prerelease: false, body: '- Eligible stable', assets: [{ name: 'latest.yml' }] },
        ]))
        return
      }
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/latest') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ tag_name: 'v0.4.14' }))
        return
      }
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/download/v0.4.14/latest.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' })
        res.end(makeYml({ version: '0.4.14', file: 'DS-Bot-0.4.14-win-x64.exe', stagingPercentage: 0 }))
        return
      }
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/download/v0.4.14-alpha.2/alpha.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' })
        res.end(makeYml({ version: '0.4.14-alpha.2', file: 'DS-Bot-0.4.14-alpha.2-win-x64.exe', minimumSystemVersion: '999.0.0' }))
        return
      }
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/download/v0.4.14-alpha.1/alpha.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' })
        res.end(makeYml({ version: '0.4.14-alpha.1', file: 'DS-Bot-0.4.14-alpha.1-win-x64.exe' }))
        return
      }
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/download/v0.4.13/latest.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' })
        res.end(makeYml({ version: '0.4.13', file: 'DS-Bot-0.4.13-win-x64.exe' }))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    const alphaUpdater = createGitHubConfigUpdater(t, { version: '0.4.12', port: ghPort })
    const alphaWatcher = watchUpdates({ updater: alphaUpdater, current: '0.4.12', channel: 'alpha', autoUpdate: false, beforeInstall: async () => {}, log: quietLog() })
    t.after(alphaWatcher.stop)
    alphaWatcher.check()
    await alphaWatcher.latest()
    assert.equal(alphaWatcher.state().phase, 'available')
    assert.equal(alphaWatcher.state().version, '0.4.14-alpha.1')

    const beforeStable = ghRequests.length
    const stableUpdater = createGitHubConfigUpdater(t, { version: '0.4.12', port: ghPort })
    const stableWatcher = watchUpdates({ updater: stableUpdater, current: '0.4.12', channel: 'stable', autoUpdate: false, beforeInstall: async () => {}, log: quietLog() })
    t.after(stableWatcher.stop)
    stableWatcher.check()
    await stableWatcher.latest()
    assert.equal(stableWatcher.state().phase, 'available')
    assert.equal(stableWatcher.state().version, '0.4.13')
    const stableV0414Fetches = ghRequests.slice(beforeStable).filter(r => r.path === '/Fei-Craft/DS-Bot/releases/download/v0.4.14/latest.yml')
    assert.equal(stableV0414Fetches.length, 1, 'stable API fallback must not re-fetch already-rejected /releases/latest manifest')
  })

  test('parseYamlUpdateInfo normalizes legacy compact YAML without top-level files array so resolveFiles succeeds and rejects manifests lacking files or checksums', async (t) => {
    const sha = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=='
    const fromPath = parseYamlUpdateInfo(`version: 0.4.13\npath: DS-Bot-0.4.13-win-x64.exe\nsha512: ${sha}\nsize: 98765\n`, 'latest.yml', 'https://mirror.test/latest.yml')
    assert.deepEqual(fromPath.files, [{ url: 'DS-Bot-0.4.13-win-x64.exe', sha512: sha, size: 98765 }])

    const fromUrl = parseYamlUpdateInfo(`version: 0.4.13\nurl: DS-Bot-0.4.13-win-x64.exe\nsha512: ${sha}\n`, 'latest.yml', 'https://mirror.test/latest.yml')
    assert.deepEqual(fromUrl.files, [{ url: 'DS-Bot-0.4.13-win-x64.exe', sha512: sha }])
    assert.equal(fromUrl.path, 'DS-Bot-0.4.13-win-x64.exe')

    assert.throws(() => parseYamlUpdateInfo('version: 0.4.13\npath: DS-Bot-0.4.13-win-x64.exe\n', 'latest.yml', 'https://mirror.test/latest.yml'), /missing downloadable files with checksum/iu)
    assert.throws(() => parseYamlUpdateInfo('version: 0.4.13\n', 'latest.yml', 'https://mirror.test/latest.yml'), /missing downloadable files with checksum/iu)

    // Real-contract GenericProvider check + provider.resolveFiles() with compact YAML (path + sha512, no files[]).
    let manifestBody = `version: 0.4.13\npath: DS-Bot-0.4.13-win-x64.exe\nsha512: ${sha}\nsize: 98765\n`
    const { origin } = await startFixtureServer(t, (url, _req, res) => {
      if (url.pathname === '/latest.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' })
        res.end(manifestBody)
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    const dir = mkdtempSync(join(tmpdir(), 'dsb-legacy-yaml-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const updater = createUpdater({ version: '0.4.12', configDir: dir })
    const watcher = watchUpdates({
      updater,
      current: '0.4.12',
      channel: 'stable',
      feed: origin,
      autoUpdate: false,
      beforeInstall: async () => {},
      log: quietLog(),
    })
    t.after(watcher.stop)

    watcher.check()
    await watcher.latest()
    assert.equal(watcher.state().phase, 'available')
    assert.equal(watcher.state().version, '0.4.13')
    const resolvedFiles = updater.updateInfoAndProvider.provider.resolveFiles(updater.updateInfoAndProvider.info)
    assert.equal(resolvedFiles.length, 1)
    assert.equal(resolvedFiles[0].url.pathname, '/DS-Bot-0.4.13-win-x64.exe')
    assert.equal(resolvedFiles[0].info.sha512, sha)
    assert.equal(resolvedFiles[0].info.size, 98765)

    // Compact manifest missing checksum must fail during check instead of deferring a crash to download time.
    manifestBody = 'version: 0.4.14\npath: DS-Bot-0.4.14-win-x64.exe\n'
    watcher.check()
    await watcher.latest()
    assert.equal(watcher.state().phase, 'failed')
  })

  test('watchUpdates stop() cleanly uninstalls channel provider, eligibility wrapper, and all updater listeners on real AppUpdater', async (t) => {
    const { origin } = await startFixtureServer(t, (_url, _req, res) => {
      res.writeHead(200, { 'content-type': 'text/yaml' })
      res.end(makeYml({ version: '0.4.13', file: 'DS-Bot-0.4.13-win-x64.exe' }))
    })
    const dir = mkdtempSync(join(tmpdir(), 'dsb-watch-stop-cleanup-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const updater = createUpdater({ version: '0.4.12', configDir: dir })
    const origIsUpdateAvailable = updater.isUpdateAvailable
    const origGetUpdateInfoAndProvider = updater.getUpdateInfoAndProvider
    const baselineErrorListeners = updater.listenerCount('error')

    const watcher = watchUpdates({
      updater,
      current: '0.4.12',
      channel: 'alpha',
      feed: origin,
      autoUpdate: false,
      beforeInstall: async () => {},
      log: quietLog(),
    })
    watcher.check()
    await watcher.latest()
    const client = await updater.clientPromise
    assert.equal(client.__dsbChannelPatched, true)
    assert.equal(updater.__dsbEligibilityWrapped, true)
    assert.equal(updater.__dsbChannelProviderWrapped, true)

    watcher.stop()
    assert.equal(updater.isUpdateAvailable, origIsUpdateAvailable)
    assert.equal(Object.hasOwn(updater, 'isUpdateAvailable'), false)
    assert.equal(updater.getUpdateInfoAndProvider, origGetUpdateInfoAndProvider)
    assert.equal(Object.hasOwn(updater, 'getUpdateInfoAndProvider'), false)
    assert.equal(updater.__dsbEligibilityWrapped, undefined)
    assert.equal(updater.__dsbRawIsUpdateAvailable, undefined)
    assert.equal(updater.__dsbChannelProviderWrapped, undefined)
    assert.equal(client.__dsbChannelPatched, undefined)
    assert.equal(updater.listenerCount('checking-for-update'), 0)
    assert.equal(updater.listenerCount('update-available'), 0)
    assert.equal(updater.listenerCount('update-not-available'), 0)
    assert.equal(updater.listenerCount('download-progress'), 0)
    assert.equal(updater.listenerCount('update-downloaded'), 0)
    assert.equal(updater.listenerCount('update-cancelled'), 0)
    assert.equal(updater.listenerCount('error'), baselineErrorListeners)
  })

  test('stop() while real NsisUpdater is awaiting whenReady() prevents stale Alpha provider from attaching and leaves subsequent Stable watcher clean', async (t) => {
    const { origin, requests } = await startFixtureServer(t, (url, _req, res) => {
      if (url.pathname === '/alpha.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' })
        res.end(makeYml({ version: '0.4.14-alpha.1', file: 'DS-Bot-0.4.14-alpha.1-win-x64.exe' }))
        return
      }
      if (url.pathname === '/latest.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' })
        res.end(makeYml({ version: '0.4.13', file: 'DS-Bot-0.4.13-win-x64.exe' }))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    // Case 1: Alpha check blocks on whenReady() -> stop() -> release whenReady() -> new Stable watcher on same NsisUpdater.
    {
      let releaseReady
      const readyGate = new Promise((resolve) => { releaseReady = resolve })
      const dir = mkdtempSync(join(tmpdir(), 'dsb-stop-whenready-1-'))
      t.after(() => rmSync(dir, { recursive: true, force: true }))
      const updater = createUpdater({ version: '0.4.12', configDir: dir })
      updater.app.whenReady = () => readyGate

      const alphaWatcher = watchUpdates({
        updater,
        current: '0.4.12',
        channel: 'alpha',
        feed: origin,
        autoUpdate: false,
        beforeInstall: async () => {},
        log: quietLog(),
      })
      alphaWatcher.check()
      await new Promise(resolve => setTimeout(resolve, 10))
      alphaWatcher.stop()
      releaseReady()
      await updater.checkForUpdatesPromise?.catch(() => {})
      await alphaWatcher.latest()

      const client = await updater.clientPromise
      assert.equal(client.__dsbChannelPatched, undefined, 'stopped Alpha wrapper must not patch provider after whenReady() settles')
      assert.equal(Object.hasOwn(client, 'getLatestVersion'), false, 'stopped Alpha wrapper must not overwrite provider.getLatestVersion')
      assert.equal(updater.__dsbChannelProviderWrapped, undefined)

      const beforeStable = requests.length
      const stableWatcher = watchUpdates({
        updater,
        current: '0.4.12',
        channel: 'stable',
        autoUpdate: false,
        beforeInstall: async () => {},
        log: quietLog(),
      })
      t.after(stableWatcher.stop)
      stableWatcher.check()
      await stableWatcher.latest()

      const stableReqs = requests.slice(beforeStable)
      assert.equal(stableWatcher.state().phase, 'available')
      assert.equal(stableWatcher.state().version, '0.4.13')
      assert.equal(stableReqs.some(r => r.path === '/alpha.yml'), false, 'new Stable watcher must never request alpha.yml')
      assert.equal(stableReqs.some(r => r.path === '/latest.yml'), true)
      assert.equal(client.__dsbChannelPatched, true)

      stableWatcher.stop()
      assert.equal(client.__dsbChannelPatched, undefined, 'Stable watcher stop() must cleanly unpatch provider')
      assert.equal(Object.hasOwn(client, 'getLatestVersion'), false)
      assert.equal(updater.__dsbChannelProviderWrapped, undefined)
    }

    // Case 2: Alpha check blocks on whenReady() -> stop() -> Stable watcher created BEFORE whenReady() settles -> release whenReady().
    {
      let releaseReady
      const readyGate = new Promise((resolve) => { releaseReady = resolve })
      const dir = mkdtempSync(join(tmpdir(), 'dsb-stop-whenready-2-'))
      t.after(() => rmSync(dir, { recursive: true, force: true }))
      const genericConfig = `provider: generic\nurl: ${origin}\nupdaterCacheDirName: ds-bot-updater\n`
      const updater = createUpdater({ version: '0.4.12', configDir: dir, appUpdateYml: genericConfig })
      updater.app.whenReady = () => readyGate

      let setFeedCalls = 0
      const origSetFeed = updater.setFeedURL.bind(updater)
      updater.setFeedURL = (opts) => {
        setFeedCalls += 1
        return origSetFeed(opts)
      }

      const alphaWatcher = watchUpdates({
        updater,
        current: '0.4.12',
        channel: 'alpha',
        autoUpdate: false,
        beforeInstall: async () => {},
        log: quietLog(),
      })
      const beforeAll = requests.length
      alphaWatcher.check()
      await new Promise(resolve => setTimeout(resolve, 10))
      alphaWatcher.stop()

      // Rebuild Stable watcher on the same updater before whenReady() resolves.
      const stableWatcher = watchUpdates({
        updater,
        current: '0.4.12',
        channel: 'stable',
        autoUpdate: false,
        beforeInstall: async () => {},
        log: quietLog(),
      })
      t.after(stableWatcher.stop)

      releaseReady()
      await updater.checkForUpdatesPromise?.catch(() => {})
      await alphaWatcher.latest()

      stableWatcher.check()
      await stableWatcher.latest()

      const seqReqs = requests.slice(beforeAll)
      assert.equal(setFeedCalls, 1, 'only the active Stable wrapper may initialize configOnDisk via setFeedURL')
      assert.equal(seqReqs.some(r => r.path === '/alpha.yml'), false, 'rebuilt Stable watcher must never request alpha.yml')
      assert.equal(stableWatcher.state().phase, 'available')
      assert.equal(stableWatcher.state().version, '0.4.13')

      const client = await updater.clientPromise
      stableWatcher.stop()
      assert.equal(client.__dsbChannelPatched, undefined)
      assert.equal(Object.hasOwn(client, 'getLatestVersion'), false)
      assert.equal(updater.__dsbChannelProviderWrapped, undefined)
    }

    // Case 3: configOnDisk lazy init with no replacement watcher must never call setFeedURL or patch client after stop().
    {
      let releaseReady
      const readyGate = new Promise((resolve) => { releaseReady = resolve })
      const dir = mkdtempSync(join(tmpdir(), 'dsb-stop-whenready-3-'))
      t.after(() => rmSync(dir, { recursive: true, force: true }))
      const genericConfig = `provider: generic\nurl: ${origin}\nupdaterCacheDirName: ds-bot-updater\n`
      const updater = createUpdater({ version: '0.4.12', configDir: dir, appUpdateYml: genericConfig })
      updater.app.whenReady = () => readyGate

      let setFeedCalls = 0
      const origSetFeed = updater.setFeedURL.bind(updater)
      updater.setFeedURL = (opts) => {
        setFeedCalls += 1
        return origSetFeed(opts)
      }

      const alphaWatcher = watchUpdates({
        updater,
        current: '0.4.12',
        channel: 'alpha',
        autoUpdate: false,
        beforeInstall: async () => {},
        log: quietLog(),
      })
      alphaWatcher.check()
      await new Promise(resolve => setTimeout(resolve, 10))
      alphaWatcher.stop()
      releaseReady()
      await updater.checkForUpdatesPromise?.catch(() => {})
      await alphaWatcher.latest()

      assert.equal(setFeedCalls, 0, 'disposed wrapper must not mutate updater via setFeedURL after stop()')
      const client = await updater.clientPromise
      assert.equal(client.__dsbChannelPatched, undefined)
      assert.equal(Object.hasOwn(client, 'getLatestVersion'), false)
    }
  })

  test('GitHub alpha channel still consults /releases/latest on a full 100-prerelease page even when page-1 alphas exist (eligible or staged out)', async (t) => {
    let mode = 'alpha-available'
    const page1Alphas = Array.from({ length: 100 }, (_, i) => ({
      tag_name: `v0.4.14-alpha.${101 - i}`,
      draft: false,
      prerelease: true,
      body: `- Alpha ${101 - i}`,
      assets: [{ name: 'alpha.yml' }],
    }))
    const page1WithHigherStagedAlpha = [
      { tag_name: 'v0.4.15-alpha.1', draft: false, prerelease: true, body: '- Staged out alpha', assets: [{ name: 'alpha.yml' }] },
      ...page1Alphas.slice(0, 99),
    ]
    const page1WithCurrentStable = [
      { tag_name: 'v0.4.14', draft: false, prerelease: false, body: '- Current stable', assets: [{ name: 'latest.yml' }] },
      ...page1Alphas.slice(0, 99),
    ]
    const { port, requests } = await startFixtureServer(t, (url, _req, res) => {
      if (url.pathname === '/repos/Fei-Craft/DS-Bot/releases') {
        res.writeHead(200, { 'content-type': 'application/json' })
        if (mode === 'higher-staged-alpha') {
          res.end(JSON.stringify(page1WithHigherStagedAlpha))
        } else if (mode === 'up-to-date-stable-on-page1') {
          res.end(JSON.stringify(page1WithCurrentStable))
        } else {
          res.end(JSON.stringify(page1Alphas))
        }
        return
      }
      if (url.pathname === '/repos/Fei-Craft/DS-Bot/releases/latest') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          tag_name: 'v0.4.14',
          name: 'v0.4.14',
          draft: false,
          prerelease: false,
          body: '- Off-page full stable 0.4.14',
          assets: [{ name: 'latest.yml' }],
        }))
        return
      }
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/download/v0.4.14/latest.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' })
        res.end(makeYml({ version: '0.4.14', file: 'DS-Bot-0.4.14-win-x64.exe' }))
        return
      }
      const alphaMatch = /^\/Fei-Craft\/DS-Bot\/releases\/download\/v(0\.4\.\d+-alpha\.\d+)\/alpha\.yml$/u.exec(url.pathname)
      if (alphaMatch) {
        res.writeHead(200, { 'content-type': 'text/yaml' })
        const stagedOut = mode === 'alpha-staged-zero' || mode === 'higher-staged-alpha'
        res.end(makeYml({
          version: alphaMatch[1],
          file: `DS-Bot-${alphaMatch[1]}-win-x64.exe`,
          ...(stagedOut ? { stagingPercentage: 0 } : {}),
        }))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    // 1. Page-1 alpha 0.4.14-alpha.101 is available, but off-page /releases/latest 0.4.14 is strictly higher SemVer.
    {
      mode = 'alpha-available'
      const before = requests.length
      const updater = createGitHubConfigUpdater(t, { version: '0.4.14-alpha.1', port })
      const watcher = watchUpdates({ updater, current: '0.4.14-alpha.1', channel: 'alpha', autoUpdate: false, beforeInstall: async () => {}, log: quietLog() })
      t.after(watcher.stop)
      watcher.check()
      await watcher.latest()
      assert.equal(watcher.state().phase, 'available')
      assert.equal(watcher.state().version, '0.4.14')
      assert.equal(requests.slice(before).some(r => r.path === '/repos/Fei-Craft/DS-Bot/releases/latest'), true)
    }

    // 2. Page-1 alphas all have stagingPercentage: 0 -> must still find off-page 0.4.14 instead of reporting current.
    {
      mode = 'alpha-staged-zero'
      const before = requests.length
      const updater = createGitHubConfigUpdater(t, { version: '0.4.14-alpha.1', port })
      const watcher = watchUpdates({ updater, current: '0.4.14-alpha.1', channel: 'alpha', autoUpdate: false, beforeInstall: async () => {}, log: quietLog() })
      t.after(watcher.stop)
      watcher.check()
      await watcher.latest()
      assert.equal(watcher.state().phase, 'available')
      assert.equal(watcher.state().version, '0.4.14')
      assert.equal(requests.slice(before).some(r => r.path === '/repos/Fei-Craft/DS-Bot/releases/latest'), true)
    }

    // 3. Higher page-1 alpha 0.4.15-alpha.1 is excluded by stagingPercentage: 0 -> falls through to off-page 0.4.14.
    {
      mode = 'higher-staged-alpha'
      const updater = createGitHubConfigUpdater(t, { version: '0.4.14-alpha.1', port })
      const watcher = watchUpdates({ updater, current: '0.4.14-alpha.1', channel: 'alpha', autoUpdate: false, beforeInstall: async () => {}, log: quietLog() })
      t.after(watcher.stop)
      watcher.check()
      await watcher.latest()
      assert.equal(watcher.state().phase, 'available')
      assert.equal(watcher.state().version, '0.4.14')
    }

    // 4. Negative control: when a valid current stable 0.4.14 is already on page 1, skip extra /releases/latest request.
    {
      mode = 'up-to-date-stable-on-page1'
      const before = requests.length
      const updater = createGitHubConfigUpdater(t, { version: '0.4.14', port })
      const watcher = watchUpdates({ updater, current: '0.4.14', channel: 'alpha', autoUpdate: false, beforeInstall: async () => {}, log: quietLog() })
      t.after(watcher.stop)
      watcher.check()
      await watcher.latest()
      assert.equal(watcher.state().phase, 'current')
      assert.equal(requests.slice(before).some(r => r.path === '/repos/Fei-Craft/DS-Bot/releases/latest'), false)
    }
  })

  test('GitHub stable fast-path candidate rejected by native rollout/OS check surfaces fallback Releases API failure instead of reporting current', async (t) => {
    let mode = 'api-403-staging'
    const { port } = await startFixtureServer(t, (url, _req, res) => {
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/latest') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ tag_name: 'v0.4.14' }))
        return
      }
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/download/v0.4.14/latest.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' })
        if (mode === 'api-403-min-os') {
          res.end(makeYml({ version: '0.4.14', file: 'DS-Bot-0.4.14-win-x64.exe', minimumSystemVersion: '999.0.0' }))
        } else {
          res.end(makeYml({ version: '0.4.14', file: 'DS-Bot-0.4.14-win-x64.exe', stagingPercentage: 0 }))
        }
        return
      }
      if (url.pathname === '/repos/Fei-Craft/DS-Bot/releases') {
        if (mode === 'runner-up-yml-500') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify([
            { tag_name: 'v0.4.14', draft: false, prerelease: false, assets: [{ name: 'latest.yml' }] },
            { tag_name: 'v0.4.13', draft: false, prerelease: false, assets: [{ name: 'latest.yml' }] },
          ]))
          return
        }
        if (mode === 'full-page-latest-503') {
          res.writeHead(200, { 'content-type': 'application/json' })
          const page = Array.from({ length: 100 }, (_, i) => ({
            tag_name: `v0.4.14-alpha.${100 - i}`,
            draft: false,
            prerelease: true,
            assets: [],
          }))
          res.end(JSON.stringify(page))
          return
        }
        res.writeHead(403, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ message: 'API rate limit exceeded' }))
        return
      }
      if (url.pathname === '/repos/Fei-Craft/DS-Bot/releases/latest') {
        res.writeHead(503)
        res.end('service unavailable')
        return
      }
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/download/v0.4.13/latest.yml') {
        res.writeHead(500)
        res.end('upstream error')
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    for (const nextMode of ['api-403-staging', 'api-403-min-os', 'runner-up-yml-500', 'full-page-latest-503']) {
      mode = nextMode
      const updater = createGitHubConfigUpdater(t, { version: '0.4.12', port })
      const watcher = watchUpdates({ updater, current: '0.4.12', channel: 'stable', autoUpdate: false, beforeInstall: async () => {}, log: quietLog() })
      t.after(watcher.stop)
      watcher.check()
      await watcher.latest()
      assert.equal(watcher.state().phase, 'failed', `${nextMode}: must surface fallback failure instead of falsely reporting current`)
    }
  })

  test('full 100-item page whose page-1 stable is excluded by stagingPercentage=0 still consults /releases/latest for off-page stable', async (t) => {
    const requests = []
    const page1 = [
      { tag_name: 'v0.4.15', draft: false, prerelease: false, assets: [{ name: 'latest.yml' }] },
      ...Array.from({ length: 99 }, (_, i) => ({
        tag_name: `v0.4.15-alpha.${99 - i}`,
        draft: false,
        prerelease: true,
        assets: [],
      })),
    ]
    const offPageStable0414 = {
      tag_name: 'v0.4.14',
      draft: false,
      prerelease: false,
      assets: [{ name: 'latest.yml' }],
    }
    const { port } = await startFixtureServer(t, (url, _req, res) => {
      requests.push(url.pathname)
      if (url.pathname === '/repos/Fei-Craft/DS-Bot/releases') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(page1))
        return
      }
      if (url.pathname === '/repos/Fei-Craft/DS-Bot/releases/latest') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(offPageStable0414))
        return
      }
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/download/v0.4.15/latest.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' })
        res.end(makeYml({ version: '0.4.15', file: 'DS-Bot-0.4.15-win-x64.exe', stagingPercentage: 0 }))
        return
      }
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/download/v0.4.14/latest.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' })
        res.end(makeYml({ version: '0.4.14', file: 'DS-Bot-0.4.14-win-x64.exe' }))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    const updater = createGitHubConfigUpdater(t, { version: '0.4.12', port })
    const watcher = watchUpdates({ updater, current: '0.4.12', channel: 'alpha', autoUpdate: false, beforeInstall: async () => {}, log: quietLog() })
    t.after(watcher.stop)
    watcher.check()
    await watcher.latest()
    assert.equal(watcher.state().phase, 'available')
    assert.equal(watcher.state().version, '0.4.14', 'staged-out page-1 0.4.15 must not suppress off-page /releases/latest 0.4.14')
    assert.equal(requests.includes('/repos/Fei-Craft/DS-Bot/releases/latest'), true)
  })

  test('full 100-alpha page with malformed/503 lower alpha or prerelease-flagged tag still picks higher off-page /releases/latest stable', async (t) => {
    let scenario = 'broken-alpha-yaml'
    const requests = []
    const { port } = await startFixtureServer(t, (url, _req, res) => {
      requests.push(url.pathname)
      if (url.pathname === '/repos/Fei-Craft/DS-Bot/releases') {
        res.writeHead(200, { 'content-type': 'application/json' })
        if (scenario === 'prerelease-flagged-core') {
          res.end(JSON.stringify([
            { tag_name: 'v0.4.14', draft: false, prerelease: true, assets: [{ name: 'alpha.yml' }, { name: 'latest.yml' }] },
            ...Array.from({ length: 99 }, (_, i) => ({
              tag_name: `v0.4.14-alpha.${99 - i}`,
              draft: false,
              prerelease: true,
              assets: [],
            })),
          ]))
          return
        }
        res.end(JSON.stringify([
          { tag_name: 'v0.4.14-alpha.101', draft: false, prerelease: true, assets: [{ name: 'alpha.yml' }] },
          ...Array.from({ length: 99 }, (_, i) => ({
            tag_name: `v0.4.14-alpha.${99 - i}`,
            draft: false,
            prerelease: true,
            assets: [],
          })),
        ]))
        return
      }
      if (url.pathname === '/repos/Fei-Craft/DS-Bot/releases/latest') {
        res.writeHead(200, { 'content-type': 'application/json' })
        const tag = scenario === 'prerelease-flagged-core' ? 'v0.4.15' : 'v0.4.14'
        res.end(JSON.stringify({ tag_name: tag, draft: false, prerelease: false, assets: [{ name: 'latest.yml' }] }))
        return
      }
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/download/v0.4.14-alpha.101/alpha.yml') {
        if (scenario === 'alpha-503') {
          res.writeHead(503)
          res.end('service unavailable')
          return
        }
        res.writeHead(200, { 'content-type': 'text/yaml' })
        res.end('version: [broken: yaml')
        return
      }
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/download/v0.4.14/latest.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' })
        res.end(makeYml({ version: '0.4.14', file: 'DS-Bot-0.4.14-win-x64.exe' }))
        return
      }
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/download/v0.4.15/latest.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' })
        res.end(makeYml({ version: '0.4.15', file: 'DS-Bot-0.4.15-win-x64.exe' }))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    for (const [nextScenario, expectedVersion] of [
      ['broken-alpha-yaml', '0.4.14'],
      ['alpha-503', '0.4.14'],
      ['prerelease-flagged-core', '0.4.15'],
    ]) {
      scenario = nextScenario
      const before = requests.length
      const updater = createGitHubConfigUpdater(t, { version: '0.4.14-alpha.1', port })
      const watcher = watchUpdates({ updater, current: '0.4.14-alpha.1', channel: 'alpha', autoUpdate: false, beforeInstall: async () => {}, log: quietLog() })
      t.after(watcher.stop)
      watcher.check()
      await watcher.latest()
      assert.equal(watcher.state().phase, 'available', `${nextScenario}: expected available update`)
      assert.equal(watcher.state().version, expectedVersion, `${nextScenario}: expected off-page stable ${expectedVersion}`)
      if (nextScenario !== 'prerelease-flagged-core') {
        assert.equal(
          requests.slice(before).includes('/Fei-Craft/DS-Bot/releases/download/v0.4.14-alpha.101/alpha.yml'),
          false,
          `${nextScenario}: must not fetch lower broken alpha before higher off-page /releases/latest`,
        )
      }
    }
  })

  test('GitHub provider lists rollback versions across pagination and resolves pinned older tag while keeping background checks monotonic', async (t) => {
    const { port } = await startFixtureServer(t, (url, _req, res) => {
      if (url.pathname === '/repos/Fei-Craft/DS-Bot/releases' && url.searchParams.get('page') === '2') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([
          { tag_name: 'v0.4.14', draft: false, prerelease: false, published_at: '2026-12-19T00:00:00Z', html_url: 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.4.14', assets: [{ name: 'latest.yml' }] },
        ]))
        return
      }
      if (url.pathname === '/repos/Fei-Craft/DS-Bot/releases') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(Array.from({ length: 100 }, (_, i) => ({
          tag_name: `v0.4.16-alpha.${102 - i}`,
          draft: false,
          prerelease: true,
          published_at: '2026-12-25T00:00:00Z',
          html_url: `https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.4.16-alpha.${102 - i}`,
          assets: [{ name: 'alpha.yml' }],
        }))))
        return
      }
      if (url.pathname === '/repos/Fei-Craft/DS-Bot/releases/latest') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          tag_name: 'v0.4.15',
          draft: false,
          prerelease: false,
          published_at: '2026-12-20T00:00:00Z',
          html_url: 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.4.15',
          assets: [{ name: 'latest.yml' }],
        }))
        return
      }
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/download/v0.4.15/latest.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' })
        res.end(makeYml({ version: '0.4.15', file: 'DS-Bot-0.4.15-win-x64.exe' }))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    const updater = createGitHubConfigUpdater(t, { version: '0.4.16-alpha.102', port })
    let downloadedTag = null
    updater.downloadUpdate = async () => {
      downloadedTag = updater.updateInfoAndProvider?.info?.tag ?? null
      updater.emit('update-downloaded', { version: updater.updateInfoAndProvider?.info?.version })
      return ['C:\\fake\\DS-Bot-0.4.15-win-x64.exe']
    }
    const watcher = watchUpdates({
      updater,
      current: '0.4.16-alpha.102',
      channel: 'stable',
      autoUpdate: false,
      beforeInstall: async () => {},
      log: quietLog(),
    })
    t.after(watcher.stop)

    const listed = await watcher.listVersions()
    assert.equal(listed.supported, true)
    assert.equal(listed.canInstall, true)
    assert.ok(listed.versions.some(v => v.version === '0.4.15' && v.prerelease === false))
    assert.ok(listed.versions.some(v => v.version === '0.4.14' && v.prerelease === false))
    assert.equal(listed.versions.some(v => v.version === '0.4.16-alpha.102'), false)

    watcher.rollback('0.4.15')
    for (let i = 0; i < 60 && watcher.state().phase === 'downloading'; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(watcher.state().phase, 'downloaded')
    assert.equal(watcher.state().action, 'rollback')
    assert.equal(watcher.state().version, '0.4.15')
    assert.equal(watcher.state().autoInstall, false)
    assert.equal(downloadedTag, 'v0.4.15')
    assert.equal(updater.allowDowngrade, false, 'allowDowngrade must reset to false after pinned rollback check')
    assert.equal(updater.autoInstallOnAppQuit, false, 'rollback must never arm quit-install')
  })

  test('pinned rollback succeeds despite stagingPercentage=0 and listVersions invalidates cache on locale or feed change', async (t) => {
    let releaseCalls = 0
    const { port } = await startFixtureServer(t, (url, _req, res) => {
      if (url.pathname === '/repos/Fei-Craft/DS-Bot/releases') {
        releaseCalls += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([
          {
            tag_name: 'v0.4.14',
            draft: false,
            prerelease: false,
            published_at: '2026-12-19T00:00:00Z',
            html_url: 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.4.14',
            body: '## Highlights\n- English summary line\n\n## 更新亮点\n- 中文摘要行',
            assets: [{ name: 'latest.yml' }],
          },
        ]))
        return
      }
      if (url.pathname === '/Fei-Craft/DS-Bot/releases/download/v0.4.14/latest.yml') {
        res.writeHead(200, { 'content-type': 'text/yaml' })
        res.end(makeYml({ version: '0.4.14', file: 'DS-Bot-0.4.14-win-x64.exe', stagingPercentage: 0 }))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    const updater = createGitHubConfigUpdater(t, { version: '0.4.15', port })
    updater.downloadUpdate = async () => {
      updater.emit('update-downloaded', { version: updater.updateInfoAndProvider?.info?.version })
      return ['C:\\fake\\DS-Bot-0.4.14-win-x64.exe']
    }
    const watcher = watchUpdates({
      updater,
      current: '0.4.15',
      channel: 'stable',
      autoUpdate: false,
      beforeInstall: async () => {},
      log: quietLog(),
    })
    t.after(watcher.stop)

    // Locale change must invalidate cached rollback summaries rather than serving stale language.
    const enList = await watcher.listVersions({ locale: 'en' })
    assert.equal(releaseCalls, 1)
    assert.match(enList.versions[0]?.summary ?? '', /English summary/u)

    const enCached = await watcher.listVersions({ locale: 'en' })
    assert.equal(releaseCalls, 1, 'same locale within TTL reuses cache')
    assert.equal(enCached.versions.length, 1)

    const zhList = await watcher.listVersions({ locale: 'zh-CN' })
    assert.equal(releaseCalls, 2, 'locale change must invalidate rollback cache')
    assert.match(zhList.versions[0]?.summary ?? '', /中文摘要/u)

    // Explicit rollback to a release with stagingPercentage: 0 must succeed (not blocked by rollout).
    watcher.rollback('0.4.14')
    for (let i = 0; i < 60 && watcher.state().phase === 'downloading'; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(watcher.state().phase, 'downloaded')
    assert.equal(watcher.state().action, 'rollback')
    assert.equal(watcher.state().version, '0.4.14')

    // Replacing feed with a GenericProvider must invalidate cached GitHub rollback versions.
    updater.setFeedURL({ provider: 'generic', url: `http://127.0.0.1:${port}` })
    const afterGeneric = await watcher.listVersions({ locale: 'zh-CN' })
    assert.deepEqual(afterGeneric, { supported: false, canInstall: false, versions: [] })
  })
})
