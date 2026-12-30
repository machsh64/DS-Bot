import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { readBoundedText } from '../src/shared/http-bounded-text.js'
import { parseRetryAfter, parseRetryAfterMs } from '../src/host/im/platforms/retry.js'
import { providerRetryAfterMsOf } from '../src/host/overload.js'

describe('http-bounded-text readBoundedText', () => {
  test('enforces UTF-8 byte limits on both streaming and non-streaming fallback responses', async () => {
    const cjk = '你好世界' // 4 UTF-16 chars, 12 UTF-8 bytes
    assert.equal(cjk.length, 4)
    assert.equal(Buffer.byteLength(cjk, 'utf8'), 12)

    const fallbackTextRes = { headers: new Headers(), body: null, text: async () => cjk }
    assert.equal(await readBoundedText(fallbackTextRes, 6, { onOverflow: 'null' }), null)
    await assert.rejects(
      () => readBoundedText(fallbackTextRes, 6, {
        overflowError: () => Object.assign(new Error('too big'), { code: 'x/overflow' }),
      }),
      err => err.code === 'x/overflow',
    )
    assert.equal(await readBoundedText(fallbackTextRes, 12, { onOverflow: 'null' }), cjk)

    const fallbackArrayBufRes = {
      headers: new Headers(),
      body: null,
      arrayBuffer: async () => Buffer.from(cjk, 'utf8'),
    }
    assert.equal(await readBoundedText(fallbackArrayBufRes, 6, { onOverflow: 'null' }), null)
    assert.equal(await readBoundedText(fallbackArrayBufRes, 12, { onOverflow: 'null' }), cjk)

    const encoder = new TextEncoder()
    let cancelled = false
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('你好')) // 6 bytes
        controller.enqueue(encoder.encode('世界')) // +6 = 12 bytes
      },
      cancel() { cancelled = true },
    })
    assert.equal(await readBoundedText({ headers: new Headers(), body: stream }, 8, { onOverflow: 'null' }), null)
    assert.equal(cancelled, true)
  })

  test('truncates on UTF-8 character boundaries without U+FFFD or exceeding maxBytes', async () => {
    const encoder = new TextEncoder()
    const cjkBytes = encoder.encode('你好') // 6 bytes

    // Non-streaming fallback truncates cleanly before splitting '好'
    const fallbackTextRes = { headers: new Headers(), body: null, text: async () => '你好世界' }
    const truncFallback = await readBoundedText(fallbackTextRes, 5, { onOverflow: 'truncate' })
    assert.equal(truncFallback, '你')
    assert.ok(Buffer.byteLength(truncFallback, 'utf8') <= 5)

    // Streaming split mid-character: carry holds incomplete bytes until next chunk
    let exactCancelled = false
    const exactStream = new ReadableStream({
      start(controller) {
        controller.enqueue(cjkBytes.subarray(0, 4)) // '你' + 1st byte of '好'
        controller.enqueue(cjkBytes.subarray(4)) // completes '好' -> 6 bytes > maxBytes=4
      },
      cancel() { exactCancelled = true },
    })
    const exactTruncated = await readBoundedText(
      { headers: new Headers(), body: exactStream },
      4,
      { onOverflow: 'truncate' },
    )
    assert.equal(exactTruncated, '你')
    assert.ok(!exactTruncated.includes('\uFFFD'), 'must not emit replacement characters on truncated UTF-8 boundary')
    assert.ok(Buffer.byteLength(exactTruncated, 'utf8') <= 4)
    assert.equal(exactCancelled, true)

    // Streaming split completing the 2nd CJK char right at maxBytes=6
    let splitCancelled = false
    const splitChunk2 = new Uint8Array([...cjkBytes.subarray(4), ...encoder.encode('extra')])
    const splitUtf8Stream = new ReadableStream({
      start(controller) {
        controller.enqueue(cjkBytes.subarray(0, 4))
        controller.enqueue(splitChunk2)
      },
      cancel() { splitCancelled = true },
    })
    const splitTruncated = await readBoundedText(
      { headers: new Headers(), body: splitUtf8Stream },
      6,
      { onOverflow: 'truncate' },
    )
    assert.equal(splitTruncated, '你好')
    assert.equal(splitCancelled, true)

    // 4-byte emoji split across boundary
    const emojiRes = { headers: new Headers(), body: null, text: async () => 'a🚀b' } // 1 + 4 + 1 = 6 bytes
    assert.equal(await readBoundedText(emojiRes, 4, { onOverflow: 'truncate' }), 'a')
    assert.equal(await readBoundedText(emojiRes, 5, { onOverflow: 'truncate' }), 'a🚀')
  })

  test('short-circuits content-length overflow and supports stopWhen early cancellation', async () => {
    let cancelled = false
    const res = {
      headers: new Headers({ 'content-length': '2048' }),
      body: {
        cancel: async () => { cancelled = true },
        getReader: () => { throw new Error('reader should not be acquired') },
      },
    }
    assert.equal(await readBoundedText(res, 1024, { onOverflow: 'null' }), null)
    assert.equal(cancelled, true)

    const encoder = new TextEncoder()
    let sseCancelled = false
    const sseStream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"ok":true}\n\n'))
        controller.enqueue(encoder.encode('data: {"second":true}\n\n'))
      },
      cancel() { sseCancelled = true },
    })
    const sse = await readBoundedText(
      { headers: new Headers(), body: sseStream },
      1024,
      { onOverflow: 'truncate', stopWhen: text => /data:[^\n]+\n\n/.test(text) },
    )
    assert.equal(sse, 'data: {"ok":true}\n\n')
    assert.equal(sseCancelled, true)

    // Early stopWhen exit with incomplete trailing UTF-8 byte in carry must not emit U+FFFD.
    const partialTail = new Uint8Array([...encoder.encode('data: {"ok":true}\n\n'), 0xe4, 0xbd])
    const partialSseStream = new ReadableStream({
      start(controller) { controller.enqueue(partialTail) },
    })
    const partialSse = await readBoundedText(
      { headers: new Headers(), body: partialSseStream },
      1024,
      { onOverflow: 'truncate', stopWhen: text => /data:[^\n]+\n\n/.test(text) },
    )
    assert.equal(partialSse, 'data: {"ok":true}\n\n')
    assert.ok(!partialSse.includes('\uFFFD'))
  })
})

describe('unified parseRetryAfter & parseRetryAfterMs (RFC 9110)', () => {
  const now = Date.UTC(2026, 9, 21, 7, 28, 0, 0) // Wed, 21 Oct 2026 07:28:00 GMT

  test('default IM seconds mode parses positive seconds and ceils future HTTP-dates', () => {
    assert.equal(parseRetryAfter(new Headers({ 'retry-after': '5' }), now), 5)
    assert.equal(parseRetryAfter(new Headers({ 'retry-after': ' 2.5 ' }), now), 2.5)
    assert.equal(parseRetryAfter(new Headers({ 'retry-after': 'Wed, 21 Oct 2026 07:28:10 GMT' }), now), 10)
    assert.equal(parseRetryAfter(new Headers({ 'retry-after': 'Wed, 21 Oct 2026 07:28:01 GMT' }), now + 750), 1)
    assert.equal(parseRetryAfter(new Headers({ 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' }), now), undefined)
    assert.equal(parseRetryAfter(new Headers({ 'retry-after': 'Wed, 21 Oct 2026 07:27:50 GMT' }), now), undefined)
    assert.equal(parseRetryAfter(new Headers({ 'retry-after': '0' }), now), undefined)
    assert.equal(parseRetryAfter(new Headers({ 'retry-after': '-3' }), now), undefined)
    assert.equal(parseRetryAfter(new Headers({ 'retry-after': 'Infinity' }), now), undefined)
    assert.equal(parseRetryAfter(new Headers({ 'retry-after': 'not-a-date' }), now), undefined)
    assert.equal(parseRetryAfter(new Headers({ 'retry-after': '   ' }), now), undefined)
    assert.equal(parseRetryAfter(new Headers(), now), undefined)
    assert.equal(parseRetryAfter(null, now), undefined)
  })

  test('Discord mode preserves zero and fractional HTTP-date seconds while rejecting past dates', () => {
    const opts = { now, allowZero: true, ceil: false, clampPast: false }
    assert.equal(parseRetryAfter(new Headers({ 'retry-after': '0' }), opts), 0)
    assert.ok(Object.is(parseRetryAfter(new Headers({ 'retry-after': '-0' }), opts), 0))
    assert.equal(parseRetryAfter(new Headers({ 'retry-after': '1.25' }), opts), 1.25)
    assert.equal(parseRetryAfter(new Headers({ 'retry-after': 'Wed, 21 Oct 2026 07:28:01 GMT' }), { ...opts, now: now + 750 }), 0.25)
    assert.equal(parseRetryAfter(new Headers({ 'retry-after': 'Wed, 21 Oct 2026 07:27:50 GMT' }), opts), undefined)
    assert.equal(parseRetryAfter(new Headers({ 'retry-after': '-1' }), opts), undefined)
  })

  test('parseRetryAfterMs and overload providerRetryAfterMsOf return validated milliseconds', () => {
    assert.equal(parseRetryAfterMs('0', { now }), 0)
    assert.ok(Object.is(parseRetryAfterMs('-0', { now }), 0))
    assert.ok(Object.is(parseRetryAfterMs(-0, { now }), 0))
    assert.equal(parseRetryAfterMs(1.5, { now }), 1500)
    assert.equal(parseRetryAfterMs('Wed, 21 Oct 2026 07:28:05 GMT', { now }), 5000)
    assert.equal(parseRetryAfterMs('Wed, 21 Oct 2026 07:27:50 GMT', { now }), 0)
    assert.equal(parseRetryAfterMs(true, { now }), undefined)
    assert.equal(parseRetryAfterMs('abc', { now }), undefined)
    assert.equal(providerRetryAfterMsOf({ retryAfter: '2.5' }), 2500)
    assert.equal(providerRetryAfterMsOf({ headers: new Headers({ 'retry-after': '3' }) }), 3000)
    assert.equal(providerRetryAfterMsOf({ headers: new Headers({ 'retry-after': 'bogus' }) }), undefined)
  })
})
