import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { decryptSecrets, encryptSecrets, isEncryptedSecretsFile, PASSPHRASE_ENV, PASSPHRASE_FILE_ENV } from '../src/host/secrets-crypto.js'
import { fakeContext } from './fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 },
    b2: { id: 'b2', sessionId: 'b2', name: 'Writer', role: 'Writer', instructions: '', createdAt: 2 },
  },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

const PASS = 'correct horse battery staple'
const fresh = () => `t-${randomBytes(12).toString('hex')}`

function start({ home = mkdtempSync(join(tmpdir(), 'ds-bot-secrets-enc-')) } = {}) {
  if (!existsSync(join(home, 'state.json'))) writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const contributors = []
  const shellEnv = {
    register(contributor) {
      const entry = { ...contributor, live: true }
      contributors.push(entry)
      return () => { entry.live = false }
    },
  }
  const ctx = fakeContext({ services: { shellEnv } })
  ctx.sessionController = { resolveAgent: async () => ({ agent: { session: {}, followup: () => {} } }) }
  ctx.sessions = { flush: async () => {} }
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  ctx.llm.stream = () => (async function* () {})()
  let route
  ctx.connection.fetch.register = (options) => { route = options; return () => {} }
  const rt = createRuntime(ctx, { home })
  const call = async (endpoint, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    return response.json()
  }
  const view = async () => {
    const result = await call('state', {})
    assert.equal(result.ok, true, JSON.stringify(result.error))
    return result.value
  }
  const stop = async ({ keep = false } = {}) => {
    await ctx.dispose()
    if (!keep) rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { home, rt, call, view, stop }
}

async function withEnv(vars, run) {
  const saved = {}
  for (const [name, value] of Object.entries(vars)) {
    saved[name] = process.env[name]
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  try {
    return await run()
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

const rawSecrets = home => JSON.parse(readFileSync(join(home, 'secrets.json'), 'utf8'))
const rawText = home => readFileSync(join(home, 'secrets.json'), 'utf8')

test('the envelope hides the values, round-trips, and rejects a wrong passphrase or tampering', () => {
  const payload = { version: 1, secrets: [{ name: 'DEMO_TOKEN', value: fresh(), purpose: '中文用途', scope: 'all' }] }
  const envelope = encryptSecrets(payload, PASS)
  assert.equal(envelope.version, 2)
  assert.equal(envelope.encrypted, true)
  assert.ok(isEncryptedSecretsFile(envelope))
  const text = JSON.stringify(envelope)
  assert.equal(text.includes(payload.secrets[0].value), false)
  assert.equal(text.includes('DEMO_TOKEN'), false)
  assert.deepEqual(decryptSecrets(envelope, PASS), payload)

  assert.throws(() => decryptSecrets(envelope, 'wrong passphrase'), error => error.code === 'secrets/passphrase')
  const tampered = { ...envelope, ciphertext: `${envelope.ciphertext.slice(0, -8)}AAAA` }
  assert.throws(() => decryptSecrets(tampered, PASS), error => error.code === 'secrets/passphrase')
  const noTag = { ...envelope, tag: Buffer.alloc(0).toString('base64') }
  assert.throws(() => decryptSecrets(noTag, PASS), error => error.code === 'secrets/format')
  // A file asking for an absurd key cost is refused instead of wedging startup.
  const costly = { ...envelope, kdf: { ...envelope.kdf, N: 1 << 22 } }
  assert.throws(() => decryptSecrets(costly, PASS), error => error.code === 'secrets/format')
  assert.throws(() => encryptSecrets(payload, 'short'))
})

test('plaintext is still the default, and encrypting rewrites the same file as a locked envelope', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-secrets-enc-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const first = start({ home })
  const secret = fresh()
  const saved = await first.call('secret-set', { name: 'DEMO_TOKEN', value: secret })
  assert.equal(saved.ok, true)
  assert.equal((await first.view()).secretStore.mode, 'plaintext')
  assert.equal(rawSecrets(home).secrets[0].value, secret)

  const short = await first.call('secret-encrypt', { passphrase: 'short' })
  assert.equal(short.ok, false)
  assert.match(short.error.message, /at least 8/)
  const turned = await first.call('secret-encrypt', { passphrase: PASS })
  assert.equal(turned.ok, true, JSON.stringify(turned.error))
  assert.deepEqual(turned.value, { mode: 'encrypted', locked: false, source: 'user' })
  // The same file is now an envelope: no key name, no value, no purpose in the clear.
  const envelope = rawSecrets(home)
  assert.equal(envelope.version, 2)
  assert.equal(envelope.encrypted, true)
  assert.equal(rawText(home).includes(secret), false)
  assert.equal(rawText(home).includes('DEMO_TOKEN'), false)
  assert.equal(readFileSync(join(home, 'state.json'), 'utf8').includes(PASS), false)
  assert.equal(first.rt.secretValue('DEMO_TOKEN'), secret)
  assert.deepEqual((await first.view()).secrets.map(entry => entry.name), ['DEMO_TOKEN'])
  await first.stop({ keep: true })
})

test('a restart with no passphrase stays locked with a clear state, and the unlocked restart sees the keys', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-secrets-enc-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const secret = fresh()
  const first = start({ home })
  await first.call('secret-set', { name: 'DEMO_TOKEN', value: secret })
  assert.equal((await first.call('secret-encrypt', { passphrase: PASS })).ok, true)
  await first.stop({ keep: true })

  // No passphrase anywhere: locked, empty list, and writes are refused with the way out.
  const locked = await withEnv({ [PASSPHRASE_ENV]: undefined, [PASSPHRASE_FILE_ENV]: undefined }, async () => {
    const host = start({ home })
    const view = await host.view()
    assert.deepEqual(view.secretStore, { mode: 'encrypted', locked: true, source: null, reason: 'missing-passphrase' })
    assert.deepEqual(view.secrets, [])
    assert.equal(host.rt.secretValue('DEMO_TOKEN'), undefined)
    const refused = await host.call('secret-set', { name: 'DEMO_TOKEN', value: fresh() })
    assert.equal(refused.ok, false)
    assert.match(refused.error.message, /locked/)
    const wrong = await host.call('secret-unlock', { passphrase: 'not the passphrase' })
    assert.equal(wrong.ok, false)
    assert.match(wrong.error.message, /passphrase|unlock/i)
    return host
  })

  // The same process can unlock with the typed passphrase; the file is unchanged.
  const unlocked = await locked.call('secret-unlock', { passphrase: PASS })
  assert.equal(unlocked.ok, true, JSON.stringify(unlocked.error))
  assert.deepEqual(unlocked.value, { mode: 'encrypted', locked: false, source: 'user' })
  assert.equal(locked.rt.secretValue('DEMO_TOKEN'), secret)
  assert.deepEqual((await locked.view()).secrets.map(entry => entry.name), ['DEMO_TOKEN'])
  await locked.stop({ keep: true })

  // An unattended start takes it from the environment and says it did.
  const envHost = await withEnv({ [PASSPHRASE_ENV]: PASS }, async () => {
    const host = start({ home })
    const view = await host.view()
    assert.deepEqual(view.secretStore, { mode: 'encrypted', locked: false, source: 'env' })
    assert.equal(host.rt.secretValue('DEMO_TOKEN'), secret)
    return host
  })
  await envHost.stop({ keep: true })

  // A wrong environment passphrase locks it and says which source failed.
  const wrongHost = await withEnv({ [PASSPHRASE_ENV]: 'wrong passphrase' }, async () => {
    const host = start({ home })
    const view = await host.view()
    assert.equal(view.secretStore.locked, true)
    assert.equal(view.secretStore.reason, 'wrong-passphrase')
    return host
  })
  await wrongHost.stop({ keep: true })

  // A passphrase file works the same way and reports its source.
  const passFile = join(home, 'passphrase.txt')
  writeFileSync(passFile, `${PASS}\n`, { mode: 0o600 })
  const fileHost = await withEnv({ [PASSPHRASE_ENV]: undefined, [PASSPHRASE_FILE_ENV]: passFile }, async () => {
    const host = start({ home })
    assert.equal((await host.view()).secretStore.source, 'file')
    assert.equal(host.rt.secretValue('DEMO_TOKEN'), secret)
    return host
  })
  await fileHost.stop({ keep: true })

  // An unreadable passphrase file keeps the store locked and names the source.
  const brokenSource = await withEnv({ [PASSPHRASE_ENV]: undefined, [PASSPHRASE_FILE_ENV]: join(home, 'missing.txt') }, async () => {
    const host = start({ home })
    assert.deepEqual((await host.view()).secretStore, { mode: 'encrypted', locked: true, source: null, reason: 'passphrase-source' })
    return host
  })
  await brokenSource.stop({ keep: true })
})

test('turning encryption off writes the plaintext file back, without losing a key', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-secrets-enc-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const secret = fresh()
  const first = start({ home })
  await first.call('secret-set', { name: 'DEMO_TOKEN', value: secret, purpose: 'p' })
  await first.call('secret-encrypt', { passphrase: PASS })
  const refused = await first.call('secret-decrypt', { passphrase: 'wrong passphrase' })
  assert.equal(refused.ok, false)
  assert.equal((await first.view()).secretStore.mode, 'encrypted')
  assert.equal(first.rt.secretValue('DEMO_TOKEN'), secret)

  const off = await first.call('secret-decrypt', { passphrase: PASS })
  assert.equal(off.ok, true, JSON.stringify(off.error))
  assert.deepEqual(off.value, { mode: 'plaintext', locked: false, source: null })
  const plain = rawSecrets(home)
  assert.equal(plain.version, 1)
  assert.equal(plain.secrets[0].value, secret)
  assert.equal(rawText(home).includes('encrypted'), false)
  await first.stop({ keep: true })

  // The rollback survives a restart with no passphrase at all.
  const plainHost = await withEnv({ [PASSPHRASE_ENV]: undefined, [PASSPHRASE_FILE_ENV]: undefined }, async () => {
    const host = start({ home })
    assert.equal((await host.view()).secretStore.mode, 'plaintext')
    assert.equal(host.rt.secretValue('DEMO_TOKEN'), secret)
    return host
  })
  await plainHost.stop({ keep: true })
})

test('a locked store can be rolled back with its passphrase', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-secrets-enc-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const secret = fresh()
  const first = start({ home })
  await first.call('secret-set', { name: 'DEMO_TOKEN', value: secret })
  await first.call('secret-encrypt', { passphrase: PASS })
  await first.stop({ keep: true })

  const host = await withEnv({ [PASSPHRASE_ENV]: undefined, [PASSPHRASE_FILE_ENV]: undefined }, async () => start({ home }))
  assert.equal((await host.view()).secretStore.locked, true)
  const off = await host.call('secret-decrypt', { passphrase: PASS })
  assert.equal(off.ok, true, JSON.stringify(off.error))
  assert.equal(rawSecrets(home).secrets[0].value, secret)
  assert.equal(host.rt.secretValue('DEMO_TOKEN'), secret)
  await host.stop({ keep: true })
})


test('decrypt and set serialize whole mutations without restoring an older token', async () => {
  const host = start()
  try {
    assert.equal((await host.call('secret-set', { name: 'DEMO_TOKEN', value: 'old-test-value', scope: 'all' })).ok, true)
    assert.equal((await host.call('secret-encrypt', { passphrase: PASS })).ok, true)
    const results = await Promise.all([
      host.call('secret-decrypt', { passphrase: PASS }),
      host.call('secret-set', { name: 'DEMO_TOKEN', value: 'new-test-value', scope: 'all' }),
    ])
    assert.ok(results.every(r => r.ok), JSON.stringify(results))
    assert.equal(rawSecrets(host.home).secrets.find(s => s.name === 'DEMO_TOKEN').value, 'new-test-value')
  } finally { await host.stop() }
})

test('an unsupported encrypted envelope stays locked and cannot be overwritten as plaintext', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-future-secrets-'))
  const envelope = { ...encryptSecrets({ version: 1, secrets: [] }, PASS), version: 999 }
  writeFileSync(join(home, 'secrets.json'), JSON.stringify(envelope))
  const host = start({ home })
  try {
    assert.equal((await host.view()).secretStore.locked, true)
    assert.equal((await host.call('secret-set', { name: 'DEMO_TOKEN', value: 'new-test-value' })).ok, false)
    assert.deepEqual(rawSecrets(home), envelope)
  } finally { await host.stop() }
})


test('a reading window can unlock locally and incremental polls include the unlocked metadata', async () => {
  const owner = start()
  let reader
  try {
    await owner.call('secret-set', { name: 'DEMO_TOKEN', value: 'test-secret-value' })
    await owner.call('secret-encrypt', { passphrase: PASS })
    await owner.stop({ keep: true })
    writeFileSync(join(owner.home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-process' }))
    reader = start({ home: owner.home })
    const before = await reader.view()
    assert.equal(before.secretStore.locked, true)
    assert.ok(reader.rt.readOnly())
    const disk = rawText(owner.home)
    assert.equal((await reader.call('secret-unlock', { passphrase: PASS })).ok, true)
    const poll = await reader.call('state', { since: before.revision, live: before.liveKey })
    assert.equal(poll.ok, true)
    assert.equal(poll.value.unchanged, true)
    assert.equal(poll.value.secretStore.locked, false)
    assert.ok(poll.value.secrets.some(item => item.name === 'DEMO_TOKEN'))
    assert.equal(rawText(owner.home), disk)
    assert.equal((await reader.call('secret-set', { name: 'OTHER_TOKEN', value: 'test-other-value' })).error.code, 'bot/read-only')
  } finally {
    if (reader) await reader.stop({ keep: true })
    await owner.stop()
  }
})

test('request_secret rotate: true updates encrypted secrets.json without leaking plaintext, and cancel keeps encrypted value intact', async () => {
  const oldVal = fresh()
  const newVal = fresh()
  const host = start()
  const runTool = (name, args, agentId) => {
    let concluded = false
    const exec = { agent: { id: agentId }, callId: `call-${agentId}-${name}`, concludeTurn: () => { concluded = true } }
    return host.rt.teamTools.find(d => d.name === name).execute(args, exec).then(text => ({ text, concluded }))
  }
  let restarted
  try {
    assert.equal((await host.call('secret-set', { name: 'ROTATE_ENC', value: oldVal, scope: ['b2'] })).ok, true)
    assert.equal((await host.call('secret-encrypt', { passphrase: PASS })).ok, true)
    assert.equal(isEncryptedSecretsFile(rawSecrets(host.home)), true)

    // Cancel path leaves encrypted file and value untouched.
    const cancelAsk = await runTool('request_secret', { name: 'ROTATE_ENC', purpose: 'Try rotate', rotate: true }, 'b2')
    assert.equal(cancelAsk.concluded, true)
    const cancelReq = (await host.view()).secretRequests.b2[0]
    assert.equal(cancelReq.kind, 'replace')
    const diskBeforeCancel = rawText(host.home)
    assert.equal((await host.call('secret-cancel', { requestId: cancelReq.id })).ok, true)
    assert.equal(rawText(host.home), diskBeforeCancel)
    assert.equal(host.rt.secretValue('ROTATE_ENC'), oldVal)

    // Update path writes encrypted ciphertext with new value and preserves scope.
    const updateAsk = await runTool('request_secret', { name: 'ROTATE_ENC', purpose: 'Rotate expired', rotate: true }, 'b2')
    assert.equal(updateAsk.concluded, true)
    const updateReq = (await host.view()).secretRequests.b2.find(r => r.status === 'pending')
    assert.equal(updateReq.kind, 'replace')
    const saved = await host.call('secret-set', { requestId: updateReq.id, value: newVal })
    assert.equal(saved.ok, true, JSON.stringify(saved.error))
    assert.deepEqual(saved.value.scope, ['b2'])
    const raw = rawText(host.home)
    assert.equal(isEncryptedSecretsFile(JSON.parse(raw)), true)
    assert.equal(raw.includes(oldVal), false)
    assert.equal(raw.includes(newVal), false)
    assert.equal(raw.includes('ROTATE_ENC'), false)

    // Restart: locked store refuses rotate: true; unlocking recovers the rotated value.
    const home = host.home
    await host.stop({ keep: true })
    restarted = start({ home })
    const lockedRes = await restarted.rt.teamTools.find(d => d.name === 'request_secret')
      .execute({ name: 'ROTATE_ENC', purpose: 'Locked rotate', rotate: true }, { agent: { id: 'b2' }, callId: 'c-locked', concludeTurn: () => {} })
    assert.match(lockedRes, /locked/i)
    assert.equal((await restarted.call('secret-unlock', { passphrase: PASS })).ok, true)
    assert.equal(restarted.rt.secretValue('ROTATE_ENC'), newVal)
  } finally {
    if (restarted) await restarted.stop()
    else await host.stop()
  }
})

test('secret-unlock and secret-decrypt reconcile pending replace requests without falsely settling authorized keys', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-secrets-enc-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const vRevoke = fresh()
  const vDelete = fresh()
  const vKeep = fresh()
  const secretsFile = join(home, 'secrets.json')
  const writeEnvelope = (entries) => {
    writeFileSync(secretsFile, JSON.stringify(encryptSecrets({ version: 1, secrets: entries }, PASS), null, 2), { mode: 0o600 })
  }
  const askRotate = async (host, name) => {
    const tool = host.rt.teamTools.find(d => d.name === 'request_secret')
    await tool.execute({ name, purpose: `Rotate ${name}`, rotate: true }, { agent: { id: 'b2' }, callId: `c-${name}`, concludeTurn: () => {} })
  }
  const pendingByName = (view, name) => view.secretRequests.b2.find(r => r.name === name)

  // (a) secret-decrypt path with stale envelope on disk.
  const first = start({ home })
  try {
    assert.equal((await first.call('secret-set', { name: 'STALE_REVOKE', value: vRevoke, scope: ['m1', 'b2'] })).ok, true)
    assert.equal((await first.call('secret-set', { name: 'STALE_DELETE', value: vDelete, scope: ['b2'] })).ok, true)
    assert.equal((await first.call('secret-set', { name: 'STALE_KEEP', value: vKeep, scope: ['m1', 'b2'] })).ok, true)
    await askRotate(first, 'STALE_REVOKE')
    await askRotate(first, 'STALE_DELETE')
    await askRotate(first, 'STALE_KEEP')
    assert.equal((await first.call('secret-encrypt', { passphrase: PASS })).ok, true)

    writeEnvelope([
      { name: 'STALE_REVOKE', value: vRevoke, purpose: '', scope: ['m1'], requestedBy: 'm1', createdAt: 1, updatedAt: 2 },
      { name: 'STALE_KEEP', value: vKeep, purpose: '', scope: ['m1', 'b2'], requestedBy: 'm1', createdAt: 1, updatedAt: 2 },
    ])
    // Wrong passphrase must leave pending replace requests untouched.
    assert.equal((await first.call('secret-decrypt', { passphrase: 'wrong passphrase' })).ok, false)
    const afterWrong = await first.view()
    assert.equal(pendingByName(afterWrong, 'STALE_REVOKE').kind, 'replace')
    assert.equal(pendingByName(afterWrong, 'STALE_DELETE').kind, 'replace')

    assert.equal((await first.call('secret-decrypt', { passphrase: PASS })).ok, true)
    const afterDecrypt = await first.view()
    assert.equal(pendingByName(afterDecrypt, 'STALE_REVOKE').kind, 'allow')
    assert.equal(pendingByName(afterDecrypt, 'STALE_REVOKE').status, 'pending')
    assert.equal(pendingByName(afterDecrypt, 'STALE_DELETE').kind, 'fill')
    assert.equal(pendingByName(afterDecrypt, 'STALE_DELETE').status, 'pending')
    assert.equal(pendingByName(afterDecrypt, 'STALE_KEEP').kind, 'replace')
    assert.equal(pendingByName(afterDecrypt, 'STALE_KEEP').status, 'pending')
  } finally {
    await first.stop({ keep: true })
  }

  // (b) secret-unlock path after restarting locked with a stale envelope on disk.
  const second = await withEnv({ [PASSPHRASE_ENV]: undefined, [PASSPHRASE_FILE_ENV]: undefined }, async () => start({ home }))
  try {
    assert.equal((await second.call('secret-set', { name: 'UNLOCK_REVOKE', value: vRevoke, scope: ['m1', 'b2'] })).ok, true)
    assert.equal((await second.call('secret-set', { name: 'UNLOCK_DELETE', value: vDelete, scope: ['b2'] })).ok, true)
    assert.equal((await second.call('secret-set', { name: 'UNLOCK_KEEP', value: vKeep, scope: ['m1', 'b2'] })).ok, true)
    await askRotate(second, 'UNLOCK_REVOKE')
    await askRotate(second, 'UNLOCK_DELETE')
    await askRotate(second, 'UNLOCK_KEEP')
    assert.equal((await second.call('secret-encrypt', { passphrase: PASS })).ok, true)
    writeEnvelope([
      { name: 'UNLOCK_REVOKE', value: vRevoke, purpose: '', scope: ['m1'], requestedBy: 'm1', createdAt: 1, updatedAt: 2 },
      { name: 'UNLOCK_KEEP', value: vKeep, purpose: '', scope: ['m1', 'b2'], requestedBy: 'm1', createdAt: 1, updatedAt: 2 },
    ])
  } finally {
    await second.stop({ keep: true })
  }

  const locked = await withEnv({ [PASSPHRASE_ENV]: undefined, [PASSPHRASE_FILE_ENV]: undefined }, async () => start({ home }))
  try {
    assert.equal((await locked.view()).secretStore.locked, true)
    assert.equal((await locked.call('secret-unlock', { passphrase: PASS })).ok, true)
    const afterUnlock = await locked.view()
    assert.equal(pendingByName(afterUnlock, 'UNLOCK_REVOKE').kind, 'allow')
    assert.equal(pendingByName(afterUnlock, 'UNLOCK_REVOKE').status, 'pending')
    assert.equal(pendingByName(afterUnlock, 'UNLOCK_DELETE').kind, 'fill')
    assert.equal(pendingByName(afterUnlock, 'UNLOCK_DELETE').status, 'pending')
    assert.equal(pendingByName(afterUnlock, 'UNLOCK_KEEP').kind, 'replace')
    assert.equal(pendingByName(afterUnlock, 'UNLOCK_KEEP').status, 'pending')
    const persisted = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).secretRequests.b2
    assert.equal(persisted.find(r => r.name === 'UNLOCK_REVOKE').kind, 'allow')
    assert.equal(persisted.find(r => r.name === 'UNLOCK_DELETE').kind, 'fill')
  } finally {
    await locked.stop({ keep: true })
  }
})
