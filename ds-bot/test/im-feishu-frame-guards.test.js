import assert from 'node:assert/strict'
import { test } from 'node:test'
import feishu, { decodeFrame, encodeFrame } from '../src/host/im/platforms/feishu.js'

// Raw Protobuf3 wire helpers so tests construct frames where default-valued
// fields (empty Header.value = field 2, empty Frame.payload = field 8) are
// genuinely omitted on the wire.
const uvarint = (value) => {
  let v = BigInt(value)
  const out = []
  while (v > 127n) { out.push(Number(v & 127n) | 128); v >>= 7n }
  out.push(Number(v))
  return Buffer.from(out)
}
const wireField = (number, wire, value) => {
  const tag = uvarint((number << 3) | wire)
  if (wire === 0) return Buffer.concat([tag, uvarint(value)])
  const body = typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value)
  return Buffer.concat([tag, uvarint(body.length), body])
}
const rawHeader = ({ key, value }) => Buffer.concat([
  ...(key !== undefined ? [wireField(1, 2, key)] : []),
  ...(value !== undefined ? [wireField(2, 2, value)] : []),
])
const rawFrame = ({ SeqID = 1n, LogID = 2n, service = 100, method = 1, headers = [], payload } = {}) => Buffer.concat([
  wireField(1, 0, SeqID),
  wireField(2, 0, LogID),
  wireField(3, 0, service),
  wireField(4, 0, method),
  ...headers.map(header => wireField(5, 2, rawHeader(header))),
  ...(payload !== undefined ? [wireField(8, 2, payload)] : []),
])

const textEventPayload = (text, messageId = 'om_1') => Buffer.from(JSON.stringify({
  header: { event_type: 'im.message.receive_v1' },
  event: {
    sender: { sender_id: { open_id: 'ou_u1' } },
    message: {
      chat_type: 'p2p',
      chat_id: 'oc_1',
      message_id: messageId,
      message_type: 'text',
      content: JSON.stringify({ text }),
    },
  },
}))

const until = async (fn, tries = 80) => {
  for (let at = 0; at < tries; at += 1) {
    const value = await fn()
    if (value !== undefined && value !== false) return value
    await new Promise(done => setTimeout(done, 10))
  }
  return undefined
}

function createFeishuFixture(t) {
  const sockets = []
  const warnings = []
  const statuses = []
  const messages = []
  const actions = []

  class ScriptedSocket {
    constructor(url) {
      this.url = url
      this.readyState = 1
      this.binaryType = 'arraybuffer'
      this.sent = []
      this.closed = false
      this.throwOnSend = undefined
      this.listeners = new Map()
      sockets.push(this)
      queueMicrotask(() => {
        if (!this.closed) this.emit('open', {})
      })
    }

    addEventListener(type, fn, opts) {
      const list = this.listeners.get(type) ?? []
      list.push({ fn, once: opts?.once === true })
      this.listeners.set(type, list)
    }

    removeEventListener(type, fn) {
      const list = this.listeners.get(type)
      if (!list) return
      this.listeners.set(type, list.filter(entry => entry.fn !== fn))
    }

    emit(type, event) {
      const list = [...(this.listeners.get(type) ?? [])]
      for (const entry of list) {
        if (entry.once) this.removeEventListener(type, entry.fn)
        entry.fn(event)
      }
    }

    emitMessage(buffer) {
      const copy = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength)
      this.emit('message', { data: copy })
    }

    send(data) {
      if (this.throwOnSend !== undefined) {
        const err = typeof this.throwOnSend === 'function' ? this.throwOnSend(data) : this.throwOnSend
        if (err) throw err
      }
      this.sent.push(Buffer.from(data))
    }

    close() {
      if (this.closed) return
      this.closed = true
      this.readyState = 3
      this.emit('close', { code: 1000 })
    }
  }

  const stubFetch = async (url) => {
    const href = String(url)
    const jsonResponse = (body) => new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
    if (href.endsWith('/callback/ws/endpoint')) {
      return jsonResponse({ code: 0, msg: 'success', data: { URL: 'ws://127.0.0.1:9999/?service_id=100', ClientConfig: { PingInterval: 90 } } })
    }
    if (href.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
      return jsonResponse({ code: 0, tenant_access_token: 'tok-1', expire: 7200 })
    }
    if (href.endsWith('/open-apis/bot/v3/info')) {
      return jsonResponse({ code: 0, bot: { open_id: 'ou_bot', app_name: 'fakebot' } })
    }
    return new Response('{}', { status: 404 })
  }

  const handle = feishu.connect(
    { appId: 'cli_a1', appSecret: 'sec' },
    {
      fetch: stubFetch,
      WebSocket: ScriptedSocket,
      config: { api: 'http://127.0.0.1:1' },
      runtime: { get: () => ({}), set: () => {} },
      log: { warn: (...args) => warnings.push(args) },
    },
    {
      onStatus: next => statuses.push(next),
      onMessage: async msg => { messages.push(msg) },
      onAction: async act => { actions.push(act) },
    },
  )
  t.after(() => handle.stop())

  return {
    handle,
    sockets,
    warnings,
    statuses,
    messages,
    actions,
    readySocket: async () => {
      await until(() => statuses.some(s => s.state === 'ready'))
      return sockets[0]
    },
  }
}

test('protobuf3 omitted empty Header.value decodes to empty string and never crashes pong() or ack()', async (t) => {
  // Codec contract: omitted field 2 (`value`) and field 1 (`key`) decode to '' and round-trip cleanly.
  const omittedWire = rawFrame({
    method: 0,
    headers: [{ key: 'type', value: 'ping' }, { key: 'trace_id' }, { value: 'orphan_val' }],
  })
  const decoded = decodeFrame(omittedWire)
  assert.deepEqual(decoded.headers, [
    { key: 'type', value: 'ping' },
    { key: 'trace_id', value: '' },
    { key: '', value: 'orphan_val' },
  ])
  const reencoded = decodeFrame(encodeFrame({
    SeqID: 1n,
    LogID: 2n,
    service: 100,
    method: 0,
    headers: [{ key: 'only_key' }, { value: 'only_val' }],
  }))
  assert.deepEqual(reencoded.headers, [
    { key: 'only_key', value: '' },
    { key: '', value: 'only_val' },
  ])

  const fx = createFeishuFixture(t)
  const sock = await fx.readySocket()
  const initialSent = sock.sent.length

  // Inbound ping with omitted empty Header.value -> pong() succeeds without throwing.
  assert.doesNotThrow(() => sock.emitMessage(rawFrame({
    SeqID: 11n,
    LogID: 12n,
    method: 0,
    headers: [{ key: 'type', value: 'ping' }, { key: 'empty_hdr' }],
  })))
  assert.equal(sock.sent.length, initialSent + 1, 'pong frame sent')
  const pongDecoded = decodeFrame(sock.sent.at(-1))
  assert.equal(pongDecoded.method, 0)
  assert.equal(pongDecoded.headers.find(h => h.key === 'type')?.value, 'pong')
  assert.equal(pongDecoded.headers.find(h => h.key === 'empty_hdr')?.value, '')

  // Inbound data event with omitted empty Header.value -> ack() succeeds and dispatches message.
  assert.doesNotThrow(() => sock.emitMessage(rawFrame({
    SeqID: 13n,
    LogID: 14n,
    method: 1,
    headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'fm_empty_hdr' }, { key: 'x_blank' }],
    payload: textEventPayload('hello-proto3', 'om_proto3'),
  })))
  assert.equal(sock.sent.length, initialSent + 2, 'ack frame sent')
  const ackDecoded = decodeFrame(sock.sent.at(-1))
  assert.equal(ackDecoded.headers.find(h => h.key === 'x_blank')?.value, '')
  assert.equal(ackDecoded.headers.find(h => h.key === 'biz_rt')?.value, '0')
  await until(() => fx.messages.length === 1)
  assert.equal(fx.messages[0].text, 'hello-proto3')
})

test('fragmented frames omitting Protobuf3 payload field do not throw and reassemble empty chunks safely', async (t) => {
  const fx = createFeishuFixture(t)
  const sock = await fx.readySocket()

  // Case 1: sum=2 (0-based seq=0..1) where seq=1 omits Protobuf3 payload field completely.
  const fullJson = textEventPayload('fragmented-with-empty-tail', 'om_frag_1')
  assert.doesNotThrow(() => sock.emitMessage(rawFrame({
    method: 1,
    headers: [
      { key: 'type', value: 'event' },
      { key: 'message_id', value: 'fm_frag_empty_tail' },
      { key: 'sum', value: '2' },
      { key: 'seq', value: '0' },
    ],
    payload: fullJson,
  })))
  assert.doesNotThrow(() => sock.emitMessage(rawFrame({
    method: 1,
    headers: [
      { key: 'type', value: 'event' },
      { key: 'message_id', value: 'fm_frag_empty_tail' },
      { key: 'sum', value: '2' },
      { key: 'seq', value: '1' },
    ],
    // payload omitted on wire (decoded as undefined)
  })))
  await until(() => fx.messages.length === 1)
  assert.equal(fx.messages[0].text, 'fragmented-with-empty-tail')

  // Case 2: sum=2 (1-based seq=1..2) where BOTH fragments omit payload -> no crash, graceful JSON error warning.
  const warnsBefore = fx.warnings.length
  assert.doesNotThrow(() => sock.emitMessage(rawFrame({
    method: 1,
    headers: [
      { key: 'type', value: 'event' },
      { key: 'message_id', value: 'fm_frag_both_empty' },
      { key: 'sum', value: '2' },
      { key: 'seq', value: '1' },
    ],
  })))
  assert.doesNotThrow(() => sock.emitMessage(rawFrame({
    method: 1,
    headers: [
      { key: 'type', value: 'event' },
      { key: 'message_id', value: 'fm_frag_both_empty' },
      { key: 'sum', value: '2' },
      { key: 'seq', value: '2' },
    ],
  })))
  assert.ok(fx.warnings.length > warnsBefore, 'empty reassembled JSON logs warning instead of throwing')
  assert.equal(fx.messages.length, 1)

  // Case 3: unfragmented sum=1 frame omitting payload -> no crash.
  assert.doesNotThrow(() => sock.emitMessage(rawFrame({
    method: 1,
    headers: [
      { key: 'type', value: 'event' },
      { key: 'message_id', value: 'fm_single_empty' },
    ],
  })))
  assert.equal(fx.messages.length, 1)
})

test('synchronous ws.send() failure in pong() or ack() triggers retry reconnect instead of uncaught exception', async (t) => {
  // Sub-case A: pong() throws synchronously on CLOSING socket.
  const fxPong = createFeishuFixture(t)
  const pongSock = await fxPong.readySocket()
  pongSock.throwOnSend = new Error('WebSocket is not open: readyState 2 (CLOSING)')
  assert.doesNotThrow(() => pongSock.emitMessage(rawFrame({
    method: 0,
    headers: [{ key: 'type', value: 'ping' }],
  })))
  assert.equal(pongSock.closed, true, 'dead socket closed after pong send failure')
  assert.ok(
    fxPong.statuses.some(s => s.state === 'retrying' && /could not send a frame/i.test(s.error)),
    'pong send throw transitions connection to retrying',
  )

  // Sub-case B: ack() throws synchronously on CLOSING socket.
  const fxAck = createFeishuFixture(t)
  const ackSock = await fxAck.readySocket()
  ackSock.throwOnSend = new Error('WebSocket is not open: readyState 2 (CLOSING)')
  assert.doesNotThrow(() => ackSock.emitMessage(rawFrame({
    method: 1,
    headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'fm_ack_fail' }],
    payload: textEventPayload('should-not-dispatch-unacked', 'om_unacked'),
  })))
  assert.equal(ackSock.closed, true, 'dead socket closed after ack send failure')
  assert.ok(
    fxAck.statuses.some(s => s.state === 'retrying' && /could not send a frame/i.test(s.error)),
    'ack send throw transitions connection to retrying',
  )
  await new Promise(done => setTimeout(done, 40))
  assert.equal(fxAck.messages.length, 0, 'un-ACKed event is not dispatched after failed ack triggered reconnect')
})

test('invalid, conflicting, mixed-index, empty-id, and oversized fragments are safely dropped without breaking healthy frames', async (t) => {
  const fx = createFeishuFixture(t)
  const sock = await fx.readySocket()
  const halfA = textEventPayload('valid-split-payload', 'om_valid_split')
  const part0 = halfA.subarray(0, Math.floor(halfA.length / 2))
  const part1 = halfA.subarray(Math.floor(halfA.length / 2))

  // 1. Empty message_id with sum=2 is rejected.
  assert.doesNotThrow(() => sock.emitMessage(rawFrame({
    method: 1,
    headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: '' }, { key: 'sum', value: '2' }, { key: 'seq', value: '0' }],
    payload: part0,
  })))
  assert.doesNotThrow(() => sock.emitMessage(rawFrame({
    method: 1,
    headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: '' }, { key: 'sum', value: '2' }, { key: 'seq', value: '1' }],
    payload: part1,
  })))

  // 2. Invalid/out-of-range sum values (0, negative, float, empty, > PARTS_MAX_SUM) are rejected.
  for (const badSum of ['0', '-2', '1.5', '', 'abc', '999']) {
    assert.doesNotThrow(() => sock.emitMessage(rawFrame({
      method: 1,
      headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: `fm_bad_sum_${badSum}` }, { key: 'sum', value: badSum }, { key: 'seq', value: '0' }],
      payload: textEventPayload('bad-sum'),
    })))
  }

  // 3. Invalid/missing/out-of-range seq values are rejected.
  for (const badSeq of [undefined, '', '-1', '1.5', '3']) {
    assert.doesNotThrow(() => sock.emitMessage(rawFrame({
      method: 1,
      headers: [
        { key: 'type', value: 'event' },
        { key: 'message_id', value: `fm_bad_seq_${String(badSeq)}` },
        { key: 'sum', value: '2' },
        ...(badSeq !== undefined ? [{ key: 'seq', value: badSeq }] : []),
      ],
      payload: part0,
    })))
  }

  // 4. Conflicting sum for the same message_id clears the buffered partial entry.
  assert.doesNotThrow(() => sock.emitMessage(rawFrame({
    method: 1,
    headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'fm_conflict_sum' }, { key: 'sum', value: '2' }, { key: 'seq', value: '0' }],
    payload: part0,
  })))
  assert.doesNotThrow(() => sock.emitMessage(rawFrame({
    method: 1,
    headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'fm_conflict_sum' }, { key: 'sum', value: '3' }, { key: 'seq', value: '1' }],
    payload: part1,
  })))
  // Sending seq=1 with sum=2 afterwards must not reassemble against the cleared seq=0 part.
  assert.doesNotThrow(() => sock.emitMessage(rawFrame({
    method: 1,
    headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'fm_conflict_sum' }, { key: 'sum', value: '2' }, { key: 'seq', value: '1' }],
    payload: part1,
  })))

  // 5. Mixed 0-based (seq=0) and 1-based (seq=sum=2) indices on the same message_id are rejected.
  assert.doesNotThrow(() => sock.emitMessage(rawFrame({
    method: 1,
    headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'fm_mixed_idx' }, { key: 'sum', value: '2' }, { key: 'seq', value: '0' }],
    payload: part0,
  })))
  assert.doesNotThrow(() => sock.emitMessage(rawFrame({
    method: 1,
    headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'fm_mixed_idx' }, { key: 'sum', value: '2' }, { key: 'seq', value: '2' }],
    payload: part1,
  })))

  // 6. Oversized fragmented payload exceeding total reassembly byte cap (4 MiB) is rejected and cleared.
  const threeMiB = Buffer.alloc(3 * 1024 * 1024, 0x61)
  const twoMiB = Buffer.alloc(2 * 1024 * 1024, 0x62)
  assert.doesNotThrow(() => sock.emitMessage(rawFrame({
    method: 1,
    headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'fm_oversize' }, { key: 'sum', value: '2' }, { key: 'seq', value: '0' }],
    payload: threeMiB,
  })))
  assert.doesNotThrow(() => sock.emitMessage(rawFrame({
    method: 1,
    headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'fm_oversize' }, { key: 'sum', value: '2' }, { key: 'seq', value: '1' }],
    payload: twoMiB,
  })))

  await new Promise(done => setTimeout(done, 40))
  assert.equal(fx.messages.length, 0, 'none of the malformed or oversized fragments dispatched')

  // 7. A valid fragmented message right after all bad inputs still reassembles and dispatches cleanly.
  assert.doesNotThrow(() => sock.emitMessage(rawFrame({
    method: 1,
    headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'fm_healthy_split' }, { key: 'sum', value: '2' }, { key: 'seq', value: '1' }],
    payload: part1,
  })))
  assert.doesNotThrow(() => sock.emitMessage(rawFrame({
    method: 1,
    headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'fm_healthy_split' }, { key: 'sum', value: '2' }, { key: 'seq', value: '0' }],
    payload: part0,
  })))
  await until(() => fx.messages.length === 1)
  assert.equal(fx.messages[0].text, 'valid-split-payload')
})

test('aggregate fragment byte budget (16 MiB) evicts oldest incomplete messages via LRU while healthy messages still complete', async (t) => {
  const fx = createFeishuFixture(t)
  const sock = await fx.readySocket()

  // Construct ~4 MiB padded JSON prefixes whose closing suffix completes a valid event.
  const makeLargeSplit = (label, messageId) => {
    const suffix = Buffer.from('\\"}"}}}')
    const prefixHead = Buffer.from(
      `{"header":{"event_type":"im.message.receive_v1"},"event":{"sender":{"sender_id":{"open_id":"ou_u1"}},"message":{"chat_type":"p2p","chat_id":"oc_1","message_id":"${messageId}","message_type":"text","content":"{\\"text\\":\\"${label}`,
    )
    // Pad with leading JSON whitespace before the object so total stays valid JSON and < 4 MiB.
    const padLen = (4 * 1024 * 1024) - prefixHead.length - suffix.length - 16
    const pad = Buffer.alloc(padLen, 0x20)
    return {
      part0: Buffer.concat([pad, prefixHead]),
      part1: suffix,
    }
  }

  const m1 = makeLargeSplit('evicted-m1', 'om_lru_1')
  const m2 = makeLargeSplit('kept-m2', 'om_lru_2')
  const m3 = makeLargeSplit('kept-m3', 'om_lru_3')
  const m4 = makeLargeSplit('kept-m4', 'om_lru_4')
  const m5 = makeLargeSplit('new-m5', 'om_lru_5')

  // Fill aggregate fragment budget to ~16 MiB across 4 distinct incomplete messages (m1..m4).
  for (const [id, item] of [['fm_lru_1', m1], ['fm_lru_2', m2], ['fm_lru_3', m3], ['fm_lru_4', m4]]) {
    assert.doesNotThrow(() => sock.emitMessage(rawFrame({
      method: 1,
      headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: id }, { key: 'sum', value: '2' }, { key: 'seq', value: '0' }],
      payload: item.part0,
    })))
  }

  // Admitting a 5th 4 MiB incomplete message must evict the oldest entry (`fm_lru_1`) via LRU.
  assert.doesNotThrow(() => sock.emitMessage(rawFrame({
    method: 1,
    headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'fm_lru_5' }, { key: 'sum', value: '2' }, { key: 'seq', value: '0' }],
    payload: m5.part0,
  })))

  // Sending `fm_lru_1`'s tail must NOT reassemble because its seq=0 part was evicted.
  assert.doesNotThrow(() => sock.emitMessage(rawFrame({
    method: 1,
    headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'fm_lru_1' }, { key: 'sum', value: '2' }, { key: 'seq', value: '1' }],
    payload: m1.part1,
  })))
  await new Promise(done => setTimeout(done, 40))
  assert.equal(fx.messages.length, 0, 'oldest incomplete message was evicted once aggregate 16 MiB budget filled')

  // Completing `fm_lru_2` (still retained within budget) succeeds and releases its 4 MiB budget.
  assert.doesNotThrow(() => sock.emitMessage(rawFrame({
    method: 1,
    headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'fm_lru_2' }, { key: 'sum', value: '2' }, { key: 'seq', value: '1' }],
    payload: m2.part1,
  })))
  await until(() => fx.messages.length === 1)
  assert.equal(fx.messages[0].text, 'kept-m2')

  // Fresh split message after eviction and completion reassembles cleanly.
  const fresh = textEventPayload('after-lru-eviction', 'om_after_lru')
  const cut = Math.floor(fresh.length / 2)
  assert.doesNotThrow(() => sock.emitMessage(rawFrame({
    method: 1,
    headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'fm_after_lru' }, { key: 'sum', value: '2' }, { key: 'seq', value: '0' }],
    payload: fresh.subarray(0, cut),
  })))
  assert.doesNotThrow(() => sock.emitMessage(rawFrame({
    method: 1,
    headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'fm_after_lru' }, { key: 'sum', value: '2' }, { key: 'seq', value: '1' }],
    payload: fresh.subarray(cut),
  })))
  await until(() => fx.messages.length === 2)
  assert.equal(fx.messages[1].text, 'after-lru-eviction')
})

test('un-ACKed inbound event/card frames on non-OPEN socket (readyState !== 1) are not dispatched or buffered', async (t) => {
  const fx = createFeishuFixture(t)
  const sock = await fx.readySocket()
  const sentBefore = sock.sent.length

  // Simulate CLOSING socket where `sendFrame` returns false without throwing or calling `retry()`.
  sock.readyState = 2

  assert.doesNotThrow(() => sock.emitMessage(rawFrame({
    method: 1,
    headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'fm_closing_event' }],
    payload: textEventPayload('must-not-dispatch-closing', 'om_closing_event'),
  })))

  const cardPayload = Buffer.from(JSON.stringify({
    header: { event_type: 'card.action.trigger', event_id: 'ev_card_1' },
    event: {
      operator: { open_id: 'ou_u1' },
      context: { open_chat_id: 'oc_1', open_message_id: 'om_card_1' },
      action: { value: { v: 'approve' } },
    },
  }))
  assert.doesNotThrow(() => sock.emitMessage(rawFrame({
    method: 1,
    headers: [{ key: 'type', value: 'card' }, { key: 'message_id', value: 'fm_closing_card' }],
    payload: cardPayload,
  })))

  // Un-ACKed fragment on a closing socket must not be buffered in `parts`.
  const split = textEventPayload('must-not-buffer-closing', 'om_closing_split')
  const mid = Math.floor(split.length / 2)
  assert.doesNotThrow(() => sock.emitMessage(rawFrame({
    method: 1,
    headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'fm_closing_frag' }, { key: 'sum', value: '2' }, { key: 'seq', value: '0' }],
    payload: split.subarray(0, mid),
  })))

  assert.equal(sock.sent.length, sentBefore, 'no ACK sent while readyState !== 1')
  assert.equal(fx.statuses.some(s => s.state === 'retrying'), false, 'readyState !== 1 alone does not call retry()')

  // Restoring OPEN and delivering only seq=1 proves seq=0 was never buffered while un-ACKed.
  sock.readyState = 1
  assert.doesNotThrow(() => sock.emitMessage(rawFrame({
    method: 1,
    headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'fm_closing_frag' }, { key: 'sum', value: '2' }, { key: 'seq', value: '1' }],
    payload: split.subarray(mid),
  })))

  await new Promise(done => setTimeout(done, 40))
  assert.equal(fx.messages.length, 0, 'un-ACKed event and fragment were not dispatched')
  assert.equal(fx.actions.length, 0, 'un-ACKed card action was not dispatched')
})

test('final fragments completing buffered messages at full 16 MiB budget do not evict unrelated incomplete messages', async (t) => {
  const fx = createFeishuFixture(t)
  const sock = await fx.readySocket()

  // Fill the aggregate buffer to exactly 16 MiB across 8 incomplete messages (2 MiB each),
  // where each message's final fragment is 1 MiB (would cross 16 MiB if eviction ran before completion).
  const makeTwoPart = (label, messageId) => {
    const prefixHead = Buffer.from(
      `{"header":{"event_type":"im.message.receive_v1"},"event":{"sender":{"sender_id":{"open_id":"ou_u1"}},"message":{"chat_type":"p2p","chat_id":"oc_1","message_id":"${messageId}","message_type":"text","content":"{\\"text\\":\\"${label}`,
    )
    const suffixTail = Buffer.from('\\"}"}}}')
    const part0Pad = Buffer.alloc((2 * 1024 * 1024) - prefixHead.length, 0x20)
    const part1Pad = Buffer.alloc((1 * 1024 * 1024) - suffixTail.length, 0x20)
    return {
      part0: Buffer.concat([part0Pad, prefixHead]),
      part1: Buffer.concat([suffixTail, part1Pad]),
    }
  }

  const batch = Array.from({ length: 8 }, (_, idx) => ({
    id: `fm_full_${idx}`,
    ...makeTwoPart(`full-budget-${idx}`, `om_full_${idx}`),
  }))

  for (const item of batch) {
    assert.doesNotThrow(() => sock.emitMessage(rawFrame({
      method: 1,
      headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: item.id }, { key: 'sum', value: '2' }, { key: 'seq', value: '0' }],
      payload: item.part0,
    })))
  }

  // Complete newest (`fm_full_7`) first, then oldest (`fm_full_0`): both must deliver without evicting `fm_full_0`.
  assert.doesNotThrow(() => sock.emitMessage(rawFrame({
    method: 1,
    headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: batch[7].id }, { key: 'sum', value: '2' }, { key: 'seq', value: '1' }],
    payload: batch[7].part1,
  })))
  assert.doesNotThrow(() => sock.emitMessage(rawFrame({
    method: 1,
    headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: batch[0].id }, { key: 'sum', value: '2' }, { key: 'seq', value: '1' }],
    payload: batch[0].part1,
  })))

  await until(() => fx.messages.length === 2)
  assert.deepEqual(
    fx.messages.map(m => m.text),
    ['full-budget-7', 'full-budget-0'],
    'completing newest buffered message at 16 MiB cap does not evict oldest buffered message',
  )
})
