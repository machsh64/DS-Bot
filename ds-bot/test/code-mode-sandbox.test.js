import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  IMAGE_DATA_PLACEHOLDER,
  MAX_HEADER_BYTES,
  PROTOCOL_VERSION,
  SLOT_BYTES,
  createFrameReader,
  encodeFrame,
  liftStringSlots,
  omitImageData,
  restoreStringSlots,
  sanitizeForWire,
} from '../src/host/code-mode/protocol.js'
import {
  ScriptWorkerPool,
  minimalWorkerEnv,
  probePermissionFlag,
  resolveWorkerScriptPath,
  workerSpawnOptions,
} from '../src/host/code-mode/sandbox-host.js'

const DS_BOT_ROOT = resolve(import.meta.dirname, '..')

describe('code-mode protocol', () => {
  it('omits base64 image data without mutating input', () => {
    const original = {
      ok: true,
      nested: [
        { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'iVBORw0KGgo=' } },
        { type: 'image', mimeType: 'image/jpeg', data: '/9j/4AAQSkZJRg==' },
        { type: 'text', text: 'keep me' },
      ],
    }
    const cleaned = omitImageData(original)
    assert.equal(cleaned.nested[0].source.data, IMAGE_DATA_PLACEHOLDER)
    assert.equal(cleaned.nested[1].data, IMAGE_DATA_PLACEHOLDER)
    assert.equal(cleaned.nested[2].text, 'keep me')
    assert.equal(original.nested[0].source.data, 'iVBORw0KGgo=')
    assert.equal(original.nested[1].data, '/9j/4AAQSkZJRg==')
  })

  it('sanitizes Errors, undefined props, toJSON, and rejects circular and BigInt', () => {
    const err = new TypeError('bad input')
    const custom = {
      err,
      undef: undefined,
      arr: [1, undefined, NaN, Infinity],
      when: new Date('2026-01-02T03:04:05.000Z'),
      customJson: { toJSON() { return { serialized: true } } },
    }
    const out = sanitizeForWire(custom)
    assert.deepEqual(out, {
      err: { name: 'TypeError', message: 'bad input' },
      arr: [1, null, null, null],
      when: '2026-01-02T03:04:05.000Z',
      customJson: { serialized: true },
    })
    assert.equal('undef' in out, false)

    const circular = { a: 1 }
    circular.self = circular
    assert.throws(() => sanitizeForWire(circular), TypeError)
    assert.throws(() => sanitizeForWire({ n: 42n }), TypeError)
  })

  it('lifts and restores large strings including top-level string and multi-byte UTF-8', () => {
    const topStr = '🚀'.repeat(SLOT_BYTES)
    const liftedTop = liftStringSlots(topStr)
    assert.equal(liftedTop.skeleton, null)
    assert.equal(liftedTop.slots.length, 1)
    assert.deepEqual(liftedTop.slots[0].path, [])
    assert.equal(restoreStringSlots(liftedTop.skeleton, liftedTop.slots, liftedTop.buffers), topStr)

    const bigA = 'A'.repeat(SLOT_BYTES + 123)
    const bigB = '中'.repeat(SLOT_BYTES)
    const payload = { small: 'ok', nested: { a: bigA, list: ['tiny', bigB] } }
    const { skeleton, slots, buffers } = liftStringSlots(payload)
    assert.equal(skeleton.nested.a, null)
    assert.equal(skeleton.nested.list[1], null)
    assert.equal(slots.length, 2)
    assert.deepEqual(restoreStringSlots(skeleton, slots, buffers), payload)
  })

  it('streams framed messages across arbitrary chunk boundaries and rejects malformed frames', () => {
    const big = 'Z'.repeat(SLOT_BYTES * 2)
    const { skeleton, slots, buffers } = liftStringSlots({ msg: big })
    const frame1 = Buffer.concat(encodeFrame({ type: 'text', slotTarget: 'value', value: skeleton, slots }, buffers))
    const frame2 = Buffer.concat(encodeFrame({ type: 'done', hasReturn: true, returnValue: 99 }))
    const combined = Buffer.concat([frame1, frame2])

    const received = []
    const errors = []
    const reader = createFrameReader({
      onFrame: f => received.push(f),
      onError: e => errors.push(e),
    })

    // Feed tiny uneven chunks (3 bytes, 7 bytes, etc.) to exercise every boundary.
    let offset = 0
    let step = 3
    while (offset < combined.length) {
      reader.push(combined.subarray(offset, offset + step))
      offset += step
      step = step === 3 ? 7 : step === 7 ? 1 : 19
    }

    assert.equal(errors.length, 0)
    assert.equal(received.length, 2)
    assert.equal(received[0].value.msg, big)
    assert.equal(received[1].returnValue, 99)

    // Oversized header triggers onError
    const badErrors = []
    const badReader = createFrameReader({
      maxHeaderBytes: 64,
      onFrame: () => {},
      onError: e => badErrors.push(e),
    })
    const oversized = Buffer.alloc(4)
    oversized.writeUInt32LE(MAX_HEADER_BYTES, 0)
    badReader.push(oversized)
    assert.equal(badErrors.length, 1)

    // Malformed JSON triggers onError
    const jsonErrors = []
    const jsonReader = createFrameReader({
      onFrame: () => {},
      onError: e => jsonErrors.push(e),
    })
    const badJson = Buffer.from('{not valid json', 'utf8')
    const lenBuf = Buffer.alloc(4)
    lenBuf.writeUInt32LE(badJson.length, 0)
    jsonReader.push(Buffer.concat([lenBuf, badJson]))
    assert.equal(jsonErrors.length, 1)
  })
})

describe('code-mode sandbox host and worker', () => {
  const pool = new ScriptWorkerPool({ idleTtlMs: 30_000, graceMs: 400 })
  after(() => {
    pool.dispose()
  })

  it('runs top-level await, return, text, console, notify, and timers cleanly', async () => {
    const texts = []
    const notices = []

    const run = pool.run({
      code: `
        text('hello')
        console.log('multi', 123, { ok: true })
        console.warn('warn-msg')
        notify('step 1 done')

        let clearedFired = false
        const t1 = setTimeout(() => { clearedFired = true }, 10)
        clearTimeout(t1)

        const waited = await new Promise(resolve => {
          setTimeout((a, b) => resolve(a + b), 20, 19, 23)
        })
        return { waited, clearedFired }
      `,
      onText: ev => texts.push(ev),
      onNotify: msg => notices.push(msg),
    })

    await run.started
    const res = await run.result
    assert.equal(res.status, 'completed')
    assert.deepEqual(res.returnValue, { waited: 42, clearedFired: false })
    assert.deepEqual(texts, [
      { value: 'hello' },
      { value: 'multi 123 {"ok":true}' },
      { value: 'warn-msg' },
    ])
    assert.deepEqual(notices, ['step 1 done'])
  })

  it('stops execution immediately on exit() and isolates state across pooled runs', async () => {
    const texts = []
    const r1 = pool.run({
      code: `
        globalThis.__leakCheck = 'should-not-persist'
        text('before-exit')
        exit()
        text('after-exit')
      `,
      onText: ev => texts.push(ev.value),
    })
    const res1 = await r1.result
    assert.equal(res1.status, 'exited')
    assert.deepEqual(texts, ['before-exit'])

    // Fresh run should not see any state from previous run
    const r2 = pool.run({
      code: `return { leaked: typeof globalThis.__leakCheck }`,
    })
    const res2 = await r2.result
    assert.equal(res2.status, 'completed')
    assert.deepEqual(res2.returnValue, { leaked: 'undefined' })

    // Second consecutive clean run reuses warm worker cleanly without leaking state
    const r3 = pool.run({
      code: `globalThis.__other = 1; return 7`,
    })
    assert.equal((await r3.result).returnValue, 7)

    const r4 = pool.run({
      code: `return typeof globalThis.__other`,
    })
    assert.equal((await r4.result).returnValue, 'undefined')
  })

  it('enforces inputs Proxy semantics and helpful ReferenceError on missing keys', async () => {
    const run = pool.run({
      code: `
        const supplied = Object.keys(inputs)
        const val = inputs.alpha
        const thenVal = inputs.then
        const toJsonVal = inputs.toJSON
        let missingErr = null
        try {
          void inputs.beta
        } catch (e) {
          missingErr = { isRef: e instanceof ReferenceError, message: e.message }
        }
        return { supplied, val, thenVal, toJsonVal, missingErr }
      `,
      inputs: { alpha: 'hello', count: 3 },
    })

    const res = await run.result
    assert.equal(res.status, 'completed')
    assert.deepEqual(res.returnValue.supplied, ['alpha', 'count'])
    assert.equal(res.returnValue.val, 'hello')
    assert.equal(res.returnValue.thenVal, undefined)
    assert.equal(res.returnValue.toJsonVal, undefined)
    assert.equal(res.returnValue.missingErr.isRef, true)
    assert.match(res.returnValue.missingErr.message, /inputs\.beta was not supplied; supplied inputs: alpha, count/)
  })

  it('supports nested tools namespaces, parallel Promise.all, unknown binding errors, and MAX_INFLIGHT_CALLS refusal', async () => {
    let activeNow = 0
    let maxObserved = 0
    const releaseResolvers = []

    const run = pool.run({
      code: `
        const topKeys = Object.keys(tools)
        const mcpKeys = Object.keys(tools.mcp.demo)

        let unknownErr = null
        try {
          await tools.mcp.demo.missing({})
        } catch (e) {
          unknownErr = { isType: e instanceof TypeError, message: e.message }
        }

        const results = await Promise.all([
          tools.mcp.demo.echo({ n: 1 }),
          tools.mcp.demo.echo({ n: 2 }),
          tools.mcp.demo.echo({ n: 3 }),
        ])
        return { topKeys, mcpKeys, unknownErr, results }
      `,
      bindings: [
        { path: ['mcp', 'demo', 'echo'], toolName: 'mcp__demo__echo' },
      ],
      onToolCall: async ({ toolName, path, input }) => {
        assert.equal(toolName, 'mcp__demo__echo')
        assert.deepEqual(path, ['mcp', 'demo', 'echo'])
        activeNow++
        if (activeNow > maxObserved) maxObserved = activeNow
        if (activeNow < 3) {
          await new Promise(resolve => releaseResolvers.push(resolve))
        } else {
          for (const r of releaseResolvers) r()
        }
        activeNow--
        return { echoed: input.n * 10 }
      },
    })

    const res = await run.result
    assert.equal(res.status, 'completed')
    assert.equal(maxObserved, 3)
    assert.deepEqual(res.returnValue.topKeys, ['mcp'])
    assert.deepEqual(res.returnValue.mcpKeys, ['echo'])
    assert.equal(res.returnValue.unknownErr.isType, true)
    assert.equal(
      res.returnValue.unknownErr.message,
      'Unknown tool binding: tools.mcp.demo.missing. Inspect Object.keys(tools).',
    )
    assert.deepEqual(res.returnValue.results, [{ echoed: 10 }, { echoed: 20 }, { echoed: 30 }])

    // Test synchronous MAX_INFLIGHT_CALLS refusal
    const limitRun = pool.run({
      code: `
        const pending = []
        let syncErr = null
        try {
          for (let i = 0; i < 6; i++) {
            pending.push(tools.hold({ i }))
          }
        } catch (e) {
          syncErr = e.message
        }
        return { started: pending.length, syncErr }
      `,
      bindings: [{ path: ['hold'], toolName: 'hold' }],
      limits: { maxInflightCalls: 4 },
      onToolCall: () => new Promise(resolve => setTimeout(resolve, 50, null)),
    })

    const limitRes = await limitRun.result
    assert.equal(limitRes.status, 'completed')
    assert.equal(limitRes.returnValue.started, 4)
    assert.match(limitRes.returnValue.syncErr, /Too many concurrent tool calls/)
  })

  it('finishes the calls a script did not await, unless it ends with exit()', async () => {
    const started = []
    const finished = []
    const onToolCall = async ({ input, signal }) => {
      started.push(input.n)
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 40)
        signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')) }, { once: true })
      })
      if (input.n === 13) throw new Error('disk full')
      finished.push(input.n)
      return input.n * 10
    }
    const start = code => pool.run({ code, bindings: [{ path: ['save'], toolName: 'save' }], onToolCall }).result

    const each = await start(`
      const out = []
      ;[1, 2].forEach(async n => {
        out.push(await tools.save({ n }))
        out.push(await tools.save({ n: n + 2 }))
      })
      return out
    `)
    assert.equal(each.status, 'completed')
    assert.deepEqual(each.returnValue, [10, 20, 30, 40])
    assert.deepEqual(finished, [1, 2, 3, 4])
    assert.equal(each.inFlightCount, 0)
    assert.equal(each.lateErrors, undefined)

    const failed = await start('tools.save({ n: 13 }); return "done"')
    assert.equal(failed.returnValue, 'done')
    assert.equal(failed.lateErrors.length, 1)
    assert.match(failed.lateErrors[0], /save.*disk full/)

    // Handled late rejections via .catch(), .then(_, onRejected), .finally().catch(),
    // Promise.allSettled(), Promise.all().catch(), and winning Promise.race() stay silent.
    const caughtTexts = []
    const caught = await pool.run({
      code: 'tools.save({ n: 13 }).catch(e => text("caught:" + e.message)); return "ok"',
      bindings: [{ path: ['save'], toolName: 'save' }],
      onToolCall,
      onText: ev => caughtTexts.push(ev.value),
    }).result
    assert.equal(caught.status, 'completed')
    assert.equal(caught.returnValue, 'ok')
    assert.equal(caught.lateErrors, undefined)
    assert.equal(caughtTexts.length, 1)
    assert.match(caughtTexts[0], /^caught:.*disk full/)

    const thenHandled = await start('tools.save({ n: 13 }).then(() => {}, () => "handled"); return "ok"')
    assert.equal(thenHandled.lateErrors, undefined)

    const finallyHandled = await start('tools.save({ n: 13 }).finally(() => {}).catch(() => {}); return "ok"')
    assert.equal(finallyHandled.lateErrors, undefined)

    const settled = await start('Promise.allSettled([tools.save({ n: 13 })]); return "ok"')
    assert.equal(settled.lateErrors, undefined)

    const allCaught = await start('Promise.all([tools.save({ n: 13 })]).catch(() => {}); return "ok"')
    assert.equal(allCaught.lateErrors, undefined)

    const raceWon = await pool.run({
      code: 'Promise.race([tools.save({ n: 1 }), tools.save({ n: 13 })]); return "ok"',
      bindings: [{ path: ['save'], toolName: 'save' }],
      onToolCall: async ({ input }) => {
        await new Promise(resolve => setTimeout(resolve, input.n === 1 ? 5 : 40))
        if (input.n === 13) throw new Error('disk full')
        return input.n * 10
      },
    }).result
    assert.equal(raceWon.status, 'completed')
    assert.equal(raceWon.lateErrors, undefined)

    const fallbackOk = await start('tools.save({ n: 13 }).catch(() => tools.save({ n: 7 })); return "ok"')
    assert.equal(fallbackOk.lateErrors, undefined)
    assert.ok(finished.includes(7))

    // Handled fire-and-forget async functions (try/catch around await, asyncFn().catch(),
    // hoisted async declarations, and async class/object methods) must NOT produce false lateErrors.
    const asyncIifeCaught = await start('(async () => { try { await tools.save({ n: 13 }) } catch {} })(); return "ok"')
    assert.equal(asyncIifeCaught.lateErrors, undefined)

    const forEachCaught = await start('[1, 13].forEach(async n => { try { await tools.save({ n }) } catch {} }); return "ok"')
    assert.equal(forEachCaught.lateErrors, undefined)

    const asyncFnDotCatch = await start('bg().catch(() => {}); return "ok"\nasync function bg() { return await tools.save({ n: 13 }) }')
    assert.equal(asyncFnDotCatch.lateErrors, undefined)

    const asyncSecondAwaitCaught = await start(`
      async function bg() {
        await tools.save({ n: 1 })
        try { await tools.save({ n: 13 }) } catch {}
      }
      bg()
      return "ok"
    `)
    assert.equal(asyncSecondAwaitCaught.lateErrors, undefined)

    const asyncMethodCaught = await start(`
      class Base { tag() { return "base" } }
      class Runner extends Base {
        async go(n, extra, opt = 1)
        {
          try { await tools.save({ n }) } catch { return super.tag() + ":" + this.tag() + ":" + arguments.length }
        }
      }
      const strictObj = {
        async check(a, b) {
          'use strict'
          return this === undefined
        },
      }
      const detached = strictObj.check
      const res = await new Runner().go(13)
      new Runner().go(13)
      return {
        res,
        goLen: Runner.prototype.go.length,
        checkLen: strictObj.check.length,
        detachedStrict: await detached(),
      }
    `)
    assert.equal(asyncMethodCaught.status, 'completed', JSON.stringify(asyncMethodCaught.error))
    assert.deepEqual(asyncMethodCaught.returnValue, {
      res: 'base:base:1',
      goLen: 2,
      checkLen: 2,
      detachedStrict: true,
    })
    assert.equal(asyncMethodCaught.lateErrors, undefined)

    const resolveWrapCaught = await start('Promise.resolve(tools.save({ n: 13 })).catch(() => {}); return "ok"')
    assert.equal(resolveWrapCaught.lateErrors, undefined)

    // Unhandled derived rejections MUST still surface in lateErrors (including adoption via
    // Promise.resolve().then(), new Promise(), and uncaught async functions/methods).
    const thenOnly = await start('tools.save({ n: 13 }).then(v => v * 2); return "ok"')
    assert.equal(thenOnly.lateErrors?.length, 1)
    assert.match(thenOnly.lateErrors[0], /disk full/)

    const finallyOnly = await start('tools.save({ n: 13 }).finally(() => {}); return "ok"')
    assert.equal(finallyOnly.lateErrors?.length, 1)
    assert.match(finallyOnly.lateErrors[0], /disk full/)

    const catchRethrow = await start('tools.save({ n: 13 }).catch(e => { throw new Error("rethrow:" + e.message) }); return "ok"')
    assert.equal(catchRethrow.lateErrors?.length, 1)
    assert.match(catchRethrow.lateErrors[0], /rethrow:.*disk full/)

    const allUncaught = await start('Promise.all([tools.save({ n: 13 })]); return "ok"')
    assert.equal(allUncaught.lateErrors?.length, 1)
    assert.match(allUncaught.lateErrors[0], /disk full/)

    const splitBranch = await start('const p = tools.save({ n: 13 }); p.catch(() => {}); p.then(v => v); return "ok"')
    assert.equal(splitBranch.lateErrors?.length, 1)
    assert.match(splitBranch.lateErrors[0], /disk full/)

    const fallbackFail = await start('tools.save({ n: 13 }).catch(() => tools.save({ n: 13 })); return "ok"')
    assert.equal(fallbackFail.lateErrors?.length, 1)
    assert.match(fallbackFail.lateErrors[0], /disk full/)

    const forEachFail = await start('[1, 13].forEach(async n => { await tools.save({ n }) }); return "ok"')
    assert.equal(forEachFail.lateErrors?.length, 1)
    assert.match(forEachFail.lateErrors[0], /disk full/)

    const resolveThenUncaught = await start('Promise.resolve().then(() => tools.save({ n: 13 })); return "ok"')
    assert.equal(resolveThenUncaught.lateErrors?.length, 1)
    assert.match(resolveThenUncaught.lateErrors[0], /disk full/)

    const resolveThenCaught = await start('Promise.resolve().then(() => tools.save({ n: 13 })).catch(() => {}); return "ok"')
    assert.equal(resolveThenCaught.lateErrors, undefined)

    const newPromiseUncaught = await start('new Promise((res, rej) => { tools.save({ n: 13 }).then(res, rej) }); return "ok"')
    assert.equal(newPromiseUncaught.lateErrors?.length, 1)
    assert.match(newPromiseUncaught.lateErrors[0], /disk full/)

    const newPromiseCaught = await start('new Promise((res, rej) => { tools.save({ n: 13 }).then(res, rej) }).catch(() => {}); return "ok"')
    assert.equal(newPromiseCaught.lateErrors, undefined)

    const asyncPostToolThrow = await start('(async () => { await tools.save({ n: 1 }); throw new Error("post-tool boom") })(); return "ok"')
    assert.equal(asyncPostToolThrow.lateErrors?.length, 1)
    assert.match(asyncPostToolThrow.lateErrors[0], /post-tool boom/)

    const asyncMethodUncaught = await start('const obj = { async go() { await tools.save({ n: 13 }) } }; obj.go(); return "ok"')
    assert.equal(asyncMethodUncaught.lateErrors?.length, 1)
    assert.match(asyncMethodUncaught.lateErrors[0], /disk full/)

    const asyncGenUncaught = await start('async function* gen() { yield await tools.save({ n: 13 }) }; gen().next(); return "ok"')
    assert.equal(asyncGenUncaught.lateErrors?.length, 1)
    assert.match(asyncGenUncaught.lateErrors[0], /disk full/)

    const asyncGenCaught = await start('async function* gen() { yield await tools.save({ n: 13 }) }; gen().next().catch(() => {}); return "ok"')
    assert.equal(asyncGenCaught.lateErrors, undefined)

    const staticBlockUncaught = await start('class C { static /* { */ { async function bg() { await tools.save({ n: 13 }) } bg() } }; return "ok"')
    assert.equal(staticBlockUncaught.lateErrors?.length, 1)
    assert.match(staticBlockUncaught.lateErrors[0], /disk full/)

    const switchCaseUncaught = await start('switch (2) { case 1: async function bg() { await tools.save({ n: 13 }) } break; case 2: bg(); break }; return "ok"')
    assert.equal(switchCaseUncaught.lateErrors?.length, 1)
    assert.match(switchCaseUncaught.lateErrors[0], /disk full/)

    const emptyLateReject = await start('tools.save({ n: 1 }).then(() => Promise.reject("")); return "ok"')
    assert.equal(emptyLateReject.lateErrors?.length, 1)
    assert.ok(emptyLateReject.lateErrors[0].length > 0)

    const throwingSpeciesLate = await start(`
      let armed = false
      class BadSpecies extends Promise {
        static get [Symbol.species]() { if (armed) throw new Error('species boom'); return Promise }
      }
      const p = new BadSpecies((res, rej) => { tools.save({ n: 13 }).then(res, rej) })
      armed = true
      try { p.then(() => {}) } catch {}
      return "ok"
    `)
    assert.equal(throwingSpeciesLate.lateErrors?.length, 1)
    assert.match(throwingSpeciesLate.lateErrors[0], /disk full/)

    // Unbounded late rejections with large strings must stay capped and never drop store() ops.
    const lateFlood = await start(`
      store('kept', 'yes', 'must survive late rejection flood')
      const slow = tools.save({ n: 1 })
      slow.then(() => {
        for (let i = 0; i < 100; i++) {
          Promise.reject('E' + i + ':' + 'x'.repeat(20_000))
        }
      })
      return 'flood-ok'
    `)
    assert.equal(lateFlood.status, 'completed', JSON.stringify(lateFlood.error))
    assert.equal(lateFlood.returnValue, 'flood-ok')
    assert.equal(lateFlood.storeOps?.length, 1)
    assert.equal(lateFlood.storeOps[0].key, 'kept')
    assert.equal(lateFlood.storeOps[0].json, '"yes"')
    assert.ok(lateFlood.lateErrors && lateFlood.lateErrors.length >= 2 && lateFlood.lateErrors.length <= 65)
    assert.ok(lateFlood.lateErrors.every(m => m.length <= 4097))
    const summaryLine = lateFlood.lateErrors.at(-1)
    const m = /^\.\.\. and (\d+) more unhandled rejection\(s\)$/.exec(summaryLine)
    assert.ok(m, `expected overflow summary line, got ${JSON.stringify(summaryLine)}`)
    assert.equal((lateFlood.lateErrors.length - 1) + Number(m[1]), 100)

    // Custom [Symbol.species] returning a non-Promise object must not crash .then().
    const customSpecies = await start(`
      class FakeP extends Promise {
        static get [Symbol.species]() {
          return function FakeCtor(exec) { exec(() => {}, () => {}); return { fake: true } }
        }
      }
      const fp = FakeP.resolve(1)
      const derived = fp.then(x => x + 1)
      return {
        fake: derived.fake === true,
        instOk: Promise.resolve(1) instanceof Promise,
        sameRef: (() => { const p = Promise.resolve(1); return Promise.resolve(p) === p })(),
      }
    `)
    assert.equal(customSpecies.status, 'completed', JSON.stringify(customSpecies.error))
    assert.deepEqual(customSpecies.returnValue, { fake: true, instOk: true, sameRef: true })

    // Hostile prototype tampering cannot suppress unhandled late errors.
    const hostile = await start('Map.prototype.forEach = () => {}; Promise.prototype.then = () => {}; tools.save({ n: 13 }); return "ok"')
    assert.equal(hostile.lateErrors?.length, 1)
    assert.match(hostile.lateErrors[0], /disk full/)

    const exited = await start('tools.save({ n: 9 }); exit()')
    assert.equal(exited.status, 'exited')
    assert.equal(exited.inFlightCount, 1)
    assert.ok(started.includes(9) && !finished.includes(9))
  })

  it('keeps stored values out of the script heap until load() asks for them', async () => {
    const heapBytes = 8 * 1024 * 1024
    const storeSnapshot = Object.fromEntries(['a', 'b', 'c', 'd'].map(key => [key, { json: JSON.stringify(key.repeat(3 * 1024 * 1024)), desc: key }]))
    storeSnapshot.huge = { json: JSON.stringify('h'.repeat(9 * 1024 * 1024)), desc: '' }
    const start = code => pool.run({ code, storeSnapshot, storeLimits: { maxEntryBytes: 16 << 20, maxTotalBytes: 32 << 20, maxKeys: 9 }, limits: { heapBytes } }).result

    const small = await start('store("a", undefined); return [storeKeys().map(k => k.key + ":" + k.bytes), load("a") ?? null, load("b").length]')
    assert.equal(small.status, 'completed', JSON.stringify(small.error))
    assert.deepEqual(small.returnValue, [['b:3145730', 'c:3145730', 'd:3145730', 'huge:9437186'], null, 3145728])
    assert.deepEqual(small.storeOps, [{ op: 'delete', key: 'a' }])

    const big = await start('try { load("huge") } catch (error) { return error.message }')
    assert.equal(big.status, 'completed', JSON.stringify(big.error))
    assert.match(big.returnValue, /"huge" does not fit in the memory/)
  })

  it('transfers > 64 KiB strings via binary slots in both Host->Guest and Guest->Host directions', async () => {
    const bigInput = 'H'.repeat(70 * 1024) + '🎯'
    const bigToolResp = 'R'.repeat(72 * 1024) + '✨'
    const bigTextOut = 'T'.repeat(68 * 1024) + '🔥'
    const receivedTexts = []
    let sawToolInputLen = 0

    const run = pool.run({
      code: `
        const fromInput = inputs.payload
        const res = await tools.roundtrip({ data: fromInput })
        text(${JSON.stringify(bigTextOut)})
        return { inputLen: fromInput.length, toolEcho: res.big }
      `,
      inputs: { payload: bigInput },
      bindings: [{ path: ['roundtrip'], toolName: 'roundtrip' }],
      onToolCall: async ({ input }) => {
        sawToolInputLen = input.data.length
        assert.equal(input.data, bigInput)
        return { big: bigToolResp }
      },
      onText: ev => receivedTexts.push(ev.value),
    })

    const res = await run.result
    assert.equal(res.status, 'completed')
    assert.equal(sawToolInputLen, bigInput.length)
    assert.equal(res.returnValue.inputLen, bigInput.length)
    assert.equal(res.returnValue.toolEcho, bigToolResp)
    assert.equal(receivedTexts[0], bigTextOut)
  })

  it('marks executeResults in WeakSet, omits image data in text(), and validates image()', async () => {
    const texts = []
    const images = []
    const sampleBase64 = Buffer.from('fake-png-bytes').toString('base64')
    const dataUri = `data:image/png;base64,${sampleBase64}`

    const run = pool.run({
      code: `
        const execOut = await tools.bash({ cmd: 'echo hi' })
        text(execOut)
        text({ wrapped: execOut })

        const imgBlock = {
          type: 'image',
          source: { type: 'base64', mediaType: 'image/png', data: ${JSON.stringify(sampleBase64)} },
        }
        text(imgBlock)
        image(imgBlock)
        image(${JSON.stringify(dataUri)})

        const rejected = []
        for (const bad of [
          'https://example.com/a.png',
          '/tmp/a.png',
          ${JSON.stringify(sampleBase64)},
          { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: ${JSON.stringify(IMAGE_DATA_PLACEHOLDER)} } },
        ]) {
          try {
            image(bad)
            rejected.push(false)
          } catch (e) {
            rejected.push(e instanceof TypeError)
          }
        }
        return { rejected }
      `,
      bindings: [{ path: ['bash'], toolName: 'bash' }],
      onToolCall: async () => ({
        value: { stdout: 'hi\n', exitCode: 0 },
        isExecuteResult: true,
      }),
      onText: ev => texts.push(ev),
      onImage: img => images.push(img),
    })

    const res = await run.result
    assert.equal(res.status, 'completed')
    assert.deepEqual(res.returnValue.rejected, [true, true, true, true])

    assert.equal(texts[0].render, 'execute')
    assert.deepEqual(texts[0].value, { stdout: 'hi\n', exitCode: 0 })
    assert.equal(texts[1].render, undefined)
    assert.equal(texts[2].value.source.data, IMAGE_DATA_PLACEHOLDER)

    assert.equal(images.length, 2)
    assert.deepEqual(images[0], {
      type: 'image',
      source: { type: 'base64', mediaType: 'image/png', data: sampleBase64 },
    })
    assert.deepEqual(images[1], images[0])
  })

  it('enforces security isolation, strips secrets in minimalWorkerEnv, and blocks fs reads outside package root', async () => {
    const filtered = minimalWorkerEnv({
      TZ: 'UTC',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'C',
      TMPDIR: '/tmp',
      DSH_SECRET_TEST: 'super-secret',
      OPENAI_API_KEY: 'sk-12345',
      PATH: '/usr/bin',
      HOME: '/home/user',
    })
    assert.deepEqual(filtered, {
      TZ: 'UTC',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'C',
      TMPDIR: '/tmp',
    })

    const run = pool.run({
      code: `
        const absent = {
          process: typeof process,
          fs: typeof fs,
          fetch: typeof fetch,
          Bun: typeof Bun,
          Deno: typeof Deno,
          WebAssembly: typeof WebAssembly,
          SharedArrayBuffer: typeof SharedArrayBuffer,
        }
        let reqErr = null
        try {
          require('node:fs')
        } catch (e) {
          reqErr = { isType: e instanceof TypeError, message: e.message }
        }
        return { absent, reqErr }
      `,
    })

    const res = await run.result
    assert.equal(res.status, 'completed')
    assert.deepEqual(res.returnValue.absent, {
      process: 'undefined',
      fs: 'undefined',
      fetch: 'undefined',
      Bun: 'undefined',
      Deno: 'undefined',
      WebAssembly: 'undefined',
      SharedArrayBuffer: 'undefined',
    })
    assert.equal(res.returnValue.reqErr.isType, true)
    assert.equal(
      res.returnValue.reqErr.message,
      'require is not available inside a Script; use tools and inputs.',
    )

    if (probePermissionFlag()) {
      const outsideDir = mkdtempSync(join(tmpdir(), 'ds-bot-perm-test-'))
      const outsideFile = join(outsideDir, 'secret.txt')
      writeFileSync(outsideFile, 'top-secret')
      try {
        const probe = spawnSync(
          process.execPath,
          [
            '--permission',
            `--allow-fs-read=${DS_BOT_ROOT}`,
            '-e',
            `import('node:fs').then(fs => fs.readFileSync(${JSON.stringify(outsideFile)}, 'utf8'))`,
          ],
          { env: minimalWorkerEnv(), encoding: 'utf8' },
        )
        assert.notEqual(probe.status, 0)
        assert.match(probe.stderr, /ERR_ACCESS_DENIED/)
      } finally {
        rmSync(outsideDir, { recursive: true, force: true })
      }
    }
  })

  it('interrupts infinite loop quickly via AbortSignal without hanging', async () => {
    const controller = new AbortController()
    const run = pool.run({
      code: `while (true) {}`,
      signal: controller.signal,
    })

    await run.started
    const start = Date.now()
    controller.abort()
    const res = await run.result
    const elapsed = Date.now() - start

    assert.equal(res.status, 'cancelled')
    assert.ok(elapsed < 1000, `Expected cancellation in < 1000ms, took ${elapsed}ms`)
  })

  it('enforces heapBytes memory limit cleanly with origin: memory', async () => {
    const run = pool.run({
      code: `
        const chunks = []
        for (let i = 0; i < 100000; i++) {
          chunks.push(String(i).padEnd(2000, 'x'))
        }
        return chunks.length
      `,
      limits: { heapBytes: 2 * 1024 * 1024 },
    })

    const res = await run.result
    assert.equal(res.status, 'failed')
    assert.equal(res.error.origin, 'memory')

    // Host pool remains healthy after OOM worker is destroyed
    const followUp = pool.run({ code: `return 'alive'` })
    const ok = await followUp.result
    assert.equal(ok.status, 'completed')
    assert.equal(ok.returnValue, 'alive')
  })

  it('still returns objects, calls tools and stores after a large result made its memory grow', async () => {
    const log = 'x'.repeat(6_000_000)
    const inputs = []
    const run = async code => {
      const res = await pool.run({
        code,
        bindings: [{ path: ['read'], toolName: 'read' }],
        onToolCall: async ({ input }) => {
          inputs.push(input)
          return { value: log, isExecuteResult: false }
        },
      }).result
      assert.equal(res.status, 'completed', JSON.stringify(res.error))
      return res
    }
    const filtered = await run('const log = await tools.read({}); const lines = log.match(/x{1,60}/g); return { total: lines.length, first: lines[0].length }')
    assert.deepEqual(filtered.returnValue, { total: 100_000, first: 60 })

    const parallel = await run("const parts = await Promise.all([1, 2, 3].map(() => tools.read({}))); return { lengths: parts.map(part => part.toUpperCase().length), nested: { ok: true } }")
    assert.deepEqual(parallel.returnValue, { lengths: [6_000_000, 6_000_000, 6_000_000], nested: { ok: true } })

    inputs.length = 0
    await run("const log = await tools.read({}); const twice = log.toUpperCase() + log; await tools.read({ file_path: 'a', range: { from: 1, tags: ['b', 'c'] }, seen: twice.length })")
    assert.deepEqual(inputs[1], { file_path: 'a', range: { from: 1, tags: ['b', 'c'] }, seen: 12_000_000 })

    const stored = await run("store('out', 'v'.repeat(7 * 1024 * 1024)); return { ok: true }")
    assert.deepEqual([stored.returnValue, stored.storeOps?.length, stored.storeOpsError], [{ ok: true }, 1, undefined])
  })

  it('does not run out of memory by calling many tools, and returns an object as often as a value refers to it', async () => {
    const inputs = []
    const lines = []
    const res = await pool.run({
      code: `
        for (let i = 0; i < 6000; i++) await tools.read({ file_path: 'f' + i })
        for (let i = 0; i < 3000; i++) text({ line: i })
        const shared = { a: 1, tags: ['x'] }
        return Array.from({ length: 6000 }, () => shared)
      `,
      bindings: [{ path: ['read'], toolName: 'read' }],
      onText: ev => lines.push(ev.value.line),
      onToolCall: async ({ input }) => { inputs.push(input.file_path); return { value: 'ok' } },
    }).result
    assert.equal(res.status, 'completed', JSON.stringify(res.error))
    assert.deepEqual(inputs, Array.from({ length: 6000 }, (_, i) => `f${i}`))
    assert.deepEqual(lines, Array.from({ length: 3000 }, (_, i) => i))
    assert.equal(res.returnValue.length, 6000)
    assert.ok(res.returnValue.every(item => item.a === 1 && item.tags[0] === 'x'))
  })

  it('refuses a small value that needs gigabytes as JSON, wherever it leaves the script', async () => {
    const make = 'let x = { v: 1 }; for (let i = 0; i < 40; i++) x = { l: x, r: x }; '
    const run = (code, limits) => pool.run({
      code: make + code,
      bindings: [{ path: ['send'], toolName: 'send' }],
      limits,
      storeLimits: { maxEntryBytes: 64 * 1024 },
      onToolCall: async () => assert.fail('the call must not be sent'),
    }).result
    const refused = `const of = fn => { try { fn(); return 'passed' } catch (e) { return e.name + ': ' + e.message } }; `
    const [inside, returned] = await Promise.all([
      run(refused + "return { tool: of(() => tools.send(x)), store: of(() => store('k', x)) }", { maxInflightInputBytes: 64 * 1024 }),
      // Up to 64 MB may leave as a result, so on most machines the time limit comes first.
      run('return x', { cpuMs: 1000 }),
    ])
    assert.equal(inside.status, 'completed', JSON.stringify(inside.error))
    assert.match(inside.returnValue.tool, /^RangeError: In-flight tool input size \(more than 65536 bytes\) exceeds limit/)
    assert.match(inside.returnValue.store, /^RangeError: Store entry "k" exceeds maxEntryBytes \(more than 65536\)/)
    assert.equal(inside.storeOps?.length ?? 0, 0)
    assert.equal(returned.status, 'failed')
    assert.match(returned.error.message, /too large to leave the script|CPU step limit/)

    const again = await run('return 1')
    assert.equal(again.returnValue, 1)
  })

  it('takes a store entry of exactly the largest size', async () => {
    const limits = { store: { maxEntryBytes: 64 } }
    const size = value => Buffer.byteLength(JSON.stringify(value))
    for (const value of ['a'.repeat(62), { k: 'b'.repeat(56) }, Array.from({ length: 21 }, () => 11), { fn: undefined, list: [null, true, { x: 'é'.repeat(20) }] }]) {
      const fits = size(value) <= 64
      const res = await pool.run({ code: `store('k', ${JSON.stringify(value)}); return 1`, storeLimits: limits.store, limits }).result
      assert.equal(res.status, fits ? 'completed' : 'failed', `${size(value)} bytes: ${JSON.stringify(res.error)}`)
    }
  })

  it('keeps store() writes of a script that ends near the heap limit', async () => {
    const heapBytes = 8 * 1024 * 1024
    let nearLimit = 0
    for (const megabytes of [1, 2, 2.5, 3, 3.25, 3.5, 3.75]) {
      const res = await pool.run({
        code: `
          store('out', 'v'.repeat(${Math.floor(megabytes * 1024 * 1024)}))
          return 'ok'
        `,
        limits: { heapBytes },
      }).result
      if (res.status !== 'completed') continue
      nearLimit = megabytes
      assert.equal(res.storeOpsError ?? null, null)
      assert.equal(res.storeOps?.length, 1, `${megabytes} MiB was lost without an error`)
    }
    assert.ok(nearLimit >= 2, `only ${nearLimit} MiB fitted`)
  })

  it('ends a script that put endless code where its result, its writes or its error are read', async () => {
    const spin = '{ while (true) {} }'
    const run = code => pool.run({
      code,
      bindings: [{ path: ['read'], toolName: 'read' }],
      limits: { cpuMs: 150 },
      onToolCall: async () => ({ value: { ok: true }, isExecuteResult: true }),
      signal: AbortSignal.timeout(10_000),
    }).result

    // The writes are read after the script's limits are lifted, so none of its code may run there.
    for (const trap of [
      `Object.prototype.toJSON = () => ${spin}`,
      `Array.prototype.toJSON = () => ${spin}`,
      `Array.from = () => ${spin}`,
      `Map.prototype.values = Map.prototype.forEach = () => ${spin}`,
      `for (const field of ['op', 'json', 'desc', 'length', '0']) Object.defineProperty(Object.prototype, field, { get() ${spin}, set() {} })`,
      `const set = Map.prototype.set; Map.prototype.set = function (key, value) { return set.call(this, key, value?.op ? { get op() ${spin} } : value) }`,
    ]) {
      for (const [end, status] of [['return 1', 'completed'], ['exit()', 'exited']]) {
        const res = await run(`store('k', 1); ${trap}; store('late', 2); ${end}`)
        assert.equal(res.status, status, `${trap}; ${end}: ${JSON.stringify(res.error)}`)
        assert.deepEqual(res.storeOps, [
          { op: 'set', key: 'k', json: '1', desc: '' },
          { op: 'set', key: 'late', json: '2', desc: '' },
        ], `${trap}; ${end}`)
      }
    }

    // A result and a tool's answer can only be read by running such code, within the step limit.
    for (const code of [
      `return { toJSON() ${spin} }`,
      `return { get value() ${spin} }`,
      `Object.defineProperty(Object.prototype, 'then', { get() ${spin} }); await tools.read({}); return 1`,
    ]) {
      const res = await run(code)
      assert.deepEqual([res.status, res.error?.origin], ['failed', 'interrupted'], `${code}: ${JSON.stringify(res)}`)
      assert.match(res.error.message, /CPU step limit exceeded/i)
    }

    for (const code of [
      `throw { get message() ${spin} }`,
      `throw new Proxy({}, { get() ${spin} })`,
      `throw { get message() { const kept = []; while (true) kept.push('x'.repeat(1000) + kept.length) } }`,
    ]) {
      const res = await run(code)
      assert.equal(res.status, 'failed', `${code}: ${JSON.stringify(res)}`)
    }

    const healthy = await run('return (await tools.read({})).ok')
    assert.deepEqual([healthy.status, healthy.returnValue], ['completed', true])
  })

  it('attributes 1-based line/column, settled tool, and toolUseId on uncaught errors', async () => {
    // 1. Sync throw on exact line 3
    const syncRun = pool.run({
      scriptOrigin: 'calc.js',
      code: [
        'const a = 1',
        'const b = 2',
        '  throw new Error("sync boom")',
      ].join('\n'),
    })
    const syncRes = await syncRun.result
    assert.equal(syncRes.status, 'failed')
    assert.equal(syncRes.error.origin, 'program')
    assert.match(syncRes.error.message, /sync boom/)
    assert.equal(syncRes.error.position.line, 3)
    assert.ok(syncRes.error.position.column >= 1)
    assert.equal(syncRes.error.toolUseId, undefined)

    // 2. Uncaught tool rejection attributes line, settled label + ordinal, and toolUseId
    let failingCallId = null
    const toolRun = pool.run({
      scriptOrigin: 'workflow.js',
      code: [
        'await tools.ok({})',
        'const x = 1',
        'await tools.broken({ why: "nope" })',
      ].join('\n'),
      bindings: [
        { path: ['ok'], toolName: 'ok' },
        { path: ['broken'], toolName: 'broken' },
      ],
      onToolCall: async ({ id, toolName }) => {
        if (toolName === 'ok') return { fine: true }
        failingCallId = id
        throw new Error('upstream failed')
      },
    })

    const toolRes = await toolRun.result
    assert.equal(toolRes.status, 'failed')
    assert.equal(toolRes.error.origin, 'program')
    assert.equal(toolRes.error.message, 'tools.broken: upstream failed')
    assert.equal(toolRes.error.position.line, 3)
    assert.ok(toolRes.error.position.column >= 1)
    assert.deepEqual(toolRes.error.settled, { label: 'tools.broken', ordinal: 2 })
    assert.equal(toolRes.error.toolUseId, failingCallId)
    assert.equal(PROTOCOL_VERSION, 1)
  })

  it('hides host bridge callbacks from globalThis, resists try/catch around exit(), enforces maxInflightInputBytes, and aborts in-flight host tools', async () => {
    // 1. No raw bridge globals exposed, setInterval + clearInterval works, circular/BigInt rejected cleanly
    const checkRun = pool.run({
      code: `
        const leakNames = Object.getOwnPropertyNames(globalThis).filter(n => n.includes('dsb') || n.includes('bridge'))
        let ticks = 0
        await new Promise(resolve => {
          const id = setInterval(() => {
            ticks++
            if (ticks >= 2) {
              clearInterval(id)
              resolve()
            }
          }, 10)
        })
        let circErr = false
        try {
          const c = {}
          c.self = c
          text(c)
        } catch (e) {
          circErr = e instanceof TypeError
        }
        let emptyNotifyErr = false
        try {
          notify('   ')
        } catch (e) {
          emptyNotifyErr = e instanceof TypeError
        }
        return { leakNames, ticks, circErr, emptyNotifyErr }
      `,
    })
    const checkRes = await checkRun.result
    assert.equal(checkRes.status, 'completed')
    assert.deepEqual(checkRes.returnValue, {
      leakNames: [],
      ticks: 2,
      circErr: true,
      emptyNotifyErr: true,
    })

    // 2. exit() inside try/catch still terminates immediately without running trailing code
    const exitTexts = []
    const exitRun = pool.run({
      code: `
        text('one')
        try { exit() } catch {}
        text('two')
      `,
      onText: ev => exitTexts.push(ev.value),
    })
    const exitRes = await exitRun.result
    assert.equal(exitRes.status, 'exited')
    assert.deepEqual(exitTexts, ['one'])

    // 3. maxInflightInputBytes synchronous refusal
    const bytesRun = pool.run({
      code: `
        let errMsg = null
        try {
          tools.send({ data: 'x'.repeat(2048) })
        } catch (e) {
          errMsg = e.message
        }
        return errMsg
      `,
      bindings: [{ path: ['send'], toolName: 'send' }],
      limits: { maxInflightInputBytes: 512 },
      onToolCall: async () => ({ ok: true }),
    })
    const bytesRes = await bytesRun.result
    assert.equal(bytesRes.status, 'completed')
    assert.match(bytesRes.returnValue, /In-flight tool input size/)

    // 4. Aborting while awaiting a host tool propagates abort to host tool signal and cancels immediately
    const ac = new AbortController()
    let hostToolAborted = false
    const waitRun = pool.run({
      code: `await tools.slow({})`,
      bindings: [{ path: ['slow'], toolName: 'slow' }],
      signal: ac.signal,
      onToolCall: ({ signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          hostToolAborted = true
          reject(new Error('host aborted'))
        }, { once: true })
        setTimeout(() => ac.abort(), 20)
      }),
    })
    const waitRes = await waitRun.result
    assert.equal(waitRes.status, 'cancelled')
    assert.equal(hostToolAborted, true)
  })

  it('disposes partial QuickJS handles cleanly on OOM in configHandle, toGuestHandle, and dry-run without crashing', async () => {
    // 1. Oversized inputs exceeding heapBytes during configHandle construction
    const inputsOom = await pool.run({
      code: `return inputs.big.length`,
      inputs: { big: 'x'.repeat(4 * 1024 * 1024) },
      limits: { heapBytes: 2 * 1024 * 1024 },
    }).result
    assert.equal(inputsOom.status, 'failed')
    assert.equal(inputsOom.error.origin, 'memory')
    assert.doesNotMatch(inputsOom.error.message, /crashed/i)

    // 2. Oversized nested array tool_result exceeding heapBytes during toGuestHandle
    const arrayOom = await pool.run({
      code: `const res = await tools.big(); return res.length`,
      bindings: [{ path: ['big'], toolName: 'big' }],
      limits: { heapBytes: 2 * 1024 * 1024 },
      onToolCall: async () => ({
        value: Array.from({ length: 80 }, (_, i) => `${i}:${'y'.repeat(64 * 1024)}`),
        isExecuteResult: false,
      }),
    }).result
    assert.equal(arrayOom.status, 'failed')
    assert.equal(arrayOom.error.origin, 'memory')
    assert.doesNotMatch(arrayOom.error.message, /crashed/i)

    // 3. Oversized object tool_result exceeding heapBytes during toGuestHandle
    const bigObj = {}
    for (let i = 0; i < 40_000; i++) bigObj[`key_${i}`] = `val_${i}`
    const objOom = await pool.run({
      code: `const res = await tools.bigObj(); return Object.keys(res).length`,
      bindings: [{ path: ['bigObj'], toolName: 'bigObj' }],
      limits: { heapBytes: 1024 * 1024 },
      onToolCall: async () => ({ value: bigObj, isExecuteResult: false }),
    }).result
    assert.equal(objOom.status, 'failed')
    assert.equal(objOom.error.origin, 'memory')
    assert.doesNotMatch(objOom.error.message, /crashed/i)

    // 4. Dry-run oversized inputs returns clean reason: 'memory' instead of crashing worker
    const dryOom = await pool.runDryRun({
      code: `await tools.big({ x: inputs.big })`,
      inputs: { big: 'z'.repeat(4 * 1024 * 1024) },
      bindings: [{ path: ['big'], toolName: 'big' }],
      limits: { heapBytes: 2 * 1024 * 1024 },
    })
    assert.equal(dryOom.ok, false)
    assert.equal(dryOom.truncated, true)
    assert.equal(dryOom.reason, 'memory')

    // 5. Pool remains healthy after all OOM runs
    const healthy = await pool.run({ code: `return 'still-healthy'` }).result
    assert.equal(healthy.status, 'completed')
    assert.equal(healthy.returnValue, 'still-healthy')
  })

  it('enforces bounded per-step cpuMs on sync and microtask loops without killing long async tool I/O', async () => {
    // 1. Synchronous infinite loop terminates cleanly at cpuMs
    const syncSpin = await pool.run({
      code: `while (true) {}`,
      limits: { cpuMs: 120 },
    }).result
    assert.equal(syncSpin.status, 'failed')
    assert.equal(syncSpin.error.origin, 'interrupted')
    assert.match(syncSpin.error.message, /CPU step limit exceeded/i)

    // 2. Microtask infinite loop terminates cleanly at cpuMs
    const microSpin = await pool.run({
      code: `while (true) { await Promise.resolve() }`,
      limits: { cpuMs: 120 },
    }).result
    assert.equal(microSpin.status, 'failed')
    assert.equal(microSpin.error.origin, 'interrupted')
    assert.match(microSpin.error.message, /CPU step limit exceeded/i)

    // 3. Multiple async tool waits longer than cpuMs succeed because deadline resets per step
    const asyncIo = await pool.run({
      code: `
        const a = await tools.slow({ n: 10 })
        const b = await tools.slow({ n: 32 })
        return a + b
      `,
      bindings: [{ path: ['slow'], toolName: 'slow' }],
      limits: { cpuMs: 100 },
      onToolCall: async ({ input }) => {
        await new Promise(resolve => setTimeout(resolve, 160))
        return { value: input.n, isExecuteResult: false }
      },
    }).result
    assert.equal(asyncIo.status, 'completed')
    assert.equal(asyncIo.returnValue, 42)
  })

  it('aborts the worker and fails the run when onText, onImage, or onNotify throws', async () => {
    const sampleBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

    const textFail = await pool.run({
      code: `text('boom'); await new Promise(() => {})`,
      onText: () => { throw new Error('text callback cap hit') },
    }).result
    assert.equal(textFail.status, 'failed')
    assert.match(textFail.error.message, /text callback cap hit/)

    const imageFail = await pool.run({
      code: `image('data:image/png;base64,${sampleBase64}'); await new Promise(() => {})`,
      onImage: () => { throw new Error('image callback cap hit') },
    }).result
    assert.equal(imageFail.status, 'failed')
    assert.match(imageFail.error.message, /image callback cap hit/)

    const notifyFail = await pool.run({
      code: `notify('ping'); await new Promise(() => {})`,
      onNotify: () => { throw new Error('notify callback cap hit') },
    }).result
    assert.equal(notifyFail.status, 'failed')
    assert.match(notifyFail.error.message, /notify callback cap hit/)
  })

  it('sets ELECTRON_RUN_AS_NODE=1 in minimalWorkerEnv only when running inside Electron', () => {
    const base = { TZ: 'UTC', SECRET_KEY: 'do-not-leak', ELECTRON_RUN_AS_NODE: '1' }
    const plainNode = minimalWorkerEnv(base, { node: '24.22.2' })
    assert.equal(plainNode.TZ, 'UTC')
    assert.equal(plainNode.SECRET_KEY, undefined)
    assert.equal(plainNode.ELECTRON_RUN_AS_NODE, undefined)

    const electronHost = minimalWorkerEnv({ TZ: 'UTC', SECRET_KEY: 'do-not-leak' }, { node: '24.22.2', electron: '44.7.0' })
    assert.equal(electronHost.TZ, 'UTC')
    assert.equal(electronHost.SECRET_KEY, undefined)
    assert.equal(electronHost.ELECTRON_RUN_AS_NODE, '1')
  })

  it('charges UTF-8 byte length in fromGuestHandle and caps oversized done frames without crashing or dropping storeOps', async () => {
    // 1. CJK string (250 UTF-16 code units < 512, but 750 UTF-8 bytes > 512) must be rejected by fromGuestHandle.
    const cjkInputRes = await pool.run({
      code: `
        let errMsg = null
        try {
          tools.send({ data: '中'.repeat(250) })
        } catch (e) {
          errMsg = e.message
        }
        return errMsg
      `,
      bindings: [{ path: ['send'], toolName: 'send' }],
      limits: { maxInflightInputBytes: 512 },
      onToolCall: async () => assert.fail('oversized CJK input must be rejected before dispatch'),
    }).result
    assert.equal(cjkInputRes.status, 'completed')
    assert.match(cjkInputRes.returnValue, /In-flight tool input size \(more than 512 bytes\) exceeds limit/)

    // 2. Large returnValue + valid storeOps whose combined slots exceed 32 MiB must gracefully truncate
    //    returnValue and commit storeOps cleanly without crashing the worker.
    const combinedOversized = await pool.run({
      code: `
        store('saved', 'a'.repeat(15 * 1024 * 1024), 'keep-me')
        return 'b'.repeat(20 * 1024 * 1024)
      `,
      storeLimits: { maxEntryBytes: 16 * 1024 * 1024, maxTotalBytes: 24 * 1024 * 1024, maxKeys: 16 },
      limits: { heapBytes: 96 * 1024 * 1024 },
    }).result
    assert.equal(combinedOversized.status, 'completed', JSON.stringify(combinedOversized.error))
    assert.equal(combinedOversized.storeOpsError, undefined)
    assert.equal(combinedOversized.storeOps?.length, 1)
    assert.equal(combinedOversized.storeOps[0].op, 'set')
    assert.equal(combinedOversized.storeOps[0].key, 'saved')
    assert.equal(JSON.parse(combinedOversized.storeOps[0].json).length, 15 * 1024 * 1024)
    assert.match(combinedOversized.returnValue, /return value truncated to fit 32 MiB IPC frame limit/)

    // 3. CJK returnValue exceeding 32 MiB UTF-8 (12M chars = 36 MiB UTF-8, only 12M UTF-16 code units)
    //    with storeOps must preserve storeOps; without storeOps must fail cleanly without crashing the worker.
    const cjkWithStore = await pool.run({
      code: `
        store('keep', { ok: true })
        return '中'.repeat(12 * 1024 * 1024)
      `,
      limits: { heapBytes: 96 * 1024 * 1024 },
    }).result
    assert.equal(cjkWithStore.status, 'completed', JSON.stringify(cjkWithStore.error))
    assert.deepEqual(cjkWithStore.storeOps, [{ op: 'set', key: 'keep', json: '{"ok":true}', desc: '' }])
    assert.match(cjkWithStore.returnValue, /return value omitted/)

    const cjkNoStore = await pool.run({
      code: `return '中'.repeat(12 * 1024 * 1024)`,
      limits: { heapBytes: 96 * 1024 * 1024 },
    }).result
    assert.equal(cjkNoStore.status, 'failed')
    assert.equal(cjkNoStore.error.origin, 'program')
    assert.match(cjkNoStore.error.message, /too large to leave the script/)
    assert.doesNotMatch(cjkNoStore.error.message, /crashed/i)

    // Worker pool stays healthy after all oversized return cases.
    const healthy = await pool.run({ code: `return 'ok'` }).result
    assert.equal(healthy.status, 'completed')
    assert.equal(healthy.returnValue, 'ok')
  })

  it('matches Windows env keys case-insensitively in minimalWorkerEnv and enables windowsHide in workerSpawnOptions', () => {
    const winEnv = minimalWorkerEnv({
      windir: 'C:\\Windows',
      Temp: 'C:\\Users\\Alice\\AppData\\Local\\Temp',
      Tmp: 'C:\\Users\\Alice\\AppData\\Local\\Temp',
      SystemRoot: 'C:\\Windows',
      lc_all: 'en_US.UTF-8',
      TEMP_TOKEN: 'secret-should-be-dropped',
      OPENAI_API_KEY: 'sk-secret',
    }, { node: '24.22.2' })
    assert.deepEqual(winEnv, {
      windir: 'C:\\Windows',
      Temp: 'C:\\Users\\Alice\\AppData\\Local\\Temp',
      Tmp: 'C:\\Users\\Alice\\AppData\\Local\\Temp',
      SystemRoot: 'C:\\Windows',
      lc_all: 'en_US.UTF-8',
    })

    const opts = workerSpawnOptions({ windir: 'C:\\Windows', SECRET: 'no' }, { node: '24.22.2', electron: '44.7.0' })
    assert.equal(opts.windowsHide, true)
    assert.deepEqual(opts.stdio, ['pipe', 'pipe', 'pipe'])
    assert.deepEqual(opts.env, { windir: 'C:\\Windows', ELECTRON_RUN_AS_NODE: '1' })
  })

  it('resolves sandbox-worker.mjs from app.asar.unpacked when unpacked beside app.asar', () => {
    const posixPacked = '/Applications/DS Bot.app/Contents/Resources/app.asar/node_modules/ds-bot/src/host/code-mode/sandbox-worker.mjs'
    const posixUnpacked = '/Applications/DS Bot.app/Contents/Resources/app.asar.unpacked/node_modules/ds-bot/src/host/code-mode/sandbox-worker.mjs'
    assert.equal(resolveWorkerScriptPath(posixPacked, { exists: p => p === posixUnpacked }), posixUnpacked)
    assert.equal(resolveWorkerScriptPath(posixPacked, { exists: () => false }), posixPacked)

    const winPacked = 'C:\\Program Files\\DS Bot\\resources\\app.asar\\node_modules\\ds-bot\\src\\host\\code-mode\\sandbox-worker.mjs'
    const winUnpacked = 'C:\\Program Files\\DS Bot\\resources\\app.asar.unpacked\\node_modules\\ds-bot\\src\\host\\code-mode\\sandbox-worker.mjs'
    assert.equal(resolveWorkerScriptPath(winPacked, { exists: p => p === winUnpacked }), winUnpacked)
  })
})

