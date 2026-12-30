import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { WebSocketServer } from 'ws'
import {
  HostLink,
  PROTOCOL_VERSION,
  clearRelayCapacityProbeCache,
  createControlFrame,
  deviceIdFor,
  extractHttpCapacityCode,
  extractSocketCloseDetails,
  extractSocketErrorDetails,
  formatSocketCloseMessage,
  formatSocketErrorMessage,
  generateKeyPair,
  isNormalSocketClose,
  randomToken,
  sanitizeRelayUrl,
  sanitizeSocketDiagnosticText,
  type HostLinkDiagnostic,
} from '../src/index.ts'

function identity() {
  const keys = generateKeyPair()
  return { deviceId: deviceIdFor(keys.publicKey), ...keys }
}

class MockSocket {
  readyState = 0
  binaryType = 'arraybuffer'
  sent: Array<string | Uint8Array> = []
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  onclose: ((event: unknown) => void) | null = null
  onCloseAction?: () => void

  send(data: string | Uint8Array): void {
    this.sent.push(data)
  }

  close(): void {
    this.readyState = 3
    this.onCloseAction?.()
  }
}

function sendHelloAck(socket: MockSocket): void {
  socket.readyState = 1
  socket.onopen?.()
  socket.onmessage?.({
    data: JSON.stringify(createControlFrame('hello.ack', {
      protocol: PROTOCOL_VERSION,
      serverVersion: '1',
      connectionSessionId: 'diag-session',
      heartbeatIntervalMs: 30_000,
      maxControlFrameBytes: 65536,
      maxRelayFrameBytes: 1048576,
      capabilities: ['transport.relay'],
    })),
  })
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

test('sanitizeSocketDiagnosticText redacts URL userinfo, query tokens, headers, JWTs, API keys, PEM blocks, and control chars', () => {
  const fakeJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJ0ZXN0In0', 'fake_sig_example_1234'].join('.')
  const fakeSk = `sk-test-${'a1b2c3d4e5f6g7h8i9j0'}`
  const fakePem = ['-----BEGIN', 'PRIVATE KEY-----', 'FAKEKEYBODYEXAMPLE', '-----END', 'PRIVATE KEY-----'].join(' ')

  const urlText = `connect failed to wss://alice:example-pass@relay.example.test/v1/link?region=us&token=fake-query-tok&access_token=mock-acc-tok&%73ecret=mock-enc#jwt=${fakeJwt}`
  const cleanedUrl = sanitizeSocketDiagnosticText(urlText)
  assert.ok(cleanedUrl.includes('wss://[hidden]@relay.example.test/v1/link?region=us&token=[hidden]&access_token=[hidden]&%73ecret=[hidden]#jwt=[hidden]'), cleanedUrl)
  assert.equal(cleanedUrl.includes('example-pass'), false)
  assert.equal(cleanedUrl.includes('fake-query-tok'), false)
  assert.equal(cleanedUrl.includes('mock-acc-tok'), false)
  assert.equal(cleanedUrl.includes('mock-enc'), false)
  assert.equal(cleanedUrl.includes('fake_sig_example_1234'), false)

  const headerText = `proxy rejected:\r\nAuthorization: Bearer fake-bearer-example\nkey=${fakeSk}\n${fakePem}\x00\x07`
  const cleanedHeader = sanitizeSocketDiagnosticText(headerText)
  assert.equal(cleanedHeader.includes('\n'), false)
  assert.equal(cleanedHeader.includes('\r'), false)
  assert.equal(cleanedHeader.includes('fake-bearer-example'), false)
  assert.equal(cleanedHeader.includes(fakeSk), false)
  assert.equal(cleanedHeader.includes('FAKEKEYBODYEXAMPLE'), false)
  assert.match(cleanedHeader, /Authorization: Bearer \[hidden\]/)

  const truncated = sanitizeSocketDiagnosticText('x'.repeat(400), 64)
  assert.equal(truncated.length, 64)
  assert.ok(truncated.endsWith('…'))

  assert.equal(
    sanitizeRelayUrl('wss://alice:example-pass@relay.example.test:8443/v1/link?token=fake-tok#frag'),
    'wss://relay.example.test:8443/v1/link',
  )
})

test('sanitizeSocketDiagnosticText redacts auth_token variants, nested Authorization/URL forms, and unencoded @ in URL passwords', () => {
  // 1. Unified normalized sensitive keys across query, fragment, percent-encoded query, and standalone key=value forms.
  const queryInput = [
    'wss://relay.example.test/v1/link?region=us',
    'auth_token=fake-live-secret',
    'authtoken=fake-flat-secret',
    'auth-token=fake-hyphen-secret',
    'api_token=fake-api-tok',
    'apitoken=fake-api-tok2',
    'id_token=fake-id-tok',
    'idtoken=fake-id-tok2',
    'session_token=fake-sess-tok',
    'sessiontoken=fake-sess-tok2',
    'client_secret=fake-client-sec',
    'clientsecret=fake-client-sec2',
    'private_key=fake-priv-key',
    'privatekey=fake-priv-key2',
    'bearer_token=fake-bearer-tok',
    'bearertoken=fake-bearer-tok2',
  ].join('&') + '#auth_token=fake-frag-secret'
  const cleanedQuery = sanitizeSocketDiagnosticText(queryInput, 1024)
  for (const leaked of [
    'fake-live-secret', 'fake-flat-secret', 'fake-hyphen-secret',
    'fake-api-tok', 'fake-api-tok2', 'fake-id-tok', 'fake-id-tok2',
    'fake-sess-tok', 'fake-sess-tok2', 'fake-client-sec', 'fake-client-sec2',
    'fake-priv-key', 'fake-priv-key2', 'fake-bearer-tok', 'fake-bearer-tok2',
    'fake-frag-secret',
  ]) {
    assert.equal(cleanedQuery.includes(leaked), false, `query leaked ${leaked}: ${cleanedQuery}`)
  }
  assert.ok(cleanedQuery.includes('?region=us&auth_token=[hidden]&authtoken=[hidden]&auth-token=[hidden]'), cleanedQuery)
  assert.ok(cleanedQuery.includes('#auth_token=[hidden]'), cleanedQuery)

  const kvInput = 'auth_token=fake-live-secret auth-token=fake-hyphen-kv authtoken=fake-flat-kv "api_token": "fake-json-tok" private_key=fake-kv-pkey client_secret=fake-kv-csec bearer_token=fake-kv-btok detail="auth_token=fake-nested-kv" code=1006'
  const cleanedKv = sanitizeSocketDiagnosticText(kvInput, 1024)
  for (const leaked of [
    'fake-live-secret', 'fake-hyphen-kv', 'fake-flat-kv', 'fake-json-tok',
    'fake-kv-pkey', 'fake-kv-csec', 'fake-kv-btok', 'fake-nested-kv',
  ]) {
    assert.equal(cleanedKv.includes(leaked), false, `kv leaked ${leaked}: ${cleanedKv}`)
  }
  assert.ok(cleanedKv.includes('auth_token=[hidden]'), cleanedKv)
  assert.ok(cleanedKv.includes('auth-token=[hidden]'), cleanedKv)
  assert.ok(cleanedKv.includes('authtoken=[hidden]'), cleanedKv)
  assert.ok(cleanedKv.includes('"api_token": "[hidden]"'), cleanedKv)
  assert.ok(cleanedKv.includes('detail="auth_token=[hidden]"'), cleanedKv)
  assert.ok(cleanedKv.includes('code=1006'), 'benign close code metadata must not be redacted')

  // 2. Nested Authorization / URL / percent-encoded query forms.
  const nestedAuthBearer = sanitizeSocketDiagnosticText(
    'Authorization: Bearer https://user:fake-p@ssword@relay.example.test/v1/link?auth_token=fake-nested-secret',
  )
  assert.equal(nestedAuthBearer, 'Authorization: Bearer [hidden]')
  const nestedAuthPlain = sanitizeSocketDiagnosticText(
    'Authorization: https://user:fake-p@ssword@relay.example.test/v1/link?auth_token=fake-nested-secret',
  )
  assert.equal(nestedAuthPlain, 'Authorization: [hidden]')
  const partialBearer = sanitizeSocketDiagnosticText('Authorization: Bearer fake-head:fake-tail-secret')
  assert.equal(partialBearer, 'Authorization: Bearer [hidden]')
  const encodedNested = sanitizeSocketDiagnosticText(
    'https://proxy.example.test/err?next=wss%3A%2F%2Frelay.example.test%2Fv1%2Flink%3Fauth_token%3Dfake-enc-secret%26v%3D1&ok=1',
  )
  assert.equal(encodedNested.includes('fake-enc-secret'), false, encodedNested)
  assert.ok(encodedNested.includes('%3Fauth_token%3D[hidden]%26v%3D1&ok=1'), encodedNested)

  // 3. Unencoded `@` in raw URL passwords must redact the full userinfo without crossing URL/JSON delimiters.
  const atInPassword = sanitizeSocketDiagnosticText('connect failed to wss://user:fake-p@ssword@relay.example.test/v1/link')
  assert.equal(atInPassword, 'connect failed to wss://[hidden]@relay.example.test/v1/link')
  assert.equal(atInPassword.includes('ssword'), false)

  const multiAt = sanitizeSocketDiagnosticText('wss://alice@example.com:fake-p@ss@word@relay.example.test/v1/link?auth_token=fake-tok')
  assert.equal(multiAt, 'wss://[hidden]@relay.example.test/v1/link?auth_token=[hidden]')

  const nonUserinfoAt = sanitizeSocketDiagnosticText(
    '{"url":"wss://relay.example.test","email":"alice@example.com"} wss://relay.example.test/users/bob@example.com?email=carol@example.com#dave@example.com',
  )
  assert.equal(
    nonUserinfoAt,
    '{"url":"wss://relay.example.test","email":"alice@example.com"} wss://relay.example.test/users/bob@example.com?email=carol@example.com#dave@example.com',
  )
})

test('extractSocketErrorDetails handles ws errors, nested causes, AggregateError, HTTP status, cycles, and empty undici TypeErrors', () => {
  // 1. Standard ws ECONNREFUSED where message already includes code.
  const connRefused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8787'), {
    code: 'ECONNREFUSED',
    errno: -61,
    syscall: 'connect',
  })
  assert.deepEqual(
    extractSocketErrorDetails({ message: connRefused.message, error: connRefused }),
    { code: 'ECONNREFUSED', detail: 'connect ECONNREFUSED 127.0.0.1:8787' },
  )

  // 2. Code not present in message (TLS error).
  const tlsErr = Object.assign(new Error('Hostname/IP does not match certificate'), {
    code: 'ERR_TLS_CERT_ALTNAME_INVALID',
  })
  assert.deepEqual(
    extractSocketErrorDetails({ error: tlsErr }),
    { code: 'ERR_TLS_CERT_ALTNAME_INVALID', detail: 'ERR_TLS_CERT_ALTNAME_INVALID: Hostname/IP does not match certificate' },
  )

  // 3. Nested cause chain (deepest cause code wins).
  const rootCause = Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' })
  const wrapped = Object.assign(new Error('WebSocket handshake failed', { cause: rootCause }), { code: 'UND_ERR_SOCKET' })
  assert.deepEqual(
    extractSocketErrorDetails({ error: wrapped }),
    { code: 'CERT_HAS_EXPIRED', detail: 'CERT_HAS_EXPIRED: WebSocket handshake failed; certificate has expired' },
  )

  // 4. AggregateError (dual-stack Happy Eyeballs with empty top-level message).
  const agg = new AggregateError([
    Object.assign(new Error('connect ECONNREFUSED ::1:8787'), { code: 'ECONNREFUSED' }),
    Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8787'), { code: 'ECONNREFUSED' }),
  ], '')
  assert.deepEqual(
    extractSocketErrorDetails({ error: agg }),
    { code: 'ECONNREFUSED', detail: 'connect ECONNREFUSED ::1:8787; connect ECONNREFUSED 127.0.0.1:8787' },
  )

  // 5. HTTP statusCode supplement.
  assert.deepEqual(
    extractSocketErrorDetails({ error: { message: 'Unexpected server response', statusCode: 502 } }),
    { detail: 'Unexpected server response (HTTP 502)' },
  )

  // 6. Cyclic cause does not loop infinitely.
  const cyclic: Record<string, unknown> = { message: 'loop error', code: 'ECONNRESET' }
  cyclic.cause = cyclic
  assert.deepEqual(
    extractSocketErrorDetails({ error: cyclic }),
    { code: 'ECONNRESET', detail: 'ECONNRESET: loop error' },
  )

  // 7. Empty Node 24 undici TypeError('') yields no fake detail.
  assert.deepEqual(extractSocketErrorDetails({ message: '', error: new TypeError('') }), {})
  assert.equal(formatSocketErrorMessage({}), 'The Server did not answer the connection.')

  // 8. Close formatting & normal-close classification.
  assert.equal(formatSocketCloseMessage({ closeCode: 1008, closeReason: 'policy violation' }), 'The Server closed the connection (code 1008: policy violation).')
  assert.equal(formatSocketCloseMessage({ closeCode: 1006 }), 'The Server closed the connection (code 1006).')
  assert.equal(isNormalSocketClose(false, { closeCode: 1000, wasClean: true }), false)
  assert.equal(isNormalSocketClose(true, { closeCode: 1000, wasClean: true }), true)
  assert.equal(isNormalSocketClose(true, { closeCode: 1006, wasClean: false }), false)
  assert.equal(isNormalSocketClose(true, { closeCode: 1011, closeReason: 'restarting', wasClean: true }), false)
  assert.deepEqual(
    extractSocketCloseDetails({ code: 1008, reason: 'bad token=fake-close-secret', wasClean: true }),
    { closeCode: 1008, closeReason: 'bad token=[hidden]', wasClean: true },
  )
})

test('HostLink captures sanitized onerror details, ignores duplicate close-induced onerror, and updates diagnostic across retries', async () => {
  const sockets: MockSocket[] = []
  const diagnostics: HostLinkDiagnostic[] = []
  const host = new HostLink({
    url: 'wss://relay.example.test/v1/link?token=fake-url-secret',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [20, 40],
    probeCapacity: false,
    onError: diag => diagnostics.push(diag),
    createSocket: () => {
      const s = new MockSocket()
      sockets.push(s)
      return s as unknown as WebSocket
    },
  })

  host.start()
  await waitFor(() => sockets.length === 1)

  // Attempt 1: onerror with cause + secret query, and close() triggers a duplicate empty onerror (Node 22 behavior).
  const first = sockets[0]!
  first.onCloseAction = () => {
    first.onerror?.({ message: '', error: new TypeError('') })
  }
  const cause = Object.assign(
    new Error('TLS error connecting to wss://user:fake-pass@relay.example.test/v1/link?access_token=fake-tok-1'),
    { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' },
  )
  first.onerror?.({ error: new Error('handshake failed', { cause }) })

  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0]!.kind, 'error')
  assert.equal(diagnostics[0]!.code, 'DEPTH_ZERO_SELF_SIGNED_CERT')
  assert.equal(diagnostics[0]!.accepted, false)
  assert.equal(diagnostics[0]!.url, 'wss://relay.example.test/v1/link')
  assert.ok(host.error?.includes('DEPTH_ZERO_SELF_SIGNED_CERT'), host.error)
  assert.equal(host.error?.includes('fake-pass'), false)
  assert.equal(host.error?.includes('fake-tok-1'), false)
  assert.equal(host.error?.includes('fake-url-secret'), false)
  assert.equal(host.diagnostic?.code, 'DEPTH_ZERO_SELF_SIGNED_CERT')

  // Attempt 2: server closes before hello.ack with code 1008 + sensitive reason.
  // Even though host.error still held attempt 1's error, attempt 2's close must replace it.
  await waitFor(() => sockets.length === 2)
  const second = sockets[1]!
  second.onclose?.({ code: 1008, reason: 'policy violation: Bearer fake-bearer-example', wasClean: true })

  assert.equal(diagnostics.length, 2)
  assert.equal(diagnostics[1]!.kind, 'close')
  assert.equal(diagnostics[1]!.code, 'WS_CLOSE_1008')
  assert.equal(diagnostics[1]!.closeCode, 1008)
  assert.equal(diagnostics[1]!.closeReason, 'policy violation: Bearer [hidden]')
  assert.equal(diagnostics[1]!.wasClean, true)
  assert.equal(diagnostics[1]!.accepted, false)
  assert.equal(host.error, 'The Server closed the connection (code 1008: policy violation: Bearer [hidden]).')
  assert.equal(host.diagnostic?.closeCode, 1008)

  // Attempt 3: handshake succeeds -> clears error and diagnostic; then abnormal post-hello close (1011) is recorded.
  await waitFor(() => sockets.length === 3)
  const third = sockets[2]!
  sendHelloAck(third)
  assert.equal(host.status, 'online')
  assert.equal(host.error, undefined)
  assert.equal(host.diagnostic, undefined)

  third.onclose?.({ code: 1011, reason: 'relay restarting', wasClean: false })
  assert.equal(diagnostics.length, 3)
  assert.equal(diagnostics[2]!.kind, 'close')
  assert.equal(diagnostics[2]!.code, 'WS_CLOSE_1011')
  assert.equal(diagnostics[2]!.closeCode, 1011)
  assert.equal(diagnostics[2]!.closeReason, 'relay restarting')
  assert.equal(diagnostics[2]!.wasClean, false)
  assert.equal(diagnostics[2]!.accepted, true)
  assert.equal(host.error, 'The Server closed the connection (code 1011: relay restarting).')

  await host.stop()
})

test('HostLink treats clean normal close (1000), stop(), and reconnectNow() as non-errors', async () => {
  const sockets: MockSocket[] = []
  const diagnostics: HostLinkDiagnostic[] = []
  const host = new HostLink({
    url: 'wss://relay.example.test/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [20, 40],
    probeCapacity: false,
    onError: diag => diagnostics.push(diag),
    createSocket: () => {
      const s = new MockSocket()
      sockets.push(s)
      return s as unknown as WebSocket
    },
  })

  host.start()
  await waitFor(() => sockets.length === 1)
  sendHelloAck(sockets[0]!)
  assert.equal(host.status, 'online')

  // 1. Clean RFC 6455 Normal Closure (1000) after hello.ack must not record an error.
  sockets[0]!.onclose?.({ code: 1000, reason: '', wasClean: true })
  assert.equal(diagnostics.length, 0)
  assert.equal(host.error, undefined)
  assert.equal(host.diagnostic, undefined)

  // 2. reconnectNow() with a synchronous abnormal close event during teardown must not record an error.
  await waitFor(() => sockets.length === 2)
  const second = sockets[1]!
  sendHelloAck(second)
  second.onCloseAction = () => {
    second.onclose?.({ code: 1006, reason: '', wasClean: false })
  }
  host.reconnectNow()
  assert.equal(diagnostics.length, 0)
  assert.equal(host.error, undefined)

  // 3. stop() with a synchronous error/close during teardown must not record an error.
  await waitFor(() => sockets.length === 3)
  const third = sockets[2]!
  sendHelloAck(third)
  third.onCloseAction = () => {
    third.onerror?.({ error: new Error('socket aborted on stop') })
    third.onclose?.({ code: 1006, reason: '', wasClean: false })
  }
  await host.stop()
  assert.equal(diagnostics.length, 0)
  assert.equal(host.error, undefined)
  assert.equal(host.diagnostic, undefined)
})

test('HostLink captures real WebSocket server close code and sanitized reason over loopback', async (t) => {
  const httpServer = createServer()
  const wss = new WebSocketServer({ server: httpServer })
  wss.on('connection', (ws) => {
    ws.close(1008, 'rejected: token=fake-real-close-token')
  })
  await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve))
  const address = httpServer.address()
  assert.ok(address && typeof address === 'object')
  const url = `ws://127.0.0.1:${address.port}/v1/link`

  const diagnostics: HostLinkDiagnostic[] = []
  const host = new HostLink({
    url,
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [500, 1_000],
    onError: diag => diagnostics.push(diag),
  })
  t.after(async () => {
    await host.stop()
    await new Promise<void>(resolve => wss.close(() => resolve()))
    await new Promise<void>(resolve => httpServer.close(() => resolve()))
  })

  host.start()
  await waitFor(() => diagnostics.length >= 1)

  assert.equal(diagnostics[0]!.kind, 'close')
  assert.equal(diagnostics[0]!.code, 'WS_CLOSE_1008')
  assert.equal(diagnostics[0]!.closeCode, 1008)
  assert.equal(diagnostics[0]!.closeReason, 'rejected: token=[hidden]')
  assert.equal(diagnostics[0]!.wasClean, true)
  assert.equal(host.error, 'The Server closed the connection (code 1008: rejected: token=[hidden]).')
})

test('HostLink merges empty onerror with immediate onclose (e.g. Node 24 HTTP 502 upgrade rejection) and bounds sockets without onclose', async (t) => {
  // 1. Real HTTP 502 rejection using built-in WebSocket (empty onerror followed by close code 1006).
  const httpServer = createServer((_req, res) => {
    res.writeHead(502, 'Bad Gateway')
    res.end('upstream down')
  })
  await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve))
  const address = httpServer.address()
  assert.ok(address && typeof address === 'object')
  const url = `ws://127.0.0.1:${address.port}/v1/link`

  const realDiagnostics: HostLinkDiagnostic[] = []
  const realHost = new HostLink({
    url,
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [500, 1_000],
    onError: diag => realDiagnostics.push(diag),
  })
  t.after(async () => {
    await realHost.stop()
    await new Promise<void>(resolve => httpServer.close(() => resolve()))
  })

  realHost.start()
  await waitFor(() => realDiagnostics.length >= 1)
  assert.equal(realDiagnostics.length, 1)
  assert.equal(realDiagnostics[0]!.kind, 'error')
  assert.equal(realDiagnostics[0]!.code, 'WS_CLOSE_1006')
  assert.equal(realDiagnostics[0]!.closeCode, 1006)
  assert.equal(realDiagnostics[0]!.wasClean, false)
  assert.equal(realHost.error, 'The Server did not answer the connection (code 1006).')

  // 2. Socket that fires an empty onerror and never fires onclose (Node 22 behavior) still settles promptly via grace timeout.
  const sockets: MockSocket[] = []
  const fallbackDiagnostics: HostLinkDiagnostic[] = []
  const fallbackHost = new HostLink({
    url: 'wss://relay.example.test/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [500, 1_000],
    probeCapacity: false,
    onError: diag => fallbackDiagnostics.push(diag),
    createSocket: () => {
      const s = new MockSocket()
      sockets.push(s)
      return s as unknown as WebSocket
    },
  })
  t.after(() => fallbackHost.stop())
  fallbackHost.start()
  await waitFor(() => sockets.length === 1)
  sockets[0]!.onerror?.({ message: '', error: new TypeError('') })
  await waitFor(() => fallbackDiagnostics.length === 1)
  assert.equal(fallbackDiagnostics[0]!.kind, 'error')
  assert.equal(fallbackDiagnostics[0]!.code, undefined)
  assert.equal(fallbackHost.error, 'The Server did not answer the connection.')
})

test('HostLink preserves control error frame code and never falls back to raw control characters', async (t) => {
  const sockets: MockSocket[] = []
  const diagnostics: HostLinkDiagnostic[] = []
  const host = new HostLink({
    url: 'wss://relay.example.test/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [500, 1_000],
    probeCapacity: false,
    onError: diag => diagnostics.push(diag),
    createSocket: () => {
      const s = new MockSocket()
      sockets.push(s)
      return s as unknown as WebSocket
    },
  })
  t.after(() => host.stop())

  host.start()
  await waitFor(() => sockets.length === 1)
  const socket = sockets[0]!
  socket.readyState = 1
  socket.onopen?.()
  socket.onmessage?.({
    data: JSON.stringify(createControlFrame('error', {
      code: 'AUTH_INVALID',
      message: '\r\n\x00\x07\t',
    })),
  })

  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0]!.kind, 'protocol')
  assert.equal(diagnostics[0]!.code, 'AUTH_INVALID')
  assert.equal(diagnostics[0]!.message, 'AUTH_INVALID')
  assert.equal(host.error, 'AUTH_INVALID')
})

test('HostLink detaches handlers before closeAndEnd and sanitizes ACCOUNT_AUTH_* messages before onAuthError', async (t) => {
  const sockets: MockSocket[] = []
  const diagnostics: HostLinkDiagnostic[] = []
  const authEvents: Array<{ code: string; message: string; errorDuringCallback: string | undefined }> = []
  const host = new HostLink({
    url: 'wss://relay.example.test/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [500, 1_000],
    probeCapacity: false,
    onError: diag => diagnostics.push(diag),
    onAuthError: (code, message) => {
      authEvents.push({ code, message, errorDuringCallback: host.error })
    },
    createSocket: () => {
      const s = new MockSocket()
      // Simulate ws/Node 22 firing a synchronous onerror inside socket.close()
      s.onCloseAction = () => {
        s.onerror?.({ error: new Error('WebSocket was closed before the connection was established') })
      }
      sockets.push(s)
      return s as unknown as WebSocket
    },
  })
  t.after(() => host.stop())

  host.start()
  await waitFor(() => sockets.length === 1)
  const socket = sockets[0]!
  socket.readyState = 1
  socket.onopen?.()
  socket.onmessage?.({
    data: JSON.stringify(createControlFrame('error', {
      code: 'ACCOUNT_AUTH_INVALID',
      message: 'rejected\r\nAuthorization: Bearer fake-auth-tok',
    })),
  })

  // 1. onAuthError and host.error received the sanitized message synchronously.
  assert.equal(authEvents.length, 1)
  assert.equal(authEvents[0]!.code, 'ACCOUNT_AUTH_INVALID')
  assert.equal(authEvents[0]!.message, 'rejected Authorization: Bearer [hidden]')
  assert.equal(authEvents[0]!.errorDuringCallback, 'rejected Authorization: Bearer [hidden]')

  // 2. Synchronous close-induced onerror did NOT overwrite host.error/diagnostic or double-report.
  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0]!.kind, 'protocol')
  assert.equal(diagnostics[0]!.code, 'ACCOUNT_AUTH_INVALID')
  assert.equal(host.error, 'rejected Authorization: Bearer [hidden]')
  assert.equal(host.diagnostic?.code, 'ACCOUNT_AUTH_INVALID')
})

test('HostLink reports capacity errors from upgrade probes, close reasons, and mid-session frames in both errorCode and diagnostic', async (t) => {
  clearRelayCapacityProbeCache()
  const sockets: MockSocket[] = []
  const diagnostics: HostLinkDiagnostic[] = []
  const host = new HostLink({
    url: 'wss://relay.example.test/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [20, 40],
    fetch: async () => new Response(JSON.stringify({ capacityCode: 'SERVER_FULL' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
    onError: diag => diagnostics.push(diag),
    createSocket: () => {
      const s = new MockSocket()
      sockets.push(s)
      return s as unknown as WebSocket
    },
  })
  t.after(() => host.stop())

  host.start()
  await waitFor(() => sockets.length === 1)

  // 1. Pre-open empty onerror + close 1006 triggers capacity probe -> updates errorCode, friendly error, and diagnostic
  //    without emitting a premature WS_CLOSE_1006 diagnostic first.
  sockets[0]!.onerror?.({ message: '', error: new TypeError('') })
  sockets[0]!.onclose?.({ code: 1006, reason: '', wasClean: false })
  await waitFor(() => host.errorCode === 'SERVER_FULL')
  assert.equal(diagnostics.length, 1, 'capacity probe must suppress premature WS_CLOSE_1006')
  assert.equal(diagnostics[0]!.code, 'SERVER_FULL')
  assert.equal(host.diagnostic?.code, 'SERVER_FULL')
  assert.equal(host.diagnostic?.kind, 'error')
  assert.equal(host.diagnostic?.accepted, false)
  assert.ok(host.error?.includes('at capacity'), host.error)

  // 2. Mid-session RATE_LIMITED control frame updates errorCode and protocol diagnostic with accepted=true.
  host.reconnectNow()
  await waitFor(() => sockets.length === 2)
  sendHelloAck(sockets[1]!)
  sockets[1]!.onmessage?.({
    data: JSON.stringify(createControlFrame('error', { code: 'RATE_LIMITED', message: 'RATE_LIMITED' })),
  })
  assert.equal(host.errorCode, 'RATE_LIMITED')
  assert.equal(host.diagnostic?.code, 'RATE_LIMITED')
  assert.equal(host.diagnostic?.kind, 'protocol')
  assert.equal(host.diagnostic?.accepted, true)

  // 3. Post-hello close reason SLOW_CONSUMER updates errorCode and close diagnostic.
  host.reconnectNow()
  await waitFor(() => sockets.length === 3)
  sendHelloAck(sockets[2]!)
  sockets[2]!.onclose?.({ code: 4001, reason: 'SLOW_CONSUMER', wasClean: true })
  assert.equal(host.errorCode, 'SLOW_CONSUMER')
  assert.equal(host.diagnostic?.code, 'SLOW_CONSUMER')
  assert.equal(host.diagnostic?.kind, 'close')
  assert.equal(host.diagnostic?.closeCode, 4001)
  assert.equal(host.diagnostic?.accepted, true)
})

test('HostLink surfaces sanitized diagnostics when socket construction or binaryType setup throws synchronously', async (t) => {
  // 1. createSocket factory throws synchronously with credentials in message and an error code.
  const factoryDiagnostics: HostLinkDiagnostic[] = []
  let factoryCalls = 0
  const factoryHost = new HostLink({
    url: 'wss://relay.example.test/v1/link?auth_token=fake-url-secret',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [500, 1_000],
    probeCapacity: false,
    onError: diag => factoryDiagnostics.push(diag),
    createSocket: () => {
      factoryCalls += 1
      throw Object.assign(
        new Error('socket factory rejected wss://user:fake-p@ssword@relay.example.test/v1/link?auth_token=fake-live-secret'),
        { code: 'ERR_INVALID_URL' },
      )
    },
  })
  t.after(() => factoryHost.stop())

  factoryHost.start()
  await waitFor(() => factoryDiagnostics.length >= 1)
  assert.equal(factoryCalls, 1)
  assert.equal(factoryDiagnostics[0]!.kind, 'error')
  assert.equal(factoryDiagnostics[0]!.accepted, false)
  assert.equal(factoryDiagnostics[0]!.code, 'ERR_INVALID_URL')
  assert.equal(factoryDiagnostics[0]!.url, 'wss://relay.example.test/v1/link')
  assert.ok(factoryHost.error?.includes('ERR_INVALID_URL'), factoryHost.error)
  assert.equal(factoryHost.error?.includes('fake-p@ssword'), false)
  assert.equal(factoryHost.error?.includes('ssword'), false)
  assert.equal(factoryHost.error?.includes('fake-live-secret'), false)
  assert.equal(factoryHost.error?.includes('fake-url-secret'), false)
  assert.equal(factoryHost.diagnostic?.code, 'ERR_INVALID_URL')

  // 2. Real built-in WebSocket constructor throws synchronously on an invalid custom URL.
  const invalidUrlDiagnostics: HostLinkDiagnostic[] = []
  const invalidUrlHost = new HostLink({
    url: 'not-a-valid-relay-url?auth_token=fake-bad-url-secret',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [500, 1_000],
    probeCapacity: false,
    onError: diag => invalidUrlDiagnostics.push(diag),
  })
  t.after(() => invalidUrlHost.stop())

  invalidUrlHost.start()
  await waitFor(() => invalidUrlDiagnostics.length >= 1)
  assert.equal(invalidUrlDiagnostics[0]!.kind, 'error')
  assert.equal(invalidUrlDiagnostics[0]!.accepted, false)
  assert.equal(invalidUrlDiagnostics[0]!.url.includes('fake-bad-url-secret'), false)
  assert.ok(invalidUrlHost.error?.startsWith('The Server did not answer the connection ('), invalidUrlHost.error)
  assert.equal(invalidUrlHost.error?.includes('fake-bad-url-secret'), false)

  // 3. binaryType setter throws synchronously after socket creation -> closes socket and reports sanitized diagnostic.
  const binaryDiagnostics: HostLinkDiagnostic[] = []
  let closedOnBinaryThrow = false
  const binaryHost = new HostLink({
    url: 'wss://relay.example.test/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [500, 1_000],
    probeCapacity: false,
    onError: diag => binaryDiagnostics.push(diag),
    createSocket: () => {
      const broken = new MockSocket()
      broken.onCloseAction = () => { closedOnBinaryThrow = true }
      Object.defineProperty(broken, 'binaryType', {
        set() {
          throw new TypeError('binaryType unsupported: auth_token=fake-binary-secret')
        },
        get() { return 'blob' },
      })
      return broken as unknown as WebSocket
    },
  })
  t.after(() => binaryHost.stop())

  binaryHost.start()
  await waitFor(() => binaryDiagnostics.length >= 1)
  assert.equal(closedOnBinaryThrow, true, 'partially constructed socket must be closed when binaryType init throws')
  assert.equal(binaryDiagnostics[0]!.kind, 'error')
  assert.equal(binaryDiagnostics[0]!.accepted, false)
  assert.ok(binaryHost.error?.includes('binaryType unsupported: auth_token=[hidden]'), binaryHost.error)
  assert.equal(binaryHost.error?.includes('fake-binary-secret'), false)
})

test('sanitizeSocketDiagnosticText closes nested encoded query, encoded userinfo, query whitespace, and key-value boundary bypasses', () => {
  // 1. Nested percent-encoded sensitive query parameter inside a non-sensitive encoded param value.
  const nestedEncoded = sanitizeSocketDiagnosticText(
    'https://proxy.example.test/err?u=https%3A%2F%2Fproxy.example.test%2Ferr%3Fnext%3D%3Fauth_token%3Dfake-secret',
  )
  assert.equal(nestedEncoded.includes('fake-secret'), false, nestedEncoded)
  assert.ok(nestedEncoded.includes('%3Fnext%3D%3Fauth_token%3D[hidden]'), nestedEncoded)

  const nestedEncodedAmp = sanitizeSocketDiagnosticText(
    'https://proxy.example.test/err?u=https%3A%2F%2Fx.test%2F%3Fnext%3Dfoo%26auth_token%3Dfake-secret-2%26ok%3D1',
  )
  assert.equal(nestedEncodedAmp.includes('fake-secret-2'), false, nestedEncodedAmp)
  assert.ok(nestedEncodedAmp.includes('%26auth_token%3D[hidden]%26ok%3D1'), nestedEncodedAmp)

  const encodedSpaces = sanitizeSocketDiagnosticText(
    'https://proxy.example.test/err?u=https%3A%2F%2Fx.test%2F%3Fauth_token%20%3D%0Afake-ws-enc%26ok%3D1',
  )
  assert.equal(encodedSpaces.includes('fake-ws-enc'), false, encodedSpaces)
  assert.ok(encodedSpaces.includes('%3Fauth_token%20%3D%0A[hidden]%26ok%3D1'), encodedSpaces)

  // 2. Percent-encoded URL userinfo (including multiple %40 in password) without corrupting path emails.
  const encUserinfo = sanitizeSocketDiagnosticText(
    'connect wss%3A%2F%2Fuser%3Afake-pass%40relay.example.test%2Fv1%2Flink%3Ftoken%3Dfake-query',
  )
  assert.equal(encUserinfo.includes('fake-pass'), false, encUserinfo)
  assert.equal(encUserinfo.includes('fake-query'), false, encUserinfo)
  assert.equal(encUserinfo, 'connect wss%3A%2F%2F[hidden]%40relay.example.test%2Fv1%2Flink%3Ftoken%3D[hidden]')

  const encMultiAt = sanitizeSocketDiagnosticText(
    'wss%3A%2F%2Falice%40example.com%3Ap%40ss%40relay.example.test%2Fusers%2Fbob%40example.com',
  )
  assert.equal(encMultiAt, 'wss%3A%2F%2F[hidden]%40relay.example.test%2Fusers%2Fbob%40example.com')

  const encPathEmail = sanitizeSocketDiagnosticText(
    'wss%3A%2F%2Frelay.example.test%2Fusers%2Fbob%40example.com',
  )
  assert.equal(encPathEmail, 'wss%3A%2F%2Frelay.example.test%2Fusers%2Fbob%40example.com')

  // 3. Whitespace / control characters around `=` in query params.
  const newlineAfterEq = sanitizeSocketDiagnosticText(
    'relay failed at wss://relay.example.test/v1/link?auth_token=\nfake-secret&ok=1',
  )
  assert.equal(newlineAfterEq.includes('fake-secret'), false, newlineAfterEq)
  assert.ok(newlineAfterEq.includes('?auth_token= [hidden]&ok=1'), newlineAfterEq)

  const spaceBeforeEq = sanitizeSocketDiagnosticText(
    'relay failed at wss://relay.example.test/v1/link?auth_token =fake-secret&ok=1',
  )
  assert.equal(spaceBeforeEq.includes('fake-secret'), false, spaceBeforeEq)
  assert.ok(spaceBeforeEq.includes('?auth_token =[hidden]&ok=1'), spaceBeforeEq)

  const emptyBeforeAmp = sanitizeSocketDiagnosticText(
    'wss://relay.example.test/v1/link?auth_token=  &ok=1',
  )
  assert.ok(emptyBeforeAmp.includes('&ok=1'), emptyBeforeAmp)

  // 4. Key-value redaction preserves full values across `;`, `)`, quotes, and multi-cookie headers.
  const kvCases = sanitizeSocketDiagnosticText(
    'secret=hunter2;admin999 password=abc;defgh password=ab)cd123 (password=outerParen123) token="abc123,def456" Cookie: sid=aaaaaa; sessionid=bbbbbb; tok=cccccc',
    1024,
  )
  for (const leaked of ['hunter2', 'admin999', 'abc;defgh', 'ab)cd123', 'outerParen123', 'abc123', 'def456', 'aaaaaa', 'bbbbbb', 'cccccc']) {
    assert.equal(kvCases.includes(leaked), false, `leaked ${leaked}: ${kvCases}`)
  }
  assert.equal(
    kvCases,
    'secret=[hidden] password=[hidden] password=[hidden] (password=[hidden]) token="[hidden]" Cookie: [hidden]',
  )
})

test('extractSocketErrorDetails rejects credential-shaped error codes, bounds AggregateError scans, avoids JWT ReDoS, and guards throwing getters', () => {
  // 1. Credential-shaped error.code is never leaked through `code` or `detail`.
  const skErr = extractSocketErrorDetails({ error: { code: 'sk-live-abcdef123456', message: '' } })
  assert.equal(skErr.code, undefined)
  assert.equal(skErr.detail?.includes('sk-live-abcdef123456') ?? false, false)

  const jwtCode = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxIn0', 'sig_12345678'].join('.')
  const jwtErr = extractSocketErrorDetails({ error: { code: jwtCode, message: 'connect failed' } })
  assert.equal(jwtErr.code, undefined)
  assert.equal(jwtErr.detail, 'connect failed')

  // 2. JWT ReDoS resistance on 64 KiB repeated `'eyJ-'` frames.
  const redosStart = performance.now()
  const redos1 = sanitizeSocketDiagnosticText('eyJ-'.repeat(16_000))
  const redos2 = sanitizeSocketDiagnosticText(`${'eyJ-'.repeat(8_000)}.${'eyJ-'.repeat(8_000)}`)
  const redosElapsed = performance.now() - redosStart
  assert.ok(redosElapsed < 100, `JWT sanitization must run in linear time (<100ms), took ${redosElapsed.toFixed(1)}ms`)
  assert.equal(redos1.length, 320)
  assert.equal(redos2.length, 320)

  // 3. Bounded AggregateError.errors traversal on huge duplicate/empty arrays.
  const sharedErr = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8787'), { code: 'ECONNREFUSED' })
  let emptyReads = 0
  const emptyErrors = new Proxy(new Array(200_000), {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) {
        emptyReads += 1
        return {}
      }
      return Reflect.get(target, prop, receiver)
    },
  })
  const dupErrors = new Array(200_000).fill(sharedErr)
  const aggStart = performance.now()
  const emptyAgg = extractSocketErrorDetails({ error: { errors: emptyErrors } })
  const dupAgg = extractSocketErrorDetails({ error: { errors: dupErrors } })
  const aggElapsed = performance.now() - aggStart
  assert.ok(emptyReads <= 16, `AggregateError scan must stop at bounded limit (<=16 reads), got ${emptyReads}`)
  assert.ok(aggElapsed < 50, `AggregateError traversal must be O(1)-bounded (<50ms), took ${aggElapsed.toFixed(1)}ms`)
  assert.deepEqual(emptyAgg, {})
  assert.equal(dupAgg.code, 'ECONNREFUSED')

  // 4. Hostile objects with throwing getters never crash error/close/capacity extraction.
  const hostileErrorEvent = {
    get message() { throw new Error('boom message') },
    get code() { throw new Error('boom code') },
    get status() { throw new Error('boom status') },
    get statusCode() { throw new Error('boom statusCode') },
    get response() { throw new Error('boom response') },
    get error() { throw new Error('boom error') },
    get cause() { throw new Error('boom cause') },
    get errors() { throw new Error('boom errors') },
  }
  assert.deepEqual(extractSocketErrorDetails(hostileErrorEvent), {})
  assert.equal(extractHttpCapacityCode(hostileErrorEvent), undefined)

  const throwingErrorsArray = new Proxy([null, null], {
    get(target, prop, receiver) {
      if (prop === '0') throw new Error('boom index')
      if (prop === '1') return sharedErr
      return Reflect.get(target, prop, receiver)
    },
  })
  assert.equal(extractSocketErrorDetails({ error: { errors: throwingErrorsArray } }).code, 'ECONNREFUSED')

  const hostileCloseEvent = {
    get code() { throw new Error('boom close code') },
    get reason() { throw new Error('boom close reason') },
    get wasClean() { throw new Error('boom close wasClean') },
  }
  assert.deepEqual(extractSocketCloseDetails(hostileCloseEvent), {})
})

test('HostLink clears pending empty-error timer on hello.ack, ignores clean close 1000 after empty onerror, and survives throwing event getters', async (t) => {
  const sockets: MockSocket[] = []
  const diagnostics: HostLinkDiagnostic[] = []
  const host = new HostLink({
    url: 'wss://relay.example.test/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [20, 40],
    probeCapacity: false,
    onError: diag => diagnostics.push(diag),
    createSocket: () => {
      const s = new MockSocket()
      sockets.push(s)
      return s as unknown as WebSocket
    },
  })
  t.after(() => host.stop())

  host.start()
  await waitFor(() => sockets.length === 1)

  // 1. Empty onerror followed within 50ms by hello.ack must NOT fire the grace timer or disconnect.
  const s1 = sockets[0]!
  s1.onerror?.({ message: '', error: new TypeError('') })
  sendHelloAck(s1)
  assert.equal(host.status, 'online')
  await new Promise(resolve => setTimeout(resolve, 90))
  assert.equal(host.status, 'online', 'healthy online socket must not be closed by stale empty-error timer')
  assert.equal(diagnostics.length, 0)
  assert.equal(host.error, undefined)

  // 2. Empty onerror while online followed by clean close 1000 must NOT be recorded as an error.
  s1.onerror?.({ message: '', error: new TypeError('') })
  s1.onclose?.({ code: 1000, reason: '', wasClean: true })
  assert.equal(diagnostics.length, 0, 'clean close 1000 after empty onerror on online socket must not report an error')
  assert.equal(host.error, undefined)
  assert.equal(host.diagnostic, undefined)

  // 3. Empty onerror with throwing getters must settle cleanly without crashing or hanging the attempt.
  await waitFor(() => sockets.length === 2)
  const s2 = sockets[1]!
  const hostileEvent = {
    get error() { throw new Error('getter crash') },
    get message() { throw new Error('getter crash') },
  }
  s2.onerror?.(hostileEvent)
  s2.onclose?.({ code: 1006, reason: '', wasClean: false })
  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0]!.code, 'WS_CLOSE_1006')
})

test('HostLink isolates synchronous throws in local callbacks (onStatus, onAuthError, admits) from relay protocol error reporting', async (t) => {
  const sockets: MockSocket[] = []
  const diagnostics: HostLinkDiagnostic[] = []
  let throwOnStatus = true
  let throwOnAuthError = true
  let throwOnAdmits = true
  const host = new HostLink({
    url: 'wss://relay.example.test/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => {
      if (throwOnAdmits) throw Object.assign(new Error('local admits crash'), { code: 'LOCAL_ADMITS_ERR' })
      return false
    },
    authorize: () => false,
    handle: async () => null,
    retryMs: [20, 40],
    probeCapacity: false,
    onStatus: (status) => {
      if (status === 'online' && throwOnStatus) {
        throw Object.assign(new Error('local status UI crash'), { code: 'LOCAL_STATUS_ERR' })
      }
    },
    onAuthError: () => {
      if (throwOnAuthError) {
        throw Object.assign(new Error('local auth UI crash'), { code: 'LOCAL_AUTH_UI_ERR' })
      }
    },
    onError: diag => diagnostics.push(diag),
    createSocket: () => {
      const s = new MockSocket()
      sockets.push(s)
      return s as unknown as WebSocket
    },
  })
  t.after(() => host.stop())

  host.start()
  await waitFor(() => sockets.length === 1)

  // 1. onStatus throwing on 'online' must NOT report a protocol error or close the socket.
  const s1 = sockets[0]!
  sendHelloAck(s1)
  assert.equal(host.status, 'online')
  assert.equal(s1.readyState, 1)
  assert.equal(diagnostics.length, 0)
  assert.equal(host.error, undefined)

  // 2. admits throwing on connect.incoming must fail closed with connect.rejected without tearing down control socket.
  const phoneKeys = generateKeyPair()
  s1.onmessage?.({
    data: JSON.stringify(createControlFrame('connect.incoming', {
      connectionId: '11111111-1111-4111-8111-111111111111',
      clientDeviceId: deviceIdFor(phoneKeys.publicKey),
      clientIdentityKey: phoneKeys.publicKey,
    })),
  })
  assert.equal(s1.readyState, 1, 'throwing admits must not tear down the control connection')
  assert.equal(diagnostics.length, 0, 'throwing admits must not be reported as a relay protocol error')
  const rejectedFrame = s1.sent
    .map(raw => typeof raw === 'string' ? JSON.parse(raw) as { type: string; payload?: { code?: string } } : null)
    .find(frame => frame?.type === 'connect.rejected')
  assert.equal(rejectedFrame?.payload?.code, 'NOT_PAIRED')

  // 3. onAuthError throwing on ACCOUNT_AUTH_INVALID must NOT overwrite authError/diagnostic with LOCAL_AUTH_UI_ERR.
  throwOnStatus = false
  throwOnAdmits = false
  host.reconnectNow()
  await waitFor(() => sockets.length === 2)
  const s2 = sockets[1]!
  s2.readyState = 1
  s2.onopen?.()
  s2.onmessage?.({
    data: JSON.stringify(createControlFrame('error', {
      code: 'ACCOUNT_AUTH_INVALID',
      message: 'Session invalid',
    })),
  })
  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0]!.code, 'ACCOUNT_AUTH_INVALID')
  assert.equal(diagnostics[0]!.message, 'Session invalid')
  assert.equal(host.authError, 'ACCOUNT_AUTH_INVALID')
  assert.equal(host.error, 'Session invalid')
  throwOnAuthError = false
})

test('HostLink watchdog tick during 50ms empty-error grace window preserves pending socket error', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] })
  const sockets: MockSocket[] = []
  const diagnostics: HostLinkDiagnostic[] = []
  const host = new HostLink({
    url: 'wss://relay.example.test/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [500, 1_000],
    probeCapacity: false,
    onError: diag => diagnostics.push(diag),
    createSocket: () => {
      const s = new MockSocket()
      sockets.push(s)
      return s as unknown as WebSocket
    },
  })
  t.after(async () => {
    t.mock.timers.reset()
    await host.stop()
  })

  host.start()
  // Allow connectOnce() promise setup microtasks to run.
  await Promise.resolve()
  assert.equal(sockets.length, 1)
  const s1 = sockets[0]!
  sendHelloAck(s1)
  assert.equal(host.status, 'online')

  // Advance just short of the 40s watchdog tick (39_980 ms: > 35s probe silence threshold).
  t.mock.timers.tick(39_980)
  assert.equal(diagnostics.length, 0)

  // Socket drops to CLOSED and fires an empty onerror 20 ms before the 40s watchdog tick.
  s1.readyState = 3
  s1.onerror?.({ message: '', error: new TypeError('') })

  // Watchdog tick fires at 40_000 ms while pendingEmptyError is active: must NOT cancel grace timer.
  t.mock.timers.tick(20)
  assert.equal(diagnostics.length, 0, 'watchdog must wait for empty-error grace window rather than dropping it')

  // Immediate CloseEvent arrives 10 ms later (still inside 50 ms grace window): error is captured with code 1006.
  t.mock.timers.tick(10)
  s1.onclose?.({ code: 1006, reason: '', wasClean: false })
  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0]!.kind, 'error')
  assert.equal(diagnostics[0]!.code, 'WS_CLOSE_1006')
  assert.equal(diagnostics[0]!.closeCode, 1006)
})

test('HostLink applies redactDiagnosticText before 320-char truncation for onError while preserving local error text', async (t) => {
  const sockets: MockSocket[] = []
  const diagnostics: HostLinkDiagnostic[] = []
  const host = new HostLink({
    url: 'wss://relay.acme.internal:8443/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [500, 1_000],
    probeCapacity: false,
    redactDiagnosticText: text => text.replace(/relay\.acme\.internal(?::8443)?/gi, '[custom-relay]'),
    onError: diag => diagnostics.push(diag),
    createSocket: () => {
      const s = new MockSocket()
      sockets.push(s)
      return s as unknown as WebSocket
    },
  })
  t.after(() => host.stop())

  host.start()
  await waitFor(() => sockets.length === 1)
  // Place hostname right across the 320-char truncation boundary.
  const longErr = Object.assign(
    new Error(`ECONNREFUSED ${'a'.repeat(292)} relay.acme.internal:8443 failed`),
    { code: 'ECONNREFUSED' },
  )
  sockets[0]!.onerror?.({ error: longErr })

  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0]!.message.includes('relay.acme'), false, diagnostics[0]!.message)
  assert.equal(diagnostics[0]!.message.includes('relay.ac'), false, diagnostics[0]!.message)
  assert.equal(diagnostics[0]!.detail?.includes('relay.acme') ?? false, false, diagnostics[0]!.detail)
  assert.equal(diagnostics[0]!.detail?.includes('relay.ac') ?? false, false, diagnostics[0]!.detail)
  assert.ok(host.error?.includes('relay.acme.in'), 'local host.error remains available for local UI')
})

test('sanitizeSocketDiagnosticText redacts encoded userinfo after %XX/+ delimiters, non-Bearer Authorization schemes, and bracketed credentials', () => {
  // 1. Percent-encoded URL userinfo preceded by %XX delimiters (%20, %3D, %22, %3A, %2F) or `+`.
  const encDelimInputs = [
    'https://proxy.example/err?msg=dial%20wss%3A%2F%2Falice%3Asupersecret1%40relay.example%2Fv1%2Flink',
    'https://proxy.example/err?detail=target%3Dwss%3A%2F%2Falice%3Asupersecret2%40relay.example',
    'https://proxy.example/err?q=cannot_connect+wss%3A%2F%2Falice%3Asupersecret3%40relay.example',
    'err%22https%3A%2F%2Fbob%3Asupersecret4%40relay.example%22',
    'git+https%3A%2F%2Fcarol%3Asupersecret5%40relay.example%2Frepo',
    '%20ws%3A%2F%2Fdave%3Asupersecret6%40relay.example',
  ]
  for (let i = 0; i < encDelimInputs.length; i += 1) {
    const out = sanitizeSocketDiagnosticText(encDelimInputs[i]!, 512)
    assert.equal(out.includes(`supersecret${i + 1}`), false, `leaked case ${i + 1}: ${out}`)
    assert.ok(out.includes('%3A%2F%2F[hidden]%40relay.example'), `missing [hidden] for case ${i + 1}: ${out}`)
  }

  // 2. Non-Bearer/Basic HTTP Authorization & Proxy-Authorization schemes (single token, auth-params, quoted, unknown scheme).
  const authCases: Array<[string, string[], string]> = [
    ['Authorization: Token my_secret_token_12345 (HTTP 401)', ['my_secret_token_12345'], 'Authorization: Token [hidden] (HTTP 401)'],
    ['Authorization: ApiKey my_secret_98765', ['my_secret_98765'], 'Authorization: ApiKey [hidden]'],
    ['Proxy-Authorization: Negotiate YIIFsecretblob==', ['YIIFsecretblob'], 'Proxy-Authorization: Negotiate [hidden]'],
    ['Proxy-Authorization: NTLM TlRMTVNTUAABAAAAB4IIog==', ['TlRMTVNTUAABAAAAB4IIog'], 'Proxy-Authorization: NTLM [hidden]'],
    [
      'Proxy-Authorization: Digest username="alice", realm="corp", nonce="dcd98b71", uri="/v1/link", response="deadbeef1234" (HTTP 407)',
      ['alice', 'dcd98b71', 'deadbeef1234'],
      'Proxy-Authorization: Digest [hidden] (HTTP 407)',
    ],
    [
      'Authorization: AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261225/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-date, Signature=fe5f80f77d5fa3beca038a248ff027d0',
      ['AKIAIOSFODNN7EXAMPLE', 'fe5f80f77d5fa3beca038a248ff027d0', 'aws4_request'],
      'Authorization: AWS4-HMAC-SHA256 [hidden]',
    ],
    [
      'Authorization: OAuth oauth_consumer_key="ck123", oauth_token="tok456", oauth_signature="sig789"',
      ['ck123', 'tok456', 'sig789'],
      'Authorization: OAuth [hidden]',
    ],
    [
      'Authorization: SCRAM-SHA-256 sid=01234567, data=biwsbj11c2VyLHI9cmFuZG9t',
      ['01234567', 'biwsbj11c2Vy'],
      'Authorization: SCRAM-SHA-256 [hidden]',
    ],
    [
      'Authorization: Hawk id="dh37fgj492je", ts="1353832234", nonce="j4h3g2", mac="6R4rV5iE="',
      ['dh37fgj492je', '6R4rV5iE'],
      'Authorization: Hawk [hidden]',
    ],
    [
      'Authorization: CustomRelayScheme supersecret_custom_999 (HTTP 403)',
      ['supersecret_custom_999'],
      'Authorization: [hidden] (HTTP 403)',
    ],
    [
      '{"Authorization": "Token my_quoted_secret_123", "Proxy-Authorization": "Digest username=\\"alice\\", response=\\"deadbeef\\""}',
      ['my_quoted_secret_123', 'deadbeef'],
      '{"Authorization": "Token [hidden]", "Proxy-Authorization": "Digest [hidden]"}',
    ],
  ]
  for (const [input, forbidden, expected] of authCases) {
    const out = sanitizeSocketDiagnosticText(input, 512)
    for (const secret of forbidden) {
      assert.equal(out.includes(secret), false, `leaked ${secret} in ${out}`)
    }
    assert.equal(out, expected)
    // Idempotency on second pass.
    assert.equal(sanitizeSocketDiagnosticText(out, 512), expected)
  }

  // 3. Bracketed key=value / header / JSON array credentials are redacted while atomic placeholders stay intact.
  const bracketInput = [
    'connection failed [token=supersecret123]',
    '[password=hunter2]',
    '[x-api-key: mysecret123]',
    '["token": "supersecret456"]',
    '["password=hunter3"]',
    '[api_key: secret_val_789]',
    '[secret=raw_secret_val]',
    '[secret: my_spaced_secret]',
    '[Authorization: Token bracket_tok_123]',
    'saved [secret:DEMO] [secret:name] [redacted:x] [hidden] [custom-relay]',
  ].join(' ')
  const bracketOut = sanitizeSocketDiagnosticText(bracketInput, 1024)
  for (const leaked of [
    'supersecret123', 'hunter2', 'mysecret123', 'supersecret456',
    'hunter3', 'secret_val_789', 'raw_secret_val', 'my_spaced_secret', 'bracket_tok_123',
  ]) {
    assert.equal(bracketOut.includes(leaked), false, `bracketed secret leaked ${leaked}: ${bracketOut}`)
  }
  assert.ok(bracketOut.includes('[token=[hidden]]'), bracketOut)
  assert.ok(bracketOut.includes('[password=[hidden]]'), bracketOut)
  assert.ok(bracketOut.includes('[x-api-key: [hidden]]'), bracketOut)
  assert.ok(bracketOut.includes('["token": "[hidden]"]'), bracketOut)
  assert.ok(bracketOut.includes('["password=[hidden]"]'), bracketOut)
  assert.ok(bracketOut.includes('[api_key: [hidden]]'), bracketOut)
  assert.ok(bracketOut.includes('[secret=[hidden]]'), bracketOut)
  assert.ok(bracketOut.includes('[secret: [hidden]]'), bracketOut)
  assert.ok(bracketOut.includes('[Authorization: Token [hidden]]'), bracketOut)
  assert.ok(bracketOut.includes('saved [secret:DEMO] [secret:name] [redacted:x] [hidden] [custom-relay]'), bracketOut)
  assert.equal(sanitizeSocketDiagnosticText(bracketOut, 1024), bracketOut, 'bracketed redaction must be idempotent')
})

test('HostLink upgrades pending empty onerror when a detailed or HTTP capacity second onerror arrives during grace window', async (t) => {
  const sockets: MockSocket[] = []
  const diagnostics: HostLinkDiagnostic[] = []
  const host = new HostLink({
    url: 'wss://relay.example.test/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [20, 40],
    probeCapacity: false,
    onError: diag => diagnostics.push(diag),
    createSocket: () => {
      const s = new MockSocket()
      sockets.push(s)
      return s as unknown as WebSocket
    },
  })
  t.after(() => host.stop())

  host.start()
  await waitFor(() => sockets.length === 1)

  // 1. Empty onerror, followed by another empty onerror (no-op), followed within 50ms by a detailed ECONNREFUSED onerror.
  const s1 = sockets[0]!
  s1.onerror?.({ message: '', error: new TypeError('') })
  s1.onerror?.({ message: '', error: new TypeError('') })
  assert.equal(diagnostics.length, 0)

  const detailed = Object.assign(new Error('connect ECONNREFUSED 198.51.100.10:443'), { code: 'ECONNREFUSED' })
  s1.onerror?.({ error: detailed })
  // Late close after detailed error must be ignored.
  s1.onclose?.({ code: 1006, reason: '', wasClean: false })

  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0]!.kind, 'error')
  assert.equal(diagnostics[0]!.code, 'ECONNREFUSED')
  assert.ok(diagnostics[0]!.detail?.includes('ECONNREFUSED'), diagnostics[0]!.detail)
  assert.ok(host.error?.includes('ECONNREFUSED'), host.error)
  assert.equal(s1.readyState, 3)

  // 2. Empty onerror followed within 50ms by an HTTP 503 capacity onerror -> reports SERVER_FULL and clears grace timer.
  await waitFor(() => sockets.length === 2)
  const s2 = sockets[1]!
  s2.onerror?.({ message: '', error: new TypeError('') })
  s2.onerror?.({ error: new Error('Unexpected server response: 503') })
  s2.onclose?.({ code: 1006, reason: '', wasClean: false })

  assert.equal(diagnostics.length, 2)
  assert.equal(diagnostics[1]!.kind, 'error')
  assert.equal(diagnostics[1]!.code, 'SERVER_FULL')
  assert.equal(host.errorCode, 'SERVER_FULL')

  // Wait past EMPTY_ERROR_CLOSE_GRACE_MS to ensure no stale grace timer fires a duplicate diagnostic.
  await new Promise(resolve => setTimeout(resolve, 90))
  assert.equal(diagnostics.length, 2)
})

test('sanitizeSocketDiagnosticText redacts CLI flag credentials and backslash-escaped JSON/quoted credentials without breaking non-flag keys or placeholders', () => {
  // 1. CLI flag credentials (`--flag=` and `-flag=`) are redacted while hyphenated non-flag keys stay intact.
  const cliInput = [
    'Command failed: tool',
    '--token=mySecret123',
    '--password=hunter2',
    '--api-key=customKey999',
    '--client-secret=cliClientSec42',
    '-password=shortFlagPass',
    '--token="quoted flag secret"',
    '--password=\'single quoted pass\'',
    '--token=\\"escapedFlagSecret\\"',
    'non-secret=ok',
    '123-secret=ok',
    'my_non-token=ok',
    '--code=1006',
  ].join(' ')
  const cliOut = sanitizeSocketDiagnosticText(cliInput, 1024)
  for (const leaked of [
    'mySecret123', 'hunter2', 'customKey999', 'cliClientSec42',
    'shortFlagPass', 'quoted flag secret', 'single quoted pass', 'escapedFlagSecret',
  ]) {
    assert.equal(cliOut.includes(leaked), false, `CLI flag leaked ${leaked}: ${cliOut}`)
  }
  assert.equal(
    cliOut,
    'Command failed: tool --token=[hidden] --password=[hidden] --api-key=[hidden] --client-secret=[hidden] -password=[hidden] --token="[hidden]" --password=\'[hidden]\' --token=\\"[hidden]\\" non-secret=ok 123-secret=ok my_non-token=ok --code=1006',
  )
  assert.equal(sanitizeSocketDiagnosticText(cliOut, 1024), cliOut, 'CLI flag redaction must be idempotent')

  // 2. Backslash-escaped JSON (single-escaped, double-backslash, and true double-JSON-stringified)
  //    plus escaped-quote key=value and Authorization forms.
  const singleJson = JSON.stringify(JSON.stringify({
    token: 'mysecret123',
    password: 'a"b',
    api_key: 'end\\',
  }))
  const doubleJson = JSON.stringify(singleJson)
  const escapedInput = [
    'body: {\\"token\\":\\"mysecret123\\",\\"password\\":\\"hunter2\\",\\"api_key\\":\\"abc123456\\"}',
    'single: {\\\'token\\\':\\\'sqSecret1\\\',\\\'password\\\':\\\'sqPass2\\\'}',
    'kv: token=\\"kvEscSecret\\" password=\\\'kvEscPass\\\' token=\\"abc\\\\\\\\\\" next=1',
    'doubleBs: {\\\\"token\\\\":\\\\"dblBsTok\\\\",\\\\"password\\\\":\\\\"dblBsPass\\\\"}',
    `str1: ${singleJson}`,
    `str2: ${doubleJson}`,
    'authJson: {\\"Authorization\\":\\"Token escAuthTok99\\",\\"Proxy-Authorization\\":\\"Digest username=\\\\\\"alice\\\\\\", response=\\\\\\"deadbeef\\\\\\"\\"}',
    'authMsg: {"error": "Authorization: Digest username=\\"alice\\", realm=\\"corp\\", response=\\"deadbeef\\""}',
    'enclosing: {\\"msg\\": \\"password=innerPass99\\"}',
    'empty: {\\"token\\":\\"\\",\\"password\\":\\"afterEmpty99\\"}',
    'unclosed: {"msg": "token=\\"unclosedVal", "safe": "visible"}',
    'trailingAuth: {"msg": "Authorization: Bearer "}',
    'placeholders: [secret:DEMO] [secret:name] [redacted:x] [hidden] [custom-relay]',
  ].join(' ')
  const escapedOut = sanitizeSocketDiagnosticText(escapedInput, 4096)
  for (const leaked of [
    'mysecret123', 'hunter2', 'abc123456', 'sqSecret1', 'sqPass2',
    'kvEscSecret', 'kvEscPass', 'dblBsTok', 'dblBsPass',
    'escAuthTok99', 'alice', 'deadbeef', 'innerPass99', 'afterEmpty99', 'unclosedVal',
    'a\\"b', 'end\\\\',
  ]) {
    assert.equal(escapedOut.includes(leaked), false, `escaped credential leaked ${leaked}: ${escapedOut}`)
  }
  assert.ok(escapedOut.includes('body: {\\"token\\":\\"[hidden]\\",\\"password\\":\\"[hidden]\\",\\"api_key\\":\\"[hidden]\\"}'), escapedOut)
  assert.ok(escapedOut.includes('single: {\\\'token\\\':\\\'[hidden]\\\',\\\'password\\\':\\\'[hidden]\\\'}'), escapedOut)
  assert.ok(escapedOut.includes('kv: token=\\"[hidden]\\" password=\\\'[hidden]\\\' token=\\"[hidden]\\" next=1'), escapedOut)
  assert.ok(escapedOut.includes('doubleBs: {\\\\"token\\\\":\\\\"[hidden]\\\\",\\\\"password\\\\":\\\\"[hidden]\\\\"}'), escapedOut)
  assert.ok(escapedOut.includes('str1: "{\\"token\\":\\"[hidden]\\",\\"password\\":\\"[hidden]\\",\\"api_key\\":\\"[hidden]\\"}"'), escapedOut)
  assert.ok(escapedOut.includes('str2: "\\"{\\\\\\"token\\\\\\":\\\\\\"[hidden]\\\\\\",\\\\\\"password\\\\\\":\\\\\\"[hidden]\\\\\\",\\\\\\"api_key\\\\\\":\\\\\\"[hidden]\\\\\\"}\\""'), escapedOut)
  assert.ok(escapedOut.includes('authJson: {\\"Authorization\\":\\"Token [hidden]\\",\\"Proxy-Authorization\\":\\"Digest [hidden]\\"}'), escapedOut)
  assert.ok(escapedOut.includes('authMsg: {"error": "Authorization: Digest [hidden]"}'), escapedOut)
  assert.ok(escapedOut.includes('enclosing: {\\"msg\\": \\"password=[hidden]\\"}'), escapedOut)
  assert.ok(escapedOut.includes('empty: {\\"token\\":\\"\\",\\"password\\":\\"[hidden]\\"}'), escapedOut)
  assert.ok(escapedOut.includes('unclosed: {"msg": "token=\\"[hidden]", "safe": "visible"}'), escapedOut)
  assert.ok(escapedOut.includes('trailingAuth: {"msg": "Authorization: [hidden] "}'), escapedOut)
  assert.ok(escapedOut.includes('placeholders: [secret:DEMO] [secret:name] [redacted:x] [hidden] [custom-relay]'), escapedOut)
  assert.equal(sanitizeSocketDiagnosticText(escapedOut, 4096), escapedOut, 'escaped credential redaction must be idempotent')

  // 3. Linear-time ReDoS check for pathological backslash/escaped-quote sequences.
  const redosStart = performance.now()
  sanitizeSocketDiagnosticText(`token=\\"${'a\\\\\\"'.repeat(8_000)}`, 1024)
  sanitizeSocketDiagnosticText(`${'\\\\\\'.repeat(8_000)}token=ok`, 1024)
  const redosElapsed = performance.now() - redosStart
  assert.ok(redosElapsed < 100, `escaped-quote sanitization must run in linear time (<100ms), took ${redosElapsed.toFixed(1)}ms`)
})

test('sanitizeSocketDiagnosticText closes keySpans punctuation/entity bypasses and percent-encoded key=value boundaries', () => {
  // 1. HTML entities (&amp; / %26amp%3B), punctuation delimiters (;, :, ,, /), and # prose
  //    must never poison keySpans or bypass redaction.
  const p1Cases: Array<[string, string[], string]> = [
    [
      'https://relay.example.com/v1/link?a=1&amp;token=supersecret123',
      ['supersecret123'],
      'https://relay.example.com/v1/link?a=1&amp;token=[hidden]',
    ],
    [
      'https://relay.example.com/v1/link?a=1&amp;api_key=my_secret_key',
      ['my_secret_key'],
      'https://relay.example.com/v1/link?a=1&amp;api_key=[hidden]',
    ],
    [
      'https://relay.example.com/v1/link?a=1&amp;key=supersecret123',
      ['supersecret123'],
      'https://relay.example.com/v1/link?a=1&amp;key=[hidden]',
    ],
    [
      'https://relay.example.com/v1/link?a=1&amp;auth=supersecret123',
      ['supersecret123'],
      'https://relay.example.com/v1/link?a=1&amp;auth=[hidden]',
    ],
    [
      'https://relay.example.com/v1/link?a=1&AMP;token=upperAmpTok&AMP;key=upperAmpKey&AMP;ok=1',
      ['upperAmpTok', 'upperAmpKey'],
      'https://relay.example.com/v1/link?a=1&AMP;token=[hidden]&AMP;key=[hidden]&AMP;ok=1',
    ],
    [
      'https://relay.example.com/v1/link?a=1;access_token=supersecret123',
      ['supersecret123'],
      'https://relay.example.com/v1/link?a=1;access_token=[hidden]',
    ],
    [
      'https://relay.example.com/v1/link?a=1&foo;access_token=semiPoison123',
      ['semiPoison123'],
      'https://relay.example.com/v1/link?a=1&foo;access_token=[hidden]',
    ],
    [
      'https://relay.example.com/v1/link#v1/token=supersecret123',
      ['supersecret123'],
      'https://relay.example.com/v1/link#v1/token=[hidden]',
    ],
    [
      'upstream error #502:password=hunter2',
      ['hunter2'],
      'upstream error #502:password=[hidden]',
    ],
    [
      'retry #3,token=supersecret123',
      ['supersecret123'],
      'retry #3,token=[hidden]',
    ],
    [
      'JSON {"a":"#1","token":"supersecret123"}',
      ['supersecret123'],
      'JSON {"a":"#1","token":"[hidden]"}',
    ],
    [
      'upstream error #502.password=dotPass123 and ?a=1&foo!token=bangTok123 and ?foo%20token=pctKeyTok123',
      ['dotPass123', 'bangTok123', 'pctKeyTok123'],
      'upstream error #502.password=[hidden] and ?a=1&foo!token=[hidden] and ?foo%20token=[hidden]',
    ],
    [
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fa%3D1%26amp%3Btoken%3DencAmpTok%26AMP%3Bkey%3DencAmpKey%26amp;auth%3DmixAmpAuth%26amp%3Bnext%3D1',
      ['encAmpTok', 'encAmpKey', 'mixAmpAuth'],
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fa%3D1%26amp%3Btoken%3D[hidden]%26AMP%3Bkey%3D[hidden]%26amp;auth%3D[hidden]%26amp%3Bnext%3D1',
    ],
    [
      'https://relay.example.com/v1/link?a=1&amp;token= &amp;ok=1',
      [],
      'https://relay.example.com/v1/link?a=1&amp;token= &amp;ok=1',
    ],
    [
      'https://relay.example.com/v1/link?foo=1&bar=2&public_key=ok&show_password=false&my.password=false&amp;my.password=false&amp;public_key=ok',
      [],
      'https://relay.example.com/v1/link?foo=1&bar=2&public_key=ok&show_password=false&my.password=false&amp;my.password=false&amp;public_key=ok',
    ],
  ]
  for (const [input, forbidden, expected] of p1Cases) {
    const out = sanitizeSocketDiagnosticText(input, 1024)
    for (const secret of forbidden) {
      assert.equal(out.includes(secret), false, `P1 leaked ${secret}: ${out}`)
    }
    assert.equal(out, expected)
    assert.equal(sanitizeSocketDiagnosticText(out, 1024), expected, 'P1 redaction must be idempotent')
  }

  // 2. Percent-encoded whitespace and delimiter escapes act as valid left boundaries for KEY_VALUE_CANDIDATE_RE.
  const pctDelims = ['%20', '%09', '%0A', '%0a', '%0D', '%0d', '%3F', '%3f', '%26', '%23', '%3B', '%3b', '%2C', '%2c', '%22', '%27', '%3A', '%3a']
  for (const delim of pctDelims) {
    const sample = `err${delim}token=pctSecret_${delim.slice(1)}`
    const out = sanitizeSocketDiagnosticText(sample, 512)
    assert.equal(out.includes('pctSecret_'), false, `leaked after ${delim}: ${out}`)
    assert.equal(out, `err${delim}token=[hidden]`)
    assert.equal(sanitizeSocketDiagnosticText(out, 512), out, `idempotency failed for ${delim}`)
  }

  const p2Cases: Array<[string, string[], string]> = [
    [
      'https://relay.example.com/err?msg=failed%20token=supersecret123',
      ['supersecret123'],
      'https://relay.example.com/err?msg=failed%20token=[hidden]',
    ],
    [
      'next=wss%3A%2F%2Frelay.example.com%3Ftoken=supersecret123',
      ['supersecret123'],
      'next=wss%3A%2F%2Frelay.example.com%3Ftoken=[hidden]',
    ],
    [
      'cmd%20-password=hunter2 err%20code=1006 err%20non-secret=ok err%20public_key=ok err%20show_token=false',
      ['hunter2'],
      'cmd%20-password=[hidden] err%20code=1006 err%20non-secret=ok err%20public_key=ok err%20show_token=false',
    ],
  ]
  for (const [input, forbidden, expected] of p2Cases) {
    const out = sanitizeSocketDiagnosticText(input, 1024)
    for (const secret of forbidden) {
      assert.equal(out.includes(secret), false, `P2-1 leaked ${secret}: ${out}`)
    }
    assert.equal(out, expected)
    assert.equal(sanitizeSocketDiagnosticText(out, 1024), expected, 'P2-1 redaction must be idempotent')
  }

  // 3. Multiline and NBSP whitespace around `:`/`=` plus NBSP Authorization scheme separators.
  const wsCases: Array<[string, string[], string]> = [
    ['token:\n secret123', ['secret123'], 'token: [hidden]'],
    ['password:\r\n  hunter2', ['hunter2'], 'password: [hidden]'],
    ['api_key\n=\nmlSecret456', ['mlSecret456'], 'api_key = [hidden]'],
    ['token:\u00A0nbspSecret789', ['nbspSecret789'], 'token: [hidden]'],
    ['{"token":\n  "jsonMlSecret"}', ['jsonMlSecret'], '{"token": "[hidden]"}'],
    ['Authorization:\n  Bearer mlBearerTok', ['mlBearerTok'], 'Authorization: Bearer [hidden]'],
    ['Authorization:\n  Token mlTokenScheme', ['mlTokenScheme'], 'Authorization: Token [hidden]'],
    ['Authorization: Bearer\u00A0nbspBearerTok', ['nbspBearerTok'], 'Authorization: Bearer [hidden]'],
    ['Authorization: Token\u00A0nbspTokenScheme', ['nbspTokenScheme'], 'Authorization: Token [hidden]'],
    ['[secret:a[secret:b] token=afterNestedSecret', ['afterNestedSecret'], '[secret:[hidden] token=[hidden]'],
    ['prefix [foo[secret:DEMO] [redacted:x] token=afterNestedSecret', ['afterNestedSecret'], 'prefix [foo[secret:DEMO] [redacted:x] token=[hidden]'],
  ]
  for (const [input, forbidden, expected] of wsCases) {
    const out = sanitizeSocketDiagnosticText(input, 512)
    for (const secret of forbidden) {
      assert.equal(out.includes(secret), false, `whitespace case leaked ${secret}: ${out}`)
    }
    assert.equal(out, expected)
    assert.equal(sanitizeSocketDiagnosticText(out, 512), expected)
  }

  // 4. Linear-time ReDoS check for percent escapes, HTML entities, whitespace, and nested unclosed placeholder brackets.
  const redosStart = performance.now()
  sanitizeSocketDiagnosticText(`${'%20'.repeat(16_000)}token=ok`, 1024)
  sanitizeSocketDiagnosticText(`${'%20-'.repeat(16_000)}token=ok`, 1024)
  sanitizeSocketDiagnosticText(`${'&amp;'.repeat(8_000)}token=ok`, 1024)
  sanitizeSocketDiagnosticText(`${'a'.repeat(40)}${'\n'.repeat(16_000)}`, 1024)
  sanitizeSocketDiagnosticText(`token${'\u00A0'.repeat(16_000)}!`, 1024)
  const nestedSecretOut = sanitizeSocketDiagnosticText(`${'[secret:'.repeat(10_000)} token=unclosedBracketSecret`, 1024)
  const nestedRedactedOut = sanitizeSocketDiagnosticText(`${'[redacted:'.repeat(10_000)} password=unclosedRedactedPass`, 1024)
  const redosElapsed = performance.now() - redosStart
  assert.ok(redosElapsed < 150, `percent/entity/placeholder sanitization must run in linear time (<150ms), took ${redosElapsed.toFixed(1)}ms`)
  assert.equal(nestedSecretOut.includes('unclosedBracketSecret'), false)
  assert.equal(nestedRedactedOut.includes('unclosedRedactedPass'), false)
})

test('HostLink defers pre-open WS_CLOSE_1006 until capacity probe finishes so HTTP 429/503 never emit duplicate diagnostics', async (t) => {
  // 1. Real loopback HTTP 429 and 503 upgrade rejections using built-in WebSocket emit ONLY RATE_LIMITED / SERVER_FULL.
  for (const [status, expectedCode] of [[429, 'RATE_LIMITED'], [503, 'SERVER_FULL']] as const) {
    clearRelayCapacityProbeCache()
    const httpServer = createServer((_req, res) => {
      res.writeHead(status)
      res.end(expectedCode)
    })
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve))
    const address = httpServer.address()
    assert.ok(address && typeof address === 'object')
    const url = `ws://127.0.0.1:${address.port}/v1/link`

    const diagnostics: HostLinkDiagnostic[] = []
    const observedErrors: Array<string | undefined> = []
    const host = new HostLink({
      url,
      identity: identity(),
      accessToken: randomToken(),
      admits: () => false,
      authorize: () => false,
      handle: async () => null,
      retryMs: [500, 1_000],
      onError: diag => {
        diagnostics.push(diag)
        observedErrors.push(host.error)
      },
    })
    try {
      host.start()
      await waitFor(() => diagnostics.length >= 1)
      await new Promise(resolve => setTimeout(resolve, 60))
      assert.equal(diagnostics.length, 1, `HTTP ${status} must emit only ${expectedCode}, got ${diagnostics.map(d => d.code).join(',')}`)
      assert.equal(diagnostics[0]!.code, expectedCode)
      assert.equal(host.errorCode, expectedCode)
      assert.equal(observedErrors.some(msg => msg?.includes('code 1006')), false)
    } finally {
      await host.stop()
      await new Promise<void>(resolve => httpServer.close(() => resolve()))
    }
  }

  // 2. When capacity probe throws/cannot classify, the deferred WS_CLOSE_1006 fallback IS emitted once.
  clearRelayCapacityProbeCache()
  const fallbackSockets: MockSocket[] = []
  const fallbackDiagnostics: HostLinkDiagnostic[] = []
  const fallbackHost = new HostLink({
    url: 'wss://relay-probe-fail.example.test/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [500, 1_000],
    fetch: async () => { throw new Error('network down') },
    onError: diag => fallbackDiagnostics.push(diag),
    createSocket: () => {
      const s = new MockSocket()
      fallbackSockets.push(s)
      return s as unknown as WebSocket
    },
  })
  t.after(() => fallbackHost.stop())
  fallbackHost.start()
  await waitFor(() => fallbackSockets.length === 1)
  fallbackSockets[0]!.onerror?.({ message: '', error: new TypeError('') })
  fallbackSockets[0]!.onclose?.({ code: 1006, reason: '', wasClean: false })
  await waitFor(() => fallbackDiagnostics.length === 1)
  assert.equal(fallbackDiagnostics[0]!.code, 'WS_CLOSE_1006')
  assert.equal(fallbackHost.errorCode, undefined)
  assert.equal(fallbackHost.error, 'The Server did not answer the connection (code 1006).')

  // 3. Aborting an in-flight capacity probe via stop() drops the deferred diagnostic cleanly.
  clearRelayCapacityProbeCache()
  const abortSockets: MockSocket[] = []
  const abortDiagnostics: HostLinkDiagnostic[] = []
  let probeStarted = false
  const abortHost = new HostLink({
    url: 'wss://relay-probe-abort.example.test/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [500, 1_000],
    fetch: (_input, init) => new Promise((_resolve, reject) => {
      probeStarted = true
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    }),
    onError: diag => abortDiagnostics.push(diag),
    createSocket: () => {
      const s = new MockSocket()
      abortSockets.push(s)
      return s as unknown as WebSocket
    },
  })
  abortHost.start()
  await waitFor(() => abortSockets.length === 1)
  abortSockets[0]!.onerror?.({ message: '', error: new TypeError('') })
  abortSockets[0]!.onclose?.({ code: 1006, reason: '', wasClean: false })
  await waitFor(() => probeStarted)
  await abortHost.stop()
  assert.equal(abortDiagnostics.length, 0, 'stopping during capacity probe must not emit deferred WS_CLOSE_1006')
})

test('sanitizeSocketDiagnosticText redacts multi-param auth schemes and quoted Bearer/Basic values in raw and percent-encoded query/fragment params', () => {
  const cases: Array<[string, string[], string]> = [
    [
      'https://relay.example.com/v1/link?authorization=Digest username="alice", realm="corp", nonce="dcd98b71", uri="/v1/link", response="deadbeef123456"&ok=1',
      ['alice', 'dcd98b71', 'deadbeef123456'],
      'https://relay.example.com/v1/link?authorization=[hidden]&ok=1',
    ],
    [
      'https://relay.example.com/v1/link?authorization=Digest username=alice, response=deadbeef123456&ok=1',
      ['alice', 'deadbeef123456'],
      'https://relay.example.com/v1/link?authorization=[hidden]&ok=1',
    ],
    [
      'https://relay.example.com/v1/link?authorization=OAuth oauth_consumer_key="ck123", oauth_token="tok456", oauth_signature="sig789"&ok=1',
      ['ck123', 'tok456', 'sig789'],
      'https://relay.example.com/v1/link?authorization=[hidden]&ok=1',
    ],
    [
      'https://relay.example.com/v1/link?authorization=Hawk id="dh37fgj492je", ts="1353832234", nonce="j4h3g2", mac="6R4rV5iE="&ok=1',
      ['dh37fgj492je', 'j4h3g2', '6R4rV5iE'],
      'https://relay.example.com/v1/link?authorization=[hidden]&ok=1',
    ],
    [
      'https://relay.example.com/v1/link?authorization=AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261225/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-date, Signature=fe5f80f77d5fa3beca038a248ff027d0&ok=1',
      ['AKIAIOSFODNN7EXAMPLE', 'aws4_request', 'fe5f80f77d5fa3beca038a248ff027d0'],
      'https://relay.example.com/v1/link?authorization=[hidden]&ok=1',
    ],
    [
      'https://relay.example.com/v1/link?authorization=Bearer "MY_SECRET_TOKEN"&ok=1',
      ['MY_SECRET_TOKEN'],
      'https://relay.example.com/v1/link?authorization=[hidden]&ok=1',
    ],
    [
      'https://relay.example.com/v1/link?token=Bearer "MY_SECRET_TOKEN"&auth=Basic \'YTox\'&ok=1',
      ['MY_SECRET_TOKEN', 'YTox'],
      'https://relay.example.com/v1/link?token=[hidden]&auth=[hidden]&ok=1',
    ],
    [
      'https://relay.example.com/v1/link?authorization=Bearer+"PLUS_QUOTED_TOK"&proxy_authorization=Token "TOK_SCHEME_VAL"&amp;ok=1',
      ['PLUS_QUOTED_TOK', 'TOK_SCHEME_VAL'],
      'https://relay.example.com/v1/link?authorization=[hidden]&proxy_authorization=[hidden]&amp;ok=1',
    ],
    [
      'https://relay.example.com/v1/link?authorization=Bearer "unclosed_secret&ok=1',
      ['unclosed_secret'],
      'https://relay.example.com/v1/link?authorization=[hidden]&ok=1',
    ],
    [
      'https://relay.example.com/v1/link#authorization=Digest username="alice", response="fragbeef99"',
      ['alice', 'fragbeef99'],
      'https://relay.example.com/v1/link#authorization=[hidden]',
    ],
    [
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3DDigest%20username%3Dalice%2C%20response%3Ddeadbeef123456%26ok%3D1',
      ['alice', 'deadbeef123456'],
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3D[hidden]%26ok%3D1',
    ],
    [
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3DDigest%20username%3D%22alice%22%2C%20response%3D%22deadbeef123456%22%26ok%3D1',
      ['alice', 'deadbeef123456'],
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3D[hidden]%26ok%3D1',
    ],
    [
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3DOAuth%20oauth_consumer_key%3D%22ck123%22%2C%20oauth_token%3D%22tok456%22%2C%20oauth_signature%3D%22sig789%22%26ok%3D1',
      ['ck123', 'tok456', 'sig789'],
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3D[hidden]%26ok%3D1',
    ],
    [
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3DHawk%20id%3D%22dh37fgj492je%22%2C%20mac%3D%226R4rV5iE%3D%22%26ok%3D1',
      ['dh37fgj492je', '6R4rV5iE'],
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3D[hidden]%26ok%3D1',
    ],
    [
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3DAWS4-HMAC-SHA256%20Credential%3DAKIAIOSFODNN7EXAMPLE%2F20261225%2Fus-east-1%2Fs3%2Faws4_request%2C%20SignedHeaders%3Dhost%3Bx-amz-date%2C%20Signature%3Dfe5f80f77d5fa3beca038a248ff027d0%26ok%3D1',
      ['AKIAIOSFODNN7EXAMPLE', 'aws4_request', 'fe5f80f77d5fa3beca038a248ff027d0'],
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3D[hidden]%26ok%3D1',
    ],
    [
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3DBearer%20%22ENC_BEARER_TOK%22%26token%3DBasic%20%27ENC_BASIC_TOK%27%26amp%3Bok%3D1',
      ['ENC_BEARER_TOK', 'ENC_BASIC_TOK'],
      'next=https%3A%2F%2Frelay.example.com%2Fv1%2Flink%3Fauthorization%3D[hidden]%26token%3D[hidden]%26amp%3Bok%3D1',
    ],
    // Trailing empty Bearer inside JSON must not consume the enclosing JSON closing quote.
    [
      '{"url": "https://relay.example.com/v1/link?authorization=Bearer ", "safe": "visible"}',
      [],
      '{"url": "https://relay.example.com/v1/link?authorization=[hidden] ", "safe": "visible"}',
    ],
  ]

  for (const [input, forbidden, expected] of cases) {
    const out = sanitizeSocketDiagnosticText(input, 1024)
    for (const secret of forbidden) {
      assert.equal(out.includes(secret), false, `query auth leaked ${secret}: ${out}`)
    }
    assert.equal(out, expected)
    assert.equal(sanitizeSocketDiagnosticText(out, 1024), expected, 'query auth redaction must be idempotent')
  }

  // Linear-time ReDoS check for repeated unclosed quoted query auth params.
  const redosStart = performance.now()
  sanitizeSocketDiagnosticText(`${'?authorization=Bearer "a&'.repeat(5_000)}ok=1`, 1024)
  sanitizeSocketDiagnosticText(`${'%3Fauthorization%3DDigest%20u%3D%22a%26'.repeat(5_000)}ok%3D1`, 1024)
  const redosElapsed = performance.now() - redosStart
  assert.ok(redosElapsed < 150, `query auth scanning must run in linear time (<150ms), took ${redosElapsed.toFixed(1)}ms`)
})

test('sanitizeSocketDiagnosticText redacts quoted cookies, prevents empty-header bleed, and redacts quoted query/fragment values', () => {
  const cases: Array<[string, string[], string]> = [
    // 1. P1-1: RFC 6265 quoted Cookie / Set-Cookie values and trailing cookie pairs.
    [
      'Cookie: sid="super_secret_session_id"; csrf=tok456',
      ['super_secret_session_id', 'tok456'],
      'Cookie: [hidden]',
    ],
    [
      'Set-Cookie: session="super_secret_session_id"; HttpOnly; Path=/',
      ['super_secret_session_id'],
      'Set-Cookie: [hidden]; HttpOnly; Path=/',
    ],
    [
      'Cookie: a=1; sid="secret1"; csrf="secret2"',
      ['secret1', 'secret2'],
      'Cookie: [hidden]',
    ],
    [
      '{"msg": "Cookie: sid=\\"escSecret\\"; csrf=tok789"}',
      ['escSecret', 'tok789'],
      '{"msg": "Cookie: [hidden]"}',
    ],
    [
      'Cookie: sid="unclosedSecret; csrf=tok999',
      ['unclosedSecret', 'tok999'],
      'Cookie: [hidden]',
    ],
    [
      'Cookie: sid=""; csrf=tok000',
      ['tok000'],
      'Cookie: [hidden]',
    ],
    [
      '{"msg": "Cookie: sid="}',
      [],
      '{"msg": "Cookie: [hidden]"}',
    ],
    // 2. P1-2: Empty sensitive header followed by newline or space and another sensitive header.
    [
      'Authorization:\r\nX-Api-Key: supersecret123',
      ['supersecret123'],
      'Authorization: X-Api-Key: [hidden]',
    ],
    [
      'Authorization: X-Api-Key: supersecret123',
      ['supersecret123'],
      'Authorization: X-Api-Key: [hidden]',
    ],
    [
      'token:\nX-Auth-Token: supersecret123',
      ['supersecret123'],
      'token: X-Auth-Token: [hidden]',
    ],
    [
      'Authorization: Token: supersecret123',
      ['supersecret123'],
      'Authorization: Token: [hidden]',
    ],
    [
      'Authorization: Host: example.com',
      [],
      'Authorization: Host: example.com',
    ],
    // Non-header words containing `: ` or trailing `:` must NOT trigger the next-header skip guard.
    [
      'password: foo: bar',
      ['foo', 'bar'],
      'password: [hidden]',
    ],
    [
      'token: env: abcdef123456',
      ['env', 'abcdef123456'],
      'token: [hidden]',
    ],
    [
      'x-api-key: prod: secret98765',
      ['prod', 'secret98765'],
      'x-api-key: [hidden]',
    ],
    [
      'secret: myval:',
      ['myval'],
      'secret: [hidden]',
    ],
    [
      'secret: myval: (HTTP 401)',
      ['myval'],
      'secret: [hidden] (HTTP 401)',
    ],
    // 3. P2-1: Quoted URL query/fragment credential values without swallowing outer JSON quotes.
    [
      'https://example.com/ws?token="supersecret123"',
      ['supersecret123'],
      'https://example.com/ws?token=[hidden]',
    ],
    [
      'GET /ws?password=\'my_secret\'&ok=1',
      ['my_secret'],
      'GET /ws?password=[hidden]&ok=1',
    ],
    [
      'GET /ws#token="fragSecret"',
      ['fragSecret'],
      'GET /ws#token=[hidden]',
    ],
    [
      '{"url": "https://example.com/ws?token=\\"escQuerySec\\"&ok=1"}',
      ['escQuerySec'],
      '{"url": "https://example.com/ws?token=[hidden]&ok=1"}',
    ],
    [
      '{"url": "https://example.com/ws?token=", "safe": "visible"}',
      [],
      '{"url": "https://example.com/ws?token=", "safe": "visible"}',
    ],
    [
      '{"url": "https://example.com/ws?a=1&amp;token=", "safe": "visible"}',
      [],
      '{"url": "https://example.com/ws?a=1&amp;token=", "safe": "visible"}',
    ],
    [
      'next=https%3A%2F%2Fexample.com%2Fws%3Ftoken%3D%22encQuotedSec%22%26ok%3D1',
      ['encQuotedSec'],
      'next=https%3A%2F%2Fexample.com%2Fws%3Ftoken%3D[hidden]%26ok%3D1',
    ],
  ]

  for (const [input, forbidden, expected] of cases) {
    const out = sanitizeSocketDiagnosticText(input, 1024)
    for (const secret of forbidden) {
      assert.equal(out.includes(secret), false, `cookie/header/query case leaked ${secret}: ${out}`)
    }
    assert.equal(out, expected)
    assert.equal(sanitizeSocketDiagnosticText(out, 1024), expected)
  }

  // Linear-time ReDoS check for repeated quoted cookies.
  const redosStart = performance.now()
  sanitizeSocketDiagnosticText(`${'Cookie: a="x; b=1 '.repeat(5_000)}`, 1024)
  const redosElapsed = performance.now() - redosStart
  assert.ok(redosElapsed < 150, `quoted cookie scanning must run in linear time (<150ms), took ${redosElapsed.toFixed(1)}ms`)
})

test('HostLink defers pre-open generic onerror without code until capacity probe finishes, and emits explicit finishEmptyError closeReason immediately', async (t) => {
  // 1. Pre-open generic onerror (non-empty detail, no info.code, no literal 429/503) + capacity probe hit
  //    emits ONLY SERVER_FULL without a duplicate generic error.
  clearRelayCapacityProbeCache()
  const capSockets: MockSocket[] = []
  const capDiagnostics: HostLinkDiagnostic[] = []
  const capHost = new HostLink({
    url: 'wss://relay-generic-cap.example.test/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [500, 1_000],
    fetch: async () => new Response(JSON.stringify({ capacityCode: 'SERVER_FULL' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
    onError: diag => capDiagnostics.push(diag),
    createSocket: () => {
      const s = new MockSocket()
      capSockets.push(s)
      return s as unknown as WebSocket
    },
  })
  t.after(() => capHost.stop())
  capHost.start()
  await waitFor(() => capSockets.length === 1)
  capSockets[0]!.onerror?.({ error: new Error('WebSocket handshake failed') })
  await waitFor(() => capDiagnostics.length >= 1)
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(capDiagnostics.length, 1, 'generic pre-open onerror must not emit a duplicate diagnostic before SERVER_FULL')
  assert.equal(capDiagnostics[0]!.code, 'SERVER_FULL')
  assert.equal(capHost.errorCode, 'SERVER_FULL')

  // 2. Same pre-open generic onerror when capacity probe returns 404 emits the deferred generic diagnostic once.
  clearRelayCapacityProbeCache()
  const missSockets: MockSocket[] = []
  const missDiagnostics: HostLinkDiagnostic[] = []
  const missHost = new HostLink({
    url: 'wss://relay-generic-miss.example.test/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [500, 1_000],
    fetch: async () => new Response('', { status: 404 }),
    onError: diag => missDiagnostics.push(diag),
    createSocket: () => {
      const s = new MockSocket()
      missSockets.push(s)
      return s as unknown as WebSocket
    },
  })
  t.after(() => missHost.stop())
  missHost.start()
  await waitFor(() => missSockets.length === 1)
  missSockets[0]!.onerror?.({ error: new Error('WebSocket handshake failed') })
  await waitFor(() => missDiagnostics.length === 1)
  assert.equal(missDiagnostics[0]!.code, undefined)
  assert.equal(missDiagnostics[0]!.detail, 'WebSocket handshake failed')
  assert.equal(missHost.error, 'The Server did not answer the connection (WebSocket handshake failed).')

  // 3. Empty onerror followed by onclose carrying an explicit closeReason (or wasClean: true)
  //    records immediately and is never delayed or overwritten by a capacity probe hit.
  clearRelayCapacityProbeCache()
  let probeCalls = 0
  const explicitSockets: MockSocket[] = []
  const explicitDiagnostics: HostLinkDiagnostic[] = []
  const explicitHost = new HostLink({
    url: 'wss://relay-explicit-close.example.test/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [500, 1_000],
    fetch: async () => {
      probeCalls += 1
      return new Response(JSON.stringify({ capacityCode: 'SERVER_FULL' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
    onError: diag => explicitDiagnostics.push(diag),
    createSocket: () => {
      const s = new MockSocket()
      explicitSockets.push(s)
      return s as unknown as WebSocket
    },
  })
  t.after(() => explicitHost.stop())
  explicitHost.start()
  await waitFor(() => explicitSockets.length === 1)
  explicitSockets[0]!.onerror?.({ message: '', error: new TypeError('') })
  explicitSockets[0]!.onclose?.({ code: 1008, reason: 'custom policy rejection', wasClean: true })

  // Emitted synchronously without waiting for capacity probe.
  assert.equal(explicitDiagnostics.length, 1)
  assert.equal(explicitDiagnostics[0]!.code, 'WS_CLOSE_1008')
  assert.equal(explicitDiagnostics[0]!.closeReason, 'custom policy rejection')
  assert.equal(explicitDiagnostics[0]!.wasClean, true)
  assert.equal(explicitHost.error, 'The Server did not answer the connection (code 1008: custom policy rejection).')
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(probeCalls, 0, 'explicit closeReason / wasClean=true must not trigger or be overwritten by capacity probe')
  assert.equal(explicitDiagnostics.length, 1)
  assert.equal(explicitHost.errorCode, undefined)

  // 4. Aborting a 50ms pendingEmptyError grace window via reconnectNow() clears the provisional lastError.
  const reconSockets: MockSocket[] = []
  const reconDiagnostics: HostLinkDiagnostic[] = []
  const reconHost = new HostLink({
    url: 'wss://relay-empty-recon.example.test/v1/link',
    identity: identity(),
    accessToken: randomToken(),
    admits: () => false,
    authorize: () => false,
    handle: async () => null,
    retryMs: [500, 1_000],
    probeCapacity: false,
    onError: diag => reconDiagnostics.push(diag),
    createSocket: () => {
      const s = new MockSocket()
      reconSockets.push(s)
      return s as unknown as WebSocket
    },
  })
  t.after(() => reconHost.stop())
  reconHost.start()
  await waitFor(() => reconSockets.length === 1)
  sendHelloAck(reconSockets[0]!)
  assert.equal(reconHost.status, 'online')
  reconSockets[0]!.onerror?.({ message: '', error: new TypeError('') })
  reconHost.reconnectNow()
  assert.equal(reconHost.error, undefined, 'reconnectNow during pendingEmptyError must clear provisional lastError')
  assert.equal(reconHost.diagnostic, undefined)
  await new Promise(resolve => setTimeout(resolve, 70))
  assert.equal(reconDiagnostics.length, 0)
})
