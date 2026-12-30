import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { PROTOCOL_VERSION, clearRelayCapacityProbeCache, createControlFrame } from '../link.js'
import { install as installDiagnostics } from '../src/host/diagnostics.js'
import { install as installPhone, remoteState } from '../src/host/phone.js'

function fakeContext() {
  const cleanups = []
  return {
    logger: { warn() {} },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    async dispose() {
      for (const cleanup of cleanups.reverse()) await cleanup()
    },
  }
}

class MockSocket {
  constructor() {
    this.readyState = 0
    this.binaryType = 'arraybuffer'
    this.sent = []
    this.onopen = null
    this.onmessage = null
    this.onerror = null
    this.onclose = null
  }
  send(data) { this.sent.push(data) }
  close() { this.readyState = 3 }
}

function acceptHello(socket) {
  socket.readyState = 1
  socket.onopen?.()
  socket.onmessage?.({
    data: JSON.stringify(createControlFrame('hello.ack', {
      protocol: PROTOCOL_VERSION,
      serverVersion: '1',
      connectionSessionId: 'phone-diag',
      heartbeatIntervalMs: 30_000,
      maxControlFrameBytes: 65536,
      maxRelayFrameBytes: 1048576,
      capabilities: ['transport.relay'],
    })),
  })
}

async function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

function makeHarness(t, phoneOpts = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-phone-diag-'))
  const ctx = fakeContext()
  const sockets = []
  let liveNotifications = 0
  const rt = {
    home,
    ctx,
    config: { diagnosticsFile: false },
    state: { bots: {}, rooms: {}, mainBotIds: [], revision: 1 },
    redactSecrets: text => text,
    load: async () => {},
    readOnly: () => undefined,
    feedTap: () => () => {},
    notifyLive: () => { liveNotifications += 1 },
  }
  installDiagnostics(rt)
  installPhone(rt, {
    fetchFn: async () => new Response('', { status: 404 }),
    relayRetryMs: [20, 40],
    relayDiagCooldownMs: 60_000,
    createSocketFn: () => {
      const s = new MockSocket()
      sockets.push(s)
      return s
    },
    ...phoneOpts,
  })
  rt.phoneServe(async () => ({ ok: true, value: null }))
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  return { rt, sockets, liveCount: () => liveNotifications }
}

test('phone relay socket onerror writes sanitized diagnostics to host report and phoneView, and strips diagnostic from remoteState', async (t) => {
  const { rt, sockets } = makeHarness(t)
  await rt.phoneEndpoint('phone-set', { mode: 'custom-relay', server: 'wss://relay.example.test/v1/link', on: true })
  await waitFor(() => sockets.length === 1)

  const err = Object.assign(
    new Error('connect ECONNREFUSED 198.51.100.10:443 via https://proxyuser:fake-proxy-pass@proxy.example.test/?token=fake-secret-token'),
    { code: 'ECONNREFUSED', syscall: 'connect' },
  )
  sockets[0].onerror?.({ error: err })

  const view = rt.phoneView()
  assert.ok(view.error?.includes('ECONNREFUSED'), view.error)
  assert.equal(view.error?.includes('fake-proxy-pass'), false)
  assert.equal(view.error?.includes('fake-secret-token'), false)
  assert.equal(view.diagnostic?.kind, 'error')
  assert.equal(view.diagnostic?.code, 'ECONNREFUSED')
  assert.equal(view.diagnostic?.accepted, false)

  // Remote clients must never receive local transport diagnostic metadata or its mirrored error text.
  const remoteView = remoteState({ phone: view })
  assert.equal(Object.hasOwn(remoteView.phone, 'diagnostic'), false)
  assert.equal(Object.hasOwn(remoteView.phone, 'error'), false)

  const report = await rt.diagnostics.report()
  assert.equal(report.markdown.includes('No host errors recorded.'), false, report.markdown)
  assert.ok(report.markdown.includes('phone-relay'), report.markdown)
  assert.ok(report.markdown.includes('[ECONNREFUSED]'), report.markdown)
  assert.ok(report.markdown.includes('custom relay (wss)'), report.markdown)
  assert.equal(report.markdown.includes('fake-proxy-pass'), false)
  assert.equal(report.markdown.includes('fake-secret-token'), false)
})

test('custom relay hostname is redacted in public host diagnostics while preserved in local phoneView', async (t) => {
  const { rt, sockets } = makeHarness(t)
  await rt.phoneEndpoint('phone-set', { server: 'wss://my-private-relay.corp.example/v1/link', on: true })
  await waitFor(() => sockets.length === 1)

  const err = Object.assign(
    new Error('getaddrinfo ENOTFOUND my-private-relay.corp.example'),
    { code: 'ENOTFOUND' },
  )
  sockets[0].onerror?.({ error: err })

  const view = rt.phoneView()
  assert.ok(view.error?.includes('my-private-relay.corp.example'), view.error)

  const report = await rt.diagnostics.report()
  assert.ok(report.markdown.includes('[ENOTFOUND]'), report.markdown)
  assert.ok(report.markdown.includes('custom relay (wss)'), report.markdown)
  assert.ok(report.markdown.includes('[custom-relay]'), report.markdown)
  assert.equal(report.markdown.includes('my-private-relay.corp.example'), false, 'private custom relay host must not leak into public diagnostics')
})

test('custom IPv6 literal relay address (unbracketed in OS errors) is redacted in public host diagnostics', async (t) => {
  const { rt, sockets } = makeHarness(t)
  await rt.phoneEndpoint('phone-set', { server: 'wss://[fd00:1234::5]:8443/v1/link', on: true })
  await waitFor(() => sockets.length === 1)

  const err = Object.assign(
    new Error('connect ECONNREFUSED fd00:1234::5:8443'),
    { code: 'ECONNREFUSED', syscall: 'connect' },
  )
  sockets[0].onerror?.({ error: err })

  const view = rt.phoneView()
  assert.ok(view.error?.includes('fd00:1234::5:8443'), view.error)

  const report = await rt.diagnostics.report()
  assert.ok(report.markdown.includes('[ECONNREFUSED]'), report.markdown)
  assert.ok(report.markdown.includes('custom relay (wss)'), report.markdown)
  assert.ok(report.markdown.includes('[custom-relay]'), report.markdown)
  assert.equal(report.markdown.includes('fd00:1234::5'), false, 'private IPv6 custom relay address must not leak into public diagnostics')
})

test('phone relay deduplicates identical failures during cooldown, logs changed errors, resets on online, and ignores clean close', async (t) => {
  const { rt, sockets } = makeHarness(t, { relayDiagCooldownMs: 60_000 })
  await rt.phoneEndpoint('phone-set', { mode: 'custom-relay', server: 'wss://relay.example.test/v1/link', on: true })

  // Attempt 1 & 2: identical ECONNREFUSED within cooldown -> logged once.
  await waitFor(() => sockets.length === 1)
  sockets[0].onerror?.({ error: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), { code: 'ECONNREFUSED' }) })
  await waitFor(() => sockets.length === 2)
  sockets[1].onerror?.({ error: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), { code: 'ECONNREFUSED' }) })

  let entries = await rt.diagnostics.entries()
  assert.equal(entries.length, 1, 'identical repeated relay failure within cooldown must be deduplicated')
  assert.equal(entries[0].code, 'ECONNREFUSED')

  // Attempt 3: different close error (1008) -> logged immediately.
  await waitFor(() => sockets.length === 3)
  sockets[2].onclose?.({ code: 1008, reason: 'policy violation: Authorization: Bearer fake-bearer-tok', wasClean: true })

  entries = await rt.diagnostics.entries()
  assert.equal(entries.length, 2)
  assert.equal(entries[1].code, 'WS_CLOSE_1008')
  assert.equal(entries[1].closeCode, 1008)
  assert.equal(entries[1].closeReason, 'policy violation: Authorization: Bearer [hidden]')
  assert.equal(entries[1].text.includes('fake-bearer-tok'), false)

  // Attempt 4: comes online (clears error + resets dedup), then clean normal close (1000) -> no new error logged.
  await waitFor(() => sockets.length === 4)
  acceptHello(sockets[3])
  assert.equal(rt.phoneView().status, 'online')
  assert.equal(rt.phoneView().error, undefined)
  assert.equal(rt.phoneView().diagnostic, undefined)

  sockets[3].onclose?.({ code: 1000, reason: '', wasClean: true })
  entries = await rt.diagnostics.entries()
  assert.equal(entries.length, 2, 'clean close 1000 must not record a host error')
  assert.equal(rt.phoneView().error, undefined)

  // Attempt 5: same 1008 error after recovery -> dedup was reset, so it logs again immediately.
  await waitFor(() => sockets.length === 5)
  sockets[4].onclose?.({ code: 1008, reason: 'policy violation: Authorization: Bearer fake-bearer-tok', wasClean: true })
  entries = await rt.diagnostics.entries()
  assert.equal(entries.length, 3, 'returning online must reset relay diagnostic deduplication')
})

test('phone relay suppresses premature WS_CLOSE_1006 on capacity probe and deduplicates alternating diagnostics across retries', async (t) => {
  clearRelayCapacityProbeCache()
  let returnCapacity = true
  const { rt, sockets } = makeHarness(t, {
    relayDiagCooldownMs: 60_000,
    fetchFn: async () => (returnCapacity
      ? new Response(JSON.stringify({ capacityCode: 'SERVER_FULL' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      : new Response('', { status: 404 })),
  })
  await rt.phoneEndpoint('phone-set', { mode: 'custom-relay', server: 'wss://relay.example.test/v1/link', on: true })

  // Retry 1: empty onerror + close 1006, then capacity probe discovers SERVER_FULL -> logs ONLY SERVER_FULL.
  await waitFor(() => sockets.length === 1)
  sockets[0].onerror?.({ message: '', error: new TypeError('') })
  sockets[0].onclose?.({ code: 1006, reason: '', wasClean: false })
  await waitFor(() => rt.phoneView().errorCode === 'SERVER_FULL')

  const entriesAfterFirst = await rt.diagnostics.entries()
  assert.equal(entriesAfterFirst.length, 1, 'capacity probe must not emit a premature WS_CLOSE_1006 before SERVER_FULL')
  assert.equal(entriesAfterFirst[0].code, 'SERVER_FULL')

  // Retry 2 within cooldown: repeating SERVER_FULL stays suppressed.
  await waitFor(() => sockets.length === 2)
  sockets[1].onerror?.({ message: '', error: new TypeError('') })
  sockets[1].onclose?.({ code: 1006, reason: '', wasClean: false })
  await waitFor(() => rt.phoneView().status === 'offline' && rt.phoneView().errorCode === 'SERVER_FULL')

  const entriesAfterSecond = await rt.diagnostics.entries()
  assert.equal(entriesAfterSecond.length, 1, 'repeated SERVER_FULL must remain deduplicated during cooldown')

  // Retry 3: probe returns 404 (cannot classify) -> emits deferred WS_CLOSE_1006 once.
  clearRelayCapacityProbeCache()
  returnCapacity = false
  await waitFor(() => sockets.length === 3)
  sockets[2].onerror?.({ message: '', error: new TypeError('') })
  sockets[2].onclose?.({ code: 1006, reason: '', wasClean: false })
  await waitFor(() => rt.phoneView().status === 'offline' && rt.phoneView().diagnostic?.code === 'WS_CLOSE_1006')

  const entriesAfterThird = await rt.diagnostics.entries()
  assert.equal(entriesAfterThird.length, 2)
  assert.equal(entriesAfterThird[1].code, 'WS_CLOSE_1006')

  // Retry 4 & 5: alternating back to SERVER_FULL then WS_CLOSE_1006 within cooldown stays deduplicated.
  clearRelayCapacityProbeCache()
  returnCapacity = true
  await waitFor(() => sockets.length === 4)
  sockets[3].onerror?.({ message: '', error: new TypeError('') })
  sockets[3].onclose?.({ code: 1006, reason: '', wasClean: false })
  await waitFor(() => rt.phoneView().status === 'offline' && rt.phoneView().errorCode === 'SERVER_FULL')

  clearRelayCapacityProbeCache()
  returnCapacity = false
  await waitFor(() => sockets.length === 5)
  sockets[4].onerror?.({ message: '', error: new TypeError('') })
  sockets[4].onclose?.({ code: 1006, reason: '', wasClean: false })
  await waitFor(() => rt.phoneView().status === 'offline' && rt.phoneView().diagnostic?.code === 'WS_CLOSE_1006')

  const entriesAfterAlternating = await rt.diagnostics.entries()
  assert.equal(entriesAfterAlternating.length, 2, 'alternating SERVER_FULL and WS_CLOSE_1006 must remain deduplicated during cooldown')
})

test('short custom relay hostname does not corrupt prose while redacting custom host, full URL, and non-default path prefix', async (t) => {
  const { rt, sockets } = makeHarness(t, { relayDiagCooldownMs: 60_000 })
  await rt.phoneEndpoint('phone-set', { server: 'wss://server:8787/private-org/v1/link', on: true })

  // 1. Error echoing full custom URL + host:port + custom path prefix + ENOTFOUND single-label host.
  await waitFor(() => sockets.length === 1)
  const err = Object.assign(
    new Error(
      'Unexpected server response from wss://server:8787/private-org/v1/link '
      + '(connect ECONNREFUSED server:8787; GET /private-org/v1/auth-info; getaddrinfo ENOTFOUND server)',
    ),
    { code: 'ECONNREFUSED' },
  )
  sockets[0].onerror?.({ error: err })

  // Local phoneView preserves the full custom host and private path for local debugging.
  const view = rt.phoneView()
  assert.ok(view.error?.includes('The Server did not answer the connection'), view.error)
  assert.ok(view.error?.includes('wss://server:8787/private-org/v1/link'), view.error)

  // Public diagnostics report must preserve "The Server did not answer" and "Unexpected server response"
  // while redacting the custom URL, host:port, ENOTFOUND host, and non-default path prefix.
  const report = await rt.diagnostics.report()
  assert.ok(report.markdown.includes('The Server did not answer the connection'), report.markdown)
  assert.ok(report.markdown.includes('Unexpected server response from [custom-relay]'), report.markdown)
  assert.ok(report.markdown.includes('connect ECONNREFUSED [custom-relay]'), report.markdown)
  assert.ok(report.markdown.includes('GET [custom-relay]/v1/auth-info'), report.markdown)
  assert.ok(report.markdown.includes('getaddrinfo ENOTFOUND [custom-relay]'), report.markdown)
  assert.equal(report.markdown.includes('The [custom-relay] did not answer'), false, report.markdown)
  assert.equal(report.markdown.includes('server:8787'), false, report.markdown)
  assert.equal(report.markdown.includes('private-org'), false, report.markdown)

  // 2. Custom relay hostname echoed in a server error frame code is also redacted in public diagnostics.
  await rt.phoneEndpoint('phone-set', { server: 'wss://my-private-relay.corp.example/private-org/v1/link', on: true })
  await waitFor(() => sockets.length === 2)
  sockets[1].readyState = 1
  sockets[1].onopen?.()
  sockets[1].onmessage?.({
    data: JSON.stringify(createControlFrame('error', {
      code: 'my-private-relay.corp.example',
      message: 'rejected at /private-org/v1/link',
    })),
  })
  const report2 = await rt.diagnostics.report()
  assert.equal(report2.markdown.includes('my-private-relay.corp.example'), false, report2.markdown)
  assert.equal(report2.markdown.includes('private-org'), false, report2.markdown)
})

test('synchronous throw from createSocketFn surfaces sanitized diagnostics in phoneView and host report', async (t) => {
  let attempts = 0
  const { rt } = makeHarness(t, {
    relayRetryMs: [500, 1_000],
    createSocketFn: () => {
      attempts += 1
      throw Object.assign(
        new Error('Invalid proxy URL wss://user:fake-p@ssword@server:8787/private-org/v1/link?auth_token=fake-live-secret'),
        { code: 'ERR_INVALID_URL' },
      )
    },
  })

  await rt.phoneEndpoint('phone-set', { server: 'wss://server:8787/private-org/v1/link', on: true })
  await waitFor(() => attempts >= 1 && rt.phoneView().diagnostic !== undefined)

  const view = rt.phoneView()
  assert.equal(view.diagnostic?.kind, 'error')
  assert.equal(view.diagnostic?.code, 'ERR_INVALID_URL')
  assert.equal(view.diagnostic?.accepted, false)
  assert.ok(view.error?.includes('The Server did not answer the connection'), view.error)
  assert.ok(view.error?.includes('ERR_INVALID_URL'), view.error)
  assert.equal(view.error?.includes('fake-p@ssword'), false)
  assert.equal(view.error?.includes('ssword'), false)
  assert.equal(view.error?.includes('fake-live-secret'), false)

  const report = await rt.diagnostics.report()
  assert.ok(report.markdown.includes('[ERR_INVALID_URL]'), report.markdown)
  assert.ok(report.markdown.includes('The Server did not answer the connection'), report.markdown)
  assert.ok(report.markdown.includes('[custom-relay]'), report.markdown)
  assert.equal(report.markdown.includes('server:8787'), false, report.markdown)
  assert.equal(report.markdown.includes('private-org'), false, report.markdown)
  assert.equal(report.markdown.includes('fake-p@ssword'), false, report.markdown)
  assert.equal(report.markdown.includes('fake-live-secret'), false, report.markdown)
})

test('custom relay hostname straddling 320-char truncation boundary never leaks a partial prefix into public diagnostics or remoteState', async (t) => {
  const { rt, sockets } = makeHarness(t, { relayDiagCooldownMs: 60_000 })
  await rt.phoneEndpoint('phone-set', { server: 'wss://relay.acme.internal:8443/v1/link', on: true })
  await waitFor(() => sockets.length === 1)

  const err = Object.assign(
    new Error(`ECONNREFUSED 10.20.30.40 ${'a'.repeat(280)} relay.acme.internal:8443 failed`),
    { code: 'ECONNREFUSED' },
  )
  sockets[0].onerror?.({ error: err })

  // Remote state strips diagnostic, customServer, and mirrored error (so internal IPs/host error text do not leak).
  const remote = remoteState({ phone: rt.phoneView() })
  assert.equal(Object.hasOwn(remote.phone, 'diagnostic'), false)
  assert.equal(Object.hasOwn(remote.phone, 'customServer'), false)
  assert.equal(Object.hasOwn(remote.phone, 'error'), false)
  assert.equal(JSON.stringify(remote).includes('10.20.30.40'), false)

  const report = await rt.diagnostics.report()
  assert.ok(report.markdown.includes('[ECONNREFUSED]'), report.markdown)
  assert.equal(report.markdown.includes('relay.acme'), false, report.markdown)
  assert.equal(report.markdown.includes('relay.ac'), false, report.markdown)
})

test('loopback custom relay still redacts private custom path prefixes in target label and report text', async (t) => {
  const { rt, sockets } = makeHarness(t, { relayDiagCooldownMs: 60_000 })
  await rt.phoneEndpoint('phone-set', { server: 'ws://127.0.0.1:8787/private-org/v1/link', on: true })
  await waitFor(() => sockets.length === 1)

  const err = Object.assign(
    new Error('connect ECONNREFUSED ws://127.0.0.1:8787/private-org/v1/link (GET /private-org/v1/auth-info)'),
    { code: 'ECONNREFUSED' },
  )
  sockets[0].onerror?.({ error: err })

  // Local view still shows full loopback URL with path for local troubleshooting.
  assert.ok(rt.phoneView().error?.includes('private-org'), rt.phoneView().error)

  // Public report keeps loopback origin but hides the private path prefix everywhere.
  const report = await rt.diagnostics.report()
  assert.ok(report.markdown.includes('ws://127.0.0.1:8787/[custom-relay]'), report.markdown)
  assert.equal(report.markdown.includes('private-org'), false, report.markdown)
})

test('capacity error detail enters public host diagnostics and participates in deduplication', async (t) => {
  const { rt, sockets } = makeHarness(t, { relayDiagCooldownMs: 60_000 })
  await rt.phoneEndpoint('phone-set', { mode: 'custom-relay', server: 'wss://relay.example.test/v1/link', on: true })

  await waitFor(() => sockets.length === 1)
  sockets[0].onerror?.({ error: new Error('Unexpected server response: 503') })
  const entries1 = await rt.diagnostics.entries()
  assert.equal(entries1.length, 1)
  assert.equal(entries1[0].code, 'SERVER_FULL')
  assert.equal(entries1[0].detail, 'Unexpected server response: 503')
  assert.ok(entries1[0].text.includes('Unexpected server response: 503'), entries1[0].text)

  const report = await rt.diagnostics.report()
  assert.ok(report.markdown.includes('Unexpected server response: 503'), report.markdown)

  // A subsequent capacity error with a different underlying detail is not suppressed by dedup.
  await waitFor(() => sockets.length === 2)
  sockets[1].onerror?.({ error: new Error('HTTP/1.1 503 Service Unavailable (edge-node-2)') })
  const entries2 = await rt.diagnostics.entries()
  assert.equal(entries2.length, 2, 'changed capacity detail must not be suppressed by cooldown dedup')
  assert.equal(entries2[1].detail, 'HTTP/1.1 503 Service Unavailable (edge-node-2)')
})

test('expected ACCOUNT_AUTH_* states are not logged as public host errors and brief-online flaps stay deduplicated', async (t) => {
  const { rt, sockets } = makeHarness(t, {
    relayDiagCooldownMs: 60_000,
    relayDiagStableOnlineMs: 30_000,
  })
  await rt.phoneEndpoint('phone-set', { mode: 'custom-relay', server: 'wss://relay.example.test/v1/link', on: true })

  // 1. ACCOUNT_AUTH_REQUIRED and ACCOUNT_AUTH_EXPIRED must not write host diagnostic warnings.
  await waitFor(() => sockets.length === 1)
  sockets[0].readyState = 1
  sockets[0].onopen?.()
  sockets[0].onmessage?.({
    data: JSON.stringify(createControlFrame('error', {
      code: 'ACCOUNT_AUTH_REQUIRED',
      message: 'Sign in with your DS Bot account to use this Relay Server.',
    })),
  })
  assert.equal((await rt.diagnostics.entries()).length, 0, 'ACCOUNT_AUTH_REQUIRED must not pollute host error report')

  rt.phoneOnCloudAuthChanged()
  await waitFor(() => sockets.length === 2)
  sockets[1].readyState = 1
  sockets[1].onopen?.()
  sockets[1].onmessage?.({
    data: JSON.stringify(createControlFrame('error', {
      code: 'ACCOUNT_AUTH_EXPIRED',
      message: 'Session expired',
    })),
  })
  assert.equal((await rt.diagnostics.entries()).length, 0, 'ACCOUNT_AUTH_EXPIRED must not pollute host error report')

  // 2. Brief online followed immediately by abnormal 1006 must NOT reset cooldown dedup on every flap.
  await waitFor(() => sockets.length === 3)
  acceptHello(sockets[2])
  sockets[2].onclose?.({ code: 1006, reason: '', wasClean: false })

  await waitFor(() => sockets.length === 4)
  acceptHello(sockets[3])
  sockets[3].onclose?.({ code: 1006, reason: '', wasClean: false })

  await waitFor(() => sockets.length === 5)
  acceptHello(sockets[4])
  sockets[4].onclose?.({ code: 1006, reason: '', wasClean: false })

  const entries = await rt.diagnostics.entries()
  assert.equal(entries.length, 1, 'repeated brief-online abnormal 1006 flaps must stay deduplicated within cooldown')
  assert.equal(entries[0].code, 'WS_CLOSE_1006')
})

test('custom relay hostnames and paths inside percent-encoded URLs are redacted in public host diagnostics', async (t) => {
  const { rt, sockets } = makeHarness(t, { relayDiagCooldownMs: 60_000 })

  // 1. Multi-label FQDN + port + custom path in percent-encoded proxy error.
  await rt.phoneEndpoint('phone-set', { server: 'wss://internal-relay.corp.local:8443/secret-org/v1/link', on: true })
  await waitFor(() => sockets.length === 1)
  sockets[0].onerror?.({
    error: Object.assign(
      new Error(
        'upstream refused target=wss%3A%2F%2Finternal-relay.corp.local%3A8443%2Fsecret-org%2Fv1%2Flink '
        + 'alt=dial%20wss%3A%2F%2Falice%3Asupersecret%40internal-relay.corp.local%3A8443%2Fsecret-org%2Fv1%2Flink%3Ftoken%3Dtok123 '
        + 'host%3Dinternal-relay.corp.local path%3D%2Fsecret-org%2Fv1%2Fauth-info',
      ),
      { code: 'ECONNREFUSED' },
    ),
  })

  // Local phoneView preserves host/path while still redacting credentials.
  const localView = rt.phoneView()
  assert.ok(localView.error?.includes('internal-relay.corp.local'), localView.error)
  assert.equal(localView.error?.includes('supersecret'), false, localView.error)
  assert.equal(localView.error?.includes('tok123'), false, localView.error)

  // Public report must redact every percent-encoded occurrence of custom host and path.
  const report1 = await rt.diagnostics.report()
  assert.equal(report1.markdown.includes('internal-relay.corp.local'), false, report1.markdown)
  assert.equal(report1.markdown.includes('secret-org'), false, report1.markdown)
  assert.equal(report1.markdown.includes('supersecret'), false, report1.markdown)
  assert.equal(report1.markdown.includes('tok123'), false, report1.markdown)
  assert.ok(report1.markdown.includes('[custom-relay]'), report1.markdown)

  // 2. Percent-encoded IPv6 custom relay URL and standalone encoded IPv6 host.
  await rt.phoneEndpoint('phone-set', { server: 'wss://[fd00:1234::5]:8443/secret-ipv6/v1/link', on: true })
  await waitFor(() => sockets.length === 2)
  sockets[1].onerror?.({
    error: Object.assign(
      new Error('proxy target=wss%3A%2F%2F%5Bfd00%3A1234%3A%3A5%5D%3A8443%2Fsecret-ipv6%2Fv1%2Flink host%3Dfd00%3A1234%3A%3A5'),
      { code: 'EHOSTUNREACH' },
    ),
  })
  const report2 = await rt.diagnostics.report()
  assert.equal(report2.markdown.includes('fd00'), false, report2.markdown)
  assert.equal(report2.markdown.includes('secret-ipv6'), false, report2.markdown)

  // 3. Percent-encoded loopback custom relay redacts private path prefix while preserving loopback host.
  await rt.phoneEndpoint('phone-set', { server: 'ws://127.0.0.1:8787/private-loop/v1/link', on: true })
  await waitFor(() => sockets.length === 3)
  sockets[2].onerror?.({
    error: Object.assign(
      new Error('redirect=ws%3A%2F%2F127.0.0.1%3A8787%2Fprivate-loop%2Fv1%2Flink ref=GET%20%2Fprivate-loop%2Fv1%2Fauth-info'),
      { code: 'ECONNRESET' },
    ),
  })
  const report3 = await rt.diagnostics.report()
  assert.equal(report3.markdown.includes('private-loop'), false, report3.markdown)
  assert.ok(report3.markdown.includes('ws%3A%2F%2F127.0.0.1%3A8787%2F[custom-relay]'), report3.markdown)
})

test('phone relay diagnostics redact CLI flag and escaped JSON/quoted credentials in phoneView and host report', async (t) => {
  const { rt, sockets } = makeHarness(t, { relayDiagCooldownMs: 60_000 })
  await rt.phoneEndpoint('phone-set', { mode: 'custom-relay', server: 'wss://relay.example.test/v1/link', on: true })

  await waitFor(() => sockets.length === 1)
  sockets[0].onerror?.({
    error: Object.assign(
      new Error('proxy helper --token=mySecret123 --password=hunter2 --api-key=customKey999 -password=shortFlagPass non-secret=ok'),
      { code: 'ECONNREFUSED' },
    ),
  })

  const view1 = rt.phoneView()
  for (const leaked of ['mySecret123', 'hunter2', 'customKey999', 'shortFlagPass']) {
    assert.equal(view1.error?.includes(leaked) ?? false, false, `phoneView leaked ${leaked}: ${view1.error}`)
  }
  assert.ok(view1.error?.includes('--token=[hidden] --password=[hidden] --api-key=[hidden] -password=[hidden] non-secret=ok'), view1.error)

  await waitFor(() => sockets.length === 2)
  sockets[1].onclose?.({
    code: 1008,
    reason: 'rejected {\\"token\\":\\"escTok123\\",\\"password\\":\\"escPass456\\"} token=\\"escVal789\\" password=\\\'escSq012\\\'',
    wasClean: true,
  })

  const view2 = rt.phoneView()
  for (const leaked of ['escTok123', 'escPass456', 'escVal789', 'escSq012']) {
    assert.equal(view2.error?.includes(leaked) ?? false, false, `phoneView close leaked ${leaked}: ${view2.error}`)
  }
  assert.ok(view2.error?.includes('{\\"token\\":\\"[hidden]\\",\\"password\\":\\"[hidden]\\"} token=\\"[hidden]\\" password=\\\'[hidden]\\\''), view2.error)

  const report = await rt.diagnostics.report()
  for (const leaked of [
    'mySecret123', 'hunter2', 'customKey999', 'shortFlagPass',
    'escTok123', 'escPass456', 'escVal789', 'escSq012',
  ]) {
    assert.equal(report.markdown.includes(leaked), false, `report leaked ${leaked}:\n${report.markdown}`)
  }
  assert.ok(report.markdown.includes('--token=[hidden] --password=[hidden] --api-key=[hidden] -password=[hidden] non-secret=ok'), report.markdown)
  assert.ok(report.markdown.includes('{\\"token\\":\\"[hidden]\\",\\"password\\":\\"[hidden]\\"} token=\\"[hidden]\\" password=\\\'[hidden]\\\''), report.markdown)
})

test('remoteState strips non-enum phone.errorCode even without diagnostic, and phoneView gates stale errorCode when blocked', async (t) => {
  // 1. remoteState strips non-enum errorCode regardless of whether diagnostic is present.
  const withoutDiag = remoteState({
    phone: {
      mode: 'custom-relay',
      on: true,
      status: 'offline',
      errorCode: 'relay.corp.internal:denied',
      error: 'Another dsh has this Bot team open, so phones connect to that one',
    },
  })
  assert.equal(Object.hasOwn(withoutDiag.phone, 'errorCode'), false, 'non-enum errorCode must be stripped even without diagnostic')
  assert.equal(withoutDiag.phone.error, 'Another dsh has this Bot team open, so phones connect to that one')

  const emptyCode = remoteState({
    phone: { mode: 'custom-relay', on: true, status: 'offline', errorCode: '' },
  })
  assert.equal(Object.hasOwn(emptyCode.phone, 'errorCode'), false)

  // Uppercase enum codes remain intact without diagnostic.
  const validEnum = remoteState({
    phone: { mode: 'official', on: true, status: 'offline', errorCode: 'SERVER_FULL' },
  })
  assert.equal(validEnum.phone.errorCode, 'SERVER_FULL')

  // 2. rt.phoneView omits stale link.errorCode alongside diagnostic when blocked is active.
  let readOnlyReason
  const { rt, sockets } = makeHarness(t)
  rt.readOnly = () => readOnlyReason
  await rt.phoneEndpoint('phone-set', { server: 'wss://relay.corp.internal/v1/link', on: true })
  await waitFor(() => sockets.length === 1)
  sockets[0].readyState = 1
  sockets[0].onopen?.()
  sockets[0].onmessage?.({
    data: JSON.stringify(createControlFrame('error', {
      code: 'relay.corp.internal:denied',
      message: 'rejected',
    })),
  })
  assert.equal(rt.phoneView().errorCode, 'relay.corp.internal:denied')
  assert.equal(Object.hasOwn(remoteState({ phone: rt.phoneView() }).phone, 'errorCode'), false)

  readOnlyReason = 'Another dsh holds the team'
  const blockedView = rt.phoneView()
  assert.equal(blockedView.diagnostic, undefined)
  assert.equal(blockedView.errorCode, undefined, 'blocked phoneView must not expose stale link errorCode')
  assert.equal(Object.hasOwn(remoteState({ phone: blockedView }).phone, 'errorCode'), false)
})

test('phone relay avoids duplicate diagnostics on pre-open generic onerror with capacity hit and preserves explicit finishEmptyError closeReason', async (t) => {
  // 1. Pre-open generic onerror (no code, no literal 429/503) + capacity probe hit logs ONLY SERVER_FULL.
  clearRelayCapacityProbeCache()
  const { rt, sockets } = makeHarness(t, {
    relayDiagCooldownMs: 60_000,
    relayRetryMs: [500, 1_000],
    fetchFn: async () => new Response(JSON.stringify({ capacityCode: 'SERVER_FULL' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  })
  await rt.phoneEndpoint('phone-set', { mode: 'custom-relay', server: 'wss://relay.example.test/v1/link', on: true })
  await waitFor(() => sockets.length === 1)
  sockets[0].onerror?.({ error: new Error('WebSocket handshake failed') })
  await waitFor(() => rt.phoneView().errorCode === 'SERVER_FULL')

  const entries1 = await rt.diagnostics.entries()
  assert.equal(entries1.length, 1, 'generic pre-open onerror must not log RELAY_CONNECT_FAILED alongside SERVER_FULL')
  assert.equal(entries1[0].code, 'SERVER_FULL')

  // 2. Empty onerror + immediate onclose with explicit closeReason logs WS_CLOSE_1008 immediately without probe overwrite.
  clearRelayCapacityProbeCache()
  let probeCalls = 0
  const { rt: rt2, sockets: sockets2 } = makeHarness(t, {
    relayDiagCooldownMs: 60_000,
    relayRetryMs: [500, 1_000],
    fetchFn: async () => {
      probeCalls += 1
      return new Response(JSON.stringify({ capacityCode: 'SERVER_FULL' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  })
  await rt2.phoneEndpoint('phone-set', { mode: 'custom-relay', server: 'wss://relay.example.test/v1/link', on: true })
  await waitFor(() => sockets2.length === 1)
  sockets2[0].onerror?.({ message: '', error: new TypeError('') })
  sockets2[0].onclose?.({ code: 1008, reason: 'custom policy rejection', wasClean: true })

  const entries2 = await rt2.diagnostics.entries()
  assert.equal(entries2.length, 1)
  assert.equal(entries2[0].code, 'WS_CLOSE_1008')
  assert.equal(entries2[0].closeReason, 'custom policy rejection')
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(probeCalls, 0)
  assert.equal((await rt2.diagnostics.entries()).length, 1)
})

test('phone relay skips capacity probe on coded pre-open socket errors and dedupe key separates wasClean and pipe characters', async (t) => {
  // 1. Pre-open coded transport error (ECONNREFUSED) emits once and never triggers a duplicate SERVER_FULL probe.
  clearRelayCapacityProbeCache()
  let probeCalls = 0
  const { rt, sockets } = makeHarness(t, {
    relayDiagCooldownMs: 60_000,
    relayRetryMs: [500, 1_000],
    fetchFn: async () => {
      probeCalls += 1
      return new Response(JSON.stringify({ capacityCode: 'SERVER_FULL' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  })
  await rt.phoneEndpoint('phone-set', { mode: 'custom-relay', server: 'wss://relay.example.test/v1/link', on: true })
  await waitFor(() => sockets.length === 1)
  sockets[0].onerror?.({ error: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), { code: 'ECONNREFUSED' }) })

  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(probeCalls, 0, 'coded pre-open transport error must skip capacity probe')
  const entries = await rt.diagnostics.entries()
  assert.equal(entries.length, 1)
  assert.equal(entries[0].code, 'ECONNREFUSED')
  assert.equal(rt.phoneView().errorCode, undefined)

  // 2. Dedupe key distinguishes wasClean and does not collide when closeReason contains `|`.
  const { rt: rt2, sockets: sockets2 } = makeHarness(t, {
    relayDiagCooldownMs: 60_000,
    relayRetryMs: [20, 40],
  })
  await rt2.phoneEndpoint('phone-set', { mode: 'custom-relay', server: 'wss://relay.example.test/v1/link', on: true })

  await waitFor(() => sockets2.length === 1)
  sockets2[0].onclose?.({ code: 1008, reason: 'a|b', wasClean: true })
  await waitFor(() => sockets2.length === 2)
  sockets2[1].onclose?.({ code: 1008, reason: 'a|b', wasClean: false })

  const dedupeEntries = await rt2.diagnostics.entries()
  assert.equal(dedupeEntries.length, 2, 'diagnostics with different wasClean values must not collide in cooldown dedupe')
  assert.equal(dedupeEntries[0].wasClean, true)
  assert.equal(dedupeEntries[1].wasClean, false)

  // 3. Custom relay URL with a trailing DNS dot also redacts dotless hostnames in OS/DNS errors.
  const { rt: rt3, sockets: sockets3 } = makeHarness(t, { relayDiagCooldownMs: 60_000 })
  await rt3.phoneEndpoint('phone-set', { server: 'wss://relay.internal.:8443/v1/link', on: true })
  await waitFor(() => sockets3.length === 1)
  sockets3[0].onerror?.({
    error: Object.assign(
      new Error('getaddrinfo ENOTFOUND relay.internal (connect relay.internal:8443)'),
      { code: 'ENOTFOUND' },
    ),
  })
  assert.ok(rt3.phoneView().error?.includes('relay.internal'), rt3.phoneView().error)
  const dotReport = await rt3.diagnostics.report()
  assert.equal(dotReport.markdown.includes('relay.internal'), false, dotReport.markdown)
  assert.ok(dotReport.markdown.includes('[custom-relay]'), dotReport.markdown)
})
