import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  boundedFetch, createChatQueue, detectImageMediaType, fetchTrustedMedia, fetchWithDeadline,
  fileExtension, isHttpUrl, isPreConnectError, isTrustedUrl, readCappedBytes, readJson, sanitizeFilename,
} from '../src/host/im/platforms/media.js'
import {
  MAX_TIMER_MS, parseRetryAfter, parseRetryAfterMs, RETRY_DELAYS_MS,
  retryDelay, retryWait,
} from '../src/host/im/platforms/retry.js'

test('detectImageMediaType strictly matches DSH-accepted image magic bytes only', () => {
  assert.equal(detectImageMediaType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'image/png')
  assert.equal(detectImageMediaType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg')
  assert.equal(detectImageMediaType(Buffer.from('GIF87a')), 'image/gif')
  assert.equal(detectImageMediaType(Buffer.from('GIF89a')), 'image/gif')
  assert.equal(detectImageMediaType(Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'latin1')), 'image/webp')
  // Unsupported or invalid bytes must return undefined, never guess image/jpeg.
  assert.equal(detectImageMediaType(Buffer.from('GIF8')), undefined)
  assert.equal(detectImageMediaType(Buffer.from('BM\x00\x00\x00\x00')), undefined)
  assert.equal(detectImageMediaType(Buffer.from('<svg></svg>')), undefined)
  assert.equal(detectImageMediaType(Buffer.from('<html>502 Bad Gateway</html>')), undefined)
  assert.equal(detectImageMediaType(Buffer.alloc(0)), undefined)
})

test('isHttpUrl and fileExtension reject unsafe schemes and extensionless names', () => {
  assert.equal(isHttpUrl('https://cdn.example.com/a.png'), true)
  assert.equal(isHttpUrl('http://127.0.0.1:8080/a.png'), true)
  assert.equal(isHttpUrl('data:image/png;base64,AAAA'), false)
  assert.equal(isHttpUrl('file:///etc/passwd'), false)
  assert.equal(isHttpUrl(''), false)
  assert.equal(fileExtension('png'), '')
  assert.equal(fileExtension('shot.PNG'), 'png')
  assert.equal(fileExtension('archive.tar.gz'), 'gz')
})

test('readCappedBytes cancels oversized chunked streams and oversized content-length responses', async () => {
  let cancelledDeclared = false
  const declaredResp = {
    headers: new Headers({ 'content-length': '100' }),
    body: { cancel: async () => { cancelledDeclared = true } },
  }
  const overDeclared = await readCappedBytes(declaredResp, 10)
  assert.deepEqual(overDeclared, { overLimit: true })
  assert.equal(cancelledDeclared, true)

  let cancelledStream = false
  let pulls = 0
  const stream = new ReadableStream({
    pull(controller) {
      pulls += 1
      controller.enqueue(new Uint8Array([1, 2, 3, 4, 5, 6]))
    },
    cancel() {
      cancelledStream = true
    },
  })
  const overStream = await readCappedBytes({ headers: new Headers(), body: stream }, 10)
  assert.deepEqual(overStream, { overLimit: true })
  assert.equal(cancelledStream, true)
  assert.ok(pulls <= 3, 'stopped pulling once limit exceeded')
})

test('createChatQueue preserves order and emits no unhandledRejection when a task throws', async () => {
  const unhandled = []
  const onUnhandled = (reason) => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  try {
    const inOrder = createChatQueue()
    const seen = []
    const first = inOrder('c1', async () => {
      await new Promise(resolve => setTimeout(resolve, 20))
      seen.push('first-fail')
      throw new Error('boom')
    })
    const second = inOrder('c1', async () => {
      seen.push('second-ok')
      return 'done'
    })
    await assert.rejects(first, /boom/)
    assert.equal(await second, 'done')
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(seen, ['first-fail', 'second-ok'])
    assert.deepEqual(unhandled, [])
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

// A fetch that only ends when its signal aborts, like a stalled connection.
const stalled = async (url, init) => new Promise((resolve, reject) => {
  init.signal.addEventListener('abort', () => reject(init.signal.reason))
})

test('boundedFetch gives up on a call whose response does not start, without marking it unknown', async (t) => {
  // The timer is unref()ed, so it does not hold the event loop open by itself.
  const alive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(alive))
  const fetch = boundedFetch(stalled, 20)
  await assert.rejects(fetch('https://example.test/token'), error => error.name === 'TimeoutError' && error.unknown !== true)
  await assert.rejects(fetch('https://example.test/send', { method: 'POST', body: '{}' }), error => error.name === 'TimeoutError' && error.unknown !== true)
})

test('boundedFetch lets a slow body finish once the response has started', async () => {
  const slowBody = async (url, init) => new Response(new ReadableStream({
    start(controller) {
      init.signal.addEventListener('abort', () => controller.error(init.signal.reason))
      setTimeout(() => {
        try {
          controller.enqueue(new TextEncoder().encode('{"code":0}'))
          controller.close()
        } catch { /* aborted */ }
      }, 60)
    },
  }))
  const response = await boundedFetch(slowBody, 20)('https://example.test/token', { method: 'POST' })
  assert.deepEqual(await response.json(), { code: 0 })
})

test('boundedFetch keeps a signal the caller set', async () => {
  const seen = []
  const own = new AbortController().signal
  await boundedFetch(async (url, init) => { seen.push(init.signal); return new Response('') }, 20)('https://example.test', { signal: own })
  assert.equal(seen[0], own)
})

test('sanitizeFilename strips CR/LF/NUL and path separators and rejects dot segments', () => {
  assert.equal(sanitizeFilename('report.pdf'), 'report.pdf')
  assert.equal(sanitizeFilename('../../etc/passwd'), 'passwd')
  assert.equal(sanitizeFilename('C:\\Users\\evil\\..\\secret.txt'), 'secret.txt')
  assert.equal(sanitizeFilename('a\r\nb\0c.png'), 'abc.png')
  assert.equal(sanitizeFilename('.'), 'file')
  assert.equal(sanitizeFilename('..'), 'file')
  assert.equal(sanitizeFilename('../..'), 'file')
  assert.equal(sanitizeFilename('dir/'), 'file')
  assert.equal(sanitizeFilename('   ', 'fallback.bin'), 'fallback.bin')
  assert.equal(sanitizeFilename(undefined, 'photo'), 'photo')
})

test('readCappedBytes aborts hung stream reads and arrayBuffer reads via signal', async () => {
  let cancelled = false
  const stalledStream = new ReadableStream({
    pull() { return new Promise(() => {}) },
    cancel() { cancelled = true },
  })
  const ac1 = new AbortController()
  const err1 = Object.assign(new Error('timed out'), { name: 'TimeoutError' })
  const pending1 = readCappedBytes({ headers: new Headers(), body: stalledStream }, 1024, ac1.signal)
  setTimeout(() => ac1.abort(err1), 20)
  await assert.rejects(pending1, error => error === err1)
  assert.equal(cancelled, true, 'stream reader is cancelled when signal aborts')

  const ac2 = new AbortController()
  const err2 = Object.assign(new Error('aborted'), { name: 'AbortError' })
  const pending2 = readCappedBytes({ headers: new Headers(), body: null, arrayBuffer: () => new Promise(() => {}) }, 1024, ac2.signal)
  setTimeout(() => ac2.abort(err2), 20)
  await assert.rejects(pending2, error => error === err2)

  let discarded = false
  const ac3 = new AbortController()
  ac3.abort(err2)
  await assert.rejects(
    readCappedBytes({ headers: new Headers(), body: { cancel: async () => { discarded = true } } }, 1024, ac3.signal),
    error => error === err2,
  )
  assert.equal(discarded, true, 'pre-aborted signal discards response body')
})

test('retryDelay guards non-finite/NaN attempts, retryWait clamps MAX_TIMER_MS and aborts via signal', async () => {
  assert.equal(MAX_TIMER_MS, 2_147_483_647)
  assert.equal(retryDelay(NaN), RETRY_DELAYS_MS[0])
  assert.equal(retryDelay(Infinity), RETRY_DELAYS_MS[0])
  assert.equal(retryDelay(-Infinity), RETRY_DELAYS_MS[0])
  assert.equal(retryDelay(undefined), RETRY_DELAYS_MS[0])
  assert.equal(retryDelay(-5), RETRY_DELAYS_MS[0])
  assert.equal(retryDelay(999), RETRY_DELAYS_MS.at(-1))

  // Aborting a huge wait (beyond 32-bit signed int) resolves immediately and does NOT spin at 1ms.
  const ac = new AbortController()
  let settled = false
  const waiting = retryWait(MAX_TIMER_MS * 10, ac.signal).then(() => { settled = true })
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(settled, false, 'huge delay clamped to MAX_TIMER_MS must not overflow into a 1ms timeout')
  const abortAt = Date.now()
  ac.abort()
  await waiting
  assert.equal(settled, true)
  assert.ok(Date.now() - abortAt < 200, 'retryWait resolves promptly on abort')

  // Pre-aborted signal resolves immediately.
  const pre = new AbortController()
  pre.abort()
  await retryWait(60_000, pre.signal)
})

test('parseRetryAfter* rejects hex/scientific strings and honors maxMs / maxSeconds caps', () => {
  const now = Date.UTC(2026, 9, 21, 7, 28, 0, 0)
  assert.equal(parseRetryAfterMs('0x10', { now }), undefined)
  assert.equal(parseRetryAfterMs('1e5', { now }), undefined)
  assert.equal(parseRetryAfterMs('1e2', { now }), undefined)
  assert.equal(parseRetryAfterMs('+5', { now }), undefined)
  assert.equal(parseRetryAfter(new Headers({ 'retry-after': '0x10' }), now), undefined)
  assert.equal(parseRetryAfter(new Headers({ 'retry-after': '1e5' }), now), undefined)
  assert.equal(parseRetryAfterMs('600', { now, maxMs: 30_000 }), 30_000)
  assert.equal(parseRetryAfterMs(600, { now, maxMs: 30_000 }), 30_000)
  assert.equal(parseRetryAfterMs('Wed, 21 Oct 2026 07:38:00 GMT', { now, maxMs: 30_000 }), 30_000)
  assert.equal(parseRetryAfter(new Headers({ 'retry-after': '600' }), { now, maxSeconds: 30 }), 30)
  assert.equal(parseRetryAfter(new Headers({ 'retry-after': 'Wed, 21 Oct 2026 07:38:00 GMT' }), { now, maxSeconds: 30 }), 30)
})

test('isPreConnectError distinguishes pre-connect failures from post-connect resets', () => {
  assert.equal(isPreConnectError(Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('dns'), { code: 'ENOTFOUND' }) })), true)
  assert.equal(isPreConnectError(Object.assign(new TypeError('fetch failed'), {
    cause: new AggregateError([
      Object.assign(new Error('v6'), { code: 'ECONNREFUSED' }),
      Object.assign(new Error('v4'), { code: 'ECONNREFUSED' }),
    ]),
  })), true)
  assert.equal(isPreConnectError(Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('tls'), { code: 'ERR_SSL_WRONG_VERSION_NUMBER' }) })), true)
  assert.equal(isPreConnectError(Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('eof'), { code: 'ERR_SSL_UNEXPECTED_EOF_WHILE_READING' }) })), false)
  assert.equal(isPreConnectError(Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('mac'), { code: 'ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC' }) })), false)
  assert.equal(isPreConnectError(Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) })), false)
  assert.equal(isPreConnectError(Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('closed'), { code: 'UND_ERR_SOCKET' }) })), false)
  assert.equal(isPreConnectError(new TypeError('fetch failed')), false)
  assert.equal(isPreConnectError(null), false)
})

test('fetchWithDeadline aborts underlying fetch controller when consume fails on a locked response stream', async () => {
  let fetchSignal
  const childAbort = new AbortController()
  const fetchImpl = async (_url, init) => {
    fetchSignal = init.signal
    return new Response(new ReadableStream({ start() {} }), { status: 503 })
  }
  await assert.rejects(
    () => fetchWithDeadline(fetchImpl, 'https://example.test/send', { method: 'POST' }, async (response, signal) => {
      const combined = AbortSignal.any([signal, childAbort.signal])
      setTimeout(() => childAbort.abort(new DOMException('stop', 'AbortError')), 15)
      return readJson(response, { allowInvalid: true, signal: combined })
    }, 10_000),
    err => err?.name === 'AbortError',
  )
  assert.equal(fetchSignal?.aborted, true, 'underlying fetch controller must be aborted when consume fails on a locked stream')
})

test('isTrustedUrl enforces protocol-before-origin, rejects userinfo/downgrades/off-port, and matches official suffixes and exact custom origins', () => {
  const opts = {
    hosts: /(^|\.)example\.com$/i,
    customBases: ['https://relay.local:8443/prefix', 'http://127.0.0.1:4123'],
  }
  assert.equal(isTrustedUrl('https://cdn.example.com/a.png', opts)?.href, 'https://cdn.example.com/a.png')
  assert.equal(isTrustedUrl('https://example.com:443/a.png', opts)?.href, 'https://example.com/a.png')
  assert.equal(isTrustedUrl('https://relay.local:8443/dl/1', opts)?.href, 'https://relay.local:8443/dl/1')
  assert.equal(isTrustedUrl('http://127.0.0.1:4123/dl/1', opts)?.href, 'http://127.0.0.1:4123/dl/1')

  // Reject schemes, nested blob origins, userinfo, HTTP downgrades, off-port, suffix spoofs, sibling loopback ports.
  for (const bad of [
    'blob:https://cdn.example.com/uuid',
    'blob:https://relay.local:8443/uuid',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'http://cdn.example.com/a.png',
    'https://cdn.example.com:8443/a.png',
    'https://user:pass@cdn.example.com/a.png',
    'http://u@127.0.0.1:4123/dl/1',
    'http://relay.local:8443/dl/1',
    'https://relay.local/dl/1',
    'http://127.0.0.1:9999/dl/1',
    'http://169.254.169.254/latest/meta-data/',
    'https://example.com.evil.org/a.png',
    'https://evilexample.com/a.png',
  ]) {
    assert.equal(isTrustedUrl(bad, opts), undefined, `expected ${bad} to be rejected`)
  }
})

test('fetchTrustedMedia validates every redirect hop, caps depth, strips sensitive headers cross-origin, and honors signal', async () => {
  const trusted = raw => isTrustedUrl(raw, { hosts: /(^|\.)(a\.example|b\.example)$/i })
  const seen = []
  const fetchMock = async (url, init) => {
    seen.push({ url: String(url), redirect: init?.redirect, headers: init?.headers })
    if (url === 'https://a.example/start') {
      return new Response(null, { status: 302, headers: { location: 'https://b.example/final' } })
    }
    if (url === 'https://b.example/final') {
      return new Response('ok', { status: 200 })
    }
    if (url === 'https://a.example/evil-hop') {
      return new Response(null, { status: 307, headers: { location: 'http://169.254.169.254/latest/meta-data/' } })
    }
    if (url === 'https://a.example/userinfo-hop') {
      return new Response(null, { status: 302, headers: { location: 'https://u:p@b.example/final' } })
    }
    if (url.startsWith('https://a.example/loop')) {
      const n = Number(url.split('/').pop() || '0')
      return new Response(null, { status: 302, headers: { location: `/loop/${n + 1}` } })
    }
    return new Response('not found', { status: 404 })
  }

  // Cross-origin trusted redirect strips Authorization / Cookie / Proxy-Authorization while keeping safe headers.
  const ok = await fetchTrustedMedia('https://a.example/start', {
    fetch: fetchMock,
    isTrusted: trusted,
    headers: { Authorization: 'Bearer secret', Cookie: 'sid=1', 'Proxy-Authorization': 'Basic x', Accept: 'image/*' },
  })
  assert.equal(ok.rejected, undefined)
  assert.equal(await ok.response.text(), 'ok')
  assert.equal(seen[0].redirect, 'manual')
  assert.equal(seen[0].headers.Authorization, 'Bearer secret')
  assert.equal(seen[1].url, 'https://b.example/final')
  assert.equal(seen[1].headers.Authorization, undefined)
  assert.equal(seen[1].headers.Cookie, undefined)
  assert.equal(seen[1].headers['Proxy-Authorization'], undefined)
  assert.equal(seen[1].headers.Accept, 'image/*')

  // Untrusted redirect target is rejected without ever fetching it.
  const evil = await fetchTrustedMedia('https://a.example/evil-hop', { fetch: fetchMock, isTrusted: trusted })
  assert.equal(evil.rejected, 'untrusted-redirect')
  assert.equal(seen.some(s => s.url.includes('169.254.169.254')), false)

  // Redirect with embedded userinfo on an otherwise trusted host is rejected.
  const userinfo = await fetchTrustedMedia('https://a.example/userinfo-hop', { fetch: fetchMock, isTrusted: trusted })
  assert.equal(userinfo.rejected, 'untrusted-redirect')

  // Redirect loop stops at maxRedirects (default 3 -> at most 4 requests total).
  const beforeLoop = seen.length
  const looped = await fetchTrustedMedia('https://a.example/loop/0', { fetch: fetchMock, isTrusted: trusted, maxRedirects: 2 })
  assert.equal(looped.rejected, 'too-many-redirects')
  assert.equal(seen.length - beforeLoop, 3)

  // Pre-aborted signal throws immediately without calling fetch.
  const ac = new AbortController()
  const err = new Error('cancelled')
  ac.abort(err)
  const beforeAbort = seen.length
  await assert.rejects(
    () => fetchTrustedMedia('https://a.example/start', { fetch: fetchMock, isTrusted: trusted, signal: ac.signal }),
    reason => reason === err,
  )
  assert.equal(seen.length, beforeAbort)
})
