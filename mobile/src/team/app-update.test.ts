import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  androidApkName,
  checkAndroidUpdate,
  formatMegabytes,
  isEligibleVersion,
  isNewerVersion,
  normalizeMirrorBase,
  parseGitHubDigest,
  parseReleaseMirrorUrl,
  parseSha256Sums,
  stripDownloadTable,
} from './app-update.ts'

const VALID_SHA = '3d419ff385a0d95e5a78fd211b98e39f529f80eacf96c75ea26edbc0c8fb077e'
const OTHER_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'

test('isNewerVersion respects semver ordering and prerelease channels', () => {
  assert.equal(isNewerVersion('0.3.11', '0.3.10'), true)
  assert.equal(isNewerVersion('v0.4.0', '0.3.10'), true)
  assert.equal(isNewerVersion('0.3.10', '0.3.10'), false)
  assert.equal(isNewerVersion('0.3.9', '0.3.10'), false)
  assert.equal(isNewerVersion('0.4.0-rc.1', '0.3.10'), true)
  assert.equal(isNewerVersion('0.4.0-rc.2', '0.4.0-rc.1'), true)
  assert.equal(isNewerVersion('0.4.0', '0.4.0-rc.2'), true)
  assert.equal(isNewerVersion('0.4.0-rc.2', '0.4.0'), false)
  assert.equal(isNewerVersion('not-a-version', '0.3.10'), false)
})

test('parseSha256Sums strictly matches exact APK filename and rejects conflicting duplicates', () => {
  const sums = [
    `${OTHER_SHA}  DS-Bot-0.3.11-win-x64.exe`,
    `${VALID_SHA}  DS-Bot-0.3.11-android.apk`,
    `${VALID_SHA}  DS-Bot-android.apk`,
  ].join('\n')
  assert.equal(parseSha256Sums(sums, 'DS-Bot-0.3.11-android.apk'), VALID_SHA)
  assert.equal(parseSha256Sums(sums, 'DS-Bot-0.3.12-android.apk'), null)

  const conflicted = [
    `${VALID_SHA}  DS-Bot-0.3.11-android.apk`,
    `${OTHER_SHA}  DS-Bot-0.3.11-android.apk`,
  ].join('\n')
  assert.equal(parseSha256Sums(conflicted, 'DS-Bot-0.3.11-android.apk'), null)
  assert.equal(parseGitHubDigest(`sha256:${VALID_SHA.toUpperCase()}`), VALID_SHA)
  assert.equal(parseGitHubDigest('md5:1234'), null)
})

test('parseReleaseMirrorUrl and stripDownloadTable match release-notes.mjs format', () => {
  const body = [
    '<!-- downloads -->',
    '## Download / 下载',
    '',
    '| System / 系统 | Download / 下载 | Size / 大小 |',
    '|---|---|---|',
    '| Android (phone app / 手机 App) | DS-Bot-0.3.11-android.apk: [Mirror / 国内镜像](https://dl.dsbot.app/DS-Bot-0.3.11-android.apk) · [GitHub](https://github.com/Fei-Craft/DS-Bot/releases/download/v0.3.11/DS-Bot-0.3.11-android.apk) | 61 MB |',
    '<!-- /downloads -->',
    '',
    '### Added',
    '- Android auto-update',
  ].join('\n')

  assert.equal(parseReleaseMirrorUrl(body, 'DS-Bot-0.3.11-android.apk'), 'https://dl.dsbot.app/DS-Bot-0.3.11-android.apk')
  assert.equal(parseReleaseMirrorUrl(body, 'DS-Bot-0.3.12-android.apk'), null)
  assert.equal(stripDownloadTable(body), '### Added\n- Android auto-update')
  assert.equal(normalizeMirrorBase('https://dl.dsbot.app///'), 'https://dl.dsbot.app')
  assert.equal(normalizeMirrorBase('http://insecure.example.com'), null)
  assert.equal(normalizeMirrorBase(''), '')
  assert.equal(formatMegabytes(61 * 1024 * 1024), '61 MB')
})

test('checkAndroidUpdate verifies SHA256SUMS, prefers mirror URLs, ignores prereleases for stable installs', async () => {
  const apkName = androidApkName('0.3.11')
  const releases = [
    {
      tag_name: 'v0.4.0-rc.1',
      draft: false,
      prerelease: true,
      assets: [{ name: androidApkName('0.4.0-rc.1'), browser_download_url: 'https://github.com/Fei-Craft/DS-Bot/releases/download/v0.4.0-rc.1/DS-Bot-0.4.0-rc.1-android.apk', digest: `sha256:${OTHER_SHA}` }],
    },
    {
      tag_name: 'v0.3.11',
      draft: false,
      prerelease: false,
      html_url: 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.3.11',
      body: `<!-- downloads -->\n| Android | ${apkName}: [Mirror / 国内镜像](https://mirror.test/${apkName}) · [GitHub](https://github.com/x) | 61 MB |\n<!-- /downloads -->\n\n### Fixed\n- Faster sync`,
      assets: [
        { name: apkName, browser_download_url: `https://github.com/Fei-Craft/DS-Bot/releases/download/v0.3.11/${apkName}`, size: 62_000_000, digest: `sha256:${VALID_SHA}` },
        { name: 'SHA256SUMS.txt', browser_download_url: 'https://github.com/Fei-Craft/DS-Bot/releases/download/v0.3.11/SHA256SUMS.txt' },
      ],
    },
  ]

  const fetchMock: typeof globalThis.fetch = async (url) => {
    const target = String(url)
    if (target.includes('api.github.com')) {
      return new Response(JSON.stringify(releases), { status: 200, headers: { etag: '"etag-1"' } })
    }
    if (target.endsWith('SHA256SUMS.txt')) {
      return new Response(`${VALID_SHA}  ${apkName}\n`, { status: 200 })
    }
    return new Response('', { status: 404 })
  }

  const res = await checkAndroidUpdate({ currentVersion: '0.3.10', fetch: fetchMock })
  assert.equal(res.status, 'available')
  assert.equal(res.etag, '"etag-1"')
  assert.equal(res.release.version, '0.3.11')
  assert.equal(res.release.sha256, VALID_SHA)
  assert.deepEqual(res.release.downloadUrls, [
    `https://mirror.test/${apkName}`,
    `https://github.com/Fei-Craft/DS-Bot/releases/download/v0.3.11/${apkName}`,
  ])
  assert.equal(res.release.notes, '### Fixed\n- Faster sync')

  // Current version already up to date ignores prereleases.
  const current = await checkAndroidUpdate({ currentVersion: '0.3.11', fetch: fetchMock })
  assert.equal(current.status, 'up-to-date')

  // Prerelease install DOES see newer prerelease.
  const pre = await checkAndroidUpdate({ currentVersion: '0.4.0-rc.0', fetch: fetchMock })
  assert.equal(pre.status, 'available')
  assert.equal(pre.release.version, '0.4.0-rc.1')
})

test('checkAndroidUpdate refuses updates with missing or conflicting SHA-256', async () => {
  const apkName = androidApkName('0.3.11')
  const mismatchedFetch: typeof globalThis.fetch = async (url) => {
    if (String(url).includes('api.github.com')) {
      return new Response(JSON.stringify([{
        tag_name: 'v0.3.11',
        draft: false,
        prerelease: false,
        assets: [
          { name: apkName, browser_download_url: `https://github.com/x/${apkName}`, digest: `sha256:${VALID_SHA}` },
          { name: 'SHA256SUMS.txt', browser_download_url: 'https://github.com/x/SHA256SUMS.txt' },
        ],
      }]), { status: 200 })
    }
    return new Response(`${OTHER_SHA}  ${apkName}\n`, { status: 200 })
  }
  await assert.rejects(checkAndroidUpdate({ currentVersion: '0.3.10', fetch: mismatchedFetch }), /checksum mismatch/i)

  const noShaFetch: typeof globalThis.fetch = async () => new Response(JSON.stringify([{
    tag_name: 'v0.3.11',
    draft: false,
    prerelease: false,
    assets: [{ name: apkName, browser_download_url: `https://github.com/x/${apkName}` }],
  }]), { status: 200 })
  await assert.rejects(checkAndroidUpdate({ currentVersion: '0.3.10', fetch: noShaFetch }), /SHA-256/)
})

test('checkAndroidUpdate falls back to releases/latest on API rate limit and supports custom mirror manifest', async () => {
  const apkName = androidApkName('0.3.12')
  const requests: string[] = []
  const rateLimitedFetch: typeof globalThis.fetch = async (url) => {
    const target = String(url)
    requests.push(target)
    if (target.includes('api.github.com')) return new Response('rate limit', { status: 403 })
    if (target.endsWith('/releases/latest')) {
      const resp = new Response('', { status: 200 })
      Object.defineProperty(resp, 'url', { value: 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.3.12' })
      return resp
    }
    if (target.endsWith('SHA256SUMS.txt')) return new Response(`${VALID_SHA}  ${apkName}\n`, { status: 200 })
    return new Response('', { status: 404 })
  }
  const fallback = await checkAndroidUpdate({ currentVersion: '0.3.10', fetch: rateLimitedFetch })
  assert.equal(fallback.status, 'available')
  assert.equal(fallback.release.version, '0.3.12')
  assert.equal(fallback.release.sha256, VALID_SHA)
  assert.deepEqual(requests, [
    'https://api.github.com/repos/Fei-Craft/DS-Bot/releases?per_page=100',
    'https://github.com/Fei-Craft/DS-Bot/releases/latest',
    'https://github.com/Fei-Craft/DS-Bot/releases/download/v0.3.12/SHA256SUMS.txt',
  ])
  assert.deepEqual(fallback.release.downloadUrls, [
    `https://github.com/Fei-Craft/DS-Bot/releases/download/v0.3.12/${apkName}`,
  ])

  // Custom mirror manifest works even when GitHub is completely unreachable.
  const mirrorOnlyFetch: typeof globalThis.fetch = async (url) => {
    const target = String(url)
    if (target === 'https://cn.mirror.test/ds-bot/latest-android.json') {
      return new Response(JSON.stringify({
        version: '0.3.15',
        sha256: VALID_SHA,
        size: 60_000_000,
        notes: 'Mirror release',
      }), { status: 200 })
    }
    throw new Error('GitHub unreachable')
  }
  const fromMirror = await checkAndroidUpdate({
    currentVersion: '0.3.10',
    customMirror: 'https://cn.mirror.test/ds-bot',
    fetch: mirrorOnlyFetch,
  })
  assert.equal(fromMirror.status, 'available')
  assert.equal(fromMirror.release.version, '0.3.15')
  assert.equal(fromMirror.release.downloadUrls[0], 'https://cn.mirror.test/ds-bot/DS-Bot-0.3.15-android.apk')
})

test('checkAndroidUpdate rejects insecure HTTP redirects during metadata fetch', async () => {
  const downgradeFetch: typeof globalThis.fetch = async () => {
    const resp = new Response('[]', { status: 200 })
    Object.defineProperty(resp, 'url', { value: 'http://downgrade.example/releases' })
    return resp
  }
  await assert.rejects(
    checkAndroidUpdate({ currentVersion: '0.3.10', fetch: downgradeFetch }),
    /insecure address/i,
  )
})

test('channel switching allows stable->alpha opt-in and same-core stable promotion when returning to stable', async () => {
  assert.equal(isEligibleVersion('0.4.10-alpha.6', '0.4.10-alpha.5', 'stable'), false)
  assert.equal(isEligibleVersion('0.4.11-alpha.1', '0.4.10', 'stable'), false)
  assert.equal(isEligibleVersion('0.4.10-alpha.6', '0.4.10', 'stable'), false)
  assert.equal(isEligibleVersion('0.4.7-alpha.1', '0.4.6', 'stable'), false)
  assert.equal(isEligibleVersion('0.4.7-alpha.1', '0.4.6', 'alpha'), true)
  // Standard SemVer: 0.4.10-alpha.5 < 0.4.10, so same-core stable promotion is an upgrade.
  assert.equal(isEligibleVersion('0.4.10', '0.4.10-alpha.5', 'stable'), true)
  assert.equal(isEligibleVersion('0.4.10', '0.4.10-alpha.5', 'alpha'), true)
  assert.equal(isEligibleVersion('0.4.7', '0.4.7-alpha.3', 'alpha'), true)
  assert.equal(isEligibleVersion('0.4.7', '0.4.7-alpha.3', 'stable'), true)
  assert.equal(isEligibleVersion('0.4.8', '0.4.7-alpha.3', 'stable'), true)
  assert.equal(isEligibleVersion('0.4.10-alpha.6', '0.4.10-alpha.5', 'alpha'), true)
  assert.equal(isEligibleVersion('0.4.11-alpha.1', '0.4.10-alpha.5', 'alpha'), true)
  assert.equal(isEligibleVersion('0.4.11', '0.4.10-alpha.5', 'alpha'), true)
  assert.equal(isEligibleVersion('0.4.11-alpha.1', '0.4.10', 'alpha'), true)
  assert.equal(isEligibleVersion('0.4.10-alpha.6', '0.4.10', 'alpha'), false)
  assert.equal(isEligibleVersion('0.4.10-alpha.4', '0.4.10-alpha.5', 'alpha'), false)
  assert.equal(isEligibleVersion('0.4.9', '0.4.10-alpha.5', 'stable'), false)
  assert.equal(isEligibleVersion('0.4.9', '0.4.10-alpha.5', 'alpha'), false)
  assert.equal(isEligibleVersion('0.4.10', '0.4.10', 'stable'), false)
  assert.equal(isEligibleVersion('0.4.10', '0.4.10', 'alpha'), false)

  const releases = [
    {
      tag_name: 'v0.4.8-alpha.1',
      prerelease: true,
      html_url: 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.4.8-alpha.1',
      assets: [
        { name: androidApkName('0.4.8-alpha.1'), browser_download_url: 'https://github.com/Fei-Craft/DS-Bot/releases/download/v0.4.8-alpha.1/DS-Bot-0.4.8-alpha.1-android.apk', size: 50_000_000, digest: `sha256:${VALID_SHA}` },
      ],
    },
    {
      tag_name: 'v0.4.7',
      prerelease: false,
      html_url: 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.4.7',
      assets: [
        { name: androidApkName('0.4.7'), browser_download_url: 'https://github.com/Fei-Craft/DS-Bot/releases/download/v0.4.7/DS-Bot-0.4.7-android.apk', size: 50_000_000, digest: `sha256:${VALID_SHA}` },
      ],
    },
  ]
  const mockFetch: typeof globalThis.fetch = async () => new Response(JSON.stringify(releases), { status: 200 })

  const optedIn = await checkAndroidUpdate({ currentVersion: '0.4.6', channel: 'alpha', fetch: mockFetch })
  assert.equal(optedIn.status, 'available')
  assert.equal(optedIn.release.version, '0.4.8-alpha.1')

  // Returning to stable from 0.4.7-alpha.3 now lands on the same-core stable 0.4.7
  // (the newer 0.4.8-alpha.1 prerelease is ignored on the stable channel).
  const promoted = await checkAndroidUpdate({ currentVersion: '0.4.7-alpha.3', channel: 'stable', fetch: mockFetch })
  assert.equal(promoted.status, 'available')
  assert.equal(promoted.release.version, '0.4.7')

  // Mirror manifest on alpha channel checks both alpha-android.json and latest-android.json
  // instead of returning up-to-date early when alpha-android.json lags behind a newer stable.
  const mirrorLagFetch: typeof globalThis.fetch = async (url) => {
    const target = String(url)
    if (target === 'https://cn.mirror.test/ds-bot/alpha-android.json') {
      return new Response(JSON.stringify({ version: '0.4.8-alpha.2', sha256: VALID_SHA }), { status: 200 })
    }
    if (target === 'https://cn.mirror.test/ds-bot/latest-android.json') {
      return new Response(JSON.stringify({ version: '0.4.9', sha256: VALID_SHA }), { status: 200 })
    }
    throw new Error(`unexpected fetch: ${target}`)
  }
  const mirrorPickedStable = await checkAndroidUpdate({
    currentVersion: '0.4.8-alpha.2',
    channel: 'alpha',
    customMirror: 'https://cn.mirror.test/ds-bot',
    fetch: mirrorLagFetch,
  })
  assert.equal(mirrorPickedStable.status, 'available')
  assert.equal(mirrorPickedStable.release.version, '0.4.9')

  // Stable channel falls back to /releases/latest when 100 prereleases fill page 1.
  const page1Prereleases = Array.from({ length: 100 }, (_, i) => ({
    tag_name: `v0.4.9-alpha.${i + 1}`,
    prerelease: true,
    assets: [],
  }))
  const stableLatest = {
    tag_name: 'v0.4.8',
    prerelease: false,
    html_url: 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.4.8',
    assets: [
      { name: androidApkName('0.4.8'), browser_download_url: 'https://github.com/Fei-Craft/DS-Bot/releases/download/v0.4.8/DS-Bot-0.4.8-android.apk', size: 50_000_000, digest: `sha256:${VALID_SHA}` },
    ],
  }
  const seenUrls: string[] = []
  const starvedFetch: typeof globalThis.fetch = async (url) => {
    seenUrls.push(String(url))
    if (String(url).endsWith('/releases/latest')) return new Response(JSON.stringify(stableLatest), { status: 200 })
    return new Response(JSON.stringify(page1Prereleases), { status: 200 })
  }
  const unstarved = await checkAndroidUpdate({ currentVersion: '0.4.7', channel: 'stable', fetch: starvedFetch })
  assert.equal(unstarved.status, 'available')
  assert.equal(unstarved.release.version, '0.4.8')
  assert.deepEqual(seenUrls, [
    'https://api.github.com/repos/Fei-Craft/DS-Bot/releases?per_page=100',
    'https://api.github.com/repos/Fei-Craft/DS-Bot/releases/latest',
  ])

  // Alpha channel also falls back to /releases/latest when 100 page-1 entries lack Android APKs.
  const alphaSeenUrls: string[] = []
  const alphaStarvedFetch: typeof globalThis.fetch = async (url) => {
    alphaSeenUrls.push(String(url))
    if (String(url).endsWith('/releases/latest')) return new Response(JSON.stringify(stableLatest), { status: 200 })
    return new Response(JSON.stringify(page1Prereleases), { status: 200 })
  }
  const alphaUnstarved = await checkAndroidUpdate({ currentVersion: '0.4.7', channel: 'alpha', fetch: alphaStarvedFetch })
  assert.equal(alphaUnstarved.status, 'available')
  assert.equal(alphaUnstarved.release.version, '0.4.8')
  assert.deepEqual(alphaSeenUrls, [
    'https://api.github.com/repos/Fei-Craft/DS-Bot/releases?per_page=100',
    'https://api.github.com/repos/Fei-Craft/DS-Bot/releases/latest',
  ])

  // If the secondary /releases/latest fallback fails transiently, must NOT return page 1's ETag
  // (otherwise subsequent checks receive 304 Not Modified and never retry /releases/latest).
  const transientFallbackFailFetch: typeof globalThis.fetch = async (url) => {
    if (String(url).endsWith('/releases/latest')) return new Response('service unavailable', { status: 503 })
    return new Response(JSON.stringify(page1Prereleases), { status: 200, headers: { etag: 'W/"page1-etag"' } })
  }
  const transientResult = await checkAndroidUpdate({ currentVersion: '0.4.7', channel: 'alpha', fetch: transientFallbackFailFetch })
  assert.equal(transientResult.status, 'up-to-date')
  assert.equal(transientResult.etag, undefined)

  // Two-check regression: when the 100-entry /releases/latest fallback runs, page 1's ETag must
  // be unconditionally cleared even when /releases/latest succeeds, so a subsequent automatic
  // check does not get 304 Not Modified on an unchanged page 1 and miss delayed APK uploads or
  // off-page /releases/latest pointer updates.
  const page1Etag = 'W/"full-page1-unchanged"'
  let latestPayload: Record<string, unknown> = {
    tag_name: 'v0.4.8',
    prerelease: false,
    html_url: 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.4.8',
    assets: [], // APK upload not finished yet on check 1
  }
  const seenIfNoneMatch: Array<string | null> = []
  const twoCheckFetch: typeof globalThis.fetch = async (url, init) => {
    const target = String(url)
    if (target.endsWith('/releases/latest')) {
      return new Response(JSON.stringify(latestPayload), { status: 200 })
    }
    const headers = new Headers(init?.headers)
    const inm = headers.get('if-none-match')
    seenIfNoneMatch.push(inm)
    if (inm === page1Etag) {
      return new Response(null, { status: 304, headers: { etag: page1Etag } })
    }
    return new Response(JSON.stringify(page1Prereleases), { status: 200, headers: { etag: page1Etag } })
  }

  const check1 = await checkAndroidUpdate({ currentVersion: '0.4.7', channel: 'alpha', fetch: twoCheckFetch })
  assert.equal(check1.status, 'up-to-date')
  assert.equal(check1.etag, undefined, 'fallback check must clear page-1 ETag even when /releases/latest returns 200 without an APK')

  // Delayed APK finishes uploading to v0.4.8 while page 1 stays identical.
  latestPayload = stableLatest
  const check2 = await checkAndroidUpdate({
    currentVersion: '0.4.7',
    channel: 'alpha',
    etag: check1.etag,
    fetch: twoCheckFetch,
  })
  assert.equal(check2.status, 'available')
  assert.equal(check2.release.version, '0.4.8')
  assert.equal(check2.etag, undefined, 'fallback check must also clear page-1 ETag when /releases/latest finds an APK')

  // Later, maintainer moves off-page /releases/latest to v0.4.9 while page 1 stays identical.
  latestPayload = {
    tag_name: 'v0.4.9',
    prerelease: false,
    html_url: 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.4.9',
    assets: [
      { name: androidApkName('0.4.9'), browser_download_url: 'https://github.com/Fei-Craft/DS-Bot/releases/download/v0.4.9/DS-Bot-0.4.9-android.apk', size: 52_000_000, digest: `sha256:${VALID_SHA}` },
    ],
  }
  const check3 = await checkAndroidUpdate({
    currentVersion: '0.4.7',
    channel: 'alpha',
    etag: check2.etag,
    fetch: twoCheckFetch,
  })
  assert.equal(check3.status, 'available')
  assert.equal(check3.release.version, '0.4.9')
  assert.equal(check3.etag, undefined)
  assert.deepEqual(seenIfNoneMatch, [null, null, null])

  // Alpha channel: 100 eligible prereleases WITH valid APKs on page 1 (up to 0.4.14-alpha.101)
  // must STILL consult /releases/latest and unconditionally clear page-1 ETag, so off-page 0.4.14 wins.
  const page1ValidAlphas = Array.from({ length: 100 }, (_, i) => {
    const v = `0.4.14-alpha.${101 - i}`
    return {
      tag_name: `v${v}`,
      prerelease: true,
      html_url: `https://github.com/Fei-Craft/DS-Bot/releases/tag/v${v}`,
      assets: [
        { name: androidApkName(v), browser_download_url: `https://github.com/Fei-Craft/DS-Bot/releases/download/v${v}/${androidApkName(v)}`, size: 50_000_000, digest: `sha256:${VALID_SHA}` },
      ],
    }
  })
  const offPageStable0414 = {
    tag_name: 'v0.4.14',
    prerelease: false,
    html_url: 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.4.14',
    assets: [
      { name: androidApkName('0.4.14'), browser_download_url: `https://github.com/Fei-Craft/DS-Bot/releases/download/v0.4.14/${androidApkName('0.4.14')}`, size: 52_000_000, digest: `sha256:${VALID_SHA}` },
    ],
  }
  const alphaFullUrls: string[] = []
  let alphaLatestPayload: Record<string, unknown> = {
    tag_name: 'v0.4.14',
    prerelease: false,
    html_url: 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.4.14',
    assets: [], // APK not yet uploaded on first check
  }
  const alphaFullFetch: typeof globalThis.fetch = async (url, init) => {
    const target = String(url)
    alphaFullUrls.push(target)
    if (target.endsWith('/releases/latest')) {
      return new Response(JSON.stringify(alphaLatestPayload), { status: 200 })
    }
    const inm = new Headers(init?.headers).get('if-none-match')
    if (inm === 'W/"alpha-100-etag"') return new Response(null, { status: 304 })
    return new Response(JSON.stringify(page1ValidAlphas), { status: 200, headers: { etag: 'W/"alpha-100-etag"' } })
  }
  const alphaCheck1 = await checkAndroidUpdate({ currentVersion: '0.4.14-alpha.1', channel: 'alpha', fetch: alphaFullFetch })
  assert.equal(alphaCheck1.status, 'available')
  assert.equal(alphaCheck1.release.version, '0.4.14-alpha.101')
  assert.equal(alphaCheck1.etag, undefined, 'entering /releases/latest fallback must clear page-1 ETag even when a page-1 alpha won')

  alphaLatestPayload = offPageStable0414
  const alphaCheck2 = await checkAndroidUpdate({ currentVersion: '0.4.14-alpha.1', channel: 'alpha', etag: alphaCheck1.etag, fetch: alphaFullFetch })
  assert.equal(alphaCheck2.status, 'available')
  assert.equal(alphaCheck2.release.version, '0.4.14')
  assert.equal(alphaCheck2.etag, undefined)
  assert.deepEqual(alphaFullUrls, [
    'https://api.github.com/repos/Fei-Craft/DS-Bot/releases?per_page=100',
    'https://api.github.com/repos/Fei-Craft/DS-Bot/releases/latest',
    'https://api.github.com/repos/Fei-Craft/DS-Bot/releases?per_page=100',
    'https://api.github.com/repos/Fei-Craft/DS-Bot/releases/latest',
  ])

  // Stable channel: non-HTTPS APK URL on page-1 stable 0.4.13 must NOT block /releases/latest fallback to 0.4.14.
  const badStable0413 = {
    tag_name: 'v0.4.13',
    prerelease: false,
    html_url: 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.4.13',
    assets: [
      { name: androidApkName('0.4.13'), browser_download_url: `http://insecure.example/${androidApkName('0.4.13')}`, size: 50_000_000, digest: `sha256:${VALID_SHA}` },
    ],
  }
  const pageWithBadStable = [badStable0413, ...page1Prereleases.slice(0, 99)]
  const insecureUrls: string[] = []
  const insecureStableFetch: typeof globalThis.fetch = async (url) => {
    const target = String(url)
    insecureUrls.push(target)
    if (target.endsWith('/releases/latest')) return new Response(JSON.stringify(offPageStable0414), { status: 200 })
    return new Response(JSON.stringify(pageWithBadStable), { status: 200, headers: { etag: 'W/"bad-stable"' } })
  }
  const rescuedStable = await checkAndroidUpdate({ currentVersion: '0.4.12', channel: 'stable', fetch: insecureStableFetch })
  assert.equal(rescuedStable.status, 'available')
  assert.equal(rescuedStable.release.version, '0.4.14')
  assert.equal(rescuedStable.etag, undefined)
  assert.deepEqual(insecureUrls, [
    'https://api.github.com/repos/Fei-Craft/DS-Bot/releases?per_page=100',
    'https://api.github.com/repos/Fei-Craft/DS-Bot/releases/latest',
  ])

  // Stable channel: HTTPS APK on page-1 stable 0.4.13 lacking digest with only non-HTTPS SHA256SUMS.txt
  // must NOT block /releases/latest fallback to off-page verified 0.4.14.
  const noChecksumStable0413 = {
    tag_name: 'v0.4.13',
    prerelease: false,
    html_url: 'https://github.com/Fei-Craft/DS-Bot/releases/tag/v0.4.13',
    assets: [
      { name: androidApkName('0.4.13'), browser_download_url: `https://github.com/Fei-Craft/DS-Bot/releases/download/v0.4.13/${androidApkName('0.4.13')}`, size: 50_000_000 },
      { name: 'SHA256SUMS.txt', browser_download_url: 'http://insecure.example/SHA256SUMS.txt', size: 128 },
    ],
  }
  const pageWithUnverifiedStable = [noChecksumStable0413, ...page1Prereleases.slice(0, 99)]
  const unverifiedUrls: string[] = []
  const unverifiedStableFetch: typeof globalThis.fetch = async (url) => {
    const target = String(url)
    unverifiedUrls.push(target)
    if (target.endsWith('/releases/latest')) return new Response(JSON.stringify(offPageStable0414), { status: 200 })
    return new Response(JSON.stringify(pageWithUnverifiedStable), { status: 200, headers: { etag: 'W/"unverified-stable"' } })
  }
  const rescuedFromUnverified = await checkAndroidUpdate({ currentVersion: '0.4.12', channel: 'stable', fetch: unverifiedStableFetch })
  assert.equal(rescuedFromUnverified.status, 'available')
  assert.equal(rescuedFromUnverified.release.version, '0.4.14')
  assert.equal(rescuedFromUnverified.etag, undefined)
  assert.deepEqual(unverifiedUrls, [
    'https://api.github.com/repos/Fei-Craft/DS-Bot/releases?per_page=100',
    'https://api.github.com/repos/Fei-Craft/DS-Bot/releases/latest',
  ])
})
