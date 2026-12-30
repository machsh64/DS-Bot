import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { install as installEngineSettings } from '../src/host/engine-settings.js'
import { install } from '../src/host/store.js'

function patch(method, replace) {
  const original = fsp[method]
  fsp[method] = replace(original)
  syncBuiltinESMExports()
  return () => {
    fsp[method] = original
    syncBuiltinESMExports()
  }
}

function patchSync(method, replace) {
  const original = fs[method]
  fs[method] = replace(original)
  syncBuiltinESMExports()
  return () => {
    fs[method] = original
    syncBuiltinESMExports()
  }
}

function runtime(t, saved) {
  const home = fs.mkdtempSync(join(tmpdir(), 'ds-bot-store-'))
  const statePath = join(home, 'state.json')
  if (saved !== undefined) fs.writeFileSync(statePath, typeof saved === 'string' ? saved : JSON.stringify(saved))
  const warnings = []
  const disposers = []
  const services = new Map()
  let disposed
  const ctx = {
    logger: { warn: (...args) => warnings.push(args) },
    provide: (name, value) => services.set(name, value),
    effect(execute) {
      const dispose = execute()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  }
  const rt = {
    ctx,
    home,
    statePath,
    autoRoomName: () => 'Room',
    retitleRoom: async () => {},
    warn: (...args) => warnings.push(args),
  }
  install(rt)
  const dispose = () => {
    disposed ??= Promise.all(disposers.splice(0).map(cleanup => cleanup()))
    return disposed
  }
  t.after(async () => {
    await dispose()
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  return { rt, home, statePath, warnings, dispose, services }
}

test('dsBotRoster exposes only the current own-chat Session lookup by stable Bot ID', async t => {
  const { rt, services } = runtime(t, {
    version: 1,
    bots: { coder: { id: 'coder', name: 'Coder' } },
    rooms: { room: { id: 'room', members: ['coder'] } },
  })
  await rt.load()
  const roster = services.get('dsBotRoster')
  assert.ok(roster, 'the in-process dsBotRoster service is registered')
  assert.deepEqual(Object.keys(roster), ['botOf'])
  assert.equal(roster.botOf('coder'), 'coder')

  rt.state.bots.coder.sessionId = 'coder-part-2'
  assert.equal(roster.botOf('coder'), 'coder-part-2')
  assert.equal(roster.botOf('coder-part-2'), undefined)
  assert.equal(roster.botOf('room'), undefined)
  assert.equal(roster.botOf('__proto__'), undefined)

  delete rt.state.bots.coder
  assert.equal(roster.botOf('coder'), undefined)
})

test('legacy review switches migrate into the permission mode and keep the team model', async t => {
  const { rt, statePath } = runtime(t, { version: 1,
    bots: { b: { id: 'b', autoApprove: true, permission: 'danger-full-access' }, c: { id: 'c', autoApprove: false, permission: 'read-only' } },
    rooms: { r: { id: 'r', members: ['b'], autoApprove: true }, s: { id: 's', members: ['b'], autoApprove: false } },
    prefs: { approvalModel: 'mock/reviewer' }, approvalPolicies: { child: 'never' },
  })
  await rt.load()
  assert.equal(rt.state.bots.b.permission, 'review')
  assert.equal(rt.state.bots.c.permission, 'read-only')
  assert.equal(rt.state.rooms.r.permission, 'review')
  assert.equal(rt.state.rooms.s.permission, undefined)
  for (const target of [...Object.values(rt.state.bots), ...Object.values(rt.state.rooms)]) assert.equal(Object.hasOwn(target, 'autoApprove'), false)
  assert.equal(rt.state.prefs.approvalModel, 'mock/reviewer')
  assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).bots.b.permission, 'review')
  assert.equal(rt.state.approvalPolicies.child, 'never')
})

test('a previously repairable null-map and null-entry team still loads', async t => {
  const { rt } = runtime(t, { version: 1,
    bots: { ghost: null, chief: { id: 'chief', name: 'Chief', autoApprove: true } },
    rooms: null,
  })
  await rt.load()
  assert.equal(rt.state.bots.ghost, undefined)
  assert.equal(rt.state.bots.chief.permission, 'review')
  assert.equal(Object.hasOwn(rt.state.bots.chief, 'autoApprove'), false)
  assert.deepEqual(rt.state.rooms, {})
})

test('a failed state write rejects and leaves the saved file unchanged', async (t) => {
  const { rt, statePath } = runtime(t)
  await rt.load()
  await rt.save()
  const original = fs.readFileSync(statePath)
  const restore = patch('writeFile', originalWrite => async (path, ...args) => {
    if (String(path).startsWith(`${statePath}.`)) throw Object.assign(new Error('synthetic write failure'), { code: 'EISDIR' })
    return originalWrite(path, ...args)
  })
  try {
    rt.state.prefs.marker = 'not saved'
    await assert.rejects(rt.save(), { code: 'EISDIR' })
    assert.deepEqual(fs.readFileSync(statePath), original)
  } finally {
    restore()
  }
})

test('saves made while a write is in flight share one queued write', async (t) => {
  const { rt, statePath } = runtime(t)
  await rt.load()
  await rt.save()
  let release
  const gate = new Promise(resolve => { release = resolve })
  const writes = []
  const restore = patch('writeFile', originalWrite => async (path, data, ...args) => {
    if (String(path).startsWith(`${statePath}.`)) {
      writes.push(JSON.parse(data).prefs.marker)
      if (writes.length === 1) await gate
    }
    return originalWrite(path, data, ...args)
  })
  try {
    const revision = rt.state.revision
    rt.state.prefs.marker = 'first'
    const first = rt.save()
    await new Promise(resolve => setTimeout(resolve, 20))
    const later = ['a', 'b', 'c'].map(marker => {
      rt.state.prefs.marker = marker
      return rt.save({ required: marker === 'b' })
    })
    release()
    await Promise.all([first, ...later])
    assert.deepEqual(writes, ['first', 'c'])
    assert.equal(rt.state.revision, revision + 2)
    assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).prefs.marker, 'c')
  } finally {
    restore()
  }
})

test('saves that joined a failed write get one more write', async (t) => {
  const { rt, statePath } = runtime(t)
  await rt.load()
  await rt.save()
  let release
  const gate = new Promise(resolve => { release = resolve })
  const writes = []
  const restore = patch('writeFile', originalWrite => async (path, data, ...args) => {
    if (String(path).startsWith(`${statePath}.`)) {
      writes.push(JSON.parse(data).prefs.marker)
      if (writes.length === 1) await gate
      if (writes.length === 2) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
    }
    return originalWrite(path, data, ...args)
  })
  try {
    rt.state.prefs.marker = 'first'
    const first = rt.save()
    await new Promise(resolve => setTimeout(resolve, 20))
    const later = ['a', 'b', 'c'].map(marker => {
      rt.state.prefs.marker = marker
      return rt.save({ required: marker === 'b' })
    })
    release()
    await first
    await assert.rejects(later[0], /busy/)
    await Promise.all(later.slice(1))
    assert.deepEqual(writes, ['first', 'c', 'c'])
    assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).prefs.marker, 'c')
  } finally {
    restore()
  }
})

test('a joined required save that failed is not retried onto an adopted file', async (t) => {
  const { rt, home, statePath } = runtime(t)
  await rt.load()
  await rt.save()
  let release
  const gate = new Promise(resolve => { release = resolve })
  const writes = []
  const restore = patch('writeFile', originalWrite => async (path, data, ...args) => {
    if (String(path).startsWith(`${statePath}.`)) {
      writes.push(JSON.parse(data).prefs.marker)
      if (writes.length === 1) await gate
      if (writes.length === 2) {
        // The team file is replaced and its lock removed while this write fails.
        fs.writeFileSync(statePath, JSON.stringify({ version: 1, revision: 900, prefs: { marker: 'outside edit' } }))
        fs.rmSync(join(home, 'state.lock'))
        throw Object.assign(new Error('disk error'), { code: 'EIO' })
      }
    }
    return originalWrite(path, data, ...args)
  })
  try {
    rt.state.prefs.marker = 'first'
    const first = rt.save()
    await new Promise(resolve => setTimeout(resolve, 20))
    rt.state.prefs.marker = 'queued'
    const queued = rt.save()
    rt.state.prefs.marker = 'mine'
    const joined = rt.save({ required: true })
    release()
    await first
    await assert.rejects(queued, /disk error/)
    // Its change is not in the adopted state, so the required save must fail.
    await assert.rejects(joined, /disk error/)
    await rt.save()
    assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).prefs.marker, 'outside edit')
  } finally {
    restore()
  }
})

test('model selection witnesses survive a saved store reload', async (t) => {
  const first = runtime(t)
  await first.rt.load()
  const selections = { s1: { provider: 'deepseek', model: 'v4', reasoningEffort: 'high' } }
  first.rt.state.sessionModelSelections = selections
  await first.rt.save()
  await first.dispose()
  const cleanups = []
  const second = { ...first.rt, ctx: { effect: execute => cleanups.push(execute()) } }
  t.after(async () => { for (const cleanup of cleanups) await cleanup() })
  install(second)
  await second.load()
  assert.deepEqual(second.state.sessionModelSelections, selections)
})

test('load drops malformed Bot blocks and preserves valid ones', async (t) => {
  const valid = { code: 'MISSING_CREDENTIAL', provider: 'deepseek', at: 123 }
  const blocks = { nullBlock: null, primitive: 'QUOTA', array: [{ code: 'QUOTA' }], missingCode: {}, invalidCode: { code: 123 }, valid }
  const bots = Object.fromEntries(Object.entries(blocks).map(([id, blocked]) => [id, { id, name: id, capabilities: [], packs: [], blocked }]))
  const { rt, statePath } = runtime(t, { version: 1, bots, capabilities: { items: {} } })

  await rt.load()

  const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'))
  for (const id of Object.keys(blocks).filter(id => id !== 'valid')) {
    assert.equal(Object.hasOwn(rt.state.bots[id], 'blocked'), false, id)
    assert.equal(Object.hasOwn(saved.bots[id], 'blocked'), false, id)
  }
  assert.deepEqual(rt.state.bots.valid.blocked, valid)
  assert.deepEqual(saved.bots.valid.blocked, valid)
})

test('a failed migration write warns but load() still resolves', async (t) => {
  const { rt, statePath, warnings } = runtime(t, { version: 1, mainBotId: 'chief', bots: { chief: { id: 'chief', name: 'Chief' } } })
  // The migrated team's first write fails.
  const restore = patch('writeFile', originalWrite => async (path, ...args) => {
    if (String(path).startsWith(`${statePath}.`)) throw Object.assign(new Error('synthetic write failure'), { code: 'EISDIR' })
    return originalWrite(path, ...args)
  })
  try {
    await rt.load()
  } finally {
    restore()
  }
  assert.equal(rt.readOnly(), undefined)
  assert.ok(warnings.some(args => /saving the migrated Bot team failed/.test(String(args))))
  // Once the disk is free the next save() writes the migrated state.
  await rt.save()
  const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'))
  assert.equal(saved.mainBotId, undefined)
  assert.ok(saved.mainBotIds.includes('chief'))
})

test('a failed state rename rejects and preserves the saved file', async (t) => {
  const { rt, statePath } = runtime(t)
  await rt.load()
  await rt.save()
  const original = fs.readFileSync(statePath)
  const restore = patch('rename', originalRename => async (from, to) => {
    if (to === statePath) throw Object.assign(new Error('synthetic rename failure'), { code: 'ENOSPC' })
    return originalRename(from, to)
  })
  try {
    rt.state.prefs.marker = 'not saved'
    await assert.rejects(rt.save(), { code: 'ENOSPC' })
    assert.deepEqual(fs.readFileSync(statePath), original)
  } finally {
    restore()
  }
})

test('a rejected Classic inactivity preference save does not change the preview or a later save', async (t) => {
  const { rt, statePath } = runtime(t)
  installEngineSettings(rt)
  await rt.load()
  await rt.save()
  const restore = patch('rename', originalRename => async (from, to) => {
    if (to === statePath) throw Object.assign(new Error('synthetic rename failure'), { code: 'ENOSPC' })
    return originalRename(from, to)
  })
  try {
    await assert.rejects(rt.engineEndpoint('inactive-sessions-set', { days: 30 }), { code: 'ENOSPC' })
  } finally {
    restore()
  }
  assert.deepEqual(await rt.engineEndpoint('inactive-sessions'), { enabled: false, days: null, sessions: [] })
  await rt.save()
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(statePath, 'utf8')).prefs, 'classicInactivityDays'), false)
})

test('a superseded Classic inactivity preference save rejects and keeps the adopted setting', async (t) => {
  const { rt, home, statePath } = runtime(t)
  installEngineSettings(rt)
  await rt.engineEndpoint('inactive-sessions-set', { days: 30 })
  fs.writeFileSync(statePath, JSON.stringify({ version: 1, revision: 900, prefs: { classicInactivityDays: 90 } }))
  fs.rmSync(join(home, 'state.lock'))

  await assert.rejects(rt.engineEndpoint('inactive-sessions-set', { days: 7 }), { code: 'ELOCKLOST' })
  assert.deepEqual(await rt.engineEndpoint('inactive-sessions'), { enabled: true, days: 90, sessions: [] })
  assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).prefs.classicInactivityDays, 90)
})

// After a crash or power loss, a renamed file whose data never reached the disk can come
// back empty, and an empty state.json loads as an empty team (#2238).
test('a state write reaches the disk before it replaces state.json and uses unique per-write temp names', async (t) => {
  const { rt, statePath } = runtime(t)
  await rt.load()
  const steps = []
  const restoreWrite = patch('writeFile', original => async (path, data, options) => {
    const result = await original(path, data, options)
    if (String(path).startsWith(`${statePath}.`)) {
      steps.push(['write-done', path, typeof options === 'object' && options?.flush === true])
    }
    return result
  })
  const restoreRename = patch('rename', original => async (from, to) => {
    if (to === statePath) steps.push(['rename', from])
    return original(from, to)
  })
  try {
    rt.state.prefs.marker = 'saved-1'
    await rt.save()
    rt.state.prefs.marker = 'saved-2'
    await rt.save()
  } finally {
    restoreRename()
    restoreWrite()
  }
  assert.equal(steps.length, 4)
  const [[write1, temp1, flushed1], [rename1, from1], [write2, temp2, flushed2], [rename2, from2]] = steps
  assert.deepEqual([write1, rename1, from1], ['write-done', 'rename', temp1])
  assert.deepEqual([write2, rename2, from2], ['write-done', 'rename', temp2])
  assert.equal(flushed1, true, 'first temp file is flushed before rename')
  assert.equal(flushed2, true, 'second temp file is flushed before rename')
  assert.notEqual(temp1, temp2, 'consecutive writes must use unique temp paths')
  assert.match(temp1, new RegExp(`\\.${process.pid}\\.[0-9a-f]{8}\\.tmp$`))
  assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).prefs.marker, 'saved-2')
})

test('load() sweeps stale temp files from dead PIDs while keeping current PID temp files intact', async (t) => {
  const { rt, home } = runtime(t)
  const otherPid = process.pid + 1
  const staleLegacy = join(home, `state.json.${otherPid}.tmp`)
  const staleUnique = join(home, `state.json.${otherPid}.deadbeef.tmp`)
  const ownTemp = join(home, `state.json.${process.pid}.12345678.tmp`)
  const unrelated = join(home, 'state.json.broken-123')
  fs.writeFileSync(staleLegacy, 'stale')
  fs.writeFileSync(staleUnique, 'stale')
  fs.writeFileSync(ownTemp, 'in-flight')
  fs.writeFileSync(unrelated, 'keep-backup')
  await rt.load()
  // Cleanup runs fire-and-forget; wait briefly for unlink completion.
  for (let i = 0; i < 40 && (fs.existsSync(staleLegacy) || fs.existsSync(staleUnique)); i += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(fs.existsSync(staleLegacy), false, 'stale legacy temp file must be removed')
  assert.equal(fs.existsSync(staleUnique), false, 'stale unique temp file must be removed')
  assert.equal(fs.existsSync(ownTemp), true, 'current PID temp file must not be touched')
  assert.equal(fs.existsSync(unrelated), true, 'unrelated backup files must not be touched')
})

test('read-only load() does not sweep another host temp files', async (t) => {
  const { rt, home } = runtime(t)
  const otherPid = process.ppid
  const otherTemp = join(home, `state.json.${otherPid}.cafebabe.tmp`)
  fs.writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: otherPid, host: hostname(), token: 'new-owner' }))
  fs.writeFileSync(otherTemp, 'active-write')
  await rt.load()
  assert.match(rt.readOnly(), /another dsh/)
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(fs.existsSync(otherTemp), true, 'read-only host must leave active owner temp files untouched')
})

test('dispose waits for startup temp sweep and aborted or lock-lost sweep never deletes another host active temp file', async (t) => {
  // Case 1: dispose() awaits in-flight startup sweep before releasing state.lock and stops unlinking once stopped.
  {
    const { rt, home, dispose } = runtime(t)
    const otherPid = process.pid + 1
    const otherTemp = join(home, `state.json.${otherPid}.deadbeef.tmp`)
    fs.writeFileSync(otherTemp, 'other-write')
    const atReaddir = Promise.withResolvers()
    const gate = Promise.withResolvers()
    const restore = patch('readdir', original => async (dir, ...args) => {
      if (dir === home) {
        atReaddir.resolve()
        await gate.promise
      }
      return original(dir, ...args)
    })
    try {
      await rt.load()
      await atReaddir.promise
      const disposing = dispose()
      await new Promise(resolve => setTimeout(resolve, 20))
      assert.equal(fs.existsSync(join(home, 'state.lock')), true, 'state.lock must stay held until startup sweep finishes')
      gate.resolve()
      await disposing
      assert.equal(fs.existsSync(join(home, 'state.lock')), false, 'state.lock is released after sweep exits')
      assert.equal(fs.existsSync(otherTemp), true, 'disposed host must not unlink temp files after stopping')
    } finally {
      gate.resolve()
      restore()
    }
  }
  // Case 2: another host takes over state.lock while readdir is pending -> sweep skips unlinking the new owner temp file.
  {
    const { rt, home, dispose } = runtime(t)
    const newOwnerPid = process.ppid
    const activeTemp = join(home, `state.json.${newOwnerPid}.11223344.tmp`)
    const atReaddir = Promise.withResolvers()
    const gate = Promise.withResolvers()
    const restore = patch('readdir', original => async (dir, ...args) => {
      if (dir === home) {
        atReaddir.resolve()
        await gate.promise
      }
      return original(dir, ...args)
    })
    try {
      await rt.load()
      await atReaddir.promise
      fs.writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: newOwnerPid, host: hostname(), token: 'new-owner' }))
      fs.writeFileSync(activeTemp, 'in-flight-write')
      gate.resolve()
      await dispose()
      assert.equal(fs.existsSync(activeTemp), true, 'lock-lost host must not unlink replacement host active temp file')
    } finally {
      gate.resolve()
      restore()
    }
  }
})

test('malformed state is backed up before a later save', async (t) => {
  const original = '{"version":1,'
  const { rt, statePath } = runtime(t, original)
  await rt.load()
  const backups = fs.readdirSync(rt.home).filter(name => name.startsWith('state.json.broken-'))
  assert.equal(backups.length, 1)
  assert.equal(fs.readFileSync(join(rt.home, backups[0]), 'utf8'), original)
  rt.state.prefs.marker = 'recovered'
  await rt.save()
  assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).prefs.marker, 'recovered')
})

test('malformed state stays read-only when its backup cannot be copied', async (t) => {
  const original = '{"version":1,'
  const { rt, statePath } = runtime(t, original)
  const restore = patchSync('copyFileSync', () => () => {
    throw Object.assign(new Error('synthetic copy failure'), { code: 'EACCES' })
  })
  try {
    await rt.load()
    assert.match(rt.readOnly(), /could not be read/)
    rt.state.prefs.marker = 'not saved'
    await rt.save()
    assert.equal(fs.readFileSync(statePath, 'utf8'), original)
    assert.deepEqual(fs.readdirSync(rt.home).filter(name => name.startsWith('state.json.broken-')), [])
  } finally {
    restore()
  }
})

test('a state from a newer version remains untouched', async (t) => {
  const original = JSON.stringify({ version: 999, revision: 77, recoveryMarker: 'keep' })
  const { rt, statePath } = runtime(t, original)
  await rt.load()
  assert.match(rt.readOnly(), /saved by a newer DS Bot; update DS Bot/)
  rt.state.prefs.marker = 'not saved'
  await rt.save()
  assert.equal(fs.readFileSync(statePath, 'utf8'), original)
})

test('a read error keeps the existing state read-only', async (t) => {
  const original = JSON.stringify({ version: 1, revision: 77, recoveryMarker: 'keep' })
  const { rt, statePath } = runtime(t, original)
  const restore = patchSync('readFileSync', originalRead => (path, ...args) => {
    if (path === statePath) throw Object.assign(new Error('synthetic read failure'), { code: 'EACCES' })
    return originalRead(path, ...args)
  })
  try {
    await rt.load()
  } finally {
    restore()
  }
  assert.match(rt.readOnly(), /could not be read \(EACCES\)/)
  await rt.save()
  assert.equal(fs.readFileSync(statePath, 'utf8'), original)
})

test('refresh adopts a fixed state file and clears read-only mode', async (t) => {
  const { rt, statePath } = runtime(t, { version: 999, revision: 77 })
  const notices = []
  rt.onLockTakeover(({ locked }) => { if (locked) notices.push('team-lock-takeover') })
  await rt.load()
  assert.match(rt.readOnly(), /could not be read/)
  const fixed = { version: 1, revision: 78, recoveryMarker: 'fixed file' }
  fs.writeFileSync(statePath, JSON.stringify(fixed))
  await rt.refresh()
  assert.equal(rt.readOnly(), undefined)
  assert.deepEqual(notices, [])
  assert.equal(rt.state.recoveryMarker, 'fixed file')
  rt.state.prefs.marker = 'saved after repair'
  await rt.save()
  assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).prefs.marker, 'saved after repair')
})

test('a state file changed while the lock was gone is adopted, this host\'s state kept aside', async (t) => {
  const { rt, home, statePath, warnings } = runtime(t)
  await rt.load()
  rt.state.prefs.marker = 'ours'
  await rt.save()
  // A lock that only went missing changes nothing: the file is still this host's.
  fs.rmSync(join(home, 'state.lock'))
  await rt.refresh()
  assert.deepEqual(fs.readdirSync(home).filter(name => name.startsWith('state.json.replaced-')), [])
  // A tool with full file access can edit the team file and remove the lock.
  fs.writeFileSync(statePath, JSON.stringify({ version: 1, revision: 900, prefs: { marker: 'outside edit' } }))
  fs.rmSync(join(home, 'state.lock'))
  await rt.refresh()
  assert.equal(rt.state.prefs.marker, 'outside edit')
  assert.equal(rt.readOnly(), undefined)
  assert.ok(warnings.some(args => /adopted/.test(String(args)) && /kept as/.test(String(args))))
  const backups = fs.readdirSync(home).filter(name => name.startsWith('state.json.replaced-'))
  assert.equal(backups.length, 1)
  assert.equal(JSON.parse(fs.readFileSync(join(home, backups[0]), 'utf8')).prefs.marker, 'ours')
  // The next save writes the adopted state, so the outside edit is not lost.
  rt.state.prefs.after = 'saved'
  await rt.save()
  const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'))
  assert.equal(saved.prefs.marker, 'outside edit')
  assert.equal(saved.prefs.after, 'saved')
})

test('a changed file is still adopted when keeping this host\'s state aside fails', async (t) => {
  const { rt, home, statePath, warnings } = runtime(t)
  await rt.load()
  rt.state.prefs.marker = 'ours'
  await rt.save()
  fs.writeFileSync(statePath, JSON.stringify({ version: 1, revision: 900, prefs: { marker: 'outside edit' } }))
  fs.rmSync(join(home, 'state.lock'))
  const restore = patch('writeFile', originalWrite => async (path, ...args) => {
    if (String(path).startsWith(`${statePath}.replaced-`)) throw Object.assign(new Error('synthetic write failure'), { code: 'EACCES' })
    return originalWrite(path, ...args)
  })
  try {
    await rt.refresh()
  } finally {
    restore()
  }
  assert.equal(rt.state.prefs.marker, 'outside edit')
  assert.ok(warnings.some(args => /is lost because/.test(String(args))))
  await rt.save()
  assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).prefs.marker, 'outside edit')
})

test('a save that takes the lock back adopts a changed file first', async (t) => {
  const { rt, home, statePath, warnings } = runtime(t)
  await rt.load()
  rt.state.prefs.marker = 'ours'
  await rt.save()
  // A tool with full file access edits the team file and removes the lock; the
  // next save runs before any refresh sees it.
  fs.writeFileSync(statePath, JSON.stringify({ version: 1, revision: 900, prefs: { marker: 'outside edit' } }))
  fs.rmSync(join(home, 'state.lock'))
  rt.state.prefs.after = 'late change'
  await rt.save()
  // The file on disk was adopted, not overwritten by the old in-memory state.
  const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'))
  assert.equal(saved.prefs.marker, 'outside edit')
  assert.equal(rt.state.prefs.marker, 'outside edit')
  assert.equal(rt.state.prefs.after, undefined)
  assert.ok(warnings.some(args => /adopted/.test(String(args)) && /kept as/.test(String(args))))
  const backups = fs.readdirSync(home).filter(name => name.startsWith('state.json.replaced-'))
  assert.equal(backups.length, 1)
  const aside = JSON.parse(fs.readFileSync(join(home, backups[0]), 'utf8'))
  assert.equal(aside.prefs.marker, 'ours')
  assert.equal(aside.prefs.after, 'late change')
})

test('a save cannot slip between a reclaim and the adopt it waits on', async (t) => {
  const { rt, home, statePath } = runtime(t)
  await rt.load()
  rt.state.prefs.marker = 'ours'
  await rt.save()
  fs.writeFileSync(statePath, JSON.stringify({ version: 1, revision: 900, prefs: { marker: 'outside edit' } }))
  fs.rmSync(join(home, 'state.lock'))
  let entered
  let unblock
  const atBackup = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { unblock = resolve })
  const restore = patch('writeFile', originalWrite => async (path, ...args) => {
    if (String(path).startsWith(`${statePath}.replaced-`)) {
      entered()
      await gate
    }
    return originalWrite(path, ...args)
  })
  try {
    const refreshing = rt.refresh()
    await atBackup
    // The reclaim already happened; this save must wait for the adopt, not write
    // the in-memory state it still holds.
    rt.state.prefs.after = 'racing save'
    const racing = rt.save()
    unblock()
    await refreshing
    await racing
    assert.equal(rt.state.prefs.marker, 'outside edit')
    assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).prefs.marker, 'outside edit')
  } finally {
    unblock()
    restore()
  }
})

test('a save writes the unsaved change when the lock went away but the file did not', async (t) => {
  const { rt, home, statePath } = runtime(t)
  await rt.load()
  await rt.save()
  let entered
  let unblock
  const atMkdir = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { unblock = resolve })
  const restore = patch('mkdir', originalMkdir => async (path, ...args) => {
    if (path === home) {
      entered()
      await gate
    }
    return originalMkdir(path, ...args)
  })
  try {
    rt.state.bots.b1 = { id: 'b1', name: 'Renamed' }
    const saving = rt.save()
    await atMkdir
    // The lock file is deleted while the save waits, but the file is unchanged:
    // the reclaim keeps the in-memory state and the save writes the change.
    fs.rmSync(join(home, 'state.lock'))
    const refreshing = rt.refresh()
    unblock()
    await saving
    await refreshing
    assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).bots.b1.name, 'Renamed')
    assert.deepEqual(fs.readdirSync(home).filter(name => name.startsWith('state.json.replaced-')), [])
  } finally {
    unblock()
    restore()
  }
})

test('a save writes nothing after adopting a file from a newer DS Bot', async (t) => {
  const { rt, home, statePath } = runtime(t)
  await rt.load()
  rt.state.prefs.marker = 'ours'
  await rt.save()
  const future = JSON.stringify({ version: 999, revision: 77, prefs: { marker: 'future' } })
  fs.writeFileSync(statePath, future)
  fs.rmSync(join(home, 'state.lock'))
  rt.state.prefs.after = 'not saved'
  await rt.save()
  assert.match(rt.readOnly(), /saved by a newer DS Bot/)
  assert.equal(fs.readFileSync(statePath, 'utf8'), future)
  // The outside edit was still kept aside before it was adopted.
  const backups = fs.readdirSync(home).filter(name => name.startsWith('state.json.replaced-'))
  assert.equal(backups.length, 1)
  assert.equal(JSON.parse(fs.readFileSync(join(home, backups[0]), 'utf8')).prefs.marker, 'ours')
})

test('a save queued before the lock was lost does not write over an outside edit', async (t) => {
  const { rt, home, statePath } = runtime(t)
  await rt.load()
  rt.state.prefs.marker = 'ours'
  await rt.save()
  let entered
  let unblock
  const atMkdir = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { unblock = resolve })
  const restore = patch('mkdir', originalMkdir => async (path, ...args) => {
    if (path === home) {
      entered()
      await gate
    }
    return originalMkdir(path, ...args)
  })
  try {
    rt.state.prefs.after = 'queued save'
    const racing = rt.save()
    await atMkdir
    fs.writeFileSync(statePath, JSON.stringify({ version: 1, revision: 900, prefs: { marker: 'outside edit' } }))
    fs.rmSync(join(home, 'state.lock'))
    const refreshing = rt.refresh()
    unblock()
    await assert.rejects(racing, { code: 'ELOCKLOST' })
    await refreshing
    assert.equal(rt.state.prefs.marker, 'outside edit')
    assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).prefs.marker, 'outside edit')
  } finally {
    unblock()
    restore()
  }
})

test('a save paused while another host held the team does not overwrite its final state', async (t) => {
  const { rt, home, statePath } = runtime(t)
  await rt.load()
  rt.state.prefs.marker = 'ours'
  await rt.save()
  let entered
  let unblock
  const atMkdir = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { unblock = resolve })
  const restore = patch('mkdir', originalMkdir => async (path, ...args) => {
    if (path === home) {
      entered()
      await gate
    }
    return originalMkdir(path, ...args)
  })
  try {
    rt.state.prefs.after = 'stale snapshot'
    const saving = rt.save()
    await atMkdir
    // Another dsh takes the lock and writes; this host turns read-only and adopts.
    fs.writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-host', since: Date.now() }))
    fs.writeFileSync(statePath, JSON.stringify({ version: 1, revision: 900, prefs: { marker: 'other write' } }))
    await rt.refresh()
    assert.match(rt.readOnly(), /another dsh/)
    // The other dsh writes its final state and exits; this host takes over.
    fs.writeFileSync(statePath, JSON.stringify({ version: 1, revision: 901, prefs: { marker: 'final' } }))
    fs.rmSync(join(home, 'state.lock'))
    const refreshing = rt.refresh()
    unblock()
    await assert.rejects(saving, { code: 'ELOCKLOST' })
    await refreshing
    assert.equal(rt.state.prefs.marker, 'final')
    assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).prefs.marker, 'final')
  } finally {
    unblock()
    restore()
  }
})

test('a changed file is adopted when another host left its lock behind', async (t) => {
  const { rt, home, statePath } = runtime(t)
  await rt.load()
  rt.state.prefs.marker = 'before'
  await rt.save()
  // A dsh that took over and is gone leaves its lock beside the file it wrote.
  fs.writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: 99999999, host: hostname(), token: 'other-host', since: Date.now() }))
  fs.writeFileSync(statePath, JSON.stringify({ version: 1, revision: 900, prefs: { marker: 'taken over' } }))
  await rt.refresh()
  assert.equal(rt.state.prefs.marker, 'taken over')
  assert.equal(rt.readOnly(), undefined)
  const backups = fs.readdirSync(home).filter(name => name.startsWith('state.json.replaced-'))
  assert.equal(backups.length, 1)
  assert.equal(JSON.parse(fs.readFileSync(join(home, backups[0]), 'utf8')).prefs.marker, 'before')
  await rt.save()
  assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).prefs.marker, 'taken over')
})

test('a reading host takes over the team once the dsh that held it is gone', async (t) => {
  const { rt, home, statePath, warnings } = runtime(t, { version: 1, revision: 4, prefs: { marker: 'first write' } })
  const notices = []
  rt.onLockTakeover(({ locked }) => { if (locked) notices.push('team-lock-takeover') })
  fs.writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-host', since: Date.now() }))
  await rt.load()
  assert.match(rt.readOnly(), /another dsh/)
  await rt.refresh()
  assert.deepEqual(notices, [])
  // The other dsh wrote its last state and closed, releasing the lock.
  fs.writeFileSync(statePath, JSON.stringify({ version: 1, revision: 5, prefs: { marker: 'handed over' } }))
  fs.rmSync(join(home, 'state.lock'))
  await rt.refresh()
  assert.equal(rt.readOnly(), undefined)
  assert.equal(rt.state.prefs.marker, 'handed over')
  await rt.refresh()
  assert.deepEqual(notices, ['team-lock-takeover'])
  // No recovery backup or diagnostic is needed for a normal hand-over.
  assert.deepEqual(fs.readdirSync(home).filter(name => name.startsWith('state.json.replaced-')), [])
  assert.ok(!warnings.some(args => /adopted/.test(String(args))))
  await rt.save()
  assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).prefs.marker, 'handed over')
})

test('a failed lock claim does not announce a takeover', async t => {
  const { rt, home } = runtime(t)
  const lockPath = join(home, 'state.lock')
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, host: hostname(), token: 'holder' }))
  const notices = []
  rt.onLockTakeover(({ locked }) => { if (locked) notices.push('team-lock-takeover') })
  await rt.load()
  assert.match(rt.readOnly(), /another dsh/)
  fs.rmSync(lockPath)
  const restoreLink = patchSync('linkSync', original => (existingPath, newPath, ...args) => {
    if (newPath === lockPath) throw Object.assign(new Error('synthetic lock failure'), { code: 'EACCES' })
    return original(existingPath, newPath, ...args)
  })
  const restoreOpen = patchSync('openSync', original => (path, ...args) => {
    if (path === lockPath) throw Object.assign(new Error('synthetic lock failure'), { code: 'EACCES' })
    return original(path, ...args)
  })
  try {
    await rt.refresh()
    assert.equal(rt.teamWriteAccess(), 'unlocked')
    assert.deepEqual(notices, [])
  } finally {
    restoreOpen()
    restoreLink()
  }
})

test('a team write lease dies on lock loss and never revives after the lock is reclaimed', async (t) => {
  const { rt, home } = runtime(t)
  await rt.load()
  await rt.save()
  const lease = rt.teamWriteLease()
  assert.equal(lease.access, 'locked')
  assert.doesNotThrow(() => rt.assertTeamWriteLease(lease))
  assert.throws(() => rt.assertTeamWriteLease({ ...lease, access: 'unknown' }), { code: 'ELOCKLOST' })

  fs.writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-owner', since: Date.now() }))
  assert.equal(rt.teamWriteLease(), undefined)
  assert.throws(() => rt.assertTeamWriteLease(lease), { code: 'ELOCKLOST' })

  fs.rmSync(join(home, 'state.lock'))
  await rt.refresh()
  assert.equal(rt.teamWriteAccess(), 'locked')
  assert.throws(() => rt.assertTeamWriteLease(lease), { code: 'ELOCKLOST' })
  const next = rt.teamWriteLease()
  assert.equal(next.access, 'locked')
  assert.notEqual(next.serial, lease.serial)
  assert.doesNotThrow(() => rt.assertTeamWriteLease(next))
})

test('an unusable state lock warns and keeps the team saving', async (t) => {
  const { rt, home, statePath, warnings } = runtime(t)
  const lockPath = join(home, 'state.lock')
  const restoreLink = patchSync('linkSync', originalLink => (existingPath, newPath, ...args) => {
    if (newPath === lockPath) throw Object.assign(new Error('synthetic lock failure'), { code: 'EACCES' })
    return originalLink(existingPath, newPath, ...args)
  })
  const restoreOpen = patchSync('openSync', originalOpen => (path, ...args) => {
    if (path === lockPath) throw Object.assign(new Error('synthetic lock failure'), { code: 'EACCES' })
    return originalOpen(path, ...args)
  })
  try {
    await rt.load()
    assert.equal(rt.readOnly(), undefined)
    assert.equal(warnings.filter(([template]) => template.includes('cannot lock')).length, 1)
    const lease = rt.teamWriteLease()
    assert.equal(lease.access, 'unlocked')
    assert.doesNotThrow(() => rt.assertTeamWriteLease(lease))
    rt.state.prefs.marker = 'saved without a lock'
    await rt.save()
    await rt.refresh()
    assert.equal(rt.state.prefs.marker, 'saved without a lock')
    assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).prefs.marker, 'saved without a lock')
  } finally {
    restoreOpen()
    restoreLink()
  }
})

test('a queued save rejects after another host takes the lock', async (t) => {
  const { rt, home, statePath } = runtime(t)
  await rt.load()
  await rt.save()
  let entered
  let unblock
  const atMkdir = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { unblock = resolve })
  let paused = false
  const restore = patch('mkdir', originalMkdir => async (path, ...args) => {
    if (path === home && !paused) {
      paused = true
      entered()
      await gate
    }
    return originalMkdir(path, ...args)
  })
  try {
    rt.state.prefs.marker = 'old owner'
    const active = rt.save()
    await atMkdir
    const queued = rt.save()
    fs.writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'new-owner' }))
    const ownerState = JSON.stringify({ version: 1, revision: 900, prefs: { marker: 'new owner' } })
    fs.writeFileSync(statePath, ownerState)
    unblock()
    await assert.rejects(active, { code: 'ELOCKLOST' })
    await assert.rejects(queued, { code: 'ELOCKLOST' })
    assert.equal(fs.readFileSync(statePath, 'utf8'), ownerState)
    assert.equal(JSON.parse(fs.readFileSync(join(home, 'state.lock'), 'utf8')).token, 'new-owner')
  } finally {
    unblock()
    restore()
  }
})

test('a read-only host resolves awaited saves without writing', async (t) => {
  const { rt, home, statePath } = runtime(t)
  await rt.load()
  await rt.save()
  fs.writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'new-owner' }))
  const ownerState = JSON.stringify({ version: 1, revision: 900, prefs: { marker: 'new owner' } })
  fs.writeFileSync(statePath, ownerState)
  await rt.refresh()
  assert.match(rt.readOnly(), /another dsh/)
  rt.state.prefs.marker = 'not saved'
  await rt.save()
  assert.equal(fs.readFileSync(statePath, 'utf8'), ownerState)
})

test('dispose waits for a pending save and prevents later writes', async (t) => {
  const { rt, home, statePath, dispose } = runtime(t)
  await rt.load()
  await rt.save()
  let entered
  let unblock
  const atRename = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { unblock = resolve })
  const restore = patch('rename', originalRename => async (from, to) => {
    if (to === statePath) {
      entered()
      await gate
    }
    return originalRename(from, to)
  })
  try {
    rt.state.prefs.marker = 'pending save'
    const pending = rt.save()
    await atRename
    const disposing = dispose()
    assert.equal(fs.existsSync(join(home, 'state.lock')), true)
    const revision = rt.state.revision
    const afterDispose = rt.save()
    assert.equal(rt.state.revision, revision)
    unblock()
    await pending
    await disposing
    await afterDispose
    assert.equal(fs.existsSync(join(home, 'state.lock')), false)
    const saved = fs.readFileSync(statePath, 'utf8')
    await rt.save()
    assert.equal(rt.state.revision, revision)
    assert.equal(fs.readFileSync(statePath, 'utf8'), saved)
  } finally {
    unblock()
    restore()
  }
})

// #715: a model that quotes the Bot's name must find it, like findRooms does.
test('findBot unquotes a Bot ref before matching the name', async (t) => {
  const { rt } = runtime(t, {
    version: 1,
    mainBotIds: [],
    bots: {
      a1: { id: 'a1', name: 'Ada' },
      s2: { id: 's2', name: 'Sun Tzu' },
    },
    rooms: {},
  })
  await rt.load()
  for (const ref of ['Ada', 'ada', ' @Ada ', '"Ada"', "'Ada'", '“Ada”', '「Ada」']) {
    assert.equal(rt.findBot(ref)?.id, 'a1', ref)
  }
  assert.equal(rt.findBot('“Sun Tzu”')?.id, 's2')
  // An id still resolves itself; an unknown name still misses.
  assert.equal(rt.findBot('a1')?.id, 'a1')
  assert.equal(rt.findBot('"Nobody"'), undefined)
  assert.equal(rt.findBot(undefined), undefined)
})

test('indexSessions normalizes missing ids, empty sessionId, switched segments, openParts, and group sessions', async (t) => {
  const { rt } = runtime(t, {
    version: 1,
    mainBotIds: ['main'],
    bots: {
      main: { id: 'main', name: 'Chief', main: true },
      'empty-sid': { id: 'empty-sid', name: 'Empty', sessionId: '' },
      noId: { name: 'NoId', sessionId: '' },
      coder: {
        id: 'coder',
        name: 'Coder',
        sessionId: 'sess-coder-2',
        segments: [null, {}, { sessionId: '' }, { sessionId: 'sess-coder-1', workDir: '/a' }],
        openParts: [
          { sessionId: '' },
          { sessionId: 'sess-coder-open', segments: [{ sessionId: '' }, { sessionId: 'sess-coder-open-old' }] },
        ],
      },
    },
    rooms: {
      r1: {
        id: 'r1',
        name: 'SecRoom',
        sessionId: '',
        members: ['main', 'coder'],
        sessions: { main: 'grp-main-1', bad: '' },
        segments: { coder: [{ sessionId: '' }, { sessionId: 'grp-coder-old' }] },
        parts: [{ sessionId: '' }, { sessionId: 'room-old' }],
      },
    },
  })
  await rt.load()
  assert.equal(rt.chatOf('main'), 'main')
  assert.equal(rt.chatOf('empty-sid'), 'empty-sid')
  assert.equal(rt.chatOf('noId'), 'noId')
  assert.equal(rt.selfOf('main'), 'main')
  assert.equal(rt.selfOf('empty-sid'), 'empty-sid')
  assert.equal(rt.selfOf('noId'), 'noId')
  assert.equal(rt.selfOf('sess-coder-2'), 'coder')
  assert.equal(rt.selfOf('sess-coder-1'), 'coder')
  assert.equal(rt.selfOf('sess-coder-open'), 'coder')
  assert.equal(rt.selfOf('sess-coder-open-old'), 'coder')
  assert.equal(rt.selfOf('grp-main-1'), 'main')
  assert.equal(rt.selfOf('grp-coder-old'), 'coder')
  assert.equal(rt.roomOf('r1')?.id, 'r1')
  assert.equal(rt.selfOf(''), undefined)
  assert.equal(rt.selfOf(undefined), undefined)
  assert.equal(rt.roomOf(''), undefined)
})

test('a required save rejects with ELOCKLOST when reclaiming a lock adopts a changed file', async (t) => {
  const { rt, home, statePath } = runtime(t, {
    version: 1,
    revision: 1,
    views: { s1: { id: 'v1', kind: 'publish-issue' } },
  })
  await rt.load()
  assert.equal(rt.state.views.s1?.id, 'v1')

  fs.writeFileSync(statePath, JSON.stringify({
    version: 1,
    revision: 2,
    views: { s1: { id: 'v1', kind: 'publish-issue' } },
  }) + '\n  ')
  fs.unlinkSync(join(home, 'state.lock'))

  delete rt.state.views.s1
  await assert.rejects(
    () => rt.save({ required: true }),
    (error) => error?.code === 'ELOCKLOST',
  )
  await rt.refresh()
  const disk = JSON.parse(fs.readFileSync(statePath, 'utf8'))
  assert.equal(disk.revision, 2)
  assert.equal(disk.views.s1?.id, 'v1')
})

test('shutdown drains await async subsystems, then close coordination.sqlite, then release state.lock in both LIFO and FIFO orders', async (t) => {
  const { install: installCoordDb } = await import('../src/host/coordination-db.js')

  for (const order of ['lifo', 'fifo']) {
    const home = fs.mkdtempSync(join(tmpdir(), `ds-bot-store-drain-${order}-`))
    const statePath = join(home, 'state.json')
    const lockPath = join(home, 'state.lock')
    const disposers = []
    const ctx = {
      logger: { warn: () => {} },
      provide: () => {},
      effect(execute) {
        const dispose = execute()
        if (typeof dispose === 'function') disposers.push(dispose)
      },
    }
    const rt = {
      ctx,
      home,
      statePath,
      autoRoomName: () => 'Room',
      retitleRoom: async () => {},
      warn: () => {},
    }
    install(rt)
    installCoordDb(rt)
    t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

    await rt.load()
    const db = rt.coordDb
    assert.ok(db && !db.isClosed(), `${order}: coordination.sqlite opened before shutdown`)
    assert.equal(fs.existsSync(lockPath), true, `${order}: state.lock held before shutdown`)

    const gate = Promise.withResolvers()
    const timeline = []
    let skippedCalled = false
    const offSkipped = rt.registerShutdownDrain(() => { skippedCalled = true })
    offSkipped()

    rt.registerShutdownDrain(async () => {
      timeline.push('drain:start')
      await gate.promise
      timeline.push(`drain:end:dbOpen=${!db.isClosed()}:lockHeld=${fs.existsSync(lockPath)}`)
    })
    rt.registerShutdownDrain(() => {
      timeline.push(`storage:check:lockHeld=${fs.existsSync(lockPath)}`)
    }, { phase: 'storage' })

    const ordered = order === 'lifo' ? disposers.splice(0).reverse() : disposers.splice(0)
    const shuttingDown = Promise.all(ordered.map(fn => fn()))

    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(db.isClosed(), false, `${order}: coordination.sqlite must stay open while async drain is running`)
    assert.equal(fs.existsSync(lockPath), true, `${order}: state.lock must stay held while async drain is running`)

    gate.resolve()
    await shuttingDown

    assert.equal(skippedCalled, false, `${order}: unregistered drain is not invoked`)
    assert.equal(db.isClosed(), true, `${order}: coordination.sqlite closes before shutdown finishes`)
    assert.equal(fs.existsSync(lockPath), false, `${order}: state.lock releases after storage close`)
    assert.deepEqual(timeline, [
      'drain:start',
      'drain:end:dbOpen=true:lockHeld=true',
      'storage:check:lockHeld=true',
    ])
  }
})

test('shutdown drains enforce bounded safety timeout and tolerate rejecting drains without leaking rejections', async (t) => {
  const { install: installCoordDb } = await import('../src/host/coordination-db.js')
  const leaks = []
  const onRejection = (error) => { leaks.push(error) }
  process.on('unhandledRejection', onRejection)
  t.after(() => process.off('unhandledRejection', onRejection))

  const home = fs.mkdtempSync(join(tmpdir(), 'ds-bot-store-drain-timeout-'))
  const statePath = join(home, 'state.json')
  const lockPath = join(home, 'state.lock')
  const warnings = []
  const disposers = []
  const ctx = {
    logger: { warn: (...args) => warnings.push(args) },
    provide: () => {},
    effect(execute) {
      const dispose = execute()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  }
  const rt = {
    ctx,
    home,
    statePath,
    autoRoomName: () => 'Room',
    retitleRoom: async () => {},
    warn: (...args) => warnings.push(args),
  }
  install(rt, { shutdownDrainTimeoutMs: 60 })
  installCoordDb(rt)
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  await rt.load()
  const db = rt.coordDb
  assert.equal(fs.existsSync(lockPath), true)

  rt.registerShutdownDrain(() => new Promise(() => {}))
  rt.registerShutdownDrain(() => Promise.reject(new Error('drain boom')))
  rt.registerShutdownDrain(() => { throw new Error('sync drain boom') })

  const startedAt = Date.now()
  await Promise.all(disposers.splice(0).reverse().map(fn => fn()))
  const elapsedMs = Date.now() - startedAt

  assert.ok(elapsedMs < 2_000, `hung drain must time out quickly, took ${elapsedMs}ms`)
  assert.equal(db.isClosed(), true, 'coordination.sqlite still closes after drain timeout')
  assert.equal(fs.existsSync(lockPath), false, 'state.lock still releases after drain timeout')
  assert.ok(warnings.some(args => String(args[0]).includes('timed out')), 'drain timeout logs a warning')
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.deepEqual(leaks, [], 'no unhandledRejection from failing drains')
})

test('store subscription registries preserve order, isolate sync/async errors, support idempotent unsubscribe, and clear on dispose', async (t) => {
  const { rt, warnings, dispose } = runtime(t, {
    version: 1,
    revision: 1,
    whaleStored: true,
    localRoutesMoved: true,
    capabilities: { items: {} },
    bots: { b1: { id: 'b1', name: 'Chief', sessionId: 'b1', capabilities: [], packs: [] } },
    rooms: {
      r1: {
        id: 'r1',
        name: 'Ops',
        named: true,
        mode: 'everyone',
        admin: null,
        notice: '',
        members: ['b1'],
        sessions: { b1: 'g-live' },
        segments: { b1: [{ sessionId: 'g-seg-1' }] },
      },
    },
  })
  rt.ctx.workspaceRegistry = { archiveSession: async () => {} }

  // 1. onStoreSync: ordered, sync + async error isolated, idempotent unsubscribe.
  const syncOrder = []
  const offSync1 = rt.onStoreSync((info) => { syncOrder.push(`a:${info.reason}`) })
  const offSyncThrow = rt.onStoreSync(() => { throw new Error('sync boom') })
  const offSyncAsync = rt.onStoreSync(() => Promise.reject(new Error('async boom')))
  const offSync2 = rt.onStoreSync((info) => { syncOrder.push(`b:${info.reason}`) })
  // Non-function registrations return harmless no-op disposers.
  assert.doesNotThrow(() => rt.onStoreSync(null)())

  // 2. onSessionsIndexed: ordered, error isolated.
  const indexedOrder = []
  const offIdx1 = rt.onSessionsIndexed(() => { indexedOrder.push('idx-1') })
  const offIdxThrow = rt.onSessionsIndexed(() => { throw new Error('index boom') })
  const offIdx2 = rt.onSessionsIndexed(() => { indexedOrder.push('idx-2') })

  await rt.load()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(syncOrder, ['a:load', 'b:load'])
  assert.deepEqual(indexedOrder, ['idx-1', 'idx-2'])
  assert.ok(warnings.some(args => args[1] === 'store sync' && String(args[2]).includes('sync boom')))
  assert.ok(warnings.some(args => args[1] === 'store sync' && String(args[2]).includes('async boom')))
  assert.ok(warnings.some(args => args[1] === 'sessions indexed' && String(args[2]).includes('index boom')))

  // Unsubscribe is idempotent and stops further delivery.
  offSync1()
  offSync1()
  offSyncThrow()
  offSyncAsync()
  offSync2()
  offIdx1()
  offIdxThrow()
  offIdx2()
  indexedOrder.length = 0
  await rt.save()
  assert.deepEqual(indexedOrder, [])

  // 3. onCardClosed: ordered, error isolated, unsubscribable, and still records closedCards.
  const closedEvents = []
  const offCard1 = rt.onCardClosed(({ sessionId, card, outcome }) => { closedEvents.push(['c1', sessionId, card.id, outcome]) })
  const offCardThrow = rt.onCardClosed(() => { throw new Error('card boom') })
  const offCard2 = rt.onCardClosed(({ sessionId, card, outcome }) => { closedEvents.push(['c2', sessionId, card.id, outcome]) })
  rt.closeCard('b1', { id: 'card-1', callId: 'call-1', callSeq: 7 }, 'dismissed', { source: 'ui' })
  assert.deepEqual(closedEvents, [
    ['c1', 'b1', 'card-1', 'dismissed'],
    ['c2', 'b1', 'card-1', 'dismissed'],
  ])
  assert.equal(rt.state.closedCards.b1['call-1'], 'dismissed')
  assert.equal(rt.state.closedCardSeqs.b1['call-1@7'], 'dismissed')
  offCard1()
  offCardThrow()
  offCard2()
  closedEvents.length = 0
  rt.closeCard('b1', { id: 'card-2' }, 'replied')
  assert.deepEqual(closedEvents, [])

  // 4. onRoomMemberDropped (before & after phases) + onSessionForgotten ordering & ownership invariants.
  const dropTrace = []
  const offBefore = rt.onRoomMemberDropped(({ roomId, botId, sessionId, sessionIds, reason }) => {
    dropTrace.push(['before', reason, roomId, botId, sessionId, sessionIds, rt.groupOwners.has(sessionId)])
  })
  const offAfter = rt.onRoomMemberDropped(({ roomId, botId, sessionId, reason }) => {
    dropTrace.push(['after', reason, roomId, botId, sessionId, rt.groupOwners.has(sessionId), rt.state.rooms[roomId].sessions[botId]])
  }, { after: true })
  const offForgotten = rt.onSessionForgotten((sid, meta) => {
    dropTrace.push(['forgotten', sid, meta.roomId, meta.botId, meta.segment])
  })

  await rt.dropGroupSession(rt.state.rooms.r1, 'b1')
  assert.deepEqual(dropTrace, [
    ['before', 'drop', 'r1', 'b1', 'g-live', ['g-seg-1', 'g-live'], true],
    ['forgotten', 'g-seg-1', 'r1', 'b1', true],
    ['after', 'drop', 'r1', 'b1', 'g-live', false, undefined],
    ['forgotten', 'g-live', 'r1', 'b1', false],
  ])

  // retireGroupSession fires before + after with reason 'retire', and does NOT fire onSessionForgotten.
  dropTrace.length = 0
  rt.state.rooms.r1.sessions.b1 = 'g-live-2'
  rt.state.rooms.r1.segments = { b1: [{ sessionId: 'g-seg-2' }] }
  await rt.save()
  rt.retireGroupSession(rt.state.rooms.r1, 'b1')
  assert.deepEqual(dropTrace, [
    ['before', 'retire', 'r1', 'b1', 'g-live-2', ['g-live-2', 'g-seg-2'], true],
    ['after', 'retire', 'r1', 'b1', 'g-live-2', false, undefined],
  ])

  // 5. Dispose clears all registries so subsequent emits do not invoke stale subscribers.
  let afterDisposeCalls = 0
  rt.onCardClosed(() => { afterDisposeCalls += 1 })
  await dispose()
  rt.closeCard('b1', { id: 'card-3' }, 'dismissed')
  assert.equal(afterDisposeCalls, 0)
  offBefore()
  offAfter()
  offForgotten()
})

test('store migration hooks, part retirement hooks, and onBeforeLockRelease run in contract order', async (t) => {
  const longText = 'x'.repeat(2000)
  const { rt, home, dispose } = runtime(t, {
    version: 1,
    revision: 1,
    whaleStored: true,
    localRoutesMoved: true,
    bots: {
      b1: { id: 'b1', name: 'Chief', sessionId: 'b1-now', openParts: [{ sessionId: 'b1-old', startedAt: 10 }] },
      b2: { id: 'b2', name: 'Writer', sessionId: 'b2' },
    },
    rooms: {
      r1: { id: 'r1', name: 'Old Auto', members: ['b1', 'b2'], log: [{ seq: 1, text: 'hello' }] },
    },
    exchanges: [{ id: 'ex1', from: 'b1', to: 'b2', text: longText }],
  })
  const archived = []
  rt.ctx.workspaceRegistry = {
    archiveSession: async (sid) => { archived.push(sid) },
  }

  const events = []
  const offAdoptMig = rt.registerAdoptMigration(({ state, writer }) => {
    events.push(`adopt-mig:writer=${writer}:exLen=${state.exchanges[0]?.text?.length}`)
    state.rooms.r1.migratedMarker = true
    return true
  })
  const offStorageMig = rt.registerStorageMigration('legacy-exchanges', async () => {
    events.push(`storage-mig:exLen=${rt.state.exchanges[0]?.text?.length}`)
    rt.state.exchanges = []
    return true
  }, { preservesLegacyExchanges: true })
  const offStoreLoaded = rt.onStoreLoaded(({ readOnly, staleRooms }) => {
    events.push(`onStoreLoaded:ro=${readOnly}:stale=${staleRooms.map(r => `${r.id}:${r.name}`).join(',')}`)
  })
  const offRetire = rt.registerPartRetirementHook({
    isPending: () => false,
    prepare: async (fromId, toId) => {
      events.push(`retire-prepare:${fromId}->${toId}`)
      return async () => { events.push(`retire-finish:${fromId}`) }
    },
  })

  // Early rt.load() caller (e.g. connectors.js) resolves on baseLoad() even if an async
  // hydration hook registers via rt.onLoad() afterwards; onStoreLoaded must NOT populate
  // loadHooks and force early callers to wait for later async hydration hooks.
  const earlyLoad = rt.load()
  let releaseLateHydration
  const lateHydrationGate = new Promise((resolve) => { releaseLateHydration = resolve })
  const offLateHydration = rt.onLoad(async () => {
    await lateHydrationGate
    events.push('late-hydration-done')
  })
  await earlyLoad
  assert.ok(!events.includes('late-hydration-done'), 'early rt.load() must not block on late onLoad hydration hooks when only onStoreLoaded was registered')
  releaseLateHydration()
  await rt.load()
  assert.ok(events.includes('late-hydration-done'))
  await rt.retireParts()

  // Legacy exchange text was preserved intact through adopt for storage migration.
  assert.equal(events[0], `adopt-mig:writer=true:exLen=${longText.length}`)
  assert.equal(events[1], `storage-mig:exLen=${longText.length}`)
  assert.equal(rt.state.rooms.r1.migratedMarker, true)
  assert.equal(rt.state.rooms.r1.name, 'You, Chief, Writer')
  assert.ok(events.includes('onStoreLoaded:ro=false:stale=r1:You, Chief, Writer'))
  assert.deepEqual(archived, ['b1-old'])
  const prepIdx = events.indexOf('retire-prepare:b1-old->b1-now')
  const finIdx = events.indexOf('retire-finish:b1-old')
  assert.ok(prepIdx >= 0 && finIdx > prepIdx, `expected prepare before finish: ${JSON.stringify(events)}`)

  // onBeforeLockRelease hooks are awaited BEFORE state.lock is released on dispose.
  let releaseHook
  const hookGate = new Promise((resolve) => { releaseHook = resolve })
  let lockExistedDuringHook = false
  rt.onBeforeLockRelease(async () => {
    lockExistedDuringHook = fs.existsSync(join(home, 'state.lock'))
    await hookGate
    events.push('before-lock-release-done')
  })
  // A throwing hook must not prevent lock release.
  rt.onBeforeLockRelease(() => { throw new Error('lock hook boom') })
  const disposing = dispose()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(lockExistedDuringHook, true, 'state.lock must still be held while beforeLockRelease hooks run')
  assert.equal(fs.existsSync(join(home, 'state.lock')), true, 'state.lock must wait for pending beforeLockRelease hook')
  releaseHook()
  await disposing
  assert.equal(fs.existsSync(join(home, 'state.lock')), false, 'state.lock must be released once hooks settle')
  assert.ok(events.includes('before-lock-release-done'))

  offAdoptMig()
  offStorageMig()
  offStoreLoaded()
  offLateHydration()
  offRetire()
})

test('shutdown keeps state.lock held until an in-flight state publish settles even when business drain times out', async (t) => {
  const home = fs.mkdtempSync(join(tmpdir(), 'ds-bot-store-publish-barrier-'))
  const statePath = join(home, 'state.json')
  const lockPath = join(home, 'state.lock')
  const warnings = []
  const disposers = []
  const ctx = {
    logger: { warn: (...args) => warnings.push(args) },
    provide: () => {},
    workspaceRegistry: { archiveSession: async () => {} },
    effect(execute) {
      const dispose = execute()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  }
  const rt = {
    ctx,
    home,
    statePath,
    autoRoomName: () => 'Room',
    retitleRoom: async () => {},
    warn: (...args) => warnings.push(args),
  }
  install(rt, { shutdownDrainTimeoutMs: 40 })
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  await rt.load()
  assert.equal(fs.existsSync(lockPath), true)

  const slowWrite = rt.save({
    stage: () => {
      rt.state.publishBarrierMarker = 'v1'
      return () => { delete rt.state.publishBarrierMarker }
    },
    commit: () => { rt.state.publishBarrierMarker = 'v1' },
  })
  await slowWrite
  rt.state.bots.b1 = { id: 'b1', name: 'Chief', sessionId: 'b1-now' }
  rt.state.retiredParts = [{ sessionId: 'b1-old', botId: 'b1' }]
  let releaseRetire
  const retireGate = new Promise((resolve) => { releaseRetire = resolve })
  let retireEntered
  const retireEnteredPromise = new Promise((resolve) => { retireEntered = resolve })
  rt.registerPartRetirementHook({
    isPending: () => false,
    prepare: async () => {
      retireEntered()
      await retireGate
      return async () => {}
    },
  })
  const retiringRun = rt.retireParts()
  await retireEnteredPromise
  rt.registerShutdownDrain(() => new Promise(() => {}))

  const shuttingDown = Promise.all(disposers.splice(0).reverse().map(fn => fn()))
  // Wait well past the 40ms business drain timeout: state.lock MUST STILL BE HELD because
  // `settleSubmittedWrites` (writing / retiring / sweeping / noteOps) is outside the timeout race!
  await new Promise(resolve => setTimeout(resolve, 110))
  assert.ok(warnings.some(args => String(args[0]).includes('timed out')), 'business drain timed out after 40ms')
  assert.equal(fs.existsSync(lockPath), true, 'state.lock must remain held while submitted store writes/retirements are still in flight')

  releaseRetire()
  await Promise.all([retiringRun, shuttingDown])
  assert.equal(fs.existsSync(lockPath), false, 'state.lock releases only after submitted writes settle')
})
