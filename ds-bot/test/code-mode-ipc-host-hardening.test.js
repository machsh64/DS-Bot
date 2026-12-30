import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  IMAGE_DATA_PLACEHOLDER,
  MAX_HEADER_BYTES,
  MAX_SLOTS_BYTES,
  SLOT_BYTES,
  createFrameReader,
  encodeFrame,
  liftStringSlots,
  omitImageData,
  restoreStringSlots,
} from '../src/host/code-mode/protocol.js'
import { ScriptWorkerPool } from '../src/host/code-mode/sandbox-host.js'

function feedFrame(header, buffers = []) {
  const frames = []
  const errors = []
  const reader = createFrameReader({
    onFrame: frame => frames.push(frame),
    onError: err => errors.push(err),
  })
  for (const part of encodeFrame(header, buffers)) {
    reader.push(part)
  }
  return { frames, errors }
}

describe('code-mode IPC protocol hardening', () => {
  it('rejects __proto__, constructor, prototype, unknown, and missing slotTarget without polluting Object.prototype', () => {
    const marker = '__dsb_proto_slot_target_polluted__'
    delete Object.prototype[marker]

    try {
      const payload = Buffer.from('polluted', 'utf8')
      const badHeaders = [
        { type: 'text', slotTarget: '__proto__', slots: [{ path: [marker], bytes: payload.length }] },
        { type: 'text', slotTarget: 'constructor', slots: [{ path: ['prototype', marker], bytes: payload.length }] },
        { type: 'text', slotTarget: 'prototype', slots: [{ path: [marker], bytes: payload.length }] },
        { type: 'text', slotTarget: 'arbitraryField', arbitraryField: { x: null }, slots: [{ path: ['x'], bytes: payload.length }] },
        { type: 'text', slotTarget: 'value', slots: [{ path: [marker], bytes: payload.length }] },
        { type: 'text', slots: [{ path: [], bytes: payload.length }] },
      ]

      for (const header of badHeaders) {
        const { frames, errors } = feedFrame(header, [payload])
        assert.equal(frames.length, 0, `expected frame rejected for slotTarget=${String(header.slotTarget)}`)
        assert.equal(errors.length, 1)
        assert.equal(Object.hasOwn(Object.prototype, marker), false)
        assert.equal(({})[marker], undefined)
      }
    } finally {
      delete Object.prototype[marker]
    }
  })

  it('rejects array prototype traversal, non-index array writes, forbidden keys, and prototype containers', () => {
    const marker = '__dsb_proto_array_slot_polluted__'
    delete Object.prototype[marker]
    delete Array.prototype[marker]

    try {
      const payload = Buffer.from('evil', 'utf8')

      // Intermediate array traversal into Array.prototype -> Object.prototype
      const viaFrame = feedFrame(
        {
          type: 'text',
          slotTarget: 'value',
          value: [],
          slots: [{ path: ['__proto__', '__proto__', marker], bytes: payload.length }],
        },
        [payload],
      )
      assert.equal(viaFrame.frames.length, 0)
      assert.equal(viaFrame.errors.length, 1)
      assert.equal(Object.hasOwn(Object.prototype, marker), false)
      assert.equal(({})[marker], undefined)

      // Array leaf non-index and out-of-bounds writes
      for (const badLeaf of ['push', '__proto__', 'length', '0', -1, 1.5, 1, 99]) {
        const arr = [null]
        assert.throws(
          () => restoreStringSlots(arr, [{ path: [badLeaf], bytes: payload.length }], [payload]),
          TypeError,
          `expected TypeError for array leaf ${JSON.stringify(badLeaf)}`,
        )
        assert.equal(arr.push, Array.prototype.push)
        assert.equal(arr.length, 1)
      }

      // Direct prototype container refusal, missing/inherited prototype keys, accessors, and non-null leaves
      assert.throws(
        () => restoreStringSlots(Object.prototype, [{ path: [marker], bytes: payload.length }], [payload]),
        TypeError,
      )
      assert.throws(
        () => restoreStringSlots(Array.prototype, [{ path: [marker], bytes: payload.length }], [payload]),
        TypeError,
      )
      for (const inherited of [
        ['__proto__', marker],
        ['constructor', 'prototype', marker],
        ['__proto__'],
        ['constructor'],
        ['prototype'],
      ]) {
        assert.throws(
          () => restoreStringSlots({}, [{ path: inherited, bytes: payload.length }], [payload]),
          TypeError,
          `expected TypeError for inherited path ${JSON.stringify(inherited)}`,
        )
      }
      // Own property pointing to Object.prototype or Object constructor must still be refused as unsafe container
      const withOwnProtoRef = Object.defineProperty({}, '__proto__', {
        value: Object.prototype,
        writable: true,
        enumerable: true,
        configurable: true,
      })
      assert.throws(
        () => restoreStringSlots(withOwnProtoRef, [{ path: ['__proto__', marker], bytes: payload.length }], [payload]),
        TypeError,
      )
      assert.throws(
        () => restoreStringSlots({ constructor: Object }, [{ path: ['constructor', 'prototype', marker], bytes: payload.length }], [payload]),
        TypeError,
      )
      // Accessor properties must never be invoked during traversal or leaf checks
      let getterCalled = false
      const withGetter = Object.defineProperty({}, 'trap', {
        get() {
          getterCalled = true
          return null
        },
        enumerable: true,
        configurable: true,
      })
      assert.throws(
        () => restoreStringSlots(withGetter, [{ path: ['trap'], bytes: payload.length }], [payload]),
        TypeError,
      )
      assert.equal(getterCalled, false, 'restoreStringSlots must not invoke property getters')
      // Non-null leaf placeholder and duplicate slot targeting must be rejected
      assert.throws(
        () => restoreStringSlots({ existing: 'keep' }, [{ path: ['existing'], bytes: payload.length }], [payload]),
        TypeError,
      )
      assert.throws(
        () => restoreStringSlots(['keep'], [{ path: [0], bytes: payload.length }], [payload]),
        TypeError,
      )
      assert.throws(
        () => restoreStringSlots({ x: null }, [{ path: ['x'], bytes: payload.length }, { path: ['x'], bytes: payload.length }], [payload, payload]),
        TypeError,
      )
      // Non-plain containers (Map, Array subclass) must be refused
      assert.throws(
        () => restoreStringSlots(new Map(), [{ path: ['size'], bytes: payload.length }], [payload]),
        TypeError,
      )
      class SubArray extends Array {}
      const subArr = new SubArray(1)
      subArr[0] = null
      assert.throws(
        () => restoreStringSlots(subArr, [{ path: [0], bytes: payload.length }], [payload]),
        TypeError,
      )
      assert.throws(
        () => restoreStringSlots({}, [{ path: ['missing'], bytes: payload.length }], [payload]),
        TypeError,
      )
      assert.equal(Object.hasOwn(Object.prototype, marker), false)
      assert.equal(Object.hasOwn(Array.prototype, marker), false)
    } finally {
      delete Object.prototype[marker]
      delete Array.prototype[marker]
    }
  })

  it('accepts all valid slotTarget fields and safely round-trips objects with own forbidden-named keys', () => {
    const big = 'X'.repeat(SLOT_BYTES + 17)
    const validTargets = ['payload', 'value', 'content', 'input', 'inputs', 'returnValue', 'message', 'storeOps']

    for (const target of validTargets) {
      const { skeleton, slots, buffers } = liftStringSlots({ items: ['ok', big] })
      const { frames, errors } = feedFrame(
        { type: 'test', slotTarget: target, [target]: skeleton, slots },
        buffers,
      )
      assert.equal(errors.length, 0, `unexpected error for valid slotTarget=${target}`)
      assert.equal(frames.length, 1)
      assert.deepEqual(frames[0][target], { items: ['ok', big] })
    }

    // Fallback target resolution when slotTarget is omitted
    const fallbackLifted = liftStringSlots(big)
    const fallbackRes = feedFrame({ type: 'text', value: fallbackLifted.skeleton, slots: fallbackLifted.slots }, fallbackLifted.buffers)
    assert.equal(fallbackRes.errors.length, 0)
    assert.equal(fallbackRes.frames[0].value, big)

    // Legitimate guest data containing own prototype/constructor/__proto__ keys lifts into binary slots and round-trips safely without prototype mutation
    const tricky = JSON.parse(`{"__proto__":{"big":"${big}"},"constructor":"${big}","prototype":"${big}","normal":"${big}"}`)
    const liftedTricky = liftStringSlots(tricky)
    assert.equal(liftedTricky.slots.length, 4)
    const roundTrip = feedFrame(
      { type: 'done', slotTarget: 'returnValue', returnValue: liftedTricky.skeleton, slots: liftedTricky.slots },
      liftedTricky.buffers,
    )
    assert.equal(roundTrip.errors.length, 0)
    assert.equal(Object.getPrototypeOf(roundTrip.frames[0].returnValue), Object.prototype)
    assert.equal(roundTrip.frames[0].returnValue.normal, big)
    assert.equal(roundTrip.frames[0].returnValue.constructor, big)
    assert.equal(roundTrip.frames[0].returnValue.prototype, big)
    assert.equal(Object.hasOwn(roundTrip.frames[0].returnValue, '__proto__'), true)
    assert.equal(roundTrip.frames[0].returnValue['__proto__'].big, big)
    assert.equal(({}).big, undefined)
  })

  it('round-trips escaped large strings under own prototype/constructor/__proto__ keys via slots even when inlined JSON would exceed MAX_HEADER_BYTES', () => {
    // 6M NUL chars = 6 MiB raw UTF-8 (fits easily in a binary slot), but JSON.stringify expands each
    // char to 6 bytes ("\u0000"), which would be ~36 MiB > MAX_HEADER_BYTES (32 MiB) if kept inline.
    const bigEscaped = '\u0000'.repeat(6_000_000)
    assert.ok(Buffer.byteLength(bigEscaped, 'utf8') < MAX_SLOTS_BYTES)
    assert.ok(Buffer.byteLength(JSON.stringify(bigEscaped), 'utf8') > MAX_HEADER_BYTES)

    for (const key of ['prototype', 'constructor', '__proto__']) {
      const obj = Object.defineProperty({}, key, {
        value: bigEscaped,
        writable: true,
        enumerable: true,
        configurable: true,
      })
      const lifted = liftStringSlots(obj)
      assert.equal(lifted.slots.length, 1, `expected binary slot for own key "${key}"`)
      assert.deepEqual(lifted.slots[0].path, [key])
      const res = feedFrame(
        { type: 'done', slotTarget: 'returnValue', returnValue: lifted.skeleton, slots: lifted.slots },
        lifted.buffers,
      )
      assert.equal(res.errors.length, 0, `unexpected frame error for own key "${key}"`)
      assert.equal(res.frames.length, 1)
      assert.equal(Object.getPrototypeOf(res.frames[0].returnValue), Object.prototype)
      assert.equal(Object.hasOwn(res.frames[0].returnValue, key), true)
      assert.equal(res.frames[0].returnValue[key].length, bigEscaped.length)
      assert.equal(res.frames[0].returnValue[key], bigEscaped)
    }
  })

  it('omitImageData preserves own __proto__ keys without mutating returned prototypes', () => {
    const input = JSON.parse(
      '{"__proto__":{"leaked":true},"ok":1,"img":{"type":"image","source":{"__proto__":{"srcLeaked":true},"type":"base64","mediaType":"image/png","data":"YWJj"}}}',
    )
    const cleaned = omitImageData(input)
    assert.equal(Object.getPrototypeOf(cleaned), Object.prototype)
    assert.equal(Object.hasOwn(cleaned, '__proto__'), true)
    assert.deepEqual(cleaned['__proto__'], { leaked: true })
    assert.equal(cleaned.leaked, undefined)
    assert.equal(cleaned.ok, 1)
    assert.equal(Object.getPrototypeOf(cleaned.img.source), Object.prototype)
    assert.equal(Object.hasOwn(cleaned.img.source, '__proto__'), true)
    assert.equal(cleaned.img.source.srcLeaked, undefined)
    assert.equal(cleaned.img.source.data, IMAGE_DATA_PLACEHOLDER)
  })
})

describe('code-mode sandbox-host dispose and tool_result hardening', () => {
  it('dispose() immediately settles active run() and synchronously aborts in-flight onToolCall signal', async () => {
    const pool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 2_000 })
    let toolSignalAborted = false
    let releaseStarted
    const toolStarted = new Promise(resolve => { releaseStarted = resolve })

    const run = pool.run({
      code: 'await tools.hang({})',
      bindings: [{ path: ['hang'], toolName: 'hang' }],
      onToolCall: ({ signal }) => {
        signal.addEventListener('abort', () => { toolSignalAborted = true }, { once: true })
        releaseStarted()
        return new Promise(() => {})
      },
    })

    await Promise.race([
      toolStarted,
      run.result.then(r => { throw new Error(`run settled before tool call started: ${JSON.stringify(r)}`) }),
    ])
    const startedAt = Date.now()
    pool.dispose()

    assert.equal(toolSignalAborted, true, 'dispose() must synchronously abort in-flight onToolCall signal')
    const outcome = await Promise.race([
      run.result,
      new Promise((_, reject) => setTimeout(() => reject(new Error('run.result hung after dispose()')), 500)),
    ])
    await run.started
    const elapsedMs = Date.now() - startedAt
    assert.ok(elapsedMs < 200, `expected immediate settlement on dispose(), got ${elapsedMs}ms`)
    assert.equal(outcome.status, 'failed')
    assert.match(outcome.error?.message ?? '', /disposed/i)
    assert.equal(pool.totalHeldBytes, 0)

    // Idempotent second dispose()
    pool.dispose()
  })

  it('dispose() right after signal abort settles immediately as cancelled without stalling for graceMs', async () => {
    const pool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 2_000 })
    const controller = new AbortController()
    let releaseStarted
    const toolStarted = new Promise(resolve => { releaseStarted = resolve })

    const run = pool.run({
      code: 'await tools.hang({})',
      bindings: [{ path: ['hang'], toolName: 'hang' }],
      signal: controller.signal,
      onToolCall: () => {
        releaseStarted()
        return new Promise(() => {})
      },
    })

    await Promise.race([
      toolStarted,
      run.result.then(r => { throw new Error(`run settled before tool call started: ${JSON.stringify(r)}`) }),
    ])
    const startedAt = Date.now()
    controller.abort()
    pool.dispose()

    const outcome = await Promise.race([
      run.result,
      new Promise((_, reject) => setTimeout(() => reject(new Error('run.result stalled after abort+dispose')), 500)),
    ])
    const elapsedMs = Date.now() - startedAt
    assert.ok(elapsedMs < 200, `expected immediate cancellation on dispose(), got ${elapsedMs}ms`)
    assert.equal(outcome.status, 'cancelled')
    assert.equal(pool.totalHeldBytes, 0)
  })

  it('dispose() immediately settles active runDryRun() with reason disposed instead of waiting for hardTimer', async () => {
    const pool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 2_000 })
    // Warm one worker so runDryRun enters active execution deterministically before dispose().
    const warm = await pool.runDryRun({ code: 'const x = 1', bindings: [], timeoutMs: 1_000 })
    assert.equal(warm.ok, true)

    const dryPromise = pool.runDryRun({
      code: 'while (true) {}',
      bindings: [],
      timeoutMs: 3_000,
    })
    // Wait one tick so the warm worker is moved into _active and dry_run frame is sent.
    await new Promise(resolve => setTimeout(resolve, 25))

    const startedAt = Date.now()
    pool.dispose()

    const res = await Promise.race([
      dryPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('runDryRun hung after dispose()')), 500)),
    ])
    const elapsedMs = Date.now() - startedAt
    assert.ok(elapsedMs < 200, `expected immediate dry-run disposal, got ${elapsedMs}ms`)
    assert.equal(res.ok, false)
    assert.equal(res.truncated, true)
    assert.equal(res.reason, 'disposed')
  })

  it('dispose() during worker spawn aborts pending spawns and settles run() and runDryRun() promptly', async () => {
    const pool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 2_000 })
    const run = pool.run({ code: 'return 1' })
    const dryPromise = pool.runDryRun({ code: 'const x = 1', bindings: [], timeoutMs: 2_000 })

    const startedAt = Date.now()
    pool.dispose()

    const [runRes, dryRes] = await Promise.race([
      Promise.all([run.result, dryPromise]),
      new Promise((_, reject) => setTimeout(() => reject(new Error('spawning tasks hung after dispose()')), 1_000)),
    ])
    await run.started
    const elapsedMs = Date.now() - startedAt
    assert.ok(elapsedMs < 500, `expected prompt settlement during spawn dispose, got ${elapsedMs}ms`)
    assert.equal(runRes.status, 'failed')
    assert.match(runRes.error?.message ?? '', /disposed/i)
    assert.equal(dryRes.ok, false)
    assert.equal(dryRes.reason, 'disposed')
    assert.equal(pool.totalHeldBytes, 0)
  })

  it('near-32MiB slotless tool_result (header > MAX_HEADER_BYTES) returns catchable tool error without hanging or leaking heldBytes', async () => {
    const pool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 500 })
    try {
      // Strings < SLOT_BYTES stay in header skeleton; raw JSON <= 32 MiB, header envelope pushes > MAX_HEADER_BYTES.
      const chunk = 'a'.repeat(10_000)
      const arr = Array.from({ length: 3354 }, () => chunk)
      const remaining = MAX_HEADER_BYTES - Buffer.byteLength(JSON.stringify(arr), 'utf8') - 20
      arr.push('b'.repeat(remaining))
      const rawBytes = Buffer.byteLength(JSON.stringify(arr), 'utf8')
      assert.ok(rawBytes <= MAX_HEADER_BYTES && rawBytes > MAX_HEADER_BYTES - 50)

      const run = pool.run({
        code: `
          try {
            await tools.big({})
            return { caught: false }
          } catch (err) {
            return { caught: true, message: err.message }
          }
        `,
        bindings: [{ path: ['big'], toolName: 'big' }],
        onToolCall: async () => ({ value: arr, isError: false, isExecuteResult: false }),
      })

      const outcome = await Promise.race([
        run.result,
        new Promise((_, reject) => setTimeout(() => reject(new Error('run hung on oversized tool_result header')), 5_000)),
      ])
      assert.equal(outcome.status, 'completed')
      assert.equal(outcome.returnValue?.caught, true)
      assert.match(outcome.returnValue?.message ?? '', /IPC header limit/i)
      assert.equal(pool.totalHeldBytes, 0)
    } finally {
      pool.dispose()
    }
  })

  it('oversized slot payload (> MAX_SLOTS_BYTES) returns catchable tool error without crashing worker or leaking heldBytes', async () => {
    const pool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 500 })
    try {
      const oversizedSlot = 'z'.repeat(MAX_SLOTS_BYTES + 1024)
      const run = pool.run({
        code: `
          try {
            await tools.huge({})
            return { caught: false }
          } catch (err) {
            return { caught: true, message: err.message }
          }
        `,
        bindings: [{ path: ['huge'], toolName: 'huge' }],
        onToolCall: async () => ({ value: oversizedSlot, isError: false, isExecuteResult: false }),
      })

      const outcome = await Promise.race([
        run.result,
        new Promise((_, reject) => setTimeout(() => reject(new Error('run hung on oversized slot payload')), 5_000)),
      ])
      assert.equal(outcome.status, 'completed')
      assert.equal(outcome.returnValue?.caught, true)
      assert.match(outcome.returnValue?.message ?? '', /IPC slot limit/i)
      assert.equal(pool.totalHeldBytes, 0)
    } finally {
      pool.dispose()
    }
  })

  it('fails closed instead of hanging when writing tool_result to worker stdin fails', async () => {
    const pool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 500 })
    try {
      const run = pool.run({
        code: 'return await tools.echo({})',
        bindings: [{ path: ['echo'], toolName: 'echo' }],
        onToolCall: async () => {
          // Simulate broken stdin write while worker process itself remains alive (no exit event).
          for (const activeWorker of pool._active) {
            activeWorker.child.stdin.write = () => {
              throw new Error('EPIPE simulated')
            }
          }
          return { value: { ok: true }, isError: false, isExecuteResult: false }
        },
      })

      const outcome = await Promise.race([
        run.result,
        new Promise((_, reject) => setTimeout(() => reject(new Error('run hung after tool_result write failure')), 2_000)),
      ])
      assert.equal(outcome.status, 'failed')
      assert.match(outcome.error?.message ?? '', /Failed to write tool_result frame/i)
      assert.equal(pool.totalHeldBytes, 0)
    } finally {
      pool.dispose()
    }
  })

  it('multi-part sendParts() failure fails closed without appending a fallback frame', async () => {
    const pool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 500 })
    try {
      let partCount = 0
      let fallbackWrites = 0
      let activeWorker
      const run = pool.run({
        code: 'return await tools.multi({})',
        bindings: [{ path: ['multi'], toolName: 'multi' }],
        onToolCall: async () => {
          activeWorker = [...pool._active][0]
          assert.ok(activeWorker, 'worker should be active during the tool call')
          const send = activeWorker.send.bind(activeWorker)
          activeWorker.send = (...args) => {
            fallbackWrites += 1
            return send(...args)
          }
          activeWorker.sendParts = (parts) => {
            partCount = parts.length
            return false
          }
          return {
            value: { payload: 'm'.repeat(SLOT_BYTES + 64) },
            isError: false,
            isExecuteResult: false,
          }
        },
      })

      const outcome = await Promise.race([
        run.result,
        new Promise((_, reject) => setTimeout(() => reject(new Error('run hung after partial sendParts failure')), 2_000)),
      ])
      assert.ok(partCount > 2, 'regression must exercise a multi-part tool_result frame')
      assert.equal(fallbackWrites, 0, 'must not write a compact tool error frame after sendParts failed')
      assert.equal(activeWorker.alive, false, 'a broken multi-part write must kill the worker')
      assert.equal(outcome.status, 'failed')
      assert.equal(outcome.error?.origin, 'runtime')
      assert.match(outcome.error?.message ?? '', /Failed to write tool_result frame/i)
      assert.equal(pool.totalHeldBytes, 0)
    } finally {
      pool.dispose()
    }
  })

  it('RangeError while measuring lifted tool_result returns a compact tool error without an unhandled rejection', async () => {
    const pool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 500 })
    const originalStringify = JSON.stringify
    const unhandled = []
    const onUnhandled = reason => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const run = pool.run({
        code: `
          try {
            await tools.unmeasurable({})
            return { caught: false }
          } catch (err) {
            return { caught: true, message: err.message }
          }
        `,
        bindings: [{ path: ['unmeasurable'], toolName: 'unmeasurable' }],
        onToolCall: async () => {
          // liftStringSlots walks values by hand; only JSON.stringify in
          // measureLiftedBytes sees this skeleton marker.
          JSON.stringify = function (value, ...args) {
            if (value !== null && typeof value === 'object' && value.__measure_failure__ === true) {
              throw new RangeError('Invalid string length')
            }
            return originalStringify.call(JSON, value, ...args)
          }
          return { value: { __measure_failure__: true }, isError: false, isExecuteResult: false }
        },
      })

      const outcome = await Promise.race([
        run.result,
        new Promise((_, reject) => setTimeout(() => reject(new Error('run hung after measureLiftedBytes failure')), 2_000)),
      ])
      assert.equal(outcome.status, 'completed')
      assert.equal(outcome.returnValue?.caught, true)
      assert.match(outcome.returnValue?.message ?? '', /not serializable.*Invalid string length/i)
      assert.equal(pool.totalHeldBytes, 0)
      assert.deepEqual(unhandled, [])
      await new Promise(resolve => setImmediate(resolve))
      assert.deepEqual(unhandled, [])
    } finally {
      JSON.stringify = originalStringify
      process.off('unhandledRejection', onUnhandled)
      pool.dispose()
    }
  })

  it('non-Error throws from tool result getters/toJSON (null, undefined, Symbol, null-proto) settle as compact tool errors without crashing', async () => {
    const pool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 500 })
    const unhandled = []
    const onUnhandled = reason => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const thrownValues = [
        null,
        undefined,
        Symbol('non-error'),
        Object.create(null),
        { toString() { throw new Error('toString boom') } },
      ]
      let callIndex = 0

      const run = pool.run({
        code: `
          const results = []
          for (let i = 0; i < 5; i++) {
            try {
              await tools.flaky({ i })
              results.push({ caught: false })
            } catch (err) {
              results.push({ caught: true, message: err.message })
            }
          }
          return results
        `,
        bindings: [{ path: ['flaky'], toolName: 'flaky' }],
        onToolCall: async () => {
          const thrown = thrownValues[callIndex++]
          return {
            value: {
              toJSON() {
                throw thrown
              },
            },
            isError: false,
            isExecuteResult: false,
          }
        },
      })

      const outcome = await Promise.race([
        run.result,
        new Promise((_, reject) => setTimeout(() => reject(new Error('run hung on non-Error tool_result throw')), 5_000)),
      ])
      assert.equal(outcome.status, 'completed')
      assert.equal(outcome.returnValue?.length, 5)
      for (const item of outcome.returnValue) {
        assert.equal(item.caught, true)
        assert.match(item.message, /not serializable/i)
      }
      assert.match(outcome.returnValue[2].message, /Symbol\(non-error\)/)
      assert.equal(pool.totalHeldBytes, 0)
      await new Promise(resolve => setImmediate(resolve))
      assert.deepEqual(unhandled, [])
    } finally {
      process.off('unhandledRejection', onUnhandled)
      pool.dispose()
    }
  })

  it('eval input measurement failure settles run() cleanly without unhandled rejection or leaked worker', async () => {
    const pool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 500 })
    const originalStringify = JSON.stringify
    const unhandled = []
    const onUnhandled = reason => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      JSON.stringify = function (value, ...args) {
        if (value !== null && typeof value === 'object' && value.__eval_measure_boom__ === true) {
          throw new RangeError('Invalid string length')
        }
        return originalStringify.call(JSON, value, ...args)
      }

      const run = pool.run({
        code: 'return 1',
        inputs: { __eval_measure_boom__: true },
      })

      const outcome = await Promise.race([
        run.result,
        new Promise((_, reject) => setTimeout(() => reject(new Error('run hung on eval measure failure')), 5_000)),
      ])
      await run.started
      assert.equal(outcome.status, 'failed')
      assert.equal(outcome.error?.origin, 'runtime')
      assert.match(outcome.error?.message ?? '', /Failed to serialize inputs.*Invalid string length/i)
      assert.equal(pool.totalHeldBytes, 0)
      assert.equal(pool._active.size, 0)
      await new Promise(resolve => setImmediate(resolve))
      assert.deepEqual(unhandled, [])
    } finally {
      JSON.stringify = originalStringify
      process.off('unhandledRejection', onUnhandled)
      pool.dispose()
    }
  })

  it('end-to-end script returning escaped large string under own prototype key preserves return value and storeOps', async () => {
    const pool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 500 })
    try {
      // 6M SOH (\u0001) chars = 6 MiB raw UTF-8 (fits in one binary slot), whereas JSON escaping
      // expands each char to 6 bytes ("\u0001") -> ~36 MiB > MAX_HEADER_BYTES if kept inline.
      const run = pool.run({
        code: `
          store('saved', { ok: true }, 'persisted before return')
          const big = '\\u0001'.repeat(6_000_000)
          return { prototype: big, constructor: 'ok' }
        `,
        storeSnapshot: {},
        storeLimits: { maxTotalBytes: 1024 * 1024, maxKeyBytes: 64 * 1024, maxKeys: 32 },
      })

      const outcome = await Promise.race([
        run.result,
        new Promise((_, reject) => setTimeout(() => reject(new Error('run hung on large escaped prototype return')), 10_000)),
      ])
      assert.equal(outcome.status, 'completed')
      assert.equal(outcome.returnValue?.prototype?.length, 6_000_000)
      assert.equal(outcome.returnValue?.constructor, 'ok')
      assert.equal(outcome.storeOps?.length, 1)
      assert.equal(outcome.storeOps[0].op, 'set')
      assert.equal(outcome.storeOps[0].key, 'saved')
      assert.equal(pool.totalHeldBytes, 0)
    } finally {
      pool.dispose()
    }
  })

  it('worker fails cleanly with program error instead of crashing when done or text frame exceeds IPC limits', async () => {
    const pool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 500 })
    try {
      // 600 * 10,000 SOH (\u0001) chars = 6M code units (< 64 MiB guest budget); each string < SLOT_BYTES (16384),
      // so none are lifted into slots, and JSON escaping expands header to ~36 MiB > MAX_HEADER_BYTES.
      const overflowDone = pool.run({
        code: `
          const chunk = '\\u0001'.repeat(10_000)
          return Array.from({ length: 600 }, () => chunk)
        `,
      })
      const doneOutcome = await Promise.race([
        overflowDone.result,
        new Promise((_, reject) => setTimeout(() => reject(new Error('run hung on oversized done header')), 10_000)),
      ])
      assert.equal(doneOutcome.status, 'failed')
      assert.equal(doneOutcome.error?.origin, 'program')
      assert.match(doneOutcome.error?.message ?? '', /IPC frame limit/i)
      assert.doesNotMatch(doneOutcome.error?.message ?? '', /Sandbox worker crashed/i)

      // Exceeding MAX_SLOTS_BYTES (32 MiB) via a single huge string in returnValue also fails cleanly.
      const overflowSlot = pool.run({
        code: `return 'x'.repeat(${MAX_SLOTS_BYTES + 1024})`,
      })
      const slotOutcome = await Promise.race([
        overflowSlot.result,
        new Promise((_, reject) => setTimeout(() => reject(new Error('run hung on oversized done slot')), 10_000)),
      ])
      assert.equal(slotOutcome.status, 'failed')
      assert.equal(slotOutcome.error?.origin, 'program')
      assert.match(slotOutcome.error?.message ?? '', /IPC frame limit/i)
      assert.doesNotMatch(slotOutcome.error?.message ?? '', /Sandbox worker crashed/i)

      // Oversized text() payload throws a catchable RangeError inside the guest instead of crashing the worker.
      const overflowText = pool.run({
        code: `
          try {
            text('y'.repeat(${MAX_SLOTS_BYTES + 1024}))
            return { caught: false }
          } catch (err) {
            return { caught: true, name: err.name, message: err.message }
          }
        `,
      })
      const textOutcome = await Promise.race([
        overflowText.result,
        new Promise((_, reject) => setTimeout(() => reject(new Error('run hung on oversized text() call')), 10_000)),
      ])
      assert.equal(textOutcome.status, 'completed')
      assert.equal(textOutcome.returnValue?.caught, true)
      assert.equal(textOutcome.returnValue?.name, 'RangeError')
      assert.equal(pool.totalHeldBytes, 0)
    } finally {
      pool.dispose()
    }
  })

  it('runDryRun bounds hostile error message getters (infinite loop and runaway allocation) and still reports real OOM', async () => {
    const pool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 500 })
    try {
      // Warm worker so timing reflects error-read bounding rather than process startup.
      const warm = await pool.runDryRun({ code: 'const x = 1', bindings: [], timeoutMs: 500 })
      assert.equal(warm.ok, true)

      const loopStart = Date.now()
      const loopRes = await pool.runDryRun({
        code: 'throw { get message() { while (true) {} } }',
        bindings: [],
        timeoutMs: 500,
      })
      const loopElapsed = Date.now() - loopStart
      assert.equal(loopRes.ok, false)
      assert.equal(loopRes.reason, 'error')
      assert.equal(loopRes.error, 'Dry-run error')
      assert.ok(loopElapsed < 900, `expected bounded dry-run error read before host timeout, took ${loopElapsed}ms`)

      const allocStart = Date.now()
      const allocRes = await pool.runDryRun({
        code: `
          throw {
            get message() {
              const chunks = []
              for (let i = 0; i < 200000; i++) {
                chunks.push(String(i).padEnd(2000, 'x'))
              }
              return String(chunks.length)
            },
          }
        `,
        bindings: [],
        timeoutMs: 500,
      })
      const allocElapsed = Date.now() - allocStart
      assert.equal(allocRes.ok, false)
      assert.equal(allocRes.reason, 'error')
      assert.equal(allocRes.error, 'Dry-run error')
      assert.ok(allocElapsed < 900, `expected bounded memory error read, took ${allocElapsed}ms`)

      const singleAllocRes = await pool.runDryRun({
        code: 'throw { get message() { return "x".repeat(64 * 1024 * 1024) } }',
        bindings: [],
        timeoutMs: 500,
      })
      assert.equal(singleAllocRes.ok, false)
      assert.equal(singleAllocRes.reason, 'error')
      assert.equal(singleAllocRes.error, 'Dry-run error')

      const oomRes = await pool.runDryRun({
        code: `
          const chunks = []
          for (let i = 0; i < 100000; i++) {
            chunks.push(String(i).padEnd(2000, 'x'))
          }
        `,
        bindings: [],
        limits: { heapBytes: 2 * 1024 * 1024 },
        timeoutMs: 1_500,
      })
      assert.equal(oomRes.ok, false)
      assert.equal(oomRes.reason, 'memory')
    } finally {
      pool.dispose()
    }
  })

  it('oversized tool error (> heapBytes), oversized error.toolUseId (> MAX_HEADER_BYTES), and oversized dry-run input slots fail cleanly without crashing worker', async () => {
    const pool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 500 })
    try {
      // 1. Tool rejects with a 10 MiB error string while script heapBytes is 8 MiB:
      // must fail cleanly with origin='memory' instead of passing JS_EXCEPTION to makeError.
      const bigToolErrRun = pool.run({
        code: 'return await tools.failBig({})',
        bindings: [{ path: ['failBig'], toolName: 'failBig' }],
        limits: { heapBytes: 8 * 1024 * 1024 },
        onToolCall: async () => ({
          value: 'E'.repeat(10 * 1024 * 1024),
          isError: true,
          isExecuteResult: false,
        }),
      })
      const bigErrOutcome = await Promise.race([
        bigToolErrRun.result,
        new Promise((_, reject) => setTimeout(() => reject(new Error('run hung on oversized tool error')), 10_000)),
      ])
      assert.equal(bigErrOutcome.status, 'failed')
      assert.equal(bigErrOutcome.error?.origin, 'memory')
      assert.doesNotMatch(bigErrOutcome.error?.message ?? '', /Sandbox worker crashed/i)

      // 2. Guest throws an Error with a >32 MiB toolUseId: writeErrorFrame compact fallback must
      // omit/bound toolUseId so the program error is delivered instead of crashing the worker.
      const bigToolUseIdRun = pool.run({
        code: `
          const e = new Error('boom')
          e.toolUseId = 'u'.repeat(${MAX_HEADER_BYTES + 1024})
          throw e
        `,
      })
      const toolUseIdOutcome = await Promise.race([
        bigToolUseIdRun.result,
        new Promise((_, reject) => setTimeout(() => reject(new Error('run hung on oversized error.toolUseId')), 10_000)),
      ])
      assert.equal(toolUseIdOutcome.status, 'failed')
      assert.equal(toolUseIdOutcome.error?.origin, 'program')
      assert.equal(toolUseIdOutcome.error?.message, 'boom')
      assert.equal(toolUseIdOutcome.error?.toolUseId, undefined)

      // 3. runDryRun with >MAX_SLOTS_BYTES input slots fails fast on the host and recycles the warm worker.
      const warm = await pool.runDryRun({ code: 'const x = 1', bindings: [], timeoutMs: 500 })
      assert.equal(warm.ok, true)
      const warmWorker = pool._idle?.worker
      assert.ok(warmWorker, 'expected warm idle worker before oversized dry-run')

      const oversizedDry = await pool.runDryRun({
        code: 'const x = 1',
        inputs: { huge: 'd'.repeat(MAX_SLOTS_BYTES + 1024) },
        bindings: [],
        timeoutMs: 500,
      })
      assert.equal(oversizedDry.ok, false)
      assert.equal(oversizedDry.truncated, true)
      assert.equal(oversizedDry.reason, 'error')
      assert.match(oversizedDry.error ?? '', /IPC slot limit/i)
      assert.equal(pool._idle?.worker, warmWorker, 'oversized dry-run input pre-check should recycle the warm worker')
    } finally {
      pool.dispose()
    }
  })

  it('toGuestHandle defines own data properties for __proto__ keys without triggering Object.prototype setters or spurious OOM', async () => {
    const pool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 500 })
    try {
      const inputsWithOwnProtoNull = JSON.parse('{"__proto__":null}')
      const toolValWithOwnProto = JSON.parse('{"__proto__":{"a":1},"trap":42}')

      const run = pool.run({
        code: `
          let setterRan = false
          Object.defineProperty(Object.prototype, 'trap', {
            configurable: true,
            set() { setterRan = true },
          })
          const res = await tools.protoEcho({})
          return {
            inputHasOwnProto: Object.hasOwn(inputs, '__proto__'),
            inputProtoVal: inputs['__proto__'],
            resHasOwnProto: Object.hasOwn(res, '__proto__'),
            resProtoA: res['__proto__']?.a,
            resInheritedA: res.a,
            resProtoIsObjectProto: Object.getPrototypeOf(res) === Object.prototype,
            resTrap: res.trap,
            setterRan,
          }
        `,
        inputs: inputsWithOwnProtoNull,
        bindings: [{ path: ['protoEcho'], toolName: 'protoEcho' }],
        onToolCall: async () => ({
          value: toolValWithOwnProto,
          isError: false,
          isExecuteResult: false,
        }),
      })

      const outcome = await Promise.race([
        run.result,
        new Promise((_, reject) => setTimeout(() => reject(new Error('run hung on __proto__ toGuestHandle test')), 5_000)),
      ])
      assert.equal(outcome.status, 'completed', JSON.stringify(outcome.error))
      assert.equal(outcome.returnValue?.inputHasOwnProto, true)
      assert.equal(outcome.returnValue?.inputProtoVal, null)
      assert.equal(outcome.returnValue?.resHasOwnProto, true)
      assert.equal(outcome.returnValue?.resProtoA, 1)
      assert.equal(outcome.returnValue?.resInheritedA, undefined)
      assert.equal(outcome.returnValue?.resProtoIsObjectProto, true)
      assert.equal(outcome.returnValue?.resTrap, 42)
      assert.equal(outcome.returnValue?.setterRan, false)
    } finally {
      pool.dispose()
    }
  })
})
