import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { withLogTail } from '../src/host-process.mjs'
import { redactor } from '../src/logs.mjs'
import {
  DEFAULT_PROXY_PREFS,
  isLoopbackHost,
  isMetadataHost,
  matchesBypass,
  parseAuthority,
  parsePacProxyList,
  parseProxyUrl,
  readEnvProxyConfig,
  readProxyPrefs,
  redactProxyUrl,
  toChromiumProxyConfig,
  validateProxyPrefs,
  writeProxyPrefs,
} from '../src/proxy-prefs.mjs'

test('parseProxyUrl normalizes supported schemes, bare host:port, IPv6, and credentials', () => {
  assert.deepEqual(parseProxyUrl('127.0.0.1:7890'), {
    normalized: 'http://127.0.0.1:7890',
    protocol: 'http:',
    type: 'http',
    host: '127.0.0.1',
    port: 7890,
    username: '',
    password: '',
  })
  assert.deepEqual(parseProxyUrl('socks5://alice:s3cret@127.0.0.1:1080'), {
    normalized: 'socks5://alice:s3cret@127.0.0.1:1080',
    protocol: 'socks5:',
    type: 'socks5',
    host: '127.0.0.1',
    port: 1080,
    username: 'alice',
    password: 's3cret',
  })
  assert.equal(parseProxyUrl('socks5h://[::1]:7891').normalized, 'socks5h://[::1]:7891')
  assert.equal(parseProxyUrl('socks4a://127.0.0.1:1080').type, 'socks4')
  assert.equal(parseProxyUrl('https://proxy.example.com').port, 443)

  for (const bad of ['', '   ', 'ftp://127.0.0.1:21', 'http://127.0.0.1:7890/path', 'http://127.0.0.1:7890?a=1', 'http://127.0.0.1:99999', 'http://127.0.0.1:7890\nfoo']) {
    assert.throws(() => parseProxyUrl(bad), `expected rejection for ${JSON.stringify(bad)}`)
  }
})

test('validateProxyPrefs and read/writeProxyPrefs round-trip atomically and preserve saved URL', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-proxy-prefs-'))
  try {
    const file = join(dir, 'proxy-prefs.json')
    assert.deepEqual(readProxyPrefs(file), DEFAULT_PROXY_PREFS)

    const savedCustom = writeProxyPrefs(file, { mode: 'custom', url: '127.0.0.1:7890', bypass: 'localhost, .corp.local' })
    assert.deepEqual(savedCustom, { mode: 'custom', url: 'http://127.0.0.1:7890', bypass: 'localhost, .corp.local' })
    assert.deepEqual(readProxyPrefs(file), savedCustom)

    // Switching to direct preserves a previously valid custom URL so toggling back is effortless.
    const savedDirect = writeProxyPrefs(file, { mode: 'direct', url: savedCustom.url, bypass: savedCustom.bypass })
    assert.deepEqual(savedDirect, { mode: 'direct', url: 'http://127.0.0.1:7890', bypass: 'localhost, .corp.local' })

    // Invalid custom URL is rejected without corrupting disk state.
    assert.throws(() => writeProxyPrefs(file, { mode: 'custom', url: 'not-a-valid-url://bad', bypass: '' }))
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), savedDirect)

    // Corrupt JSON on disk falls back safely to system mode.
    writeFileSync(file, '{broken json')
    assert.deepEqual(readProxyPrefs(file), DEFAULT_PROXY_PREFS)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('isLoopbackHost and matchesBypass cover loopback, wildcards, suffixes, ports, and IPv4 CIDR', () => {
  assert.equal(isLoopbackHost('localhost'), true)
  assert.equal(isLoopbackHost('foo.localhost'), true)
  assert.equal(isLoopbackHost('127.0.0.1'), true)
  assert.equal(isLoopbackHost('127.9.8.7'), true)
  assert.equal(isLoopbackHost('::1'), true)
  assert.equal(isLoopbackHost('[::1]'), true)
  assert.equal(isLoopbackHost('::1%lo0'), true)
  assert.equal(isLoopbackHost('[::1%lo0]'), true)
  assert.equal(isLoopbackHost('::ffff:127.0.0.1'), true)
  assert.equal(isLoopbackHost('::ffff:127.0.0.1%en0'), true)
  assert.equal(isLoopbackHost('::ffff:0:127.0.0.1%en0'), true)
  assert.equal(isLoopbackHost('example.com%lo0'), false)
  assert.equal(isLoopbackHost('127.1'), true)
  assert.equal(isLoopbackHost('2130706433'), true)
  assert.equal(isLoopbackHost('0x7f000001'), true)
  assert.equal(isLoopbackHost('0:0:0:0:0:0:0:1'), true)
  assert.equal(isLoopbackHost('::0:1'), true)
  assert.equal(isLoopbackHost('::ffff:0:7f00:1'), true)
  assert.equal(isLoopbackHost('0:0:0:0:0:0:0:0'), true)
  assert.equal(isLoopbackHost('api.openai.com'), false)

  for (const metaHost of [
    '169.254.169.254',
    '169.254.0.1',
    '168.63.129.16',
    '100.100.100.200',
    'metadata.google.internal',
    'metadata.google.internal.',
    '::ffff:169.254.169.254',
    '0::ffff:169.254.169.254',
    '::169.254.169.254',
    '::ffff:0:169.254.169.254',
    '::ffff:0:a9fe:a9fe',
    '::ffff:0:168.63.129.16',
    '::100.100.100.200',
    'fd00:ec2::254',
    'fd00:0ec2:0:0:0:0:0:254',
    'fe80::1',
    'fe80:0000::1%en0',
    'febf::1',
    '64:ff9b::a9fe:a9fe',
    '64:ff9b::169.254.169.254',
    '0064:ff9b:0:0:0:0:a9fe:a9fe',
    '64:ff9b::6464:64c8',
    '64:ff9b::a83f:8110',
    '64:ff9b:1::a9fe:a9fe',
    '64:ff9b:1::169.254.169.254',
    '64:ff9b:1::6464:64c8',
    '64:ff9b:1::a83f:8110',
    '64:ff9b:1:1:2:3:a9fe:a9fe',
    '64:ff9b:1:1:a9:fea9:fe00::',
    '64:ff9b:1:1:64:6464:c800::',
    '64:ff9b:1:a9fe:a9:fe00::',
    '64:ff9b:1:01a9:00fe:a9fe::',
    '64:ff9b:1:01a8:003f:8110::',
  ]) {
    assert.equal(isMetadataHost(metaHost), true, `expected metadata block for ${metaHost}`)
  }
  for (const safeHost of [
    '93.184.216.34',
    'fec0::1',
    'fd00:ec2::255',
    '::ffff:0:93.184.216.34',
    '64:ff9b::0808:0808',
    '64:ff9b::8.8.8.8',
    '64:ff9b:1::0808:0808',
    '64:ff9b:1::10.0.0.1',
    '64:ff9b:1:1:08:0808:0800::',
    '64:ff9b:1:0808:08:0800::',
    '64:ff9b:1:0108:0008:0808::',
    '64:ff9b:1:1:1a9:fea9:fe00::',
    '64:ff9b:2::a9fe:a9fe',
    '64:ff9b::1:a9fe:a9fe',
    'example.com',
  ]) {
    assert.equal(isMetadataHost(safeHost), false, `expected safe host for ${safeHost}`)
  }
  assert.deepEqual(parseAuthority('127.1:8080'), { host: '127.0.0.1', port: 8080 })
  assert.deepEqual(parseAuthority('2130706433:8080'), { host: '127.0.0.1', port: 8080 })
  assert.deepEqual(parseAuthority('[0:0:0:0:0:0:0:1]:8080'), { host: '::1', port: 8080 })
  assert.deepEqual(parseAuthority('example.com:80'), { host: 'example.com', port: 80 })
  assert.deepEqual(parseAuthority('[::1]:80'), { host: '::1', port: 80 })
  assert.equal(parseAuthority('example.com'), null)
  assert.equal(parseAuthority('::1'), null)
  assert.deepEqual(parsePacProxyList('PROXY proxy.corp:80; DIRECT'), [
    { type: 'http', host: 'proxy.corp', port: 80, username: '', password: '' },
    { type: 'direct' },
  ])

  assert.equal(matchesBypass('127.0.0.1', 3080, ''), true)
  assert.equal(matchesBypass('api.corp.local', 443, '.corp.local, 10.0.0.0/8, *.internal.net:8443'), true)
  assert.equal(matchesBypass('corp.local', 443, '.corp.local'), true)
  assert.equal(matchesBypass('10.23.45.6', 80, '10.0.0.0/8'), true)
  assert.equal(matchesBypass('11.23.45.6', 80, '10.0.0.0/8'), false)
  assert.equal(matchesBypass('svc.internal.net', 8443, '*.internal.net:8443'), true)
  assert.equal(matchesBypass('svc.internal.net', 443, '*.internal.net:8443'), false)
  assert.equal(matchesBypass('intranet', 80, '<local>'), true)
  assert.equal(matchesBypass('api.openai.com', 443, '<local>'), false)
  assert.equal(matchesBypass('api.openai.com', 443, '*'), true)
})

test('parsePacProxyList parses Chromium resolveProxy directives and fallback chains', () => {
  assert.deepEqual(parsePacProxyList('DIRECT'), [{ type: 'direct' }])
  assert.deepEqual(parsePacProxyList(''), [{ type: 'direct' }])
  assert.deepEqual(parsePacProxyList('PROXY 127.0.0.1:7890; SOCKS5 [::1]:1080; HTTPS corp.proxy:443; DIRECT'), [
    { type: 'http', host: '127.0.0.1', port: 7890, username: '', password: '' },
    { type: 'socks5', host: '::1', port: 1080, username: '', password: '' },
    { type: 'https', host: 'corp.proxy', port: 443, username: '', password: '' },
    { type: 'direct' },
  ])
})

test('toChromiumProxyConfig strips credentials into auth and always bypasses loopback', () => {
  assert.deepEqual(toChromiumProxyConfig({ mode: 'system', url: '', bypass: '' }), { config: { mode: 'system' }, auth: null })
  assert.deepEqual(toChromiumProxyConfig({ mode: 'direct', url: '', bypass: '' }), { config: { mode: 'direct' }, auth: null })

  const customHttp = toChromiumProxyConfig({ mode: 'custom', url: 'http://user:pw@127.0.0.1:7890', bypass: '.corp.local' })
  assert.deepEqual(customHttp, {
    config: {
      mode: 'fixed_servers',
      proxyRules: 'http=127.0.0.1:7890;https=127.0.0.1:7890',
      proxyBypassRules: '<local>,localhost,127.0.0.1,[::1],.corp.local',
    },
    auth: { host: '127.0.0.1', port: 7890, username: 'user', password: 'pw' },
  })

  const customSocks = toChromiumProxyConfig({ mode: 'custom', url: 'socks5://127.0.0.1:1080', bypass: '' })
  assert.equal(customSocks.config.proxyRules, 'socks5://127.0.0.1:1080')
  assert.equal(customSocks.auth, null)
})

test('readEnvProxyConfig honors process env over dotenv and supports SOCKS ALL_PROXY', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-proxy-env-'))
  try {
    const dotEnv = join(dir, '.env')
    writeFileSync(dotEnv, 'HTTPS_PROXY=http://127.0.0.1:8888\nNO_PROXY=.internal\n')
    const fromDotEnv = readEnvProxyConfig({}, dotEnv)
    assert.equal(fromDotEnv.https?.normalized, 'http://127.0.0.1:8888')
    assert.equal(fromDotEnv.noProxy, '.internal')

    const fromEnv = readEnvProxyConfig({ all_proxy: 'socks5://127.0.0.1:7891' }, dotEnv)
    assert.equal(fromEnv.http?.normalized, 'socks5://127.0.0.1:7891')
    assert.equal(fromEnv.https?.normalized, 'http://127.0.0.1:8888')

    const fromEnvOverride = readEnvProxyConfig({ HTTPS_PROXY: 'http://127.0.0.1:9999' }, dotEnv)
    assert.equal(fromEnvOverride.https?.normalized, 'http://127.0.0.1:9999')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('redactProxyUrl and log redactor hide embedded proxy credentials', () => {
  assert.equal(redactProxyUrl('http://dsbot:secret123@127.0.0.1:7890'), 'http://<hidden>@127.0.0.1:7890')
  const redact = redactor({ home: '/Users/alice', platform: 'darwin' })
  assert.equal(
    redact('HTTP_PROXY=http://dsbot:secret123@127.0.0.1:7890 socks5://bob:pw@proxy:1080'),
    'HTTP_PROXY=http://<hidden>@127.0.0.1:7890 socks5://<hidden>@proxy:1080',
  )
  assert.equal(
    withLogTail('Host failed', 'HTTP_PROXY=http://dsbot:secret123@127.0.0.1:7890/?token=abc'),
    'Host failed:\nHTTP_PROXY=http://<hidden>@127.0.0.1:7890/?token=<hidden>',
  )
})
