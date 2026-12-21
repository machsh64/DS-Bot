// Crash dumps: Crashpad stays local and the log can name the newest minidump.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { dumpProcessId, dumpSince, startCrashDumps, waitForDump } from '../src/crash-dumps.mjs'
import { minidump } from './helpers/minidump.mjs'

const folder = () => mkdtempSync(join(tmpdir(), 'ds-bot-dumps-'))
const dump = (dir, name, at) => {
  const path = join(dir, name)
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, 'MDMP')
  utimesSync(path, at / 1000, at / 1000)
  return path
}

test('crash dumps start locally, never uploaded', () => {
  const started = []
  const lines = []
  const dumps = startCrashDumps({
    crashReporter: { start: (options) => { started.push(options) } },
    app: { getPath: name => `/data/${name}` },
    log: { log: line => lines.push(line), warn: line => lines.push(line) },
  })
  assert.deepEqual(started, [{ uploadToServer: false }])
  assert.equal(dumps.dir, '/data/crashDumps')
  assert.match(lines.join('\n'), /crash dumps are kept in \/data\/crashDumps/u)
})

test('a crash reporter that cannot start leaves the app running without dumps', async () => {
  const lines = []
  const dumps = startCrashDumps({
    crashReporter: { start: () => { throw new Error('no crashpad') } },
    app: { getPath: () => '/nowhere' },
    log: { log: line => lines.push(line), warn: line => lines.push(line) },
  })
  assert.equal(dumps.dir, undefined)
  assert.equal(await dumps.waitFor(Date.now()), undefined)
  assert.match(lines.join('\n'), /crash dumps are off \(no crashpad\)/u)
})

test('the newest minidump after the exit is found in Crashpad\'s folders, older ones are not', () => {
  const dir = folder()
  try {
    const now = Date.now()
    dump(dir, join('reports', 'old.dmp'), now - 60_000)
    dump(dir, join('reports', 'notes.txt'), now)
    assert.equal(dumpSince(dir, now), undefined)
    dump(dir, join('pending', 'first.dmp'), now + 100)
    const newest = dump(dir, join('completed', 'second.dmp'), now + 200)
    assert.equal(dumpSince(dir, now), newest)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('waiting for a dump sees one Crashpad writes a moment later and gives up after its time', async () => {
  const dir = folder()
  try {
    const since = Date.now()
    assert.equal(await waitForDump(dir, since, { timeoutMs: 30, intervalMs: 10 }), undefined)
    setTimeout(() => { dump(dir, join('new', 'late.dmp'), Date.now()) }, 30)
    assert.equal(await waitForDump(dir, since, { timeoutMs: 2_000, intervalMs: 10 }), join(dir, 'new', 'late.dmp'))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

const dumpOf = (dir, name, pid, at) => {
  const path = join(dir, name)
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, minidump(pid))
  utimesSync(path, at / 1000, at / 1000)
  return path
}

test('a minidump names the process it was written for', () => {
  const dir = folder()
  try {
    assert.equal(dumpProcessId(dumpOf(dir, 'a.dmp', 4242, Date.now())), 4242)
    assert.equal(dumpProcessId(dump(dir, 'short.dmp', Date.now())), undefined)
    const small = join(dir, 'small-info.dmp')
    writeFileSync(small, minidump(4242, 8))
    assert.equal(dumpProcessId(small), undefined, 'an info stream too small for a process id has none')
    assert.equal(dumpProcessId(join(dir, 'missing.dmp')), undefined)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('the renderer\'s own dump is found, not a newer one of another process', () => {
  const dir = folder()
  try {
    const now = Date.now()
    const ours = dumpOf(dir, join('reports', 'ours.dmp'), 4242, now)
    dumpOf(dir, join('reports', 'gpu.dmp'), 9999, now + 500)
    assert.equal(dumpSince(dir, now, { pid: 4242 }), ours)
    assert.equal(dumpSince(dir, now, { pid: 7 }), undefined)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('back-to-back crashes each get their own dump, never the one named before', async () => {
  const dir = folder()
  try {
    const dumps = startCrashDumps({ crashReporter: { start: () => {} }, app: { getPath: () => dir }, log: { log: () => {}, warn: () => {} } })
    const first = Date.now()
    const firstDump = dumpOf(dir, 'first.dmp', 4242, first)
    assert.equal(await dumps.waitFor(first, { pid: 4242, timeoutMs: 30, intervalMs: 10 }), firstDump)
    const second = Date.now()
    assert.equal(await dumps.waitFor(second, { pid: 4242, timeoutMs: 30, intervalMs: 10 }), undefined, 'the first crash\'s dump is not named again')
    const secondDump = dumpOf(dir, 'second.dmp', 4243, second + 100)
    assert.equal(await dumps.waitFor(second, { pid: 4243, timeoutMs: 30, intervalMs: 10 }), secondDump)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('two crashes waiting at once never both claim the same dump', async () => {
  const dir = folder()
  try {
    const dumps = startCrashDumps({ crashReporter: { start: () => {} }, app: { getPath: () => dir }, log: { log: () => {}, warn: () => {} } })
    const now = Date.now()
    const only = dumpOf(dir, 'only.dmp', 4242, now)
    const found = await Promise.all([
      dumps.waitFor(now, { pid: 4242, timeoutMs: 30, intervalMs: 10 }),
      dumps.waitFor(now, { pid: 4242, timeoutMs: 30, intervalMs: 10 }),
    ])
    assert.deepEqual(found.filter(Boolean), [only])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a renderer whose process id is not known gets no dump, not another process\'s', async () => {
  const dir = folder()
  try {
    const dumps = startCrashDumps({ crashReporter: { start: () => {} }, app: { getPath: () => dir }, log: { log: () => {}, warn: () => {} } })
    const now = Date.now()
    dumpOf(dir, 'gpu.dmp', 9999, now)
    assert.equal(await dumps.waitFor(now, { pid: 0, timeoutMs: 30, intervalMs: 10 }), undefined)
    assert.equal(await dumps.waitFor(now, { timeoutMs: 30, intervalMs: 10 }), undefined)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
