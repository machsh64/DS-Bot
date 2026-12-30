import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { loadKoffiModule } from '../src/host/koffi.js'
import {
  ANTIGRAVITY_STAGED_MARKER,
  QuotaProbes,
  createWinSystemDirectoryProbe,
  defaultAntigravityStagingRoot,
  flushStagedHomesOnExit,
  parseClaudeRateLimitEvent,
  parseClaudeUsageResponse,
  parseCodexRateLimits,
  pendingStagedHomeCount,
  probeAntigravityQuota,
  probeClaudeQuota,
  probeCodexQuota,
  probeGrokQuota,
  probeStagedProcessStart,
  resetQuotaLatches,
  sweepOrphanStagedAntigravityHomes,
  tryCleanupStagedHomeOnce,
} from '../src/host/local-agents/quota.js'

function fakeCli(t, name, body) {
  const dir = mkdtempSync(join(tmpdir(), `dsbot-quota-${name}-`))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const script = join(dir, `${name}.mjs`)
  writeFileSync(script, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 })
  if (process.platform !== 'win32') return { dir, script, path: script }
  const path = `${script}.cmd`
  writeFileSync(path, `@ECHO off\r\n"${process.execPath}" "${script}" %*\r\n`)
  return { dir, script, path }
}

async function reapChild(child, timeoutMs = 2_000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.off('exit', onExit)
      resolve()
    }, timeoutMs)
    const onExit = () => {
      clearTimeout(timer)
      resolve()
    }
    child.once('exit', onExit)
    try {
      child.kill('SIGKILL')
    } catch {
      clearTimeout(timer)
      child.off('exit', onExit)
      resolve()
    }
  })
}

async function reapDetachedProcess(pid, timeoutMs = 2_000) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return
  if (process.platform !== 'win32') {
    try { process.kill(-pid, 'SIGKILL') } catch {}
  }
  try { process.kill(pid, 'SIGKILL') } catch {}
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch {
      return
    }
    await new Promise(resolve => setTimeout(resolve, 15))
  }
}

function fakeAgy(t, body) {
  return fakeCli(t, 'agy', `import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
assert.deepEqual(process.argv.slice(2), ['-p', '/usage', '--output-format', 'json'])
assert.equal(process.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true')
${body}`)
}

test('Antigravity quota keeps real zero distinct from disabled and unknown windows', async t => {
  const reset = '2026-12-01T08:00:00Z'
  const resp = {
    conversation_id: '', num_turns: 0,
    command: { data: { groups: [
      { label: 'Weekly', description: 'Models', window: 'weekly', remaining_fraction: 0, reset_time: reset },
      { label: 'Short', window: '5h', remaining_fraction: 0.5, reset_time: '1970-01-01T00:00:00Z', disabled: true },
      { window: '5h', remaining_fraction: null, reset_time: 0 },
      { window: '5h', remaining_fraction: '0.5', reset_time: 'invalid' },
      { window: 'weekly', remaining_fraction: 2, reset_time: '1969-12-31T23:59:59Z' },
    ] } },
  }
  const { path } = fakeAgy(t, `console.log(JSON.stringify(${JSON.stringify(resp)}))`)
  const view = await probeAntigravityQuota(path)
  assert.equal(view.status, 'ok')
  assert.deepEqual(view.groups[0], {
    label: 'Weekly', description: 'Models',
    windows: [{ window: 'weekly', remainingFraction: 0, resetAt: Date.parse(reset), disabled: false }],
  })
  assert.deepEqual(view.groups[1], {
    label: 'Short', description: null,
    windows: [{ window: '5h', remainingFraction: null, resetAt: null, disabled: true }],
  })
  for (const group of view.groups.slice(2)) {
    assert.equal(group.windows[0].remainingFraction, null)
    assert.equal(group.windows[0].resetAt, null)
    assert.equal(group.windows[0].disabled, false)
  }
})

test('Antigravity quota puts weekly and five-hour windows in the same model group', async t => {
  const fixture = readFileSync(new URL('./fixtures/antigravity-quota.json', import.meta.url), 'utf8')
  const { path } = fakeAgy(t, `console.log(${JSON.stringify(fixture)})`)
  assert.deepEqual(await probeAntigravityQuota(path), {
    status: 'ok',
    source: 'cli',
    groups: [
      { label: 'Gemini Pro', description: 'Pro models', windows: [
        { window: 'weekly', remainingFraction: 0, resetAt: Date.parse('2026-12-08T08:00:00Z'), disabled: false },
        { window: '5h', remainingFraction: null, resetAt: null, disabled: true },
      ] },
      { label: 'Gemini Flash', description: 'Flash models', windows: [
        { window: '5h', remainingFraction: 0.75, resetAt: null, disabled: false },
      ] },
    ],
  })
})

test('Antigravity >= 1.5.22 prefers `usage --json` and never falls back to `-p /usage` on unknown command', async t => {
  t.after(() => resetQuotaLatches())
  const resp = {
    status: 'SUCCESS',
    command: { name: 'usage', data: { groups: [{ name: 'Gemini', buckets: [{ window: '5h', remaining_fraction: 0.8 }] }] } },
  }
  const { path } = fakeCli(t, 'agy-sub', `import assert from 'node:assert/strict'
assert.deepEqual(process.argv.slice(2), ['usage', '--json'])
console.log(JSON.stringify(${JSON.stringify(resp)}))`)
  const view = await probeAntigravityQuota(path, { version: 'agy 1.5.22' })
  assert.equal(view.status, 'ok')
  assert.equal(view.groups[0].windows[0].remainingFraction, 0.8)

  const unknown = fakeCli(t, 'agy-unknown', `import { appendFileSync } from 'node:fs'
appendFileSync(new URL('./calls', import.meta.url), process.argv.slice(2).join(' ') + '\\n')
console.error('error: unexpected argument "usage"')
process.exit(2)`)
  assert.deepEqual(await probeAntigravityQuota(unknown.path, { version: 'agy 1.5.22' }), { status: 'unsupported', unsupportedReason: 'version' })
  assert.deepEqual(await probeAntigravityQuota(unknown.path, { version: 'agy 1.5.22' }), { status: 'unsupported', unsupportedReason: 'version' })
  assert.equal(readFileSync(join(unknown.dir, 'calls'), 'utf8').trim(), 'usage --json')
})

test('Antigravity latches unsupported if a CLI turns /usage into a billed model turn', async t => {
  t.after(() => resetQuotaLatches())
  const { dir, path } = fakeCli(t, 'agy-turn', `import { appendFileSync } from 'node:fs'
appendFileSync(new URL('./runs', import.meta.url), '1\\n')
console.log(JSON.stringify({ conversation_id: 'c1', num_turns: 1, response: 'hello' }))`)
  assert.deepEqual(await probeAntigravityQuota(path), { status: 'unsupported', unsupportedReason: 'version' })
  assert.deepEqual(await probeAntigravityQuota(path), { status: 'unsupported', unsupportedReason: 'version' })
  assert.equal(readFileSync(join(dir, 'runs'), 'utf8').trim().split('\n').length, 1)
})

test('Antigravity quota keeps nested groups separate from each other and flat entries', async t => {
  const reset = '2030-06-01T12:00:00Z'
  const groups = [
    { name: 'Example', description: 'First plan', buckets: [
      { window: 'weekly', remaining_fraction: 0, reset_time: reset },
      { window: '5h', disabled: true, remaining_fraction: 0.5 },
    ] },
    { label: 'Example', window: 'weekly', remaining_fraction: 1 },
    { name: 'Example', description: 'Second plan', buckets: [
      { window: '5h', remaining_fraction: 0.25, reset_time: '1970-01-01T00:00:00Z' },
    ] },
    { label: 'Example', description: 'Legacy plan', window: '5h' },
  ]
  const { path } = fakeAgy(t, `console.log(JSON.stringify(${JSON.stringify({ command: { data: { groups } } })}))`)
  assert.deepEqual(await probeAntigravityQuota(path), {
    status: 'ok',
    source: 'cli',
    groups: [
      { label: 'Example', description: 'First plan', windows: [
        { window: 'weekly', remainingFraction: 0, resetAt: Date.parse(reset), disabled: false },
        { window: '5h', remainingFraction: null, resetAt: null, disabled: true },
      ] },
      { label: 'Example', description: 'Legacy plan', windows: [
        { window: 'weekly', remainingFraction: 1, resetAt: null, disabled: false },
        { window: '5h', remainingFraction: null, resetAt: null, disabled: false },
      ] },
      { label: 'Example', description: 'Second plan', windows: [
        { window: '5h', remainingFraction: 0.25, resetAt: null, disabled: false },
      ] },
    ],
  })
})

test('Antigravity quota rejects malformed buckets even when the group has a window', async t => {
  for (const buckets of [null, {}, [{ window: 'weekly' }, { window: ' ' }]]) {
    const groups = [{ name: 'Example', window: '5h', buckets }]
    const { path } = fakeAgy(t, `console.log(JSON.stringify(${JSON.stringify({ command: { data: { groups } } })}))`)
    assert.deepEqual(await probeAntigravityQuota(path), { status: 'error', error: 'invalid-response' })
  }
})

test('Antigravity quota does not return raw CLI output on failure', async t => {
  const invalid = fakeAgy(t, 'console.log("not a quota response")')
  const failed = fakeAgy(t, 'console.error("raw CLI error"); process.exit(1)')
  assert.deepEqual(await probeAntigravityQuota(invalid.path), { status: 'error', error: 'invalid-response' })
  assert.deepEqual(await probeAntigravityQuota(failed.path), { status: 'error', error: 'probe-failed' })
})

test('Antigravity quota times out and reaps the CLI', async t => {
  const { dir, path } = fakeAgy(t, `writeFileSync(new URL('./pid', import.meta.url), String(process.pid))
process.on('SIGTERM', () => {})
setInterval(() => {}, 1000)`)
  assert.deepEqual(await probeAntigravityQuota(path, { timeoutMs: 2000 }), { status: 'error', error: 'timeout' })
  const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'))
  // On Windows the timeout can return while taskkill is still reaping the CLI.
  await t.waitFor(
    () => assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `CLI PID ${pid} should have exited`),
    { timeout: 5_000 },
  )
})

test('Codex quota parser maps primary/secondary windows and ignores non-main sub-limits', () => {
  const res = parseCodexRateLimits({
    rateLimits: {
      limitId: 'codex_spark',
      primary: { usedPercent: 90, windowDurationMins: 300, resetsAt: 1_796_000_000 },
    },
    rateLimitsByLimitId: {
      codex_spark: { limitId: 'codex_spark', primary: { usedPercent: 90, windowDurationMins: 300 } },
      codex: {
        limitId: 'codex',
        planType: 'plus',
        primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_796_000_000 },
        secondary: { usedPercent: 60, windowDurationMins: 10080, resetsAt: 1_796_500_000 },
      },
    },
  })
  assert.equal(res.status, 'ok')
  assert.equal(res.planType, 'plus')
  assert.deepEqual(res.groups, [{
    label: null,
    description: null,
    windows: [
      { window: '5h', remainingFraction: 0.75, resetAt: 1_796_000_000_000, disabled: false },
      { window: 'weekly', remainingFraction: 0.4, resetAt: 1_796_500_000_000, disabled: false },
    ],
  }])
  assert.equal(parseCodexRateLimits({ limitId: 'codex_spark', primary: { usedPercent: 80 } }, { ignoreNonMain: true }), null)

  // Arbitrary windowDurationMins preserve actual duration instead of forcing `5h`.
  const customDur = parseCodexRateLimits({
    rateLimits: {
      limitId: 'codex',
      primary: { usedPercent: 10, windowDurationMins: 60 },
      secondary: { usedPercent: 20, windowDurationMins: 1440 },
    },
  })
  assert.deepEqual(customDur.groups[0].windows.map(w => w.window), ['1h', '1d'])
})

test('Codex quota probe speaks read-only app-server RPC and reuses live peer first', async t => {
  const live = await probeCodexQuota('/nonexistent', {
    readLive: async () => ({
      rateLimits: { limitId: 'codex', planType: 'team', primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1_796_000_000 } },
    }),
  })
  assert.equal(live.status, 'ok')
  assert.equal(live.planType, 'team')
  assert.equal(live.groups[0].windows[0].remainingFraction, 0.9)

  const { dir, path } = fakeCli(t, 'codex', `import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
assert.deepEqual(process.argv.slice(2), ['-c', 'approval_policy=never', '-c', 'features.plugins=false', 'app-server', '--listen', 'stdio://'])
writeFileSync(new URL('./codex-home', import.meta.url), process.env.CODEX_HOME ?? '')
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }))
  else if (msg.method === 'account/rateLimits/read') {
    console.log(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { rateLimits: { limitId: 'codex', planType: 'plus', primary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1_796_890_527 } } },
    }))
  }
})`)
  const cold = await probeCodexQuota(path, { env: { CODEX_HOME: '/tmp/custom-codex' } })
  assert.equal(cold.status, 'ok')
  assert.equal(cold.planType, 'plus')
  assert.deepEqual(cold.groups[0].windows, [
    { window: 'weekly', remainingFraction: 0.6, resetAt: 1_796_890_527_000, disabled: false },
  ])
  assert.equal(readFileSync(join(dir, 'codex-home'), 'utf8'), '/tmp/custom-codex')
})

test('Claude quota parser and control_request probe map rolling, scoped, spend, and live events', async t => {
  const parsed = parseClaudeUsageResponse({
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 20, resets_at: '2026-12-06T18:00:00Z' },
      seven_day: { utilization: 55, resets_at: '2026-12-12T08:00:00Z' },
      model_scoped: [{ display_name: 'Opus', utilization: 30, resets_at: '2026-12-12T08:00:00Z' }],
      extra_usage: { is_enabled: true, used_credits: 25, monthly_limit: 100 },
    },
  })
  assert.equal(parsed.status, 'ok')
  assert.equal(parsed.groups[0].windows.length, 4)
  assert.equal(parsed.groups[0].windows[0].remainingFraction, 0.8)
  assert.equal(parsed.groups[0].windows[2].label, 'Opus')
  assert.equal(parsed.groups[0].windows[3].label, 'Monthly spend')
  assert.equal(parsed.groups[0].windows[3].remainingFraction, 0.75)

  assert.deepEqual(parseClaudeUsageResponse({ rate_limits_available: false, rate_limits: null }), {
    status: 'unsupported', unsupportedReason: 'api-key',
  })
  assert.deepEqual(parseClaudeUsageResponse({ rate_limits_available: true, rate_limits: null }), {
    status: 'ok', groups: [], source: 'cli',
  })
  const extraWindows = parseClaudeUsageResponse({
    rate_limits_available: true,
    rate_limits: {
      seven_day_opus: { utilization: 10 },
      seven_day_sonnet: { utilization: 25 },
      overage: { utilization: 5 },
    },
  })
  assert.deepEqual(extraWindows.groups[0].windows.map(w => w.label), ['Opus', 'Sonnet', 'Overage'])

  const liveWindows = parseClaudeRateLimitEvent({ rateLimitType: 'five_hour', utilization: 0.35, resetsAt: 1_796_000_000 })
  assert.deepEqual(liveWindows, [{ window: '5h', remainingFraction: 0.65, resetAt: 1_796_000_000_000, disabled: false }])

  // Team/Enterprise unifiedWindows + scoped window types.
  const unifiedLive = parseClaudeRateLimitEvent({
    unifiedWindows: [
      { rateLimitType: 'five_hour', utilization: 0.2, resetsAt: 1_796_000_000 },
      { rateLimitType: 'seven_day_opus', utilization: 0.4, resetsAt: 1_796_500_000 },
      { rateLimitType: 'overage', utilization: 0.1 },
    ],
  })
  assert.equal(unifiedLive.length, 3)
  assert.equal(unifiedLive[1].label, 'Opus')
  assert.equal(unifiedLive[2].label, 'Overage')

  const { path } = fakeCli(t, 'claude', `import assert from 'node:assert/strict'
import { createInterface } from 'node:readline'
assert.ok(process.argv.includes('--no-session-persistence'))
assert.ok(process.argv.includes('--strict-mcp-config'))
assert.ok(process.argv.includes('--setting-sources'))
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.request?.subtype === 'initialize') {
    console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } }))
  } else if (msg.request?.subtype === 'get_usage') {
    console.log(JSON.stringify({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: msg.request_id,
        response: { rate_limits_available: true, rate_limits: { five_hour: { utilization: 15, resets_at: '2026-12-06T18:00:00Z' } } },
      },
    }))
  }
})`)
  const probed = await probeClaudeQuota(path)
  assert.equal(probed.status, 'ok')
  assert.equal(probed.groups[0].windows[0].remainingFraction, 0.85)
})

test('Grok quota probe parses usage JSON and latches unsupported subcommands', async t => {
  t.after(() => resetQuotaLatches())
  const okCli = fakeCli(t, 'grok-ok', `console.log(JSON.stringify({ creditUsagePercent: 35, billingPeriodEnd: '2026-12-13T00:00:00Z', subscriptionTier: 'SuperGrok' }))`)
  const res = await probeGrokQuota(okCli.path)
  assert.equal(res.status, 'ok')
  assert.equal(res.planType, 'SuperGrok')
  assert.equal(res.groups[0].windows[0].remainingFraction, 0.65)

  const oldCli = fakeCli(t, 'grok-old', `console.error('error: unknown command "usage"'); process.exit(2)`)
  assert.deepEqual(await probeGrokQuota(oldCli.path), { status: 'unsupported', unsupportedReason: 'version' })
})

test('QuotaProbes keeps last good reading on transient errors, backs off, and accepts live ingestion', async () => {
  let now = 1_000_000
  const probes = new QuotaProbes(() => now)
  const route = 'local-codex-cli'

  const first = await probes.read(route, {
    probe: async () => ({
      status: 'ok',
      planType: 'plus',
      groups: [{ label: null, description: null, windows: [{ window: '5h', remainingFraction: 0.8, resetAt: now + 3_600_000, disabled: false }] }],
    }),
  })
  assert.equal(first.status, 'ok')
  assert.equal(first.stale, undefined)
  assert.equal(probes.peek(route).fetchedAt, now)

  // Transient error on refresh preserves last good data with stale marker.
  now += 70_000
  let probeCalls = 0
  const stale = await probes.read(route, {
    refresh: true,
    probe: async () => { probeCalls += 1; return { status: 'error', error: 'timeout' } },
  })
  assert.equal(stale.status, 'ok')
  assert.equal(stale.stale, true)
  assert.equal(stale.staleError, 'timeout')
  assert.equal(stale.groups[0].windows[0].remainingFraction, 0.8)
  assert.equal(probeCalls, 1)

  // Backoff suppresses automatic re-probe within 60s.
  now += 30_000
  const backedOff = await probes.read(route, {
    probe: async () => { probeCalls += 1; return { status: 'ok', groups: [] } },
  })
  assert.equal(backedOff.stale, true)
  assert.equal(probeCalls, 1)

  // Live session ingestion immediately updates cache and clears stale state.
  now += 5_000
  const live = probes.ingestLive(route, [{ window: '5h', remainingFraction: 0.72, resetAt: now + 3_000_000, disabled: false }])
  assert.equal(live.status, 'ok')
  assert.equal(live.stale, undefined)
  assert.equal(live.source, 'live')
  assert.equal(probes.peek(route).groups[0].windows[0].remainingFraction, 0.72)

  // Live-ingested reading survives an active probe returning api-key (Claude Team/Enterprise),
  // while explicit sign-out still clears it.
  const keptLive = await probes.read(route, {
    refresh: true,
    probe: async () => ({ status: 'unsupported', unsupportedReason: 'api-key' }),
  })
  assert.equal(keptLive.status, 'ok')
  assert.equal(keptLive.source, 'live')
  assert.equal(keptLive.groups[0].windows[0].remainingFraction, 0.72)

  const signedOut = await probes.read(route, {
    refresh: true,
    probe: async () => ({ status: 'unsupported', unsupportedReason: 'not-signed-in' }),
  })
  assert.equal(signedOut.status, 'unsupported')
  assert.equal(signedOut.unsupportedReason, 'not-signed-in')
})

test('probeGrokQuota passes --leader-socket for isolated profiles and fails closed on symlinked socketDir', async (t) => {
  resetQuotaLatches()
  const cli = fakeCli(t, 'grok-isolated', `
    const args = process.argv.slice(2)
    const idx = args.indexOf('--leader-socket')
    if (args[0] !== 'usage' || idx === -1 || !args[idx + 1]?.endsWith('leader.sock') || !args.includes('--json')) {
      process.stderr.write('bad args: ' + JSON.stringify(args))
      process.exit(1)
    }
    process.stdout.write(JSON.stringify({ creditUsagePercent: 25, subscriptionTier: 'supergrok' }))
  `)
  const socketDir = join(cli.dir, 'sock')
  const okResult = await probeGrokQuota(cli.path, { socketDir })
  assert.equal(okResult.status, 'ok')
  assert.equal(okResult.planType, 'supergrok')
  assert.equal(okResult.groups[0].windows[0].remainingFraction, 0.75)

  if (process.platform !== 'win32') {
    const linkDir = join(cli.dir, 'sock-link')
    symlinkSync(socketDir, linkDir)
    const badResult = await probeGrokQuota(cli.path, { socketDir: linkDir })
    assert.equal(badResult.status, 'error')
    assert.equal(badResult.error, 'probe-failed')
  }
})

test('probeGrokQuota with socketDir rejecting flag does not permanently latch the global binary path', async (t) => {
  resetQuotaLatches()
  const cli = fakeCli(t, 'grok-flag-mismatch', `
    const args = process.argv.slice(2)
    if (args.includes('--leader-socket')) {
      process.stderr.write('unknown option --leader-socket\\n')
      process.exit(2)
    }
    process.stdout.write(JSON.stringify({ creditUsagePercent: 10, subscriptionTier: 'supergrok' }))
  `)
  const socketDir = join(cli.dir, 'sock')
  const profileResult = await probeGrokQuota(cli.path, { socketDir })
  assert.equal(profileResult.status, 'unsupported')
  assert.equal(profileResult.unsupportedReason, 'version')

  // Subsequent global probe of the same binary path must still execute and succeed.
  const globalResult = await probeGrokQuota(cli.path)
  assert.equal(globalResult.status, 'ok')
  assert.equal(globalResult.groups[0].windows[0].remainingFraction, 0.9)
})

// ---------------------------------------------------------------------------
// Antigravity named-profile probes: the token of exactly one account is copied
// into a throwaway staged HOME so `agy usage` reads it and nothing else — never
// the global Keychain account, never another profile, and the real profile
// directory is only ever read, never written.

const AGY_PROFILE_OK = {
  status: 'SUCCESS',
  command: { name: 'usage', data: { groups: [{ name: 'Gemini', buckets: [{ window: '5h', remaining_fraction: 0.8 }] }] } },
}
const AGY_PROFILE_TOKEN = JSON.stringify({
  token: { access_token: 'at-profile', refresh_token: 'rt-profile', token_type: 'Bearer' },
  auth_method: 'oauth-personal',
  id_token_email: 'profile@example.invalid',
})

function agyProfileDir(t, { token = AGY_PROFILE_TOKEN, tokenName = 'antigravity-oauth-token' } = {}) {
  const profileDir = mkdtempSync(join(tmpdir(), 'dsbot-agy-prof-'))
  t.after(() => rmSync(profileDir, { recursive: true, force: true }))
  if (token !== null) {
    mkdirSync(join(profileDir, 'antigravity-acp'), { recursive: true })
    writeFileSync(join(profileDir, 'antigravity-acp', tokenName), token)
  }
  return profileDir
}

// An `agy` double that reports everything the staged environment must prove:
// the forced file-storage flags, an isolated HOME that is NOT the host home,
// and the staged token copy the CLI would read under it.
function capturingAgy(t, body = `console.log(JSON.stringify(${JSON.stringify(AGY_PROFILE_OK)}))`) {
  const cli = fakeCli(t, 'agy-prof', 'PLACEHOLDER')
  const capture = join(cli.dir, 'capture.json')
  writeFileSync(cli.script, `#!/usr/bin/env node
import { writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
const home = (process.platform === 'win32' ? process.env.USERPROFILE : process.env.HOME ?? process.env.USERPROFILE) ?? ''
const report = {
  argv: process.argv.slice(2),
  force: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE ?? null,
  autoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null,
  home,
  hostHome: ${JSON.stringify(process.env.HOME ?? '')},
  token: null,
}
try { report.token = readFileSync(join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'utf8') } catch {}
writeFileSync(${JSON.stringify(capture)}, JSON.stringify(report))
${body}
`, { mode: 0o755 })
  return { ...cli, capture }
}

const readCapture = cli => JSON.parse(readFileSync(cli.capture, 'utf8'))

function assertStagedIsolation(t, capture, profileDir) {
  assert.equal(capture.force, '1', 'the probe must force file token storage so agy never falls back to the OS keychain')
  assert.equal(capture.autoUpdate, 'true')
  assert.ok(capture.home !== '', 'the child must see a staged HOME/USERPROFILE')
  assert.notEqual(capture.home, capture.hostHome, 'the staged HOME must never be the host home')
  assert.notEqual(capture.home, profileDir, 'the staged HOME is a throwaway copy, not the profile directory itself')
  assert.equal(capture.token, AGY_PROFILE_TOKEN, 'the staged copy carries exactly this profile’s token bytes')
  const homeStat = lstatSync(capture.home, { throwIfNoEntry: false })
  assert.equal(homeStat, undefined, 'the staged HOME and the copied credentials must be removed after the probe')
}

test('Antigravity profile probe stages an isolated HOME with only that account’s token copy', async t => {
  const profileDir = agyProfileDir(t)
  const before = readFileSync(join(profileDir, 'antigravity-acp', 'antigravity-oauth-token'), 'utf8')
  const cli = capturingAgy(t)
  const view = await probeAntigravityQuota(cli.path, { profileDir, version: 'agy 1.5.22' })
  assert.equal(view.status, 'ok')
  assert.equal(view.groups[0].windows[0].remainingFraction, 0.8)
  const capture = readCapture(cli)
  assert.deepEqual(capture.argv, ['usage', '--json'])
  assertStagedIsolation(t, capture, profileDir)
  assert.equal(readFileSync(join(profileDir, 'antigravity-acp', 'antigravity-oauth-token'), 'utf8'), before, 'the real profile token must never be modified')
})

test('Antigravity profile probe falls back to the legacy acp_token.json credential file', async t => {
  const profileDir = agyProfileDir(t, { tokenName: 'acp_token.json' })
  const cli = capturingAgy(t)
  const view = await probeAntigravityQuota(cli.path, { profileDir, version: 'agy 1.5.22' })
  assert.equal(view.status, 'ok')
  assert.equal(readCapture(cli).token, AGY_PROFILE_TOKEN)
})

test('Antigravity profile probe without a readable credential never spawns the CLI', async t => {
  const cli = capturingAgy(t)
  for (const [name, make] of [
    ['missing', dir => dir],
    ['a symlink', (dir) => {
      const victim = join(dir, 'victim')
      writeFileSync(victim, AGY_PROFILE_TOKEN)
      rmSync(join(dir, 'antigravity-acp', 'antigravity-oauth-token'))
      symlinkSync(victim, join(dir, 'antigravity-acp', 'antigravity-oauth-token'))
      return dir
    }],
    ['a directory', (dir) => {
      rmSync(join(dir, 'antigravity-acp', 'antigravity-oauth-token'))
      mkdirSync(join(dir, 'antigravity-acp', 'antigravity-oauth-token'))
      return dir
    }],
    ['an empty token', (dir) => {
      writeFileSync(join(dir, 'antigravity-acp', 'antigravity-oauth-token'), '')
      return dir
    }],
    ['an oversized token', (dir) => {
      writeFileSync(join(dir, 'antigravity-acp', 'antigravity-oauth-token'), 'x'.repeat(64 * 1024 + 1))
      return dir
    }],
  ]) {
    const profileDir = agyProfileDir(t, name === 'missing' ? { token: null } : {})
    make(profileDir)
    rmSync(cli.capture, { force: true })
    const view = await probeAntigravityQuota(cli.path, { profileDir, version: 'agy 1.5.22' })
    assert.deepEqual(view, { status: 'unsupported', unsupportedReason: 'not-signed-in' }, `${name} credential must not be probed`)
    assert.equal(existsSync(cli.capture), false, `${name} credential must never spawn the CLI`)
  }
})

test('Antigravity profile probe cleans the staged HOME on CLI failure and on abort', async t => {
  const failing = capturingAgy(t, `console.error('boom'); process.exit(1)`)
  const profileDir = agyProfileDir(t)
  const view = await probeAntigravityQuota(failing.path, { profileDir, version: 'agy 1.5.22' })
  assert.equal(view.status, 'error')
  const failedCapture = readCapture(failing)
  assert.equal(lstatSync(failedCapture.home, { throwIfNoEntry: false }), undefined, 'staged HOME must be cleaned after a CLI failure')
  assert.equal(readFileSync(join(profileDir, 'antigravity-acp', 'antigravity-oauth-token'), 'utf8'), AGY_PROFILE_TOKEN)

  const hanging = capturingAgy(t, 'setInterval(() => {}, 1000)')
  const controller = new AbortController()
  const probe = probeAntigravityQuota(hanging.path, { profileDir, version: 'agy 1.5.22', signal: controller.signal })
  try {
    // Let the child write its capture (and thereby create its staged HOME) before aborting.
    for (let i = 0; i < 100 && !existsSync(hanging.capture); i += 1) await new Promise(resolve => setTimeout(resolve, 25))
    assert.ok(existsSync(hanging.capture), 'the hanging probe should have started and captured its staged HOME')
    controller.abort()
    const abortedView = await probe
    assert.notEqual(abortedView.status, 'ok', 'an aborted probe must not report quota data')
    const abortedCapture = readCapture(hanging)
    await t.waitFor(() => {
      assert.equal(lstatSync(abortedCapture.home, { throwIfNoEntry: false }), undefined, 'staged HOME must be cleaned after an abort')
    }, { timeout: 5_000 })
  } finally {
    controller.abort()
    await probe.catch(() => {})
  }
})

test('Antigravity profile probe times out and still cleans the staged HOME', async t => {
  const hanging = capturingAgy(t, `process.on('SIGTERM', () => {})
setInterval(() => {}, 1000)`)
  const profileDir = agyProfileDir(t)
  const view = await probeAntigravityQuota(hanging.path, { profileDir, version: 'agy 1.5.22', timeoutMs: 2000 })
  assert.deepEqual(view, { status: 'error', error: 'timeout' })
  const capture = readCapture(hanging)
  assert.equal(lstatSync(capture.home, { throwIfNoEntry: false }), undefined, 'staged HOME must be cleaned after a timeout')
})

// ---------------------------------------------------------------------------
// Hardening regressions: symlinked parents, fd-level TOCTOU reads, staged-home
// cleanup retries that never overwrite the probe result, and env pinning.

test('Antigravity profile probe rejects symlinked profile and app directories without spawning', async t => {
  if (process.platform === 'win32') {
    t.skip('symlink creation needs elevated privileges on Windows')
    return
  }
  const cli = capturingAgy(t)
  for (const [name, arrange] of [
    ['antigravity-acp is a symlink', (profileDir) => {
      const real = agyProfileDir(t)
      rmSync(join(profileDir, 'antigravity-acp'), { recursive: true, force: true })
      symlinkSync(join(real, 'antigravity-acp'), join(profileDir, 'antigravity-acp'))
    }],
    ['the profile directory itself is a symlink', (profileDir) => {
      // A shadow tree holding a perfectly valid credential layout — the symlink
      // rejection (not the content checks) is what must stop the probe.
      rmSync(join(profileDir, 'antigravity-acp'), { recursive: true, force: true })
      const shadow = join(profileDir, 'shadow')
      mkdirSync(join(shadow, 'antigravity-acp'), { recursive: true })
      writeFileSync(join(shadow, 'antigravity-acp', 'antigravity-oauth-token'), AGY_PROFILE_TOKEN)
      symlinkSync(shadow, join(profileDir, 'linked'))
    }],
  ]) {
    const profileDir = agyProfileDir(t)
    arrange(profileDir)
    // The symlinked-profile case probes through the link, not the real dir.
    const target = name.startsWith('the profile') ? join(profileDir, 'linked') : profileDir
    rmSync(cli.capture, { force: true })
    const view = await probeAntigravityQuota(cli.path, { profileDir: target, version: 'agy 1.5.22' })
    assert.deepEqual(view, { status: 'unsupported', unsupportedReason: 'not-signed-in' }, `${name} must not be probed`)
    assert.equal(existsSync(cli.capture), false, `${name} must never spawn the CLI`)
  }
})

test('Antigravity profile probe applies the token size cap to the bytes actually read through the fd', async t => {
  // Exactly-at-cap must pass (the pre-read fstat gate uses `size > cap` to reject),
  // one byte over must be rejected before the CLI ever spawns. The fd read loop
  // itself reads at most cap+1 bytes and rejects empty/overflowing content, so a
  // file swapped or grown after the checks still cannot slip a larger token through.
  const cli = capturingAgy(t)
  const exactCap = '{"t":"' + 'x'.repeat(64 * 1024 - 8) + '"}'
  assert.equal(Buffer.byteLength(exactCap), 64 * 1024)
  const profileDir = agyProfileDir(t, { token: exactCap })
  const view = await probeAntigravityQuota(cli.path, { profileDir, version: 'agy 1.5.22' })
  assert.equal(view.status, 'ok')
  assert.equal(readCapture(cli).token, exactCap, 'an exactly-at-cap token is staged byte-for-byte')

  const overCap = exactCap + 'y'
  writeFileSync(join(profileDir, 'antigravity-acp', 'antigravity-oauth-token'), overCap)
  rmSync(cli.capture, { force: true })
  const rejected = await probeAntigravityQuota(cli.path, { profileDir, version: 'agy 1.5.22' })
  assert.deepEqual(rejected, { status: 'unsupported', unsupportedReason: 'not-signed-in' }, 'one byte over the cap must not be probed')
  assert.equal(existsSync(cli.capture), false, 'one byte over the cap must never spawn the CLI')
})

test('Antigravity staged-home cleanup failure never overwrites the probe result and retry finishes cleanup', async t => {
  const cli = capturingAgy(t)
  const profileDir = agyProfileDir(t)
  let tmpHomeRmCalls = 0
  const failingOnce = (target, options) => {
    if (typeof target === 'string' && target.includes('dsb-agy-quota-') && options?.recursive === true) {
      tmpHomeRmCalls += 1
      if (tmpHomeRmCalls === 1) {
        const error = new Error('staged home is busy')
        error.code = 'EBUSY'
        throw error
      }
    }
    return rmSync(target, options)
  }
  const view = await probeAntigravityQuota(cli.path, { profileDir, version: 'agy 1.5.22', cleanupRm: failingOnce })
  assert.equal(view.status, 'ok', 'the original probe result survives a cleanup failure')
  assert.equal(view.groups[0].windows[0].remainingFraction, 0.8)
  const capture = readCapture(cli)
  await t.waitFor(() => {
    assert.equal(lstatSync(capture.home, { throwIfNoEntry: false }), undefined, 'the unref retry loop must finish cleaning the staged HOME')
  }, { timeout: 5_000, interval: 50 })
  assert.ok(tmpHomeRmCalls >= 2, 'cleanup must have been retried after the first EBUSY')
})

test('Antigravity staged HOME pinning removes every case variant of the home variables', async t => {
  const cli = fakeCli(t, 'agy-env', `import { writeFileSync } from 'node:fs'
writeFileSync(new URL('./envcapture.json', import.meta.url), JSON.stringify({
  homeKeys: Object.keys(process.env).filter(key => /^(home|userprofile|homedrive|homepath)$/i.test(key)).sort(),
  home: process.env.HOME ?? null,
  userprofile: process.env.USERPROFILE ?? null,
  homedrive: process.env.HOMEDRIVE ?? null,
  homepath: process.env.HOMEPATH ?? null,
  homeOdd: process.env.hOmE ?? null,
}))
console.log(JSON.stringify(${JSON.stringify(AGY_PROFILE_OK)}))`)
  const profileDir = agyProfileDir(t)
  const polluting = process.platform === 'win32'
    ? { USERPROFILE: 'C:\\evil', UserProfile: 'C:\\evil2', HOMEDRIVE: 'D:', homedrive: 'E:', HOMEPATH: '\\evil', HomePath: '\\evil2' }
    // Case-insensitive extra merging folds variants in INSERTION order: a canonical
    // HOME written before odd-case variants would end up deleted, leaking the
    // attacker's spelling instead of the staged pin.
    : { HOME: '/evil-canonical', hOmE: '/evil', Home: '/evil2' }
  const callerEnv = { ...polluting }
  const view = await probeAntigravityQuota(cli.path, { profileDir, version: 'agy 1.5.22', env: callerEnv })
  assert.equal(view.status, 'ok')
  const report = JSON.parse(readFileSync(join(cli.dir, 'envcapture.json'), 'utf8'))
  const expectedKeys = process.platform === 'win32' ? ['HOMEDRIVE', 'HOMEPATH', 'USERPROFILE'] : ['HOME']
  assert.deepEqual(report.homeKeys, expectedKeys, 'only the canonical home variables reach the child, without case duplicates')
  const pinned = process.platform === 'win32' ? report.userprofile : report.home
  assert.ok(pinned !== null && pinned.includes('dsb-agy-quota-'), 'the canonical home variable is pinned to the staged HOME')
  if (process.platform === 'win32') {
    assert.equal(`${report.homedrive}${report.homepath}`, pinned, 'HOMEDRIVE and HOMEPATH spell the staged HOME, never the host home')
  } else {
    assert.equal(report.homedrive, null, 'HOMEDRIVE must never reach the staged child')
    assert.equal(report.homepath, null, 'HOMEPATH must never reach the staged child')
  }
  if (process.platform !== 'win32') assert.equal(report.homeOdd, null, 'odd-case HOME variants must never reach the staged child')
  // The pin is applied to the child environment only: the caller's object and
  // the host process environment are never mutated.
  assert.deepEqual(callerEnv, polluting)
})

test('Antigravity default-account probe never injects AGY_CLI_FORCE_FILE_TOKEN_STORAGE (preserves OS keychain / Credential Manager)', async t => {
  const cli = capturingAgy(t)
  const previousHostForce = process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE
  process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1'
  t.after(() => {
    if (previousHostForce === undefined) delete process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE
    else process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = previousHostForce
  })

  const defaultView = await probeAntigravityQuota(cli.path, { version: 'agy 1.5.22' })
  assert.equal(defaultView.status, 'ok')
  const defaultCapture = readCapture(cli)
  assert.equal(defaultCapture.force, null, 'default account must not force file token storage or inherit host AGY_* vars')
  assert.equal(defaultCapture.autoUpdate, 'true')
  const expectedHostHome = process.platform === 'win32' ? (process.env.USERPROFILE ?? '') : (process.env.HOME ?? '')
  assert.equal(defaultCapture.home, expectedHostHome, 'default account uses the real user HOME/USERPROFILE')

  // Contrast: a named-profile staged probe always forces file token storage even if
  // caller env carries a conflicting or odd-cased spelling.
  const profileDir = agyProfileDir(t)
  rmSync(cli.capture, { force: true })
  const profileView = await probeAntigravityQuota(cli.path, {
    profileDir,
    version: 'agy 1.5.22',
    env: { agy_cli_force_file_token_storage: '0' },
  })
  assert.equal(profileView.status, 'ok')
  const profileCapture = readCapture(cli)
  assert.equal(profileCapture.force, '1', 'staged profile probe must force file token storage regardless of caller env overrides')
  assertStagedIsolation(t, profileCapture, profileDir)
})

test('Antigravity profile probe rejects a FIFO token without blocking or falling through to legacy files', async t => {
  if (process.platform === 'win32') {
    t.skip('mkfifo is POSIX-only')
    return
  }
  const profileDir = agyProfileDir(t, { token: null })
  const appDir = join(profileDir, 'antigravity-acp')
  mkdirSync(appDir, { recursive: true })
  const fifoPath = join(appDir, 'antigravity-oauth-token')
  execFileSync('mkfifo', [fifoPath])
  // Place a valid fallback beside the FIFO: a present-but-invalid primary file must
  // disqualify the profile rather than silently falling back.
  writeFileSync(join(appDir, 'acp_token.json'), AGY_PROFILE_TOKEN)

  const cli = capturingAgy(t)
  const startedAt = Date.now()
  const view = await probeAntigravityQuota(cli.path, { profileDir, version: 'agy 1.5.22' })
  assert.deepEqual(view, { status: 'unsupported', unsupportedReason: 'not-signed-in' })
  assert.equal(existsSync(cli.capture), false, 'FIFO credential must never spawn the CLI')
  assert.ok(Date.now() - startedAt < 5_000, 'FIFO rejection must return immediately without blocking')
})

test('Antigravity staged HOME enforces owner-only permissions on POSIX and applies icacls ACL fail-closed on Windows', async t => {
  if (process.platform !== 'win32') {
    const cli = fakeCli(t, 'agy-perms', `import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
const home = process.env.HOME
const root = dirname(home)
const marker = join(home, ${JSON.stringify(ANTIGRAVITY_STAGED_MARKER)})
const gemini = join(home, '.gemini')
const cliDir = join(gemini, 'antigravity-cli')
const token = join(cliDir, 'antigravity-oauth-token')
writeFileSync(new URL('./perms.json', import.meta.url), JSON.stringify({
  root,
  home,
  rootMode: statSync(root).mode & 0o777,
  homeMode: statSync(home).mode & 0o777,
  markerMode: statSync(marker).mode & 0o777,
  marker: JSON.parse(readFileSync(marker, 'utf8')),
  geminiMode: statSync(gemini).mode & 0o777,
  cliDirMode: statSync(cliDir).mode & 0o777,
  tokenMode: statSync(token).mode & 0o777,
}))
console.log(JSON.stringify(${JSON.stringify(AGY_PROFILE_OK)}))`)
    const profileDir = agyProfileDir(t)
    const view = await probeAntigravityQuota(cli.path, { profileDir, version: 'agy 1.5.22' })
    assert.equal(view.status, 'ok')
    const perms = JSON.parse(readFileSync(join(cli.dir, 'perms.json'), 'utf8'))
    assert.equal(resolve(perms.root), defaultAntigravityStagingRoot(), 'default staging must live under the dedicated DS Bot staging root, not directly in os.tmpdir()')
    assert.match(basename(perms.home), /^dsb-agy-quota-[1-9]\d{0,9}-(?:s[0-9a-f]{12}-)?[0-9a-f]{16}$/)
    assert.deepEqual(
      { root: perms.rootMode, home: perms.homeMode, marker: perms.markerMode, gemini: perms.geminiMode, cliDir: perms.cliDirMode, token: perms.tokenMode },
      { root: 0o700, home: 0o700, marker: 0o600, gemini: 0o700, cliDir: 0o700, token: 0o600 },
    )
    assert.equal(perms.marker.owner, 'ds-bot')
    assert.equal(perms.marker.purpose, 'antigravity-quota-staged-home')
    assert.equal(perms.marker.version, 1)
    assert.equal(perms.marker.pid, process.pid)
    assert.match(perms.marker.nonce, /^[0-9a-f]{16}$/)
  }

  // Simulated win32 path: verifies whoami SID resolution + icacls owner-only ACL runs
  // BEFORE any subdirectory or token bytes are written to the staged directory, using
  // exclusively the trusted kernel32!GetSystemDirectoryW path.
  const profileDir = agyProfileDir(t)
  const stagingBaseDir = mkdtempSync(join(tmpdir(), 'dsbot-agy-winacl-'))
  t.after(() => rmSync(stagingBaseDir, { recursive: true, force: true }))
  const calls = []
  let tokenPresentDuringIcacls = null
  const hardenCommand = async (file, args, options) => {
    calls.push({ file, args, options })
    if (/whoami\.exe$/i.test(file)) {
      return { stdout: '"CORP\\\\alice","S-1-5-21-100-200-300-1001"\r\n', stderr: '' }
    }
    if (/icacls\.exe$/i.test(file)) {
      tokenPresentDuringIcacls = existsSync(join(args[0], '.gemini'))
      return { stdout: 'processed 1 files\r\n', stderr: '' }
    }
    throw new Error(`unexpected harden command: ${file}`)
  }
  const winCli = fakeCli(t, 'agy-winacl', `import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const up = process.env.USERPROFILE ?? ''
let token = null
try { token = readFileSync(join(up, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'utf8') } catch {}
writeFileSync(new URL('./wincapture.json', import.meta.url), JSON.stringify({
  userprofile: up,
  home: process.env.HOME ?? null,
  homedrive: process.env.HOMEDRIVE ?? null,
  homepath: process.env.HOMEPATH ?? null,
  force: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE ?? null,
  token,
}))
console.log(JSON.stringify(${JSON.stringify(AGY_PROFILE_OK)}))`)
  const winCapturePath = join(winCli.dir, 'wincapture.json')
  const winView = await probeAntigravityQuota(winCli.path, {
    profileDir,
    version: 'agy 1.5.22',
    platform: 'win32',
    stagingBaseDir,
    winSystemDir: () => 'C:\\Windows\\System32',
    hardenCommand,
  })
  assert.equal(winView.status, 'ok')
  assert.equal(calls.length, 2)
  assert.equal(calls[0].file, 'C:\\Windows\\System32\\whoami.exe')
  assert.deepEqual(calls[0].args, ['/user', '/fo', 'csv', '/nh'])
  assert.deepEqual(calls[0].options.env, {
    SystemRoot: 'C:\\Windows',
    WINDIR: 'C:\\Windows',
    SystemDrive: 'C:',
    PATH: 'C:\\Windows\\System32',
  })
  assert.equal(calls[1].file, 'C:\\Windows\\System32\\icacls.exe')
  assert.equal(calls[1].args[1], '/inheritance:r')
  assert.equal(calls[1].args[2], '/grant:r')
  assert.equal(calls[1].args[3], '*S-1-5-21-100-200-300-1001:(OI)(CI)F')
  assert.deepEqual(calls[1].options.env, {
    SystemRoot: 'C:\\Windows',
    WINDIR: 'C:\\Windows',
    SystemDrive: 'C:',
    PATH: 'C:\\Windows\\System32',
  })
  assert.equal(tokenPresentDuringIcacls, false, 'Windows ACL must be applied before creating .gemini or writing token bytes')
  const winReport = JSON.parse(readFileSync(winCapturePath, 'utf8'))
  assert.equal(winReport.userprofile, calls[1].args[0])
  assert.equal(`${winReport.homedrive}${winReport.homepath}`, winReport.userprofile, 'HOMEDRIVE and HOMEPATH spell the staged HOME')
  assert.equal(winReport.home, null, 'the host HOME must never reach the staged child')
  assert.equal(winReport.force, '1')
  assert.equal(winReport.token, AGY_PROFILE_TOKEN)
  assert.deepEqual(readdirSync(stagingBaseDir), [], 'staged HOME must be removed after probe')

  // Fail-closed: if icacls fails on Windows, no token is written, no CLI is spawned,
  // and the empty staged directory is removed.
  rmSync(winCapturePath, { force: true })
  const failedWinView = await probeAntigravityQuota(winCli.path, {
    profileDir,
    version: 'agy 1.5.22',
    platform: 'win32',
    stagingBaseDir,
    winSystemDir: () => 'C:\\Windows\\System32',
    hardenPrincipal: async () => '*S-1-5-21-100-200-300-1001',
    hardenCommand: async () => { throw new Error('icacls denied') },
  })
  assert.deepEqual(failedWinView, { status: 'error', error: 'probe-failed' })
  assert.equal(existsSync(winCapturePath), false, 'ACL hardening failure must fail closed without spawning the CLI')
  assert.deepEqual(readdirSync(stagingBaseDir), [], 'empty staged directory must still be cleaned up after ACL failure')
})

test('Antigravity Windows system tool resolution uses kernel32!GetSystemDirectoryW and never trusts SystemRoot/windir/PATH', async t => {
  const prevSystemRoot = process.env.SystemRoot
  const prevWindir = process.env.windir
  // The fake CLI is a real Node process, which cannot start on Windows without the real SystemRoot.
  const realSystemEnv = process.platform === 'win32' ? { SystemRoot: prevSystemRoot, windir: prevWindir } : {}
  process.env.SystemRoot = 'C:\\EvilSystemRoot'
  process.env.windir = 'C:\\EvilWindir'
  t.after(() => {
    if (prevSystemRoot === undefined) delete process.env.SystemRoot
    else process.env.SystemRoot = prevSystemRoot
    if (prevWindir === undefined) delete process.env.windir
    else process.env.windir = prevWindir
  })

  const makeFakeKoffi = (response) => {
    let calls = 0
    return {
      get calls() { return calls },
      koffi: {
        load(dll) {
          assert.equal(dll, 'kernel32.dll')
          return {
            func(sig) {
              assert.match(sig, /\bGetSystemDirectoryW\b/)
              return (buf, size) => {
                calls += 1
                if (typeof response === 'function') return response(buf, size, calls)
                if (typeof response !== 'string') return response
                if (response.length >= size) return response.length + 1
                for (let i = 0; i < response.length; i += 1) buf[i] = response.charCodeAt(i)
                buf[response.length] = 0
                return response.length
              }
            },
          }
        },
      },
    }
  }

  // Standard System32 path (and trailing backslash normalization).
  const std = makeFakeKoffi('C:\\Windows\\System32\\')
  assert.equal(createWinSystemDirectoryProbe(std.koffi)(), 'C:\\Windows\\System32')
  assert.equal(std.calls, 1)

  // Long path exceeding initial 260-char MAX_PATH buffer triggers clean resize retry.
  const longDir = `D:\\${'WinDirSegment\\'.repeat(22)}System32`
  assert.ok(longDir.length > 260)
  const longProbe = makeFakeKoffi(longDir)
  assert.equal(createWinSystemDirectoryProbe(longProbe.koffi)(), longDir)
  assert.equal(longProbe.calls, 2)

  // Zero, out-of-range, UNC, relative, bare drive root, traversal, NUL, and ADS outputs all fail closed.
  for (const bad of [
    0,
    -1,
    100_000,
    '',
    '\\\\evil\\share\\System32',
    'Windows\\System32',
    'C:\\',
    'C:\\Windows\\..\\Evil\\System32',
    'C:\\Windows\\.\\System32',
    'C:\\Windows\\System32\0evil',
    'C:\\Windows\\System32\nevil',
    'C:\\Windows\\System32:ads',
  ]) {
    const probe = makeFakeKoffi(bad)
    assert.equal(createWinSystemDirectoryProbe(probe.koffi)(), null, `bad GetSystemDirectoryW result ${JSON.stringify(bad)} must return null`)
  }

  // Poisoned SystemRoot/windir must NEVER be used when GetSystemDirectoryW succeeds...
  const profileDir = agyProfileDir(t)
  const stagingBaseDir = mkdtempSync(join(tmpdir(), 'dsbot-agy-winsysdir-'))
  t.after(() => rmSync(stagingBaseDir, { recursive: true, force: true }))
  const winCli = capturingAgy(t)
  const okCalls = []
  const okView = await probeAntigravityQuota(winCli.path, {
    profileDir,
    version: 'agy 1.5.22',
    env: realSystemEnv,
    platform: 'win32',
    stagingBaseDir,
    winSystemDir: createWinSystemDirectoryProbe(makeFakeKoffi('D:\\Windows\\System32').koffi),
    hardenCommand: async (file, args, options) => {
      okCalls.push({ file, args, options })
      if (/whoami\.exe$/i.test(file)) return { stdout: '"CORP\\alice","S-1-5-21-100-200-300-1001"\r\n', stderr: '' }
      if (/icacls\.exe$/i.test(file)) return { stdout: 'processed 1 files\r\n', stderr: '' }
      throw new Error(`unexpected tool: ${file}`)
    },
  })
  assert.equal(okView.status, 'ok')
  assert.equal(okCalls[0].file, 'D:\\Windows\\System32\\whoami.exe')
  assert.equal(okCalls[1].file, 'D:\\Windows\\System32\\icacls.exe')
  assert.equal(okCalls[0].options.env.SystemRoot, 'D:\\Windows')
  assert.equal(okCalls[1].options.env.SystemRoot, 'D:\\Windows')
  assert.equal(okCalls[0].options.env.PATH, 'D:\\Windows\\System32')
  assert.deepEqual(readdirSync(stagingBaseDir), [])

  // ...and when GetSystemDirectoryW is unavailable or invalid, it MUST fail closed instead
  // of falling back to SystemRoot, windir, or bare binary names on PATH.
  const badSystemDirProbes = [
    ['returns null', () => null],
    ['returns empty string', () => ''],
    ['returns UNC path', () => '\\\\evil\\share\\System32'],
    ['returns traversal path', () => 'C:\\Windows\\..\\Evil\\System32'],
    ['throws (koffi unavailable)', () => { throw new Error('koffi unavailable') }],
    ...(process.platform !== 'win32' ? [['omitted probe on non-win32', undefined]] : []),
  ]
  for (const [label, probeFn] of badSystemDirProbes) {
    rmSync(winCli.capture, { force: true })
    let commandInvoked = false
    const view = await probeAntigravityQuota(winCli.path, {
      profileDir,
      version: 'agy 1.5.22',
      platform: 'win32',
      stagingBaseDir,
      ...(probeFn !== undefined ? { winSystemDir: probeFn } : {}),
      hardenCommand: async () => {
        commandInvoked = true
        return { stdout: '', stderr: '' }
      },
    })
    assert.deepEqual(view, { status: 'error', error: 'probe-failed' }, `${label} must fail closed`)
    assert.equal(commandInvoked, false, `${label} must never invoke whoami/icacls via env or PATH`)
    assert.equal(existsSync(winCli.capture), false, `${label} must never spawn agy`)
    assert.deepEqual(readdirSync(stagingBaseDir), [], `${label} must leave no residual staged directory`)
  }

  // Even when a valid principal is pre-supplied, icacls still requires a trusted System32 dir.
  rmSync(winCli.capture, { force: true })
  let icaclsCalled = false
  const blockedIcacls = await probeAntigravityQuota(winCli.path, {
    profileDir,
    version: 'agy 1.5.22',
    platform: 'win32',
    stagingBaseDir,
    winSystemDir: () => null,
    hardenPrincipal: async () => '*S-1-5-21-100-200-300-1001',
    hardenCommand: async () => {
      icaclsCalled = true
      return { stdout: '', stderr: '' }
    },
  })
  assert.deepEqual(blockedIcacls, { status: 'error', error: 'probe-failed' })
  assert.equal(icaclsCalled, false, 'icacls must never run without a trusted System32 directory')
  assert.equal(existsSync(winCli.capture), false)
  assert.deepEqual(readdirSync(stagingBaseDir), [])
})

test('Antigravity Windows ACL fails closed on whoami error, timeout, or invalid output without falling back to USERDOMAIN/username', async t => {
  const previousUserDomain = process.env.USERDOMAIN
  process.env.USERDOMAIN = 'CORP'
  t.after(() => {
    if (previousUserDomain === undefined) delete process.env.USERDOMAIN
    else process.env.USERDOMAIN = previousUserDomain
  })

  const profileDir = agyProfileDir(t)
  const stagingBaseDir = mkdtempSync(join(tmpdir(), 'dsbot-agy-winfail-'))
  t.after(() => rmSync(stagingBaseDir, { recursive: true, force: true }))
  const winCli = capturingAgy(t)

  const badWhoamiCases = [
    ['whoami error', async () => { throw new Error('whoami ENOENT') }],
    ['whoami timeout', async () => {
      const error = new Error('Command timed out')
      error.code = 'ETIMEDOUT'
      error.killed = true
      throw error
    }],
    ['empty stdout', async () => ({ stdout: '', stderr: '' })],
    ['non-SID second column', async () => ({ stdout: '"CORP\\alice","not-a-sid"\r\n', stderr: '' })],
    ['SID-like username with non-SID second column', async () => ({ stdout: '"CORP\\S-1-5-21-1-2-3-999","CORP\\alice"\r\n', stderr: '' })],
    ['trailing text in SID column', async () => ({ stdout: '"CORP\\alice","S-1-5-21-1-2-3-1001 extra"\r\n', stderr: '' })],
    ['single column only', async () => ({ stdout: '"S-1-5-21-1-2-3-1001"\r\n', stderr: '' })],
    ['multi-line output', async () => ({ stdout: '"CORP\\alice","S-1-5-21-1-2-3-1001"\r\n"CORP\\bob","S-1-5-21-1-2-3-1002"\r\n', stderr: '' })],
    ['unclosed CSV quote', async () => ({ stdout: '"CORP\\alice","S-1-5-21-1-2-3-1001\r\n', stderr: '' })],
  ]

  for (const [label, respondWhoami] of badWhoamiCases) {
    rmSync(winCli.capture, { force: true })
    let icaclsCalled = false
    let sawTokenInStaging = false
    const view = await probeAntigravityQuota(winCli.path, {
      profileDir,
      version: 'agy 1.5.22',
      platform: 'win32',
      stagingBaseDir,
      winSystemDir: () => 'C:\\Windows\\System32',
      hardenCommand: async (file) => {
        if (/icacls\.exe$/i.test(file)) {
          icaclsCalled = true
          throw new Error('icacls must never be invoked without a verified SID')
        }
        if (/whoami\.exe$/i.test(file)) {
          for (const entry of readdirSync(stagingBaseDir)) {
            if (existsSync(join(stagingBaseDir, entry, '.gemini'))) sawTokenInStaging = true
          }
          return respondWhoami()
        }
        throw new Error(`unexpected harden command: ${file}`)
      },
    })
    assert.deepEqual(view, { status: 'error', error: 'probe-failed' }, `${label} must fail closed`)
    assert.equal(icaclsCalled, false, `${label} must never invoke icacls or fall back to USERDOMAIN/username`)
    assert.equal(sawTokenInStaging, false, `${label} must never write token bytes before ACL succeeds`)
    assert.equal(existsSync(winCli.capture), false, `${label} must never spawn agy`)
    assert.deepEqual(readdirSync(stagingBaseDir), [], `${label} must leave no residual staged directory`)
  }

  // Non-*SID principal values are also rejected before icacls is ever called.
  for (const badPrincipal of ['CORP\\alice', 'alice', 'S-1-5-21-100-200-300-1001', '*S-1-5', '']) {
    rmSync(winCli.capture, { force: true })
    let icaclsCalled = false
    const view = await probeAntigravityQuota(winCli.path, {
      profileDir,
      version: 'agy 1.5.22',
      platform: 'win32',
      stagingBaseDir,
      winSystemDir: () => 'C:\\Windows\\System32',
      hardenPrincipal: async () => badPrincipal,
      hardenCommand: async () => {
        icaclsCalled = true
        return { stdout: '', stderr: '' }
      },
    })
    assert.deepEqual(view, { status: 'error', error: 'probe-failed' })
    assert.equal(icaclsCalled, false, `principal "${badPrincipal}" must be rejected before icacls`)
    assert.equal(existsSync(winCli.capture), false)
    assert.deepEqual(readdirSync(stagingBaseDir), [])
  }

  // Recovery after failure: prior whoami failures are never cached, and a quoted CSV
  // username containing commas/escaped quotes still resolves the verified second-column SID.
  rmSync(winCli.capture, { force: true })
  const recoveryCalls = []
  const recovered = await probeAntigravityQuota(winCli.path, {
    profileDir,
    version: 'agy 1.5.22',
    platform: 'win32',
    stagingBaseDir,
    winSystemDir: () => 'C:\\Windows\\System32',
    hardenCommand: async (file, args) => {
      recoveryCalls.push({ file, args })
      if (/whoami\.exe$/i.test(file)) {
        return { stdout: '\uFEFF"CORP\\alice, ""ops""","S-1-5-21-100-200-300-1001"\r\n', stderr: '' }
      }
      if (/icacls\.exe$/i.test(file)) {
        return { stdout: 'processed 1 files\r\n', stderr: '' }
      }
      throw new Error(`unexpected harden command: ${file}`)
    },
  })
  assert.equal(recovered.status, 'ok')
  assert.equal(recoveryCalls.length, 2)
  assert.equal(recoveryCalls[1].args[3], '*S-1-5-21-100-200-300-1001:(OI)(CI)F')
  assert.deepEqual(readdirSync(stagingBaseDir), [])
})

test('Antigravity staged-home cleanup retry refuses to follow a symlink swap into a victim directory', async t => {
  if (process.platform === 'win32') {
    t.skip('symlink creation needs elevated privileges on Windows')
    return
  }
  const victimDir = mkdtempSync(join(tmpdir(), 'dsbot-agy-victim-home-'))
  t.after(() => rmSync(victimDir, { recursive: true, force: true }))
  const victimToken = join(victimDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
  mkdirSync(join(victimDir, '.gemini', 'antigravity-cli'), { recursive: true })
  writeFileSync(victimToken, 'victim-secret-keep')

  const stagingBaseDir = mkdtempSync(join(tmpdir(), 'dsbot-agy-swap-'))
  t.after(() => rmSync(stagingBaseDir, { recursive: true, force: true }))
  const profileDir = agyProfileDir(t)
  const cli = capturingAgy(t)
  let swappedPath = null
  let rmCalls = 0
  const swappingRm = (target, options) => {
    if (typeof target === 'string' && target.includes('dsb-agy-quota-') && options?.recursive === true) {
      rmCalls += 1
      if (rmCalls === 1) {
        swappedPath = target
        rmSync(target, { recursive: true, force: true })
        symlinkSync(victimDir, target)
        const error = new Error('staged home is busy')
        error.code = 'EBUSY'
        throw error
      }
    }
    return rmSync(target, options)
  }

  const view = await probeAntigravityQuota(cli.path, {
    profileDir,
    version: 'agy 1.5.22',
    stagingBaseDir,
    cleanupRm: swappingRm,
  })
  assert.equal(view.status, 'ok')
  assert.ok(swappedPath !== null)
  // Wait past the first 200ms retry attempt so the retry callback actually runs against the symlink.
  await new Promise(resolve => setTimeout(resolve, 400))
  assert.equal(readFileSync(victimToken, 'utf8'), 'victim-secret-keep', 'cleanup retry must never traverse a swapped symlink to unlink victim files')
  assert.ok(lstatSync(swappedPath).isSymbolicLink(), 'cleanup retry must leave the unexpected symlink untouched')
})

test('sweepOrphanStagedAntigravityHomes reaps verified crash orphans while preserving live peers, active probes, symlinks, and unverified same-prefix dirs', async t => {
  const startTagOf = identity => createHash('sha256').update(identity).digest('hex').slice(0, 12)
  const baseDir = mkdtempSync(join(tmpdir(), 'dsbot-agy-sweep-'))
  t.after(() => rmSync(baseDir, { recursive: true, force: true }))
  const makeStaged = (name, { ageMs = 0, marker = 'valid' } = {}) => {
    const dir = join(baseDir, name)
    mkdirSync(join(dir, '.gemini', 'antigravity-cli'), { recursive: true })
    writeFileSync(join(dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), AGY_PROFILE_TOKEN)
    const parsed = /^dsb-agy-quota-([1-9]\d{0,9})-(?:s([0-9a-f]{12})-)?([0-9a-f]{16})$/.exec(name)
    if (marker === 'valid' && parsed !== null) {
      writeFileSync(join(dir, ANTIGRAVITY_STAGED_MARKER), JSON.stringify({
        owner: 'ds-bot',
        purpose: 'antigravity-quota-staged-home',
        version: 1,
        pid: Number(parsed[1]),
        startTag: parsed[2] ?? null,
        nonce: parsed[3],
        createdAt: Date.now() - ageMs,
      }))
    } else if (marker !== null && marker !== 'valid') {
      writeFileSync(join(dir, ANTIGRAVITY_STAGED_MARKER), typeof marker === 'string' ? marker : JSON.stringify(marker))
    }
    if (ageMs > 0) {
      const past = new Date(Date.now() - ageMs)
      utimesSync(dir, past, past)
    }
    return dir
  }

  const deadPidDir = makeStaged('dsb-agy-quota-999999-0000000000000001')
  const liveFreshDir = makeStaged('dsb-agy-quota-424242-0000000000000002')
  const liveStaleNoTagDir = makeStaged('dsb-agy-quota-424242-0000000000000003', { ageMs: 10 * 60_000 })
  const liveStaleSameStartDir = makeStaged(`dsb-agy-quota-424242-s${startTagOf('peer-start-A')}-0000000000000004`, { ageMs: 10 * 60_000 })
  const liveStaleUnreadableStartDir = makeStaged(`dsb-agy-quota-424243-s${startTagOf('peer-start-B')}-0000000000000005`, { ageMs: 10 * 60_000 })
  const liveReusedPidDir = makeStaged(`dsb-agy-quota-424244-s${startTagOf('old-crashed-owner')}-0000000000000006`)
  const zombiePidDir = makeStaged(`dsb-agy-quota-424245-s${startTagOf('exited-zombie')}-0000000000000007`)

  // P1 regressions: unrelated same-prefix dirs, non-strict names, invalid PID 0,
  // missing markers, and forged/mismatched markers must NEVER be deleted regardless of age.
  const samePrefixAnalysisDir = makeStaged('dsb-agy-quota-analysis', { ageMs: 10 * 60_000, marker: null })
  writeFileSync(join(samePrefixAnalysisDir, 'important.txt'), 'keep-user-data')
  const legacyPrefixAgedDir = makeStaged('dsb-agy-quota-legold', { ageMs: 10 * 60_000, marker: null })
  const invalidPidAgedDir = makeStaged('dsb-agy-quota-0-0000000000000008', {
    ageMs: 10 * 60_000,
    marker: { owner: 'ds-bot', purpose: 'antigravity-quota-staged-home', version: 1, pid: 0, startTag: null, nonce: '0000000000000008', createdAt: 1 },
  })
  const strictNameNoMarkerDir = makeStaged('dsb-agy-quota-999999-0000000000000009', { ageMs: 10 * 60_000, marker: null })
  const wrongOwnerMarkerDir = makeStaged('dsb-agy-quota-999999-000000000000000a', {
    ageMs: 10 * 60_000,
    marker: { owner: 'other-app', purpose: 'antigravity-quota-staged-home', version: 1, pid: 999999, startTag: null, nonce: '000000000000000a', createdAt: 1 },
  })
  const mismatchedNonceMarkerDir = makeStaged('dsb-agy-quota-999999-000000000000000b', {
    ageMs: 10 * 60_000,
    marker: { owner: 'ds-bot', purpose: 'antigravity-quota-staged-home', version: 1, pid: 999999, startTag: null, nonce: 'ffffffffffffffff', createdAt: 1 },
  })
  const mismatchedPidMarkerDir = makeStaged('dsb-agy-quota-999999-000000000000000c', {
    ageMs: 10 * 60_000,
    marker: { owner: 'ds-bot', purpose: 'antigravity-quota-staged-home', version: 1, pid: 888888, startTag: null, nonce: '000000000000000c', createdAt: 1 },
  })
  const oversizedMarkerDir = makeStaged('dsb-agy-quota-999999-000000000000000d', {
    ageMs: 10 * 60_000,
    marker: JSON.stringify({ owner: 'ds-bot', purpose: 'antigravity-quota-staged-home', version: 1, pid: 999999, startTag: null, nonce: '000000000000000d', createdAt: 1, pad: 'x'.repeat(2048) }),
  })
  const unrelatedDir = makeStaged('unrelated-dir', { ageMs: 10 * 60_000, marker: null })

  const victimDir = mkdtempSync(join(tmpdir(), 'dsbot-agy-victim-'))
  t.after(() => rmSync(victimDir, { recursive: true, force: true }))
  writeFileSync(join(victimDir, 'keep.txt'), 'safe')
  writeFileSync(join(victimDir, ANTIGRAVITY_STAGED_MARKER), JSON.stringify({
    owner: 'ds-bot',
    purpose: 'antigravity-quota-staged-home',
    version: 1,
    pid: 999999,
    startTag: null,
    nonce: '000000000000000e',
    createdAt: 1,
  }))
  const symlinkCandidate = join(baseDir, 'dsb-agy-quota-999999-000000000000000e')
  let symlinkMarkerDir = null
  let fifoMarkerDir = null
  if (process.platform !== 'win32') {
    symlinkSync(victimDir, symlinkCandidate)
    symlinkMarkerDir = makeStaged('dsb-agy-quota-999999-000000000000000f', { ageMs: 10 * 60_000, marker: null })
    const externalMarker = join(victimDir, 'real-marker.json')
    writeFileSync(externalMarker, JSON.stringify({
      owner: 'ds-bot',
      purpose: 'antigravity-quota-staged-home',
      version: 1,
      pid: 999999,
      startTag: null,
      nonce: '000000000000000f',
      createdAt: 1,
    }))
    symlinkSync(externalMarker, join(symlinkMarkerDir, ANTIGRAVITY_STAGED_MARKER))

    fifoMarkerDir = makeStaged('dsb-agy-quota-999999-0000000000000010', { ageMs: 10 * 60_000, marker: null })
    execFileSync('mkfifo', [join(fifoMarkerDir, ANTIGRAVITY_STAGED_MARKER)])
  }

  const livePids = new Set([424242, 424243, 424244, 424245])
  const startByPid = new Map([
    [424242, 'peer-start-A'],
    [424243, undefined],
    [424244, 'new-unrelated-process'],
    [424245, null],
  ])
  const sweepStart = Date.now()
  const removed = sweepOrphanStagedAntigravityHomes({
    baseDir,
    isPidAlive: pid => livePids.has(pid),
    getProcessStart: pid => startByPid.get(pid),
  })
  assert.ok(Date.now() - sweepStart < 5_000, 'FIFO marker must never block orphan sweep')
  assert.equal(removed, 3)
  assert.equal(existsSync(deadPidDir), false, 'dead PID staged HOME with valid marker must be reaped immediately')
  assert.equal(existsSync(liveFreshDir), true, 'fresh staged HOME owned by a live peer PID must be preserved')
  assert.equal(existsSync(liveStaleNoTagDir), true, 'stale staged HOME owned by a live peer PID must NEVER be reaped on age alone')
  assert.equal(existsSync(liveStaleSameStartDir), true, 'stale staged HOME whose live owner matches recorded start identity must be preserved')
  assert.equal(existsSync(liveStaleUnreadableStartDir), true, 'live owner whose start identity cannot be read must be preserved fail-closed')
  assert.equal(existsSync(liveReusedPidDir), false, 'staged HOME whose owner PID was reused by a different process start identity must be reaped')
  assert.equal(existsSync(zombiePidDir), false, 'staged HOME whose owner PID is a confirmed exited zombie must be reaped')

  assert.equal(existsSync(samePrefixAnalysisDir), true, 'unrelated same-prefix directory must NEVER be deleted on startup sweep')
  assert.equal(readFileSync(join(samePrefixAnalysisDir, 'important.txt'), 'utf8'), 'keep-user-data')
  assert.equal(existsSync(legacyPrefixAgedDir), true, 'unverified legacy-format directory must NEVER be deleted on age alone')
  assert.equal(existsSync(invalidPidAgedDir), true, 'invalid PID 0 directory must NEVER be deleted')
  assert.equal(existsSync(strictNameNoMarkerDir), true, 'strict-format directory without ownership marker must NEVER be deleted')
  assert.equal(existsSync(wrongOwnerMarkerDir), true, 'directory with mismatched marker owner must NEVER be deleted')
  assert.equal(existsSync(mismatchedNonceMarkerDir), true, 'directory with mismatched marker nonce must NEVER be deleted')
  assert.equal(existsSync(mismatchedPidMarkerDir), true, 'directory with mismatched marker PID must NEVER be deleted')
  assert.equal(existsSync(oversizedMarkerDir), true, 'directory with oversized marker must NEVER be deleted')
  assert.equal(existsSync(unrelatedDir), true, 'unrelated temp directories must never be touched')
  if (process.platform !== 'win32') {
    assert.equal(existsSync(join(victimDir, 'keep.txt')), true, 'symlink targets must never be deleted')
    assert.ok(lstatSync(symlinkCandidate).isSymbolicLink(), 'symlink entries must be skipped')
    assert.equal(existsSync(symlinkMarkerDir), true, 'directory with symlinked ownership marker must NEVER be deleted')
    assert.equal(existsSync(fifoMarkerDir), true, 'directory with FIFO ownership marker must NEVER be deleted')
  }

  // Default sweep only inspects the dedicated DS Bot staging root and NEVER touches
  // siblings sitting directly in os.tmpdir() (even same-prefix or marker-bearing ones).
  const tmpSiblingAnalysis = join(tmpdir(), `dsb-agy-quota-analysis-${process.pid}-${Date.now()}`)
  const tmpSiblingStrict = join(tmpdir(), 'dsb-agy-quota-999999-aabbccddeeff0011')
  t.after(() => {
    rmSync(tmpSiblingAnalysis, { recursive: true, force: true })
    rmSync(tmpSiblingStrict, { recursive: true, force: true })
  })
  mkdirSync(tmpSiblingAnalysis, { recursive: true })
  writeFileSync(join(tmpSiblingAnalysis, 'work.txt'), 'do-not-delete')
  mkdirSync(tmpSiblingStrict, { recursive: true })
  writeFileSync(join(tmpSiblingStrict, ANTIGRAVITY_STAGED_MARKER), JSON.stringify({
    owner: 'ds-bot',
    purpose: 'antigravity-quota-staged-home',
    version: 1,
    pid: 999999,
    startTag: null,
    nonce: 'aabbccddeeff0011',
    createdAt: 1,
  }))
  const oldTime = new Date(Date.now() - 60 * 60_000)
  utimesSync(tmpSiblingAnalysis, oldTime, oldTime)
  utimesSync(tmpSiblingStrict, oldTime, oldTime)
  sweepOrphanStagedAntigravityHomes({ isPidAlive: () => false })
  assert.equal(readFileSync(join(tmpSiblingAnalysis, 'work.txt'), 'utf8'), 'do-not-delete', 'default startup sweep must never delete arbitrary os.tmpdir() siblings')
  assert.equal(existsSync(tmpSiblingStrict), true, 'default startup sweep must stay scoped to the dedicated DS Bot staging root')

  // Symlinked staging root itself must be refused by both sweep and probe (fail-closed).
  if (process.platform !== 'win32') {
    const symlinkRootHolder = mkdtempSync(join(tmpdir(), 'dsbot-agy-linkroot-'))
    t.after(() => rmSync(symlinkRootHolder, { recursive: true, force: true }))
    const realTargetRoot = join(symlinkRootHolder, 'real')
    const linkRoot = join(symlinkRootHolder, 'link')
    const orphanInsideReal = join(realTargetRoot, 'dsb-agy-quota-999999-1122334455667788')
    mkdirSync(orphanInsideReal, { recursive: true })
    writeFileSync(join(orphanInsideReal, ANTIGRAVITY_STAGED_MARKER), JSON.stringify({
      owner: 'ds-bot',
      purpose: 'antigravity-quota-staged-home',
      version: 1,
      pid: 999999,
      startTag: null,
      nonce: '1122334455667788',
      createdAt: 1,
    }))
    symlinkSync(realTargetRoot, linkRoot)
    assert.equal(sweepOrphanStagedAntigravityHomes({ baseDir: linkRoot, isPidAlive: () => false }), 0, 'sweep must refuse a symlinked staging root')
    assert.equal(existsSync(orphanInsideReal), true, 'symlinked staging root target must remain untouched')

    const profileDir = agyProfileDir(t)
    const cli = capturingAgy(t)
    const refused = await probeAntigravityQuota(cli.path, {
      profileDir,
      version: 'agy 1.5.22',
      stagingBaseDir: linkRoot,
    })
    assert.deepEqual(refused, { status: 'error', error: 'probe-failed' }, 'probe must fail closed when stagingBaseDir is a symlink')
    assert.equal(existsSync(cli.capture), false, 'probe must never spawn CLI on symlinked stagingBaseDir')
  }

  // Active in-flight staged HOME belonging to THIS process must survive a concurrent sweep,
  // even when swept through a canonicalized or unnormalized alias of stagingBaseDir, and
  // embeds the host process start tag when kernel start identity is available.
  const activeBaseDir = mkdtempSync(join(tmpdir(), 'dsbot-agy-active-'))
  t.after(() => rmSync(activeBaseDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const profileDir = agyProfileDir(t)
  const releaseFile = join(activeBaseDir, 'release-probe')
  const slowCli = capturingAgy(t, `import { existsSync as ex } from 'node:fs'
const wait = setInterval(() => {
  if (!ex(${JSON.stringify(releaseFile)})) return
  clearInterval(wait)
  console.log(JSON.stringify(${JSON.stringify(AGY_PROFILE_OK)}))
}, 20)`)
  const controller = new AbortController()
  let probeSettled = false
  const probe = probeAntigravityQuota(slowCli.path, {
    profileDir,
    version: 'agy 1.5.22',
    stagingBaseDir: activeBaseDir,
    signal: controller.signal,
  }).finally(() => { probeSettled = true })
  try {
    for (let i = 0; i < 100 && !existsSync(slowCli.capture); i += 1) await new Promise(resolve => setTimeout(resolve, 25))
    assert.ok(existsSync(slowCli.capture), 'slow probe should have staged its HOME')
    const activeHome = readCapture(slowCli).home
    const selfStart = probeStagedProcessStart(process.pid)
    if (typeof selfStart === 'string' && selfStart !== '') {
      assert.ok(activeHome.includes(`dsb-agy-quota-${process.pid}-s${startTagOf(selfStart)}-`), 'staged HOME directory name should embed current process start tag')
    }
    assert.equal(sweepOrphanStagedAntigravityHomes({ baseDir: activeBaseDir, isPidAlive: () => false }), 0, 'in-flight staged HOME must not be swept')
    assert.equal(sweepOrphanStagedAntigravityHomes({ baseDir: realpathSync(activeBaseDir), isPidAlive: () => false }), 0, 'in-flight staged HOME must survive sweeps via realpath alias')
    assert.equal(sweepOrphanStagedAntigravityHomes({ baseDir: `${activeBaseDir}/.`, isPidAlive: () => false }), 0, 'in-flight staged HOME must survive sweeps via unnormalized alias')
    assert.equal(existsSync(activeHome), true, 'in-flight staged HOME remains intact until probe exits')
    writeFileSync(releaseFile, 'go')
    const view = await probe
    assert.equal(view.status, 'ok')
    assert.equal(existsSync(activeHome), false, 'staged HOME is cleaned up once the probe finishes')
  } finally {
    if (!probeSettled) {
      try { writeFileSync(releaseFile, 'go') } catch {}
      controller.abort()
      await probe.catch(() => {})
    }
  }
})

test('sweepOrphanStagedAntigravityHomes preserves an aged staged HOME owned by another real live OS process until it exits', async t => {
  const baseDir = mkdtempSync(join(tmpdir(), 'dsbot-agy-twoproc-'))
  let peer
  t.after(async () => {
    try {
      await reapChild(peer)
    } finally {
      rmSync(baseDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  })
  peer = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], { stdio: 'ignore' })
  assert.ok(Number.isSafeInteger(peer.pid) && peer.pid > 0 && peer.pid !== process.pid)

  const peerStart = probeStagedProcessStart(peer.pid)
  const peerTag = typeof peerStart === 'string' && peerStart !== ''
    ? createHash('sha256').update(peerStart).digest('hex').slice(0, 12)
    : null
  const agePast = new Date(Date.now() - 2 * 60 * 60_000)
  const makeAgedPeerDir = (name) => {
    const dir = join(baseDir, name)
    mkdirSync(join(dir, '.gemini', 'antigravity-cli'), { recursive: true })
    writeFileSync(join(dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), AGY_PROFILE_TOKEN)
    const parsed = /^dsb-agy-quota-([1-9]\d{0,9})-(?:s([0-9a-f]{12})-)?([0-9a-f]{16})$/.exec(name)
    assert.ok(parsed !== null)
    writeFileSync(join(dir, ANTIGRAVITY_STAGED_MARKER), JSON.stringify({
      owner: 'ds-bot',
      purpose: 'antigravity-quota-staged-home',
      version: 1,
      pid: Number(parsed[1]),
      startTag: parsed[2] ?? null,
      nonce: parsed[3],
      createdAt: agePast.getTime(),
    }))
    utimesSync(dir, agePast, agePast)
    return dir
  }

  const noTagPeerDir = makeAgedPeerDir(`dsb-agy-quota-${peer.pid}-aa00000000000001`)
  const taggedPeerDir = peerTag !== null ? makeAgedPeerDir(`dsb-agy-quota-${peer.pid}-s${peerTag}-aa00000000000002`) : null
  const mismatchedPeerDir = peerTag !== null
    ? makeAgedPeerDir(`dsb-agy-quota-${peer.pid}-s${peerTag === '000000000000' ? '111111111111' : '000000000000'}-aa00000000000003`)
    : null

  // Zero mocks: real OS PID liveness + real kernel process start identity.
  const removedWhileAlive = sweepOrphanStagedAntigravityHomes({ baseDir })
  assert.equal(removedWhileAlive, mismatchedPeerDir !== null ? 1 : 0)
  assert.equal(existsSync(noTagPeerDir), true, 'aged dir for another live OS process must NOT be deleted')
  assert.equal(readFileSync(join(noTagPeerDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'utf8'), AGY_PROFILE_TOKEN)
  if (taggedPeerDir !== null) {
    assert.equal(existsSync(taggedPeerDir), true, 'aged start-tagged dir for another live OS process must NOT be deleted (sleep/suspend safe)')
    assert.equal(readFileSync(join(taggedPeerDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'utf8'), AGY_PROFILE_TOKEN)
  }
  if (mismatchedPeerDir !== null) {
    assert.equal(existsSync(mismatchedPeerDir), false, 'mismatched start-tag dir for reused PID must be reaped immediately')
  }

  // Once the peer process exits, its remaining staged directories are reaped immediately.
  const exited = new Promise(resolve => peer.once('exit', resolve))
  peer.kill('SIGKILL')
  await exited
  const removedAfterExit = sweepOrphanStagedAntigravityHomes({ baseDir })
  assert.equal(removedAfterExit, taggedPeerDir !== null ? 2 : 1)
  assert.equal(existsSync(noTagPeerDir), false)
  if (taggedPeerDir !== null) assert.equal(existsSync(taggedPeerDir), false)
})

test('Antigravity staged HOME that exhausts cleanup retries remains tracked for exit cleanup and later sweeps (P2)', async t => {
  const stagingBaseDir = mkdtempSync(join(tmpdir(), 'dsbot-agy-exhaust-'))
  t.after(() => {
    flushStagedHomesOnExit()
    rmSync(stagingBaseDir, { recursive: true, force: true })
  })
  const profileDir = agyProfileDir(t)
  const cli = capturingAgy(t)

  // Case 1: every cleanup attempt (initial + 5 retries) fails with EBUSY on both token and dir,
  // then the lock clears and exit cleanup runs.
  let locked = true
  let recursiveAttempts = 0
  const busyRm = (target, options) => {
    if (locked) {
      if (options?.recursive === true) recursiveAttempts += 1
      const error = new Error('staged home locked')
      error.code = 'EBUSY'
      throw error
    }
    return rmSync(target, options)
  }
  const view = await probeAntigravityQuota(cli.path, {
    profileDir,
    version: 'agy 1.6.4',
    stagingBaseDir,
    cleanupRm: busyRm,
    cleanupRetryDelayMs: 10,
    cleanupBackoffBaseMs: 60_000,
  })
  assert.equal(view.status, 'ok')
  const stagedHome = readCapture(cli).home
  const stagedToken = join(stagedHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')

  // Wait until the initial call plus all 5 fast background retries have run.
  await t.waitFor(() => {
    assert.equal(recursiveAttempts, 6, 'initial attempt + 5 fast background retries must all run')
  }, { timeout: 5_000, interval: 15 })
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(recursiveAttempts, 6, 'fast retry cadence stops after 5 retries and transitions to backed-off cleanup')
  assert.equal(existsSync(stagedHome), true, 'staged HOME still exists while lock held')
  assert.equal(existsSync(stagedToken), true, 'staged credential still exists while lock held')

  // Lock clears; process-exit flush must still cover the retry-exhausted staged HOME.
  locked = false
  const flushed = flushStagedHomesOnExit()
  assert.ok(flushed >= 1, 'exit flush must clean retry-exhausted staged HOME')
  assert.equal(existsSync(stagedHome), false, 'staged HOME must be removed on exit after lock clears')
  assert.equal(existsSync(stagedToken), false, 'staged token copy must be removed on exit after lock clears')
  assert.equal(flushStagedHomesOnExit(), 0, 'entry must be removed from pending set once cleaned')

  // Case 2: retry-exhausted entry (even if marker was partially unlinked before EBUSY)
  // is also cleaned by a later sweep once the lock releases.
  rmSync(cli.capture, { force: true })
  let sweepLocked = true
  let sweepRecursiveAttempts = 0
  const partialFailRm = (target, options) => {
    if (sweepLocked) {
      if (options?.recursive === true) {
        sweepRecursiveAttempts += 1
        // Simulate partial deletion having unlinked the marker before failing on locked subdir.
        rmSync(join(target, ANTIGRAVITY_STAGED_MARKER), { force: true })
      }
      const error = new Error('subdir still locked')
      error.code = 'EBUSY'
      throw error
    }
    return rmSync(target, options)
  }
  const view2 = await probeAntigravityQuota(cli.path, {
    profileDir,
    version: 'agy 1.6.4',
    stagingBaseDir,
    cleanupRm: partialFailRm,
    cleanupRetryDelayMs: 10,
    cleanupBackoffBaseMs: 60_000,
  })
  assert.equal(view2.status, 'ok')
  const stagedHome2 = readCapture(cli).home
  await t.waitFor(() => {
    assert.equal(sweepRecursiveAttempts, 6)
  }, { timeout: 5_000, interval: 15 })
  assert.equal(existsSync(stagedHome2), true)
  assert.equal(existsSync(join(stagedHome2, ANTIGRAVITY_STAGED_MARKER)), false)
  sweepLocked = false
  assert.equal(sweepOrphanStagedAntigravityHomes({ baseDir: stagingBaseDir }), 1, 'subsequent sweep must clean pending retry-exhausted directory')
  assert.equal(existsSync(stagedHome2), false)
  assert.equal(flushStagedHomesOnExit(), 0)

  // Case 2b: if a retry-exhausted path is swapped to a symlink before exit,
  // exit cleanup refuses to follow the symlink, leaves the victim intact, and drops tracking.
  if (process.platform !== 'win32') {
    rmSync(cli.capture, { force: true })
    const exitVictim = mkdtempSync(join(tmpdir(), 'dsbot-agy-exit-victim-'))
    t.after(() => rmSync(exitVictim, { recursive: true, force: true }))
    writeFileSync(join(exitVictim, 'keep.txt'), 'never-touch')
    let swapAttempts = 0
    const alwaysBusySwap = (_target, options) => {
      if (options?.recursive === true) swapAttempts += 1
      const err = new Error('locked')
      err.code = 'EBUSY'
      throw err
    }
    const viewSwap = await probeAntigravityQuota(cli.path, {
      profileDir,
      version: 'agy 1.6.4',
      stagingBaseDir,
      cleanupRm: alwaysBusySwap,
      cleanupRetryDelayMs: 10,
      cleanupBackoffBaseMs: 60_000,
    })
    assert.equal(viewSwap.status, 'ok')
    const swappedHome = readCapture(cli).home
    await t.waitFor(() => {
      assert.equal(swapAttempts, 6)
    }, { timeout: 5_000, interval: 15 })
    rmSync(swappedHome, { recursive: true, force: true })
    symlinkSync(exitVictim, swappedHome)
    assert.equal(flushStagedHomesOnExit(), 0, 'exit flush must refuse a swapped symlink')
    assert.equal(readFileSync(join(exitVictim, 'keep.txt'), 'utf8'), 'never-touch')
    assert.ok(lstatSync(swappedHome).isSymbolicLink())
    rmSync(swappedHome, { force: true })
  }

  // Case 3: real normal child process exit triggers process.once('exit') cleanup
  // for a retry-exhausted staged HOME without any manual flush call.
  const childBase = mkdtempSync(join(tmpdir(), 'dsbot-agy-child-exit-'))
  t.after(() => rmSync(childBase, { recursive: true, force: true }))
  const quotaModuleUrl = new URL('../src/host/local-agents/quota.js', import.meta.url).href
  const childScript = `
    import assert from 'node:assert/strict'
    import { existsSync, readdirSync } from 'node:fs'
    import { probeAntigravityQuota } from ${JSON.stringify(quotaModuleUrl)}
    let attempts = 0
    const alwaysBusy = (_target, options) => {
      if (options?.recursive === true) attempts += 1
      const err = new Error('locked')
      err.code = 'EBUSY'
      throw err
    }
    const res = await probeAntigravityQuota(${JSON.stringify(cli.path)}, {
      profileDir: ${JSON.stringify(profileDir)},
      version: 'agy 1.6.4',
      stagingBaseDir: ${JSON.stringify(childBase)},
      cleanupRm: alwaysBusy,
      cleanupRetryDelayMs: 10,
      cleanupBackoffBaseMs: 60_000,
    })
    assert.equal(res.status, 'ok')
    const deadline = Date.now() + 5_000
    while (attempts < 6 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 15))
    }
    assert.equal(attempts, 6)
    const dirs = readdirSync(${JSON.stringify(childBase)})
    assert.equal(dirs.length, 1)
    assert.equal(existsSync(${JSON.stringify(childBase)} + '/' + dirs[0]), true)
    // Normal exit: registered process.once('exit') handler must remove the remaining dir.
  `
  execFileSync(process.execPath, ['--input-type=module', '-e', childScript], {
    stdio: 'pipe',
    timeout: 15_000,
  })
  assert.deepEqual(readdirSync(childBase), [], 'real process exit must clean retry-exhausted staged HOME and credential copy')
})

test('probeStagedProcessStart on win32 uses only native kernel32 probe without PowerShell/SystemRoot fallback', () => {
  assert.equal(probeStagedProcessStart(101, { platform: 'win32', winNative: () => '133820577300000000' }), 'win:133820577300000000')
  assert.equal(probeStagedProcessStart(101, { platform: 'win32', winNative: () => null }), null)
  assert.equal(probeStagedProcessStart(101, { platform: 'win32', winNative: () => undefined }), undefined)
  assert.equal(probeStagedProcessStart(0, { platform: 'win32', winNative: () => '133820577300000000' }), undefined)
})

test('koffi comes from the host, never as an installed dependency, and fails closed on MODULE_NOT_FOUND (P1)', async t => {
  t.after(() => resetQuotaLatches())
  // pnpm exits 1 on a dependency whose install script nobody approved, so one of them
  // breaks `dsh plugin add` for every user.
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'))
  assert.deepEqual(
    Object.entries(lock.packages).filter(([, entry]) => entry.hasInstallScript && !entry.dev).map(([path]) => path),
    [],
    'no installed dependency may have an install script',
  )

  // Without the plugin's own copy, the host entrypoint supplies koffi, also through a bin symlink.
  const hostDir = mkdtempSync(join(tmpdir(), 'dsbot-koffi-host-'))
  t.after(() => rmSync(hostDir, { recursive: true, force: true }))
  mkdirSync(join(hostDir, 'dsh/node_modules/koffi'), { recursive: true })
  writeFileSync(join(hostDir, 'dsh/node_modules/koffi/index.js'), 'exports.fromHost = true')
  const hostBin = join(hostDir, 'dsh/bin.js')
  writeFileSync(hostBin, '')
  const missingPrimary = () => { throw new Error('not installed') }
  assert.equal(loadKoffiModule({ requirePrimary: missingPrimary, hostEntry: hostBin })?.fromHost, true)
  if (process.platform !== 'win32') {
    symlinkSync(hostBin, join(hostDir, 'dsh-link'))
    assert.equal(loadKoffiModule({ requirePrimary: missingPrimary, hostEntry: join(hostDir, 'dsh-link') })?.fromHost, true)
  }

  // The lock's process probe, installed as a plugin with no koffi of its own, finds the host's.
  // Development keeps koffi in ds-bot/node_modules, so only a copy elsewhere can show this.
  const pluginDir = join(hostDir, 'plugin')
  mkdirSync(pluginDir)
  writeFileSync(join(pluginDir, 'package.json'), '{"type":"module"}')
  for (const name of ['koffi.js', 'process-identity.js']) {
    copyFileSync(new URL(`../src/host/${name}`, import.meta.url), join(pluginDir, name))
  }
  writeFileSync(join(hostDir, 'dsh/node_modules/koffi/index.js'), `
    const calls = {
      OpenProcess: () => 1,
      WaitForSingleObject: () => 258,
      GetProcessTimes: (_handle, creation) => { creation[0] = 7; return 1 },
      CloseHandle: () => 1,
      GetLastError: () => 0,
    }
    exports.load = () => ({ func: signature => calls[Object.keys(calls).find(name => signature.includes(name))] ?? (() => 0) })
  `)
  writeFileSync(hostBin, `
    Object.defineProperty(process, 'platform', { value: 'win32' })
    import(${JSON.stringify(pathToFileURL(join(pluginDir, 'process-identity.js')).href)})
      .then(({ processStartDefault }) => console.log(processStartDefault('win32', 101)))
  `)
  const env = { ...process.env, NODE_OPTIONS: '', NODE_PATH: '' }
  assert.equal(execFileSync(process.execPath, [hostBin], { env, encoding: 'utf8', timeout: 15_000 }).trim(), 'win:7')

  // Secondary trusted host-entry fallback works when primary throws MODULE_NOT_FOUND,
  // while relative/untrusted hostEntry values are ignored (never consulting process.cwd()).
  const moduleNotFound = () => Object.assign(new Error("Cannot find module 'koffi'"), { code: 'MODULE_NOT_FOUND' })
  const hostFakeKoffi = { load: () => ({ func: () => () => 0 }) }
  const absoluteHost = process.platform === 'win32' ? 'C:\\app\\host.mjs' : '/app/host.mjs'
  let seenHostEntry = null
  assert.equal(
    loadKoffiModule({
      requirePrimary: () => { throw moduleNotFound() },
      hostEntry: absoluteHost,
      requireFromHost: (entry) => {
        seenHostEntry = entry
        return hostFakeKoffi
      },
    }),
    hostFakeKoffi,
  )
  assert.equal(seenHostEntry, absoluteHost)

  let relativeCalled = false
  assert.equal(
    loadKoffiModule({
      requirePrimary: () => { throw moduleNotFound() },
      hostEntry: './relative-host.mjs',
      requireFromHost: () => {
        relativeCalled = true
        return hostFakeKoffi
      },
    }),
    null,
  )
  assert.equal(relativeCalled, false, 'relative hostEntry must never be consulted')

  assert.equal(
    loadKoffiModule({
      requirePrimary: () => { throw moduleNotFound() },
      hostEntry: absoluteHost,
      requireFromHost: () => { throw moduleNotFound() },
    }),
    null,
  )

  // End-to-end Win32 tool & process-start resolution via injected loadKoffi:
  // succeeds with a valid koffi module and fails closed (never trusting SystemRoot/windir/PATH)
  // when koffi throws MODULE_NOT_FOUND.
  const prevSystemRoot = process.env.SystemRoot
  const prevWindir = process.env.windir
  // The fake CLI is a real Node process, which cannot start on Windows without the real SystemRoot.
  const realSystemEnv = process.platform === 'win32' ? { SystemRoot: prevSystemRoot, windir: prevWindir } : {}
  process.env.SystemRoot = 'C:\\EvilSystemRoot'
  process.env.windir = 'C:\\EvilWindir'
  t.after(() => {
    if (prevSystemRoot === undefined) delete process.env.SystemRoot
    else process.env.SystemRoot = prevSystemRoot
    if (prevWindir === undefined) delete process.env.windir
    else process.env.windir = prevWindir
  })

  const profileDir = agyProfileDir(t)
  const stagingBaseDir = mkdtempSync(join(tmpdir(), 'dsbot-agy-koffi-p1-'))
  t.after(() => rmSync(stagingBaseDir, { recursive: true, force: true }))
  const cli = capturingAgy(t)

  const fakeWinKoffi = {
    load(dll) {
      assert.equal(dll, 'kernel32.dll')
      return {
        func(sig) {
          if (/\bGetSystemDirectoryW\b/.test(sig)) {
            return (buf, size) => {
              const dir = 'E:\\Windows\\System32'
              if (dir.length >= size) return dir.length + 1
              for (let i = 0; i < dir.length; i += 1) buf[i] = dir.charCodeAt(i)
              buf[dir.length] = 0
              return dir.length
            }
          }
          if (/\bOpenProcess\b/.test(sig)) return () => 1
          if (/\bWaitForSingleObject\b/.test(sig)) return () => 0x00000102
          if (/\bGetProcessTimes\b/.test(sig)) {
            return (_h, creation) => {
              const ft = 133820577300000000n
              creation[0] = Number(ft & 0xffffffffn)
              creation[1] = Number((ft >> 32n) & 0xffffffffn)
              return 1
            }
          }
          if (/\bCloseHandle\b/.test(sig)) return () => 1
          if (/\bGetLastError\b/.test(sig)) return () => 0
          return () => 0
        },
      }
    },
  }

  const okCalls = []
  const okView = await probeAntigravityQuota(cli.path, {
    profileDir,
    version: 'agy 1.6.4',
    env: realSystemEnv,
    platform: 'win32',
    stagingBaseDir,
    loadKoffi: () => fakeWinKoffi,
    hardenCommand: async (file, args) => {
      okCalls.push({ file, args })
      if (/whoami\.exe$/i.test(file)) return { stdout: '"CORP\\alice","S-1-5-21-100-200-300-1001"\r\n', stderr: '' }
      if (/icacls\.exe$/i.test(file)) return { stdout: 'processed 1 files\r\n', stderr: '' }
      throw new Error(`unexpected tool: ${file}`)
    },
  })
  assert.equal(okView.status, 'ok')
  assert.equal(okCalls[0].file, 'E:\\Windows\\System32\\whoami.exe')
  assert.equal(okCalls[1].file, 'E:\\Windows\\System32\\icacls.exe')
  assert.equal(probeStagedProcessStart(101, { platform: 'win32', loadKoffi: () => fakeWinKoffi }), 'win:133820577300000000')

  rmSync(cli.capture, { force: true })
  let commandCalledOnMissingKoffi = false
  const missingView = await probeAntigravityQuota(cli.path, {
    profileDir,
    version: 'agy 1.6.4',
    platform: 'win32',
    stagingBaseDir,
    loadKoffi: () => { throw moduleNotFound() },
    hardenCommand: async () => {
      commandCalledOnMissingKoffi = true
      return { stdout: '', stderr: '' }
    },
  })
  assert.deepEqual(missingView, { status: 'error', error: 'probe-failed' })
  assert.equal(commandCalledOnMissingKoffi, false, 'missing koffi must fail closed without trusting SystemRoot/windir/PATH')
  assert.equal(existsSync(cli.capture), false)
  assert.deepEqual(readdirSync(stagingBaseDir), [])
  assert.equal(probeStagedProcessStart(101, { platform: 'win32', loadKoffi: () => { throw moduleNotFound() } }), undefined)
})

test('Antigravity profile probe preserves lastGood on transient token read errors instead of collapsing to not-signed-in (P2-1)', async t => {
  const profileDir = agyProfileDir(t)
  const cli = capturingAgy(t)
  let now = 1_000_000
  const probes = new QuotaProbes(() => now)
  const route = 'local-antigravity@work'

  const seeded = await probes.read(route, {
    probe: signal => probeAntigravityQuota(cli.path, { profileDir, version: 'agy 1.6.4', signal }),
  })
  assert.equal(seeded.status, 'ok')
  assert.equal(seeded.groups[0].windows[0].remainingFraction, 0.8)

  const transientErrors = [
    ['concurrent file change (safe-file changed)', Object.assign(new Error('File changed while reading'), { safeFileReason: 'changed' })],
    ['EBUSY lock', Object.assign(new Error('resource busy'), { code: 'EBUSY' })],
    ['EPERM lock', Object.assign(new Error('operation not permitted'), { code: 'EPERM' })],
    ['EACCES permission', Object.assign(new Error('permission denied'), { code: 'EACCES' })],
    ['EIO read error', Object.assign(new Error('i/o error'), { code: 'EIO' })],
    ['safe-file not-found while regular file still exists', Object.assign(new Error('File not found'), { safeFileReason: 'not-found' })],
    ['safe-file outside during concurrent atomic rename', Object.assign(new Error('File outside workspace'), { safeFileReason: 'outside' })],
  ]

  for (const [label, err] of transientErrors) {
    now += 70_000
    rmSync(cli.capture, { force: true })
    const direct = await probeAntigravityQuota(cli.path, {
      profileDir,
      version: 'agy 1.6.4',
      readTokenFile: async () => { throw err },
    })
    assert.deepEqual(direct, { status: 'error', error: 'probe-failed' }, `${label} must return probe-failed, not not-signed-in`)
    assert.equal(existsSync(cli.capture), false, `${label} must not spawn agy`)

    const cached = await probes.read(route, {
      refresh: true,
      probe: signal => probeAntigravityQuota(cli.path, {
        profileDir,
        version: 'agy 1.6.4',
        signal,
        readTokenFile: async () => { throw err },
      }),
    })
    assert.equal(cached.status, 'ok', `${label} must preserve lastGood reading`)
    assert.equal(cached.stale, true)
    assert.equal(cached.staleError, 'probe-failed')
    assert.equal(cached.groups[0].windows[0].remainingFraction, 0.8)
  }

  // Real filesystem EACCES through real readFileWithinRoot on non-root POSIX.
  if (process.platform !== 'win32' && typeof process.geteuid === 'function' && process.geteuid() !== 0) {
    const tokenPath = join(profileDir, 'antigravity-acp', 'antigravity-oauth-token')
    chmodSync(tokenPath, 0o000)
    t.after(() => { try { chmodSync(tokenPath, 0o600) } catch {} })
    now += 70_000
    rmSync(cli.capture, { force: true })
    const deniedView = await probes.read(route, {
      refresh: true,
      probe: signal => probeAntigravityQuota(cli.path, { profileDir, version: 'agy 1.6.4', signal }),
    })
    assert.equal(deniedView.status, 'ok', 'real EACCES must preserve lastGood')
    assert.equal(deniedView.stale, true)
    assert.equal(deniedView.staleError, 'probe-failed')
    assert.equal(existsSync(cli.capture), false)
    chmodSync(tokenPath, 0o600)
  }

  // Contrast: blank/empty profileDir fails closed to not-signed-in without spawning agy (P2-2 defense-in-depth).
  for (const blank of ['', '   ']) {
    rmSync(cli.capture, { force: true })
    assert.deepEqual(
      await probeAntigravityQuota(cli.path, { profileDir: blank, version: 'agy 1.6.4' }),
      { status: 'unsupported', unsupportedReason: 'not-signed-in' },
    )
    assert.equal(existsSync(cli.capture), false)
  }

  // Contrast: genuine deletion (ENOENT) transitions to not-signed-in and drops lastGood.
  rmSync(join(profileDir, 'antigravity-acp', 'antigravity-oauth-token'))
  now += 70_000
  const signedOut = await probes.read(route, {
    refresh: true,
    probe: signal => probeAntigravityQuota(cli.path, { profileDir, version: 'agy 1.6.4', signal }),
  })
  assert.equal(signedOut.status, 'unsupported')
  assert.equal(signedOut.unsupportedReason, 'not-signed-in')
})

test('Antigravity staged HOME continues retrying with exponential backoff after fast retries fail and stops once cleaned (P2-3)', async t => {
  const stagingBaseDir = mkdtempSync(join(tmpdir(), 'dsbot-agy-backoff-'))
  t.after(() => {
    flushStagedHomesOnExit()
    rmSync(stagingBaseDir, { recursive: true, force: true })
  })
  const profileDir = agyProfileDir(t)
  const cli = capturingAgy(t)

  let locked = true
  let recursiveAttempts = 0
  const retryMaxOptions = []
  const backoffRm = (target, options) => {
    if (options?.recursive === true) {
      recursiveAttempts += 1
      retryMaxOptions.push(options.maxRetries ?? 0)
    }
    if (locked) {
      const error = new Error('locked by AV scanner')
      error.code = 'EBUSY'
      throw error
    }
    return rmSync(target, options)
  }

  const view = await probeAntigravityQuota(cli.path, {
    profileDir,
    version: 'agy 1.6.4',
    stagingBaseDir,
    cleanupRm: backoffRm,
    cleanupRetryDelayMs: 10,
    cleanupBackoffBaseMs: 25,
    cleanupBackoffMaxMs: 60,
  })
  assert.equal(view.status, 'ok')
  const stagedHome = readCapture(cli).home
  const stagedToken = join(stagedHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')

  // Must continue past the 6th attempt (initial + 5 fast retries) into long-tail backoff.
  await t.waitFor(() => {
    assert.ok(recursiveAttempts >= 8, `expected backoff retries past 6 fast attempts, got ${recursiveAttempts}`)
  }, { timeout: 5_000, interval: 15 })
  assert.equal(retryMaxOptions.slice(6).every(value => value === 0), true, 'long-tail backoff ticks must not block the event loop with sync maxRetries')
  assert.equal(existsSync(stagedHome), true)
  assert.equal(existsSync(stagedToken), true)
  assert.ok(pendingStagedHomeCount() >= 1)

  // Release the lock with NO new probe, NO manual sweep, and NO process exit:
  // the unref'd exponential-backoff sweeper must clean up automatically and stop.
  locked = false
  await t.waitFor(() => {
    assert.equal(existsSync(stagedHome), false, 'backoff sweeper must remove staged HOME once lock clears')
    assert.equal(existsSync(stagedToken), false, 'backoff sweeper must remove staged token copy once lock clears')
    assert.equal(pendingStagedHomeCount(), 0, 'pending cleanup set must drain automatically')
  }, { timeout: 5_000, interval: 15 })

  const settledAttempts = recursiveAttempts
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(recursiveAttempts, settledAttempts, 'backoff timer must stop automatically once cleaned')

  // Symlink swap during backoff phase must still fail safe and stop retrying immediately.
  if (process.platform !== 'win32') {
    rmSync(cli.capture, { force: true })
    const victimDir = mkdtempSync(join(tmpdir(), 'dsbot-agy-backoff-victim-'))
    t.after(() => rmSync(victimDir, { recursive: true, force: true }))
    writeFileSync(join(victimDir, 'secret.txt'), 'keep-safe')
    let swapLocked = true
    let swapAttempts = 0
    const swapRm = (_target, options) => {
      if (options?.recursive === true) swapAttempts += 1
      if (swapLocked) {
        const err = new Error('locked')
        err.code = 'EBUSY'
        throw err
      }
      return rmSync(_target, options)
    }
    const swapView = await probeAntigravityQuota(cli.path, {
      profileDir,
      version: 'agy 1.6.4',
      stagingBaseDir,
      cleanupRm: swapRm,
      cleanupRetryDelayMs: 10,
      cleanupBackoffBaseMs: 25,
      cleanupBackoffMaxMs: 60,
    })
    assert.equal(swapView.status, 'ok')
    const swapHome = readCapture(cli).home
    await t.waitFor(() => {
      assert.ok(swapAttempts >= 7, 'wait until long-tail backoff phase starts')
    }, { timeout: 5_000, interval: 15 })
    rmSync(swapHome, { recursive: true, force: true })
    symlinkSync(victimDir, swapHome)
    swapLocked = false
    await t.waitFor(() => {
      assert.equal(pendingStagedHomeCount(), 0, 'symlink swap must cancel backoff tracking')
    }, { timeout: 5_000, interval: 15 })
    assert.equal(readFileSync(join(victimDir, 'secret.txt'), 'utf8'), 'keep-safe')
    assert.ok(lstatSync(swapHome).isSymbolicLink())
    rmSync(swapHome, { force: true })
  }
})

test('Antigravity staged-home cleanup classifies lstatSync errors without throwing in finally or setTimeout(retryAttempt)', async t => {
  const stagingBaseDir = mkdtempSync(join(tmpdir(), 'dsbot-agy-lstat-err-'))
  t.after(() => {
    flushStagedHomesOnExit()
    rmSync(stagingBaseDir, { recursive: true, force: true })
  })
  const profileDir = agyProfileDir(t)
  const cli = capturingAgy(t)

  // Direct tryCleanupStagedHomeOnce classification: missing/ENOTDIR -> 'missing',
  // EACCES/EPERM/EBUSY/EIO -> 'failed' (never throws).
  const directDir = mkdtempSync(join(stagingBaseDir, 'dsb-agy-quota-direct-'))
  for (const code of ['ENOENT', 'ENOTDIR']) {
    const missingOutcome = tryCleanupStagedHomeOnce(directDir, {
      lstat: () => { throw Object.assign(new Error(code), { code }) },
    })
    assert.equal(missingOutcome, 'missing', `${code} must classify as missing`)
  }
  for (const code of ['EACCES', 'EPERM', 'EBUSY', 'EIO']) {
    const errOutcome = tryCleanupStagedHomeOnce(directDir, {
      lstat: () => { throw Object.assign(new Error(code), { code }) },
    })
    assert.equal(errOutcome, 'failed', `${code} on initial lstat must classify as failed without throwing`)
  }
  // Post-removal lstat error must also return 'failed' instead of throwing.
  let postCalls = 0
  const postErrOutcome = tryCleanupStagedHomeOnce(directDir, {
    rm: () => {},
    lstat: (target, options) => {
      postCalls += 1
      if (postCalls === 1) return lstatSync(target, options)
      throw Object.assign(new Error('i/o error'), { code: 'EIO' })
    },
  })
  assert.equal(postErrOutcome, 'failed', 'post-removal EIO lstat must classify as failed without throwing')
  assert.equal(existsSync(directDir), true)
  rmSync(directDir, { recursive: true, force: true })

  // End-to-end: initial cleanup in finally + setTimeout(retryAttempt) callbacks
  // survive EACCES/EPERM/EIO without crashing Node or masking the probe result,
  // and finish cleaning up automatically once the transient lstat error clears.
  const uncaught = []
  const onUncaught = (error) => { uncaught.push(error) }
  process.on('uncaughtException', onUncaught)
  t.after(() => process.off('uncaughtException', onUncaught))

  const errorSequence = ['EACCES', 'EPERM', 'EIO']
  let lstatBlocked = true
  let lstatErrors = 0
  const flakyLstat = (target, options) => {
    if (lstatBlocked) {
      const code = errorSequence[lstatErrors % errorSequence.length]
      lstatErrors += 1
      throw Object.assign(new Error(`transient ${code}`), { code })
    }
    return lstatSync(target, options)
  }

  const view = await probeAntigravityQuota(cli.path, {
    profileDir,
    version: 'agy 1.6.4',
    stagingBaseDir,
    cleanupLstat: flakyLstat,
    cleanupRetryDelayMs: 15,
    cleanupBackoffBaseMs: 30,
    cleanupBackoffMaxMs: 60,
  })
  assert.equal(view.status, 'ok', 'initial lstat EACCES/EPERM/EIO in finally must never mask the probe result')
  assert.equal(view.groups[0].windows[0].remainingFraction, 0.8)
  const stagedHome = readCapture(cli).home
  assert.equal(existsSync(stagedHome), true)

  // Let several setTimeout(retryAttempt) ticks execute under EACCES/EPERM/EIO.
  await t.waitFor(() => {
    assert.ok(lstatErrors >= 6, `expected multiple retryAttempt ticks under lstat errors, saw ${lstatErrors}`)
  }, { timeout: 5_000, interval: 15 })
  assert.deepEqual(uncaught, [], 'setTimeout(retryAttempt) must never emit uncaught exceptions')
  assert.ok(pendingStagedHomeCount() >= 1, 'entry must remain tracked while lstat errors persist')

  // Clear the transient lstat error: retryAttempt must clean up automatically.
  lstatBlocked = false
  await t.waitFor(() => {
    assert.equal(existsSync(stagedHome), false, 'staged HOME must be cleaned once EACCES/EPERM/EIO clears')
    assert.equal(pendingStagedHomeCount(), 0, 'pending cleanup set must drain once cleaned')
  }, { timeout: 5_000, interval: 15 })
  assert.deepEqual(uncaught, [], 'no uncaught exceptions during recovery')
})

test('flushStagedHomesOnExit continues cleaning remaining entries when one entry throws on lstat', async t => {
  const stagingBaseDir = mkdtempSync(join(tmpdir(), 'dsbot-agy-flush-lstat-'))
  t.after(() => {
    flushStagedHomesOnExit()
    rmSync(stagingBaseDir, { recursive: true, force: true })
  })
  const profileDir = agyProfileDir(t)
  const cli = capturingAgy(t)

  const alwaysBusy = () => {
    throw Object.assign(new Error('locked'), { code: 'EBUSY' })
  }
  const v1 = await probeAntigravityQuota(cli.path, {
    profileDir,
    version: 'agy 1.6.4',
    stagingBaseDir,
    cleanupRm: alwaysBusy,
    cleanupRetryDelayMs: 60_000,
  })
  assert.equal(v1.status, 'ok')
  const home1 = readCapture(cli).home

  rmSync(cli.capture, { force: true })
  const v2 = await probeAntigravityQuota(cli.path, {
    profileDir,
    version: 'agy 1.6.4',
    stagingBaseDir,
    cleanupRm: alwaysBusy,
    cleanupRetryDelayMs: 60_000,
  })
  assert.equal(v2.status, 'ok')
  const home2 = readCapture(cli).home
  assert.notEqual(home1, home2)
  assert.equal(existsSync(home1), true)
  assert.equal(existsSync(home2), true)

  // Flush with lstat throwing EACCES on home1: home2 must still be cleaned,
  // and home1 must stay tracked so a subsequent flush removes it once EACCES clears.
  const partialRemoved = flushStagedHomesOnExit({
    lstat: (target, options) => {
      if (resolve(target) === resolve(home1)) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
      }
      return lstatSync(target, options)
    },
  })
  assert.equal(partialRemoved, 1, 'flush must continue past failing lstat and clean remaining staged homes')
  assert.equal(existsSync(home2), false, 'healthy staged home must be cleaned')
  assert.equal(existsSync(home1), true, 'failing staged home remains untouched while lstat throws')

  const remainingRemoved = flushStagedHomesOnExit()
  assert.equal(remainingRemoved, 1, 'failing staged home must be cleaned once lstat succeeds')
  assert.equal(existsSync(home1), false)
  assert.equal(pendingStagedHomeCount(), 0)
})

test('Antigravity default staging root prefers verified private XDG_RUNTIME_DIR and falls back cleanly when /tmp root is squatted', async t => {
  if (process.platform === 'win32') {
    t.skip('POSIX UID/mode staging root semantics')
    return
  }
  const sandbox = mkdtempSync(join(tmpdir(), 'dsbot-agy-squat-'))
  t.after(() => {
    flushStagedHomesOnExit()
    rmSync(sandbox, { recursive: true, force: true })
  })
  const uid = typeof process.geteuid === 'function' ? process.geteuid() : process.getuid()
  const profileDir = agyProfileDir(t)
  const cli = capturingAgy(t)

  // 1. Verified private XDG_RUNTIME_DIR (non-symlink, owned by uid, 0o700) is preferred.
  const privateXdg = join(sandbox, 'xdg-private')
  mkdirSync(privateXdg, { mode: 0o700 })
  chmodSync(privateXdg, 0o700)
  const fakeTmp = join(sandbox, 'tmp')
  mkdirSync(fakeTmp, { mode: 0o755 })

  assert.equal(
    defaultAntigravityStagingRoot({ env: { XDG_RUNTIME_DIR: privateXdg }, uid }),
    join(resolve(privateXdg), `dsb-agy-quota-staged-${uid}`),
  )
  const xdgView = await probeAntigravityQuota(cli.path, {
    profileDir,
    version: 'agy 1.6.4',
    stagingTmpDir: fakeTmp,
    stagingEnv: { XDG_RUNTIME_DIR: privateXdg },
  })
  assert.equal(xdgView.status, 'ok')
  const xdgCapture = readCapture(cli)
  assert.equal(resolve(dirname(xdgCapture.home)), join(resolve(privateXdg), `dsb-agy-quota-staged-${uid}`))
  assert.equal(existsSync(xdgCapture.home), false)

  // 2. Unsafe XDG_RUNTIME_DIR (group/world-accessible, symlink, relative, missing, or wrong UID)
  // is ignored in favor of the uncontested <tmp>/dsb-agy-quota-staged-<uid> default.
  const wideXdg = join(sandbox, 'xdg-wide')
  mkdirSync(wideXdg, { mode: 0o755 })
  chmodSync(wideXdg, 0o755)
  const linkXdg = join(sandbox, 'xdg-link')
  symlinkSync(privateXdg, linkXdg)

  for (const [label, badEnv, customLstat] of [
    ['0o755 mode', { XDG_RUNTIME_DIR: wideXdg }, undefined],
    ['symlink', { XDG_RUNTIME_DIR: linkXdg }, undefined],
    ['relative path', { XDG_RUNTIME_DIR: './relative-xdg' }, undefined],
    ['missing dir', { XDG_RUNTIME_DIR: join(sandbox, 'does-not-exist') }, undefined],
    ['wrong UID', { XDG_RUNTIME_DIR: privateXdg }, (target, options) => {
      const st = lstatSync(target, options)
      if (st !== undefined && resolve(target) === resolve(privateXdg)) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: uid + 1 })
      }
      return st
    }],
  ]) {
    assert.equal(
      defaultAntigravityStagingRoot({ env: badEnv, uid, lstat: customLstat }),
      join(resolve(tmpdir()), `dsb-agy-quota-staged-${uid}`),
      `unsafe XDG_RUNTIME_DIR (${label}) must be ignored`,
    )
  }

  // 3. Multi-user /tmp squatting DoS: primary <tmp>/dsb-agy-quota-staged-<uid> is owned
  // by another UID. Default staging falls back to a process-private 0o700 mkdtempSync
  // root (reused across probes) and cleans the empty fallback root on exit flush.
  const squattedRoot = join(fakeTmp, `dsb-agy-quota-staged-${uid}`)
  mkdirSync(squattedRoot, { mode: 0o700 })
  writeFileSync(join(squattedRoot, 'attacker-marker.txt'), 'do-not-touch')
  const squatLstat = (target, options) => {
    const st = lstatSync(target, options)
    if (st !== undefined && resolve(target) === resolve(squattedRoot)) {
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: uid + 1 })
    }
    return st
  }

  rmSync(cli.capture, { force: true })
  const fallbackView1 = await probeAntigravityQuota(cli.path, {
    profileDir,
    version: 'agy 1.6.4',
    stagingTmpDir: fakeTmp,
    stagingEnv: {},
    stagingLstat: squatLstat,
  })
  assert.equal(fallbackView1.status, 'ok', 'squatted fixed staging root must fall back cleanly instead of failing every probe')
  const fallbackCapture1 = readCapture(cli)
  const fallbackRoot1 = resolve(dirname(fallbackCapture1.home))
  assert.notEqual(fallbackRoot1, resolve(squattedRoot), 'fallback root must not be the squatted fixed path')
  assert.equal(resolve(dirname(fallbackRoot1)), resolve(fakeTmp), 'fallback root lives under tmp base')
  assert.match(basename(fallbackRoot1), new RegExp(`^dsb-agy-quota-staged-${process.pid}-`))
  assert.equal(lstatSync(fallbackRoot1).mode & 0o777, 0o700, 'private fallback root must enforce 0o700')
  assert.equal(existsSync(fallbackCapture1.home), false, 'staged HOME inside fallback root must be cleaned')
  assert.equal(readFileSync(join(squattedRoot, 'attacker-marker.txt'), 'utf8'), 'do-not-touch', 'squatted directory must never be touched')

  // Second probe reuses the verified private fallback root rather than spamming new temp roots.
  rmSync(cli.capture, { force: true })
  const fallbackView2 = await probeAntigravityQuota(cli.path, {
    profileDir,
    version: 'agy 1.6.4',
    stagingTmpDir: fakeTmp,
    stagingEnv: {},
    stagingLstat: squatLstat,
  })
  assert.equal(fallbackView2.status, 'ok')
  const fallbackRoot2 = resolve(dirname(readCapture(cli).home))
  assert.equal(fallbackRoot2, fallbackRoot1, 'subsequent probes should reuse the verified process-private fallback root')

  // Exit flush removes the empty process-private fallback root cleanly.
  flushStagedHomesOnExit()
  assert.equal(existsSync(fallbackRoot1), false, 'flushStagedHomesOnExit must remove empty private fallback root')

  // Explicit stagingBaseDir failing ownership check MUST still fail closed without falling back.
  rmSync(cli.capture, { force: true })
  const explicitDenied = await probeAntigravityQuota(cli.path, {
    profileDir,
    version: 'agy 1.6.4',
    stagingBaseDir: squattedRoot,
    stagingLstat: squatLstat,
  })
  assert.deepEqual(explicitDenied, { status: 'error', error: 'probe-failed' }, 'explicit stagingBaseDir owned by another user must fail closed')
  assert.equal(existsSync(cli.capture), false)
})

test('restart orphan sweep cleans dead staged homes across XDG, fixed temp, and rediscovered private fallback roots while protecting foreign, symlinked, and live roots', async t => {
  if (process.platform === 'win32') {
    t.skip('POSIX UID/mode/SIGKILL staging root semantics')
    return
  }
  const sandbox = mkdtempSync(join(tmpdir(), 'dsbot-agy-restart-sweep-'))
  const readyFile = join(sandbox, 'crashed-child-ready.json')
  let crashingChild
  let hangingAgyPid
  let livePeer
  // Node's t.after hooks run FIFO: reap direct children and the detached
  // agy-hang-crash grandchild spawned by discover.js before removing `sandbox`.
  t.after(async () => {
    try {
      await reapChild(crashingChild)
      if (hangingAgyPid === undefined && existsSync(readyFile)) {
        try { hangingAgyPid = JSON.parse(readFileSync(readyFile, 'utf8')).pid } catch {}
      }
      await reapDetachedProcess(hangingAgyPid)
      await reapChild(livePeer)
      flushStagedHomesOnExit()
    } finally {
      rmSync(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  })
  const uid = typeof process.geteuid === 'function' ? process.geteuid() : process.getuid()
  const profileDir = agyProfileDir(t)
  const privateXdg = join(sandbox, 'xdg-private')
  const fakeTmp = join(sandbox, 'tmp')
  mkdirSync(privateXdg, { mode: 0o700 })
  chmodSync(privateXdg, 0o700)
  mkdirSync(fakeTmp, { mode: 0o755 })

  const plantStagedHome = (rootDir, { pid, startTag = null, nonce }) => {
    const dirName = startTag !== null
      ? `dsb-agy-quota-${pid}-s${startTag}-${nonce}`
      : `dsb-agy-quota-${pid}-${nonce}`
    const stagedHome = join(rootDir, dirName)
    mkdirSync(join(stagedHome, '.gemini', 'antigravity-cli'), { recursive: true, mode: 0o700 })
    writeFileSync(join(stagedHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), AGY_PROFILE_TOKEN, { mode: 0o600 })
    writeFileSync(join(stagedHome, ANTIGRAVITY_STAGED_MARKER), JSON.stringify({
      owner: 'ds-bot',
      purpose: 'antigravity-quota-staged-home',
      version: 1,
      pid,
      startTag,
      nonce,
      createdAt: Date.now() - 10_000,
    }), { mode: 0o600 })
    return stagedHome
  }

  // 1. Real child-process crash (SIGKILL) while staging credentials in a private
  // mkdtemp fallback root under a squatted fixed temp root. The parent process
  // has zero in-memory registry entries for the child's fallback root (true restart).
  const squattedFixedTmpRoot = join(fakeTmp, `dsb-agy-quota-staged-${uid}`)
  mkdirSync(squattedFixedTmpRoot, { mode: 0o700 })
  chmodSync(squattedFixedTmpRoot, 0o700)

  const hangingAgy = fakeCli(t, 'agy-hang-crash', `
import { renameSync, writeFileSync } from 'node:fs'
const tmp = ${JSON.stringify(`${readyFile}.tmp`)}
writeFileSync(tmp, JSON.stringify({ home: process.env.HOME, pid: process.pid }))
renameSync(tmp, ${JSON.stringify(readyFile)})
setInterval(() => {}, 60_000)
`)
  const quotaModuleUrl = new URL('../src/host/local-agents/quota.js', import.meta.url).href
  const crashRunner = join(sandbox, 'crash-runner.mjs')
  writeFileSync(crashRunner, `
import { lstatSync } from 'node:fs'
import { resolve } from 'node:path'
import { probeAntigravityQuota } from ${JSON.stringify(quotaModuleUrl)}
const squatted = resolve(${JSON.stringify(squattedFixedTmpRoot)})
const uid = typeof process.geteuid === 'function' ? process.geteuid() : process.getuid()
const squatLstat = (target, options) => {
  const st = lstatSync(target, options)
  if (st !== undefined && resolve(target) === squatted) {
    return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: uid + 1 })
  }
  return st
}
await probeAntigravityQuota(${JSON.stringify(hangingAgy.path)}, {
  profileDir: ${JSON.stringify(profileDir)},
  version: 'agy 1.6.4',
  stagingTmpDir: ${JSON.stringify(fakeTmp)},
  stagingEnv: {},
  stagingLstat: squatLstat,
})
`)

  crashingChild = spawn(process.execPath, [crashRunner], { stdio: 'ignore' })
  const deadline = Date.now() + 10_000
  while (!existsSync(readyFile)) {
    if (crashingChild.exitCode !== null || Date.now() > deadline) {
      throw new Error('crashing child did not stage credentials before timeout')
    }
    await new Promise(r => setTimeout(r, 25))
  }
  const readyData = JSON.parse(readFileSync(readyFile, 'utf8'))
  const crashedStagedHome = readyData.home
  hangingAgyPid = readyData.pid
  const crashedFallbackRoot = resolve(dirname(crashedStagedHome))
  assert.equal(resolve(dirname(crashedFallbackRoot)), resolve(fakeTmp))
  assert.equal(existsSync(join(crashedStagedHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')), true)

  const crashedExited = new Promise(resolveExit => crashingChild.once('exit', resolveExit))
  crashingChild.kill('SIGKILL')
  await crashedExited
  // discover.js spawns the CLI with detached: true, so SIGKILLing crashingChild
  // leaves hangingAgy alive as a ppid=1 orphan unless we reap its process group.
  await reapDetachedProcess(hangingAgyPid)
  assert.throws(() => process.kill(hangingAgyPid, 0), { code: 'ESRCH' }, 'detached agy-hang-crash grandchild must be reaped')
  assert.equal(existsSync(crashedStagedHome), true, 'SIGKILL leaves staged credential directory on disk')
  assert.equal(existsSync(crashedFallbackRoot), true, 'SIGKILL leaves private fallback root on disk')

  // 2. Real live peer process whose fallback roots (both populated AND empty) MUST survive.
  livePeer = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore' })
  const livePeerStart = probeStagedProcessStart(livePeer.pid)
  const livePeerTag = typeof livePeerStart === 'string' && livePeerStart !== ''
    ? createHash('sha256').update(livePeerStart).digest('hex').slice(0, 12)
    : null

  const livePopulatedFallback = join(fakeTmp, livePeerTag !== null
    ? `dsb-agy-quota-staged-${livePeer.pid}-s${livePeerTag}-live01`
    : `dsb-agy-quota-staged-${livePeer.pid}-live01`)
  mkdirSync(livePopulatedFallback, { mode: 0o700 })
  chmodSync(livePopulatedFallback, 0o700)
  const liveStagedHome = plantStagedHome(livePopulatedFallback, {
    pid: livePeer.pid,
    startTag: livePeerTag,
    nonce: '1111222233334444',
  })

  const liveEmptyFallback = join(fakeTmp, livePeerTag !== null
    ? `dsb-agy-quota-staged-${livePeer.pid}-s${livePeerTag}-live02`
    : `dsb-agy-quota-staged-${livePeer.pid}-live02`)
  mkdirSync(liveEmptyFallback, { mode: 0o700 })
  chmodSync(liveEmptyFallback, 0o700)

  // 3. Dead staged homes in BOTH fixed roots (XDG runtime root AND fixed OS temp root)
  // plus legacy (no startTag) and PID-reused (mismatched startTag) private fallback roots.
  const deadPid = crashingChild.pid
  const xdgFixedRoot = join(privateXdg, `dsb-agy-quota-staged-${uid}`)
  mkdirSync(xdgFixedRoot, { mode: 0o700 })
  chmodSync(xdgFixedRoot, 0o700)
  const xdgDeadHome = plantStagedHome(xdgFixedRoot, { pid: deadPid, nonce: 'aaaa1111bbbb2222' })
  const fixedTmpDeadHome = plantStagedHome(squattedFixedTmpRoot, { pid: deadPid, nonce: 'cccc3333dddd4444' })

  const legacyFallbackRoot = join(fakeTmp, `dsb-agy-quota-staged-${deadPid}-leg001`)
  mkdirSync(legacyFallbackRoot, { mode: 0o700 })
  chmodSync(legacyFallbackRoot, 0o700)
  const legacyDeadHome = plantStagedHome(legacyFallbackRoot, { pid: deadPid, nonce: 'eeee5555ffff6666' })

  const staleTag = livePeerTag === '000000000000' ? '111111111111' : '000000000000'
  let reusedPidFallbackRoot = null
  let reusedPidDeadHome = null
  if (livePeerTag !== null) {
    reusedPidFallbackRoot = join(fakeTmp, `dsb-agy-quota-staged-${livePeer.pid}-s${staleTag}-reuse1`)
    mkdirSync(reusedPidFallbackRoot, { mode: 0o700 })
    chmodSync(reusedPidFallbackRoot, 0o700)
    reusedPidDeadHome = plantStagedHome(reusedPidFallbackRoot, {
      pid: livePeer.pid,
      startTag: staleTag,
      nonce: '7777888899990000',
    })
  }

  // 4. Unsafe / foreign fallback roots that MUST NEVER be swept or removed:
  // - Symlinked fallback root pointing to a victim directory
  const victimDir = join(sandbox, 'victim-dir')
  mkdirSync(victimDir, { mode: 0o700 })
  const victimDeadHome = plantStagedHome(victimDir, { pid: deadPid, nonce: '1234123412341234' })
  const symlinkFallbackRoot = join(fakeTmp, `dsb-agy-quota-staged-${deadPid}-link01`)
  symlinkSync(victimDir, symlinkFallbackRoot)

  // - Group/world-accessible (0o755) fallback root
  const wideFallbackRoot = join(fakeTmp, `dsb-agy-quota-staged-${deadPid}-wide01`)
  mkdirSync(wideFallbackRoot, { mode: 0o755 })
  chmodSync(wideFallbackRoot, 0o755)
  const wideDeadHome = plantStagedHome(wideFallbackRoot, { pid: deadPid, nonce: '2345234523452345' })

  // - Foreign-UID fallback root (simulated via custom lstat)
  const foreignUidFallbackRoot = join(fakeTmp, `dsb-agy-quota-staged-${deadPid}-fuid01`)
  mkdirSync(foreignUidFallbackRoot, { mode: 0o700 })
  chmodSync(foreignUidFallbackRoot, 0o700)
  const foreignUidDeadHome = plantStagedHome(foreignUidFallbackRoot, { pid: deadPid, nonce: '3456345634563456' })

  // - Dead 0o700 fallback root carrying a foreign user file alongside a dead staged home:
  //   the verified dead staged home is swept, while the foreign file and dir stay intact.
  const mixedFallbackRoot = join(fakeTmp, `dsb-agy-quota-staged-${deadPid}-keep01`)
  mkdirSync(mixedFallbackRoot, { mode: 0o700 })
  chmodSync(mixedFallbackRoot, 0o700)
  const mixedDeadHome = plantStagedHome(mixedFallbackRoot, { pid: deadPid, nonce: '4567456745674567' })
  writeFileSync(join(mixedFallbackRoot, 'user-notes.txt'), 'do-not-delete')

  const foreignUidLstat = (target, options) => {
    const st = lstatSync(target, options)
    if (st !== undefined && resolve(target) === resolve(foreignUidFallbackRoot)) {
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: uid + 1 })
    }
    return st
  }

  // Run startup-equivalent default sweep with XDG_RUNTIME_DIR valid: must sweep XDG
  // fixed root, fixed OS temp root, AND rediscovered private fallback roots in one pass.
  const removed = sweepOrphanStagedAntigravityHomes({
    tmpBaseDir: fakeTmp,
    env: { XDG_RUNTIME_DIR: privateXdg },
    uid,
    lstat: foreignUidLstat,
  })
  const expectedRemoved = 5 + (reusedPidDeadHome !== null ? 1 : 0)
  assert.equal(removed, expectedRemoved, 'must sweep dead homes across XDG, fixed temp, and all safe dead fallback roots')

  // Cleaned dead staged homes + cleaned empty dead fallback roots
  assert.equal(existsSync(crashedStagedHome), false, 'SIGKILLed child staged HOME must be removed')
  assert.equal(existsSync(crashedFallbackRoot), false, 'now-empty dead private fallback root must be removed')
  assert.equal(existsSync(xdgDeadHome), false, 'XDG fixed root dead staged HOME must be removed')
  assert.equal(existsSync(fixedTmpDeadHome), false, 'fixed temp root dead staged HOME must be removed even when XDG is valid')
  assert.equal(existsSync(legacyDeadHome), false, 'legacy dead fallback root staged HOME must be removed')
  assert.equal(existsSync(legacyFallbackRoot), false, 'now-empty legacy dead fallback root must be removed')
  if (reusedPidDeadHome !== null) {
    assert.equal(existsSync(reusedPidDeadHome), false, 'PID-reused staged HOME with mismatched startTag must be removed')
    assert.equal(existsSync(reusedPidFallbackRoot), false, 'PID-reused dead fallback root must be removed')
  }
  assert.equal(existsSync(mixedDeadHome), false, 'dead staged HOME inside mixed fallback root must be removed')
  assert.equal(readFileSync(join(mixedFallbackRoot, 'user-notes.txt'), 'utf8'), 'do-not-delete', 'foreign file in fallback root must survive')
  assert.equal(existsSync(mixedFallbackRoot), true, 'non-empty fallback root must never be recursively deleted')

  // Fixed roots themselves stay in place (only empty dead fallback roots are rmdir'd)
  assert.equal(existsSync(xdgFixedRoot), true)
  assert.equal(existsSync(squattedFixedTmpRoot), true)

  // Protected live peer, symlink, wide-mode, and foreign-UID roots stay 100% untouched
  assert.equal(existsSync(liveStagedHome), true, 'live peer staged HOME in fallback root must survive')
  assert.equal(existsSync(livePopulatedFallback), true)
  assert.equal(existsSync(liveEmptyFallback), true, 'live peer empty fallback root must not be removed')
  assert.equal(lstatSync(symlinkFallbackRoot).isSymbolicLink(), true)
  assert.equal(existsSync(victimDeadHome), true, 'symlinked fallback root target must never be swept')
  assert.equal(existsSync(wideDeadHome), true, '0o755 fallback root must never be swept')
  assert.equal(existsSync(foreignUidDeadHome), true, 'foreign-UID fallback root must never be swept')

  // 5. Pre-probe default sweep also cleans prior dead private fallback roots while
  // keeping the probe's own newly created fallback root intact.
  const preProbeTmp = join(sandbox, 'pre-probe-tmp')
  mkdirSync(preProbeTmp, { mode: 0o755 })
  const preProbeSquatted = join(preProbeTmp, `dsb-agy-quota-staged-${uid}`)
  mkdirSync(preProbeSquatted, { mode: 0o700 })
  const priorDeadFallback = join(preProbeTmp, `dsb-agy-quota-staged-${deadPid}-prior1`)
  mkdirSync(priorDeadFallback, { mode: 0o700 })
  chmodSync(priorDeadFallback, 0o700)
  const priorDeadHome = plantStagedHome(priorDeadFallback, { pid: deadPid, nonce: '5678567856785678' })

  const preProbeSquatLstat = (target, options) => {
    const st = lstatSync(target, options)
    if (st !== undefined && resolve(target) === resolve(preProbeSquatted)) {
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: uid + 1 })
    }
    return st
  }
  const cli = capturingAgy(t)
  const probeView = await probeAntigravityQuota(cli.path, {
    profileDir,
    version: 'agy 1.6.4',
    stagingTmpDir: preProbeTmp,
    stagingEnv: {},
    stagingLstat: preProbeSquatLstat,
  })
  assert.equal(probeView.status, 'ok', 'default probe must succeed while pre-probe sweep runs')
  assert.equal(existsSync(priorDeadHome), false, 'pre-probe default sweep must reap dead staged HOME in prior private fallback root')
  assert.equal(existsSync(priorDeadFallback), false, 'pre-probe default sweep must remove now-empty dead private fallback root')
})
