import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { handleRequest } from '../src/index.js'
import {
  ERROR_SOURCES,
  FEATURES,
  IM_PLATFORMS,
  LOCAL_AGENTS,
  MAX_MODEL_USAGE_CALLS,
  MAX_MODEL_USAGE_UNITS,
  PROVIDERS,
  SAFE_ERROR_CODES,
  SAFE_ERROR_NAMES,
  SAFE_WHERE,
  THEMES,
  validatePayload,
} from '../src/validate.js'

const NOW = Date.parse('2026-11-25T12:00:00Z')
const UUID = '11111111-2222-4333-8444-555555555555'

function makeDaily(overrides = {}) {
  return {
    schema_v: 1,
    type: 'daily',
    anon_id: UUID,
    day: '2026-11-25',
    app_version: '0.3.10',
    dsh_version: '0.2.2-rc.5',
    surface: 'desktop',
    os: 'darwin 24',
    arch: 'arm64',
    locale: 'zh',
    is_first_day: true,
    bot_count_bucket: '2-3',
    group_count_bucket: '1-2',
    turns_bucket: '6-20',
    connectors_count_bucket: '1-2',
    theme: 'deepseek',
    layout: 'bubble',
    providers_used: ['deepseek-official', 'custom'],
    local_agents_used: ['claude-code'],
    features_active: ['group_chat', 'memory_recall'],
    im_platforms: ['telegram'],
    ...overrides,
  }
}

function makeError(overrides = {}) {
  return {
    schema_v: 1,
    type: 'error',
    anon_id: UUID,
    day: '2026-11-25',
    app_version: '0.3.10',
    dsh_version: '0.2.2-rc.5',
    surface: 'desktop',
    os: 'darwin 24',
    arch: 'arm64',
    source: 'host',
    error_name: 'TypeError',
    error_code: 'ENOENT',
    where: 'turns',
    stack_frames: ['ds-bot/src/host/turns.js:412:15'],
    fingerprint: '0123456789abcdef',
    count: 2,
    ...overrides,
  }
}

function mockDb() {
  const calls = []
  return {
    calls,
    prepare(sql) {
      return {
        bind(...args) {
          return {
            sql,
            args,
            async run() {
              calls.push({ sql, args })
              return { success: true }
            },
          }
        },
      }
    },
    async batch(stmts) {
      const results = []
      for (const stmt of stmts) results.push(await stmt.run())
      return results
    },
  }
}

test('accepts valid daily summary and normalizes sorted arrays', () => {
  const res = validatePayload(makeDaily({ providers_used: ['custom', 'deepseek-official', 'custom'] }), NOW)
  assert.equal(res.ok, true)
  assert.deepEqual(res.value.providers_used, ['custom', 'deepseek-official'])
})

test('rejects unknown fields on both daily and error payloads', () => {
  assert.equal(validatePayload(makeDaily({ ip: '192.0.2.1' }), NOW).ok, false)
  assert.equal(validatePayload(makeError({ message: 'ENOENT /Users/<user>/secret.pdf' }), NOW).ok, false)
})

test('rejects absolute paths, function names, non-source files, and traversal in stack frames', () => {
  assert.equal(validatePayload(makeError({ stack_frames: ['/Users/<user>/ds-bot/src/host/turns.js:10:1'] }), NOW).ok, false)
  assert.equal(validatePayload(makeError({ stack_frames: ['C:\\Users\\<user>\\ds-bot\\src\\host\\turns.js:10:1'] }), NOW).ok, false)
  assert.equal(validatePayload(makeError({ stack_frames: ['ds-bot/../secrets.json:1:1'] }), NOW).ok, false)
  assert.equal(validatePayload(makeError({ stack_frames: ['secretFn @ ds-bot/src/host/turns.js:10:1'] }), NOW).ok, false)
  assert.equal(validatePayload(makeError({ stack_frames: ['ds-bot/src/host/secret.pdf:1:1'] }), NOW).ok, false)
})

test('rejects unknown providers, features, error names, error codes, where values, or out-of-range days', () => {
  assert.equal(validatePayload(makeDaily({ providers_used: ['my-private-llm.corp'] }), NOW).ok, false)
  assert.equal(validatePayload(makeDaily({ features_active: ['private-plugin-name'] }), NOW).ok, false)
  assert.equal(validatePayload(makeDaily({ day: '2026-10-01' }), NOW).ok, false)
  assert.equal(validatePayload(makeError({ where: 'secretgroupname' }), NOW).ok, false)
  assert.equal(validatePayload(makeError({ error_name: 'ArbitraryCustomError' }), NOW).ok, false)
  assert.equal(validatePayload(makeError({ error_code: 'LEAKED_IDENTIFIER' }), NOW).ok, false)
  assert.equal(validatePayload(makeError({ error_code: 'HTTP_502' }), NOW).ok, true)
  assert.equal(validatePayload(makeError({ error_code: 'bot/refused' }), NOW).ok, true)
  assert.equal(validatePayload(makeError({ error_code: 'SERVER' }), NOW).ok, true)
  assert.equal(validatePayload(makeError({ error_code: 'gateway/internal' }), NOW).ok, true)
})

test('handleRequest stores daily and error payloads without touching client IP headers', async () => {
  const db = mockDb()
  const headers = {
    'content-type': 'application/json',
    'cf-connecting-ip': '203.0.113.9',
    'user-agent': 'SecretAgent/1.0',
  }
  const r1 = await handleRequest(new Request('https://telemetry.dsbot.app/v1/collect', {
    method: 'POST', headers, body: JSON.stringify(makeDaily()),
  }), { DB: db }, NOW)
  assert.equal(r1.status, 204)

  const r2 = await handleRequest(new Request('https://telemetry.dsbot.app/v1/collect', {
    method: 'POST', headers, body: JSON.stringify(makeError()),
  }), { DB: db }, NOW)
  assert.equal(r2.status, 204)

  assert.equal(db.calls.length, 2)
  const serialized = JSON.stringify(db.calls)
  assert.equal(serialized.includes('203.0.113.9'), false)
  assert.equal(serialized.includes('SecretAgent'), false)
})

test('handleRequest enforces size cap, content-type, method, and healthz', async () => {
  const db = mockDb()
  const health = await handleRequest(new Request('https://telemetry.dsbot.app/healthz'), { DB: db }, NOW)
  assert.equal(health.status, 200)

  const oversized = await handleRequest(new Request('https://telemetry.dsbot.app/v1/collect', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pad: 'a'.repeat(9000) }),
  }), { DB: db }, NOW)
  assert.equal(oversized.status, 413)

  const wrongMethod = await handleRequest(new Request('https://telemetry.dsbot.app/v1/collect', { method: 'GET' }), { DB: db }, NOW)
  assert.equal(wrongMethod.status, 405)

  const crossOrigin = await handleRequest(new Request('https://telemetry.dsbot.app/v1/collect', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
    body: JSON.stringify(makeDaily()),
  }), { DB: db }, NOW)
  assert.equal(crossOrigin.status, 403)
})

test('rejected invalid payloads do not exhaust the write rate limit', async () => {
  const db = mockDb()
  const windowNow = NOW + 120_000
  for (let i = 0; i < 650; i++) {
    const bad = await handleRequest(new Request('https://telemetry.dsbot.app/v1/collect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bad: true }),
    }), { DB: db }, windowNow)
    assert.equal(bad.status, 400)
  }
  const ok = await handleRequest(new Request('https://telemetry.dsbot.app/v1/collect', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(makeDaily()),
  }), { DB: db }, windowNow)
  assert.equal(ok.status, 204)
  assert.equal(db.calls.length, 1)
})

test('accepts valid prev_day settlement and writes update + daily_model_usage without inserting new daily_pings row', async () => {
  const db = mockDb()
  const payload = makeDaily({
    day: '2026-11-25',
    prev_day: {
      day: '2026-11-24',
      turns_bucket: '21-50',
      model_usage: [
        { provider: 'openai', in_10k: 5, cr_10k: 2, cw_10k: 0, out_10k: 1, calls: 12 },
        { provider: 'deepseek-official', in_10k: 18, cr_10k: 90, cw_10k: 0, out_10k: 4, calls: 42 },
        { provider: 'local-agent', in_10k: 3, cr_10k: 1, cw_10k: 0, out_10k: 1, calls: 6 },
      ],
    },
  })
  const validated = validatePayload(payload, NOW)
  assert.equal(validated.ok, true)
  assert.deepEqual(
    validated.value.prev_day.model_usage.map(row => row.provider),
    ['deepseek-official', 'local-agent', 'openai'],
  )

  const res = await handleRequest(new Request('https://telemetry.dsbot.app/v1/collect', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }), { DB: db }, NOW)
  assert.equal(res.status, 204)

  // 1 INSERT daily_pings (today) + 1 UPDATE daily_pings (prev_day turns) + 1 DELETE + 3 INSERT daily_model_usage
  assert.equal(db.calls.length, 6)
  assert.match(db.calls[0].sql, /INSERT INTO daily_pings/)
  assert.match(db.calls[1].sql, /^UPDATE daily_pings SET turns_bucket = \? WHERE day = \? AND anon_id = \?$/)
  assert.deepEqual(db.calls[1].args, ['21-50', '2026-11-24', UUID])
  assert.match(db.calls[2].sql, /^DELETE FROM daily_model_usage WHERE day = \? AND anon_id = \?$/)
  assert.match(db.calls[3].sql, /INSERT INTO daily_model_usage/)
})

test('rejects invalid prev_day payloads: cross-month, wrong day, unknown/duplicate provider, out-of-range, empty, extra keys', () => {
  // Cross-month (Dec 1 trying to settle Nov 30) must be rejected to protect monthly anon_id rotation.
  const dec1Now = Date.parse('2026-12-01T12:00:00Z')
  assert.equal(validatePayload(makeDaily({
    day: '2026-12-01',
    prev_day: { day: '2026-11-30', turns_bucket: '1-5', model_usage: [] },
  }), dec1Now).ok, false)

  // Wrong day (2 days ago or same day)
  assert.equal(validatePayload(makeDaily({
    day: '2026-11-25',
    prev_day: { day: '2026-11-23', turns_bucket: '1-5', model_usage: [] },
  }), NOW).ok, false)
  assert.equal(validatePayload(makeDaily({
    day: '2026-11-25',
    prev_day: { day: '2026-11-25', turns_bucket: '1-5', model_usage: [] },
  }), NOW).ok, false)

  // Unknown provider or model name leak
  assert.equal(validatePayload(makeDaily({
    prev_day: {
      day: '2026-11-24',
      turns_bucket: '1-5',
      model_usage: [{ provider: 'internal-corp-gateway', in_10k: 1, cr_10k: 0, cw_10k: 0, out_10k: 0, calls: 1 }],
    },
  }), NOW).ok, false)
  assert.equal(validatePayload(makeDaily({
    prev_day: {
      day: '2026-11-24',
      turns_bucket: '1-5',
      model_usage: [{ provider: 'openai', model: 'gpt-5', in_10k: 1, cr_10k: 0, cw_10k: 0, out_10k: 0, calls: 1 }],
    },
  }), NOW).ok, false)

  // Duplicate provider
  assert.equal(validatePayload(makeDaily({
    prev_day: {
      day: '2026-11-24',
      turns_bucket: '1-5',
      model_usage: [
        { provider: 'openai', in_10k: 1, cr_10k: 0, cw_10k: 0, out_10k: 0, calls: 1 },
        { provider: 'openai', in_10k: 2, cr_10k: 0, cw_10k: 0, out_10k: 0, calls: 1 },
      ],
    },
  }), NOW).ok, false)

  // Negative, float, oversized, all-zero, extra key
  assert.equal(validatePayload(makeDaily({
    prev_day: {
      day: '2026-11-24',
      turns_bucket: '1-5',
      model_usage: [{ provider: 'openai', in_10k: -1, cr_10k: 0, cw_10k: 0, out_10k: 0, calls: 1 }],
    },
  }), NOW).ok, false)
  assert.equal(validatePayload(makeDaily({
    prev_day: {
      day: '2026-11-24',
      turns_bucket: '1-5',
      model_usage: [{ provider: 'openai', in_10k: 1.5, cr_10k: 0, cw_10k: 0, out_10k: 0, calls: 1 }],
    },
  }), NOW).ok, false)
  assert.equal(validatePayload(makeDaily({
    prev_day: {
      day: '2026-11-24',
      turns_bucket: '1-5',
      model_usage: [{ provider: 'openai', in_10k: MAX_MODEL_USAGE_UNITS + 1, cr_10k: 0, cw_10k: 0, out_10k: 0, calls: 1 }],
    },
  }), NOW).ok, false)
  assert.equal(validatePayload(makeDaily({
    prev_day: {
      day: '2026-11-24',
      turns_bucket: '1-5',
      model_usage: [{ provider: 'openai', in_10k: 0, cr_10k: 0, cw_10k: 0, out_10k: 0, calls: 0 }],
    },
  }), NOW).ok, false)
  assert.equal(validatePayload(makeDaily({
    prev_day: { day: '2026-11-24', turns_bucket: '1-5', model_usage: [], extra: 1 },
  }), NOW).ok, false)
})

test('worker allowlists cover every enum emitted by ds-bot host telemetry', () => {
  const clientSrc = readFileSync(new URL('../../ds-bot/src/host/telemetry.js', import.meta.url), 'utf8')
  const extractSet = (name) => {
    const match = clientSrc.match(new RegExp(`const\\s+${name}\\s*=\\s*new Set\\(\\[([\\s\\S]*?)\\]\\)`))
    assert.ok(match, `expected ${name} in ds-bot/src/host/telemetry.js`)
    return [...match[1].matchAll(/'([^']+)'/g)].map(m => m[1])
  }
  const pairs = [
    ['KNOWN_PROVIDERS', PROVIDERS],
    ['KNOWN_LOCAL_AGENTS', LOCAL_AGENTS],
    ['KNOWN_THEMES', THEMES],
    ['KNOWN_IM', IM_PLATFORMS],
    ['KNOWN_FEATURES', FEATURES],
    ['ERROR_SOURCES', ERROR_SOURCES],
    ['SAFE_ERROR_NAMES', SAFE_ERROR_NAMES],
    ['SAFE_ERROR_CODES', SAFE_ERROR_CODES],
    ['SAFE_WHERE', SAFE_WHERE],
  ]
  for (const [clientName, workerSet] of pairs) {
    const missing = extractSet(clientName).filter(item => !workerSet.has(item))
    assert.deepEqual(missing, [], `${clientName} entries missing from telemetry/src/validate.js`)
  }
  const extractConst = (name) => {
    const match = clientSrc.match(new RegExp(`const\\s+${name}\\s*=\\s*([0-9_]+)`))
    assert.ok(match, `expected ${name} in ds-bot/src/host/telemetry.js`)
    return Number(match[1].replaceAll('_', ''))
  }
  assert.ok(extractConst('MAX_MODEL_USAGE_UNITS') <= MAX_MODEL_USAGE_UNITS)
  assert.ok(extractConst('MAX_MODEL_USAGE_CALLS') <= MAX_MODEL_USAGE_CALLS)
  // Every built-in directory provider must map to a canonical entry in BOTH client KNOWN_PROVIDERS and worker PROVIDERS.
  const presetsSrc = readFileSync(new URL('../../ds-bot/src/host/provider-presets.js', import.meta.url), 'utf8')
  const metaBlock = presetsSrc.match(/export const PROVIDER_DIRECTORY_META = Object\.freeze\(\{([\s\S]*?)\n\}\)/)
  assert.ok(metaBlock, 'expected PROVIDER_DIRECTORY_META in ds-bot/src/host/provider-presets.js')
  const aliasMatch = clientSrc.match(/const PROVIDER_ALIASES = new Map\(\[([\s\S]*?)\]\)/)
  assert.ok(aliasMatch, 'expected PROVIDER_ALIASES in ds-bot/src/host/telemetry.js')
  const aliases = new Map([...aliasMatch[1].matchAll(/\[\s*'([^']+)'\s*,\s*'([^']+)'\s*\]/g)].map(m => [m[1], m[2]]))
  const clientProviders = new Set(extractSet('KNOWN_PROVIDERS'))
  const metaIds = [...metaBlock[1].matchAll(/^\s{2}(?:'([^']+)'|([a-z0-9-]+)):\s*meta\(/gm)].map(m => m[1] ?? m[2])
  assert.ok(metaIds.length > 20, 'expected PROVIDER_DIRECTORY_META entries')
  const missingFromClient = metaIds.filter(id => !clientProviders.has(aliases.get(id) ?? id))
  assert.deepEqual(missingFromClient, [], 'PROVIDER_DIRECTORY_META entries missing from ds-bot KNOWN_PROVIDERS')
  const unmapped = metaIds.filter(id => !PROVIDERS.has(aliases.get(id) ?? id))
  assert.deepEqual(unmapped, [], 'PROVIDER_DIRECTORY_META entries missing from telemetry/src/validate.js')
  assert.equal(validatePayload(makeDaily({
    providers_used: ['modelgo', 'qwen-cn', 'openai-chatgpt', 'xai-plan', 'github-copilot', 'nvidia'],
    prev_day: {
      day: '2026-11-24',
      turns_bucket: '1-5',
      model_usage: [
        { provider: 'modelgo', in_10k: 2, cr_10k: 2_500_000, cw_10k: 0, out_10k: 1, calls: 250_000 },
        { provider: 'github-copilot', in_10k: 10, cr_10k: MAX_MODEL_USAGE_UNITS, cw_10k: 0, out_10k: 2, calls: MAX_MODEL_USAGE_CALLS },
      ],
    },
  }), NOW).ok, true)
  assert.equal(validatePayload(makeDaily({
    prev_day: {
      day: '2026-11-24',
      turns_bucket: '1-5',
      model_usage: [{ provider: 'openai', in_10k: 1, cr_10k: 0, cw_10k: 0, out_10k: 0, calls: MAX_MODEL_USAGE_CALLS + 1 }],
    },
  }), NOW).ok, false)
})
