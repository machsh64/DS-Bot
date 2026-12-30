import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { ShellEnvRegistry } from '@deepseek-ai/dsh-shell-env'
import { createRuntime } from '../index.js'
import { install as installDiagnostics } from '../src/host/diagnostics.js'
import { inject as hostInject, name as hostName } from '../src/host/entry.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { canUse, encodeUrlComponent, ENV_FILE_PREFIX, ENV_PREFIX, install as installSecrets, normalizeName, redactDeep, redactor, SECRET_NAME, secretKeyReferenced } from '../src/host/secrets.js'
import { install as installStore } from '../src/host/store.js'
import { fakeContext } from './fake-ctx.js'

// Test values are random on every run, so a leak can only come from this run.
const fresh = () => `t-${randomBytes(12).toString('hex')}`

function pauseVaultWrite(t, home, { fail = false } = {}) {
  const writeFile = fsPromises.writeFile
  const started = Promise.withResolvers()
  const resume = Promise.withResolvers()
  t.mock.method(fsPromises, 'writeFile', async (path, ...args) => {
    if (String(path).startsWith(join(home, 'secrets.json.'))) {
      started.resolve()
      await resume.promise
      if (fail) throw new Error('Mock vault write failure')
    }
    return writeFile(path, ...args)
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  return { started: started.promise, resume: resume.resolve }
}

test('names are normalized, then checked', () => {
  assert.equal(normalizeName(' github-token '), 'GITHUB_TOKEN')
  assert.equal(normalizeName('$DSH_SECRET_demo_token'), 'DEMO_TOKEN')
  assert.equal(normalizeName('$env:DSH_SECRET_X1'), 'X1')
  assert.ok(SECRET_NAME.test('GITHUB_TOKEN'))
  for (const bad of ['', '1ABC', '_X', 'A'.repeat(65), 'A B', 'Ä']) assert.ok(!SECRET_NAME.test(bad), bad)
})

test('secret variable references stay case-sensitive by default and fold for PowerShell or Windows', () => {
  const key = 'DSH_SECRET_API_KEY'
  assert.equal(secretKeyReferenced('echo $DSH_SECRET_API_KEY', key), true)
  assert.equal(secretKeyReferenced('echo $env:dsh_secret_api_key', key), false)
  assert.equal(secretKeyReferenced('echo $env:dsh_secret_api_key', key, { caseInsensitive: true }), true)
  assert.equal(secretKeyReferenced('echo %dsh_secret_api_key%', key, { caseInsensitive: true }), true)
  assert.equal(secretKeyReferenced('echo %dsh_secret_api_key%', key), false)
  assert.equal(secretKeyReferenced('echo xDSH_SECRET_API_KEY', key, { caseInsensitive: true }), false)
})

test('scope is every Bot or a list', () => {
  assert.ok(canUse({ scope: 'all' }, 'b'))
  assert.ok(canUse({ scope: ['a', 'b'] }, 'b'))
  assert.ok(!canUse({ scope: ['a'] }, 'b'))
  assert.ok(!canUse({ scope: [] }, 'b'))
  assert.ok(!canUse(undefined, 'b'))
  assert.ok(!canUse({ scope: 'all' }, undefined))
})

test('redaction replaces the longest value first, JSON-escaped forms too, and skips short values', () => {
  const long = fresh()
  const inner = long.slice(0, 12)
  const quoted = `${fresh()}"\\x`
  const redact = redactor([{ name: 'INNER', value: inner }, { name: 'LONG', value: long }, { name: 'SHORT', value: 'abc' }, { name: 'Q', value: quoted }])
  assert.equal(redact(`a ${long} b ${inner} c abc`), 'a [secret:LONG] b [secret:INNER] c abc')
  assert.equal(redact(JSON.stringify({ text: quoted })), '{"text":"[secret:Q]"}')
  assert.equal(redact(42), 42)
  const value = { list: ['x', { text: `see ${long}` }], n: 1 }
  const out = redactDeep(value, redact)
  assert.deepEqual(out, { list: ['x', { text: 'see [secret:LONG]' }], n: 1 })
  assert.equal(value.list[1].text, `see ${long}`)
  const clean = { list: ['x'] }
  assert.equal(redactDeep(clean, redact), clean)
})

test('redaction replaces URL-encoded values', () => {
  const value = `${fresh()} /+&?=#'!()* 中文`
  const redact = redactor([{ name: 'TOKEN', value }])
  assert.equal(redact(`https://example.test/mcp?key=${encodeUrlComponent(value)}&mode=1`), 'https://example.test/mcp?key=[secret:TOKEN]&mode=1')
  assert.equal(redact(new URL(`https://example.test/mcp?key=${encodeUrlComponent(value)}`).href), 'https://example.test/mcp?key=[secret:TOKEN]')
  const broken = `${fresh()}\uD800`
  assert.equal(redactor([{ name: 'BROKEN', value: broken }])(`x ${broken}`), 'x [secret:BROKEN]')
})

test('a short key (4 to 7 characters) is replaced only where it stands alone', () => {
  const redact = redactor([{ name: 'PIN', value: '4821' }, { name: 'PW', value: 'cat$1' }, { name: 'SECRET_WORD', value: 'secret' }])
  assert.equal(redact('pin 4821, again "4821"'), 'pin [secret:PIN], again "[secret:PIN]"')
  // Inside a longer number or word it is left alone.
  assert.equal(redact('order 148210 and x4821'), 'order 148210 and x4821')
  assert.equal(redact('login cat$1@host'), 'login [secret:PW]@host')
  assert.equal(redact('concat$12'), 'concat$12')
  // A label already written is not matched again, even when it holds the value.
  assert.equal(redact('secret and 4821'), '[secret:SECRET_WORD] and [secret:PIN]')
  assert.equal(redact('中文4821中文'), '中文4821中文')
})

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', lab: 'deepseek', instructions: '', createdAt: 1 },
    b2: { id: 'b2', sessionId: 'b2', name: 'Writer', role: '写作', lab: 'kimi', instructions: '', createdAt: 2 },
    c3: { id: 'c3', sessionId: 'c3', name: 'Coder', role: '代码', lab: 'deepseek', instructions: '', createdAt: 3 },
  },
  rooms: {
    r1: { id: 'r1', name: 'Team', named: true, members: ['m1', 'b2'], admin: 'm1', mode: 'everyone', notice: '', sessions: { b2: 'g-b2' }, log: [] },
  },
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

let rt
function start({ home = mkdtempSync(join(tmpdir(), 'ds-bot-secrets-')), restart = false } = {}) {
  if (!restart) writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const contributors = []
  const shellEnv = {
    register(contributor) {
      const entry = { ...contributor, live: true }
      contributors.push(entry)
      return () => { entry.live = false }
    },
  }
  const ctx = fakeContext({ services: { shellEnv } })
  const listeners = {}
  const on = ctx.on
  ctx.on = (name, listener, options) => {
    ;(listeners[name] ??= []).push(listener)
    return on(name, listener, options)
  }
  const delivered = []
  ctx.sessionController = {
    resolveAgent: async sessionId => ({ agent: { session: {}, followup: message => delivered.push({ sessionId, text: message.content[0].text, source: message.source }) } }),
  }
  ctx.sessions = { flush: async () => {} }
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  const streamed = []
  ctx.llm.stream = (options) => {
    streamed.push(options)
    return (async function* () {})()
  }
  let route
  ctx.connection.fetch.register = (options) => { route = options; return () => {} }
  rt = createRuntime(ctx, { home })
  const call = async (endpoint, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    return response.json()
  }
  const tool = (name, args, agentId, extra = {}) => {
    let concluded = false
    const exec = { agent: { id: agentId }, callId: `call-${agentId}-${name}`, concludeTurn: () => { concluded = true }, ...extra }
    return rt.teamTools.find(d => d.name === name).execute(args, exec).then(text => ({ text, concluded }))
  }
  const view = async () => {
    const result = await call('state', {})
    assert.equal(result.ok, true, JSON.stringify(result.error))
    return result.value
  }
  const env = (agentId, command = '', name = 'bash', args = {}) => contributors.filter(entry => entry.live).at(-1)?.resolve({ name, agent: { id: agentId, session: { header: { id: agentId } } }, arguments: { command, ...args } }) ?? {}
  const stop = async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) }
  return { ctx, home, rt, call, tool, view, env, listeners, delivered, streamed, contributors, stop }
}

// Bootstrap would create a Main Bot when none exists; this team has one, so it only loads.
test('a card saves a key the Bot never sees, and the shell gets it', async (t) => {
  const bench = start()
  t.after(bench.stop)
  const value = fresh()

  bench.rt.callSeq = (id, callId) => (id === 'b2' && callId === 'call-b2-request_secret' ? 9 : undefined)
  bench.rt.callTime = (id, callId) => (id === 'b2' && callId === 'call-b2-request_secret' ? 2000 : undefined)
  const asked = await bench.tool('request_secret', { name: 'demo_token', purpose: '测试' }, 'b2')
  assert.equal(asked.concluded, true)
  assert.match(asked.text, /card asking the user for DEMO_TOKEN is on screen/)
  let team = await bench.view()
  const [request] = team.secretRequests.b2
  assert.equal(request.name, 'DEMO_TOKEN')
  assert.equal(request.kind, 'fill')
  assert.equal(request.status, 'pending')
  assert.equal(request.callId, 'call-b2-request_secret')
  assert.deepEqual([request.callSeq, request.callTime], [9, 2000], 'the page can tell its call from a later one with that id')

  assert.match((await bench.call('secret-set', { requestId: request.id, value: 'abc' })).error.message, /at least 4/)
  const saved = await bench.call('secret-set', { requestId: request.id, value: `  ${value}\n` })
  assert.equal(saved.ok, true)
  assert.deepEqual(Object.keys(saved.value).sort(), ['createdAt', 'name', 'purpose', 'requestedBy', 'scope', 'updatedAt'])
  assert.equal(saved.value.scope, 'all')
  assert.equal(saved.value.requestedBy, 'b2')
  assert.match((await bench.call('secret-set', { requestId: request.id, value })).error.message, /already answered/)

  const file = join(bench.home, 'secrets.json')
  // Windows has no POSIX mode bits: a writable file always stats as 0o666 there.
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).secrets[0].value, value)
  assert.deepEqual(readdirSync(bench.home).filter(name => name.endsWith('.tmp')), [])
  team = await bench.view()
  assert.equal(team.secretRequests.b2[0].status, 'saved')
  assert.deepEqual(team.secrets.map(secret => secret.name), ['DEMO_TOKEN'])
  // Nothing the browser gets holds the value.
  assert.ok(!JSON.stringify(team).includes(value))
  assert.ok(!readFileSync(join(bench.home, 'state.json'), 'utf8').includes(value))

  const note = bench.delivered.at(-1)
  assert.equal(note.sessionId, 'b2')
  assert.equal(note.source.role, 'secret')
  assert.match(note.text, /^\[Secret card\]\nThe user saved DEMO_TOKEN for every Bot\. Use it as \$DSH_SECRET_DEMO_TOKEN in bash, or \$env:DSH_SECRET_DEMO_TOKEN in PowerShell\./)
  assert.ok(!note.text.includes(value))

  // Every Bot (own chat or group Session) gets the variable; other Sessions do not.
  assert.deepEqual(bench.env('b2', 'echo $DSH_SECRET_DEMO_TOKEN'), { DSH_SECRET_DEMO_TOKEN: value })
  assert.deepEqual(bench.env('g-b2', 'echo $DSH_SECRET_DEMO_TOKEN', 'vault_shell'), { DSH_SECRET_DEMO_TOKEN: value })
  assert.deepEqual(bench.env('not-a-bot'), {})
  const live = bench.contributors.filter(entry => entry.live)
  assert.equal(live.length, 1)
  assert.deepEqual(Object.keys(live[0].variables), ['DSH_SECRET_DEMO_TOKEN'])
  assert.equal(live[0].variables.DSH_SECRET_DEMO_TOKEN.description, 'DS Bot secret DEMO_TOKEN: 测试')

  // Asking again only names the variable.
  const again = await bench.tool('request_secret', { name: 'DEMO_TOKEN', purpose: 'x' }, 'b2')
  assert.equal(again.concluded, false)
  assert.match(again.text, /already saved and you may use it: \$DSH_SECRET_DEMO_TOKEN/)
  const listed = await bench.tool('list_secrets', {}, 'c3')
  assert.match(listed.text, /- DEMO_TOKEN — 测试 — for every Bot — you may use it as \$DSH_SECRET_DEMO_TOKEN/)
  assert.ok(!listed.text.includes(value))
})

test('shell commands receive only the secret variables they explicitly reference', async (t) => {
  const bench = start()
  t.after(bench.stop)
  const one = fresh()
  const two = fresh()
  await bench.call('secret-set', { name: 'ONE_KEY', value: one, scope: 'all' })
  await bench.call('secret-set', { name: 'TWO_KEY', value: two, scope: 'all' })

  assert.deepEqual(bench.env('b2', 'ls'), {})
  assert.deepEqual(bench.env('b2', 'npm install'), {})
  for (const command of [
    'echo $DSH_SECRET_ONE_KEY',
    'echo ${DSH_SECRET_ONE_KEY}',
    'echo %DSH_SECRET_ONE_KEY%',
    'echo $env:DSH_SECRET_ONE_KEY',
    'echo DSH_SECRET_ONE_KEY',
    'echo pre$DSH_SECRET_ONE_KEY-post',
  ]) {
    assert.deepEqual(bench.env('b2', command), { DSH_SECRET_ONE_KEY: one }, command)
  }
  assert.deepEqual(bench.env('b2', 'echo $DSH_SECRET_ONE_KEY $DSH_SECRET_TWO_KEY'), {
    DSH_SECRET_ONE_KEY: one,
    DSH_SECRET_TWO_KEY: two,
  })
})

test('a Bot outside the scope gets an allow card, and allowing resolves it', async (t) => {
  const bench = start()
  t.after(bench.stop)
  const value = fresh()
  await bench.tool('request_secret', { name: 'DEMO_TOKEN', purpose: '测试' }, 'b2')
  let [request] = (await bench.view()).secretRequests.b2
  assert.equal((await bench.call('secret-set', { requestId: request.id, value, scope: 'bot' })).value.scope.join(), 'b2')
  assert.deepEqual(bench.env('c3', 'echo $DSH_SECRET_DEMO_TOKEN'), {})
  assert.deepEqual(rt.secretEnvForSession('b2'), { DSH_SECRET_DEMO_TOKEN: value })
  assert.deepEqual(rt.secretEnvForSession('c3'), {})
  assert.deepEqual(rt.secretEnvForSession('not-a-bot'), {})

  // Coder asks too, while a second Writer card would be superseded by the first answer.
  const asked = await bench.tool('request_secret', { name: 'DEMO_TOKEN', purpose: 'build' }, 'c3')
  assert.match(asked.text, /let you use DEMO_TOKEN/)
  ;[request] = (await bench.view()).secretRequests.c3
  assert.equal(request.kind, 'allow')
  const listed = await bench.tool('list_secrets', {}, 'c3')
  assert.match(listed.text, /for Writer — you may not use it/)

  const allowed = await bench.call('secret-allow', { requestId: request.id })
  assert.deepEqual(allowed.value.scope, ['b2', 'c3'])
  assert.equal((await bench.view()).secretRequests.c3[0].status, 'allowed')
  assert.deepEqual(bench.env('c3', 'echo $DSH_SECRET_DEMO_TOKEN'), { DSH_SECRET_DEMO_TOKEN: value })
  assert.match(bench.delivered.at(-1).text, /^\[Secret card\]\nThe user let you use DEMO_TOKEN\./)

  // Settings: narrow the scope, which turns a new card back into an allow card.
  await bench.call('secret-update', { name: 'DEMO_TOKEN', scope: ['b2', 'nope'] })
  assert.deepEqual((await bench.view()).secrets[0].scope, ['b2'])
  await bench.tool('request_secret', { name: 'DEMO_TOKEN', purpose: 'build' }, 'c3')
  const pending = (await bench.view()).secretRequests.c3.at(-1)
  assert.equal(pending.kind, 'allow')
  // Widening it resolves the waiting card and tells Coder.
  await bench.call('secret-update', { name: 'DEMO_TOKEN', scope: 'all' })
  assert.equal((await bench.view()).secretRequests.c3.at(-1).status, 'saved')
  assert.match(bench.delivered.at(-1).text, /The user saved DEMO_TOKEN, and you may use it now\./)

  // Replacing the value keeps the scope; the old value is no longer injected.
  const next = fresh()
  await bench.call('secret-set', { name: 'demo_token', value: next })
  assert.deepEqual(bench.env('c3', 'echo $DSH_SECRET_DEMO_TOKEN'), { DSH_SECRET_DEMO_TOKEN: next })
  assert.equal((await bench.view()).secrets[0].scope, 'all')

  // Deleting turns a waiting allow card into a fill card and drops the variable.
  await bench.call('secret-update', { name: 'DEMO_TOKEN', scope: ['b2'] })
  await bench.tool('request_secret', { name: 'DEMO_TOKEN', purpose: 'build' }, 'c3')
  await bench.call('secret-delete', { name: 'DEMO_TOKEN' })
  const team = await bench.view()
  assert.deepEqual(team.secrets, [])
  assert.equal(team.secretRequests.c3.at(-1).kind, 'fill')
  assert.equal(bench.contributors.filter(entry => entry.live).length, 0)
  assert.deepEqual(JSON.parse(readFileSync(join(bench.home, 'secrets.json'), 'utf8')).secrets, [])
})

test('a key\'s purpose can be changed or cleared on its own', async (t) => {
  const bench = start()
  t.after(bench.stop)
  await bench.call('secret-set', { name: 'DEMO_TOKEN', value: fresh(), purpose: 'first', scope: 'all' })

  const changed = await bench.call('secret-update', { name: 'DEMO_TOKEN', purpose: 'renamed' })
  assert.equal(changed.value.purpose, 'renamed')
  assert.equal(changed.value.scope, 'all')
  const cleared = await bench.call('secret-update', { name: 'DEMO_TOKEN', purpose: '' })
  assert.equal(cleared.value.purpose, '')
  const scoped = await bench.call('secret-update', { name: 'DEMO_TOKEN', scope: ['b2'] })
  assert.deepEqual(scoped.value.scope, ['b2'])
  assert.equal(scoped.value.purpose, '')
  const both = await bench.call('secret-update', { name: 'DEMO_TOKEN', scope: 'all', purpose: 'kept' })
  assert.equal(both.value.scope, 'all')
  assert.equal(both.value.purpose, 'kept')
  const saved = JSON.parse(readFileSync(join(bench.home, 'secrets.json'), 'utf8')).secrets[0]
  assert.equal(saved.purpose, 'kept')
  assert.equal(saved.scope, 'all')
})

test('own-chat cards supersede earlier requests; canceling tells the Bot', async (t) => {
  const bench = start()
  t.after(bench.stop)
  assert.match((await bench.tool('request_secret', { name: '9bad', purpose: 'x' }, 'b2')).text, /capitals, digits, and underscores/)
  assert.match((await bench.tool('request_secret', { name: 'X_KEY', purpose: 'x' }, 'stranger')).text, /Only Bots/)

  await bench.tool('request_secret', { name: 'DEMO_TOKEN', purpose: 'first' }, 'b2')
  await bench.tool('request_secret', { name: 'DEMO_TOKEN', purpose: 'second' }, 'b2')
  const [first, second] = (await bench.view()).secretRequests.b2
  assert.equal(first.status, 'canceled')
  assert.equal(second.status, 'pending')
  assert.equal((await bench.call('secret-cancel', { requestId: second.id })).ok, true)
  assert.equal((await bench.view()).secretRequests.b2[1].status, 'canceled')
  assert.match(bench.delivered.at(-1).text, /^\[Secret card\]\nThe user canceled your request for DEMO_TOKEN\./)
  assert.match((await bench.call('secret-allow', { requestId: 'gone' })).error.message, /request is gone/)
})

for (const outcome of ['save', 'allow', 'cancel', 'reconcile']) {
  test(`group secret cards stay private and ${outcome} resumes only the original group Session`, async (t) => {
    const bench = start()
    t.after(bench.stop)
    await bench.view()
    const db = rt.coordDb
    const own = db.ensureForegroundWork({ botId: 'b2', sessionId: 'b2' }).work
    const group = db.createWork({ botId: 'b2', kind: 'room_work', roomId: 'r1', originKind: 'group', sessionId: 'g-b2' }).work
    const name = 'GROUP_TEST_KEY'
    const purpose = 'private group test purpose'
    const value = fresh()
    if (outcome === 'allow') assert.equal((await bench.call('secret-set', { name, value, scope: ['m1'] })).ok, true)
    const result = await bench.tool('request_secret', { name, purpose }, 'g-b2')
    assert.equal(result.concluded, true)
    assert.match(result.text, /wait/i)
    const team = await bench.view()
    const [request] = team.secretRequests.b2
    assert.equal(request.sessionId, 'g-b2')
    assert.equal(request.status, 'pending')
    assert.equal(request.kind, outcome === 'allow' ? 'allow' : 'fill')
    assert.equal(request.purpose, purpose)
    const card = team.inbox.items.find(item => item.kind === 'secret' && item.ref === request.id)
    assert.equal(card?.botId, 'b2')
    assert.equal(card.roomId, undefined)
    const [wait] = db.listWaits({ kind: 'secret', status: 'open', targetId: `secret:${request.id}` })
    assert.equal(wait?.workId, group.workId)
    assert.deepEqual(bench.delivered, [])
    if (outcome === 'save') {
      await bench.tool('request_secret', { name, purpose }, 'b2')
      assert.equal((await bench.view()).secretRequests.b2[0].status, 'pending')
    }

    const body = outcome === 'reconcile' ? { name, value, scope: ['b2'] } : { requestId: request.id, ...(outcome === 'save' ? { value } : {}) }
    const answer = await bench.call(outcome === 'reconcile' || outcome === 'save' ? 'secret-set' : `secret-${outcome}`, body)
    assert.equal(answer.ok, true, answer.error?.message)
    const settled = await bench.view()
    assert.equal(settled.inbox.items.some(item => item.ref === request.id), false)
    if (outcome === 'save') assert.equal(settled.secretRequests.b2[1].status, 'pending')
    assert.deepEqual(bench.delivered.map(message => message.sessionId), ['g-b2'])
    assert.equal(bench.delivered[0].source.work, group.workId)
    assert.equal(db.listWaits({ kind: 'secret', status: 'open', targetId: `secret:${request.id}` }).length, 0)
    assert.deepEqual(db.listInbox(own.workId), [])
    const inbox = db.listInbox(group.workId)
    assert.equal(inbox.length, 1)
    const room = rt.roomOf('r1')
    const groupData = JSON.stringify([result, room.log, bench.delivered, inbox, db.listWaits({ workId: group.workId })])
    for (const detail of [name, purpose, value]) assert.equal(groupData.includes(detail), false, 'group output exposed a private request detail')
  })
}

test('saving a private group request does not disclose it through list_secrets', async (t) => {
  const bench = start()
  t.after(bench.stop)
  await bench.view()
  const room = rt.roomOf('r1')
  room.sessions.m1 = 'g-m1'
  await rt.save()
  const name = 'GROUP_CATALOG_KEY'
  const purpose = 'Private catalog purpose'
  const value = fresh()
  await bench.tool('request_secret', { name, purpose }, 'g-b2')
  const [request] = (await bench.view()).secretRequests.b2
  const saved = await bench.call('secret-set', { requestId: request.id, value, scope: 'bot' })
  assert.equal(saved.ok, true, saved.error?.message)
  const listed = await bench.tool('list_secrets', {}, 'g-m1')
  for (const detail of [name, purpose, value]) assert.equal(listed.text.includes(detail), false)
  assert.equal(saved.value.purpose, '')
  assert.equal(bench.env('g-b2', `echo $DSH_SECRET_${name}`, 'vault_shell')[`DSH_SECRET_${name}`], value)
  assert.match((await bench.tool('list_secrets', {}, 'b2')).text, new RegExp(name))
})

test('a group task cannot list another Bot’s group-private key saved for All Bots', async (t) => {
  const bench = start()
  t.after(bench.stop)
  await bench.view()
  const name = 'GROUP_CATALOG_KEY'
  const purpose = 'Private catalog purpose'
  const value = fresh()
  await bench.tool('request_secret', { name, purpose }, 'g-b2')
  const [request] = (await bench.view()).secretRequests.b2
  const saved = await bench.call('secret-set', { requestId: request.id, value })
  assert.equal(saved.ok, true)
  assert.equal(saved.value.scope, 'all')
  rt.chatOwners.set('t-c3', 'c3')
  rt.taskOwners.set('t-c3', { botId: 'c3', roomId: 'r1', taskId: 'task-c3' })
  for (const sessionId of ['t-c3', 'c3']) {
    const listed = await bench.tool('list_secrets', {}, sessionId)
    for (const detail of [name, purpose, value]) assert.equal(listed.text.includes(detail), false)
  }
  assert.match((await bench.tool('list_secrets', {}, 'b2')).text, new RegExp(name))
})

for (const endpoint of ['secret-set', 'secret-allow']) test(`${endpoint} preserves private catalog access for each approved requester`, async (t) => {
  let bench = start()
  t.after(() => bench.stop())
  await bench.view()
  rt.roomOf('r1').sessions.m1 = 'g-m1'
  await rt.save()
  const name = 'GROUP_TEST_KEY'
  const args = { name, purpose: 'Group work' }
  const visibility = async () => Promise.all(['b2', 'm1', 'c3'].map(async bot => (await bench.tool('list_secrets', {}, bot)).text.includes(name)))
  await bench.tool('request_secret', args, 'g-b2')
  const [first] = (await bench.view()).secretRequests.b2
  const saved = await bench.call('secret-set', { requestId: first.id, value: fresh(), scope: 'bot' })
  assert.equal(saved.ok, true)
  assert.deepEqual(await visibility(), [true, false, false])

  await bench.tool('request_secret', args, 'g-m1')
  const [second] = (await bench.view()).secretRequests.m1
  const approved = await bench.call(endpoint, { requestId: second.id, value: fresh() })
  assert.equal(approved.ok, true)
  assert.deepEqual(approved.value.scope, ['b2', 'm1'])
  assert.deepEqual(await visibility(), [true, true, false])

  assert.equal((await bench.call('secret-set', { name, value: fresh(), scope: 'all' })).ok, true)
  const home = bench.home
  await bench.ctx.dispose()
  bench = start({ home, restart: true })
  assert.deepEqual(await visibility(), [true, true, false])
  assert.equal((await bench.call('secret-update', { name, scope: ['m1', 'c3'] })).ok, true)
  assert.deepEqual(await visibility(), [false, true, false])
})

test('a rejected secret delivery is retried only on the original group work', async (t) => {
  const bench = start()
  t.after(bench.stop)
  await bench.view()
  const db = rt.coordDb
  const work = db.createWork({ botId: 'b2', kind: 'room_work', roomId: 'r1', originKind: 'group', sessionId: 'g-b2' }).work
  await bench.tool('request_secret', { name: 'GROUP_TEST_KEY', purpose: 'Group work' }, 'g-b2')
  const [request] = (await bench.view()).secretRequests.b2
  const deliver = rt.deliver
  let calls = 0
  rt.deliver = async options => {
    if (++calls === 1) throw new Error('Injected delivery rejection')
    return deliver(options)
  }
  assert.equal((await bench.call('secret-cancel', { requestId: request.id })).ok, true)
  assert.deepEqual(bench.delivered.map(note => [note.sessionId, note.source.work]), [['g-b2', work.workId]])
  assert.equal(db.listWaits({ workId: work.workId, status: 'open' }).length, 0)
})

for (const endpoint of ['secret-set', 'secret-allow']) test(`${endpoint} retries a failed vault write before resuming group work`, async (t) => {
  const bench = start()
  t.after(bench.stop)
  const name = 'GROUP_TEST_KEY'
  const value = fresh()
  const path = join(bench.home, 'secrets.json')
  const allow = endpoint === 'secret-allow'
  if (allow) {
    assert.equal((await bench.call('secret-set', { name, value, scope: ['m1'] })).ok, true)
    renameSync(path, `${path}.backup`)
  }
  await bench.tool('request_secret', { name, purpose: 'Group work' }, 'g-b2')
  const [request] = (await bench.view()).secretRequests.b2
  mkdirSync(path)
  const answer = () => bench.call(endpoint, { requestId: request.id, value, scope: 'bot' })
  assert.equal((await answer()).ok, false)
  assert.equal((await answer()).ok, false)
  assert.deepEqual(bench.delivered, [])
  assert.equal(rt.canUseSecret(name, 'b2'), false)
  rmSync(path, { recursive: true })
  if (allow) renameSync(`${path}.backup`, path)
  assert.equal((await answer()).ok, true)
  const [entry] = JSON.parse(readFileSync(path, 'utf8')).secrets
  assert.equal(entry.scope.includes('b2'), true)
  assert.deepEqual(bench.delivered.map(note => note.sessionId), ['g-b2'])
})

for (const endpoint of ['secret-set', 'secret-allow']) test(`${endpoint} does not reopen a request canceled during the vault write`, async (t) => {
  const bench = start()
  t.after(bench.stop)
  const name = 'GROUP_TEST_KEY'
  const value = fresh()
  if (endpoint === 'secret-allow') {
    assert.equal((await bench.call('secret-set', { name, value, scope: ['m1'] })).ok, true)
  }
  await bench.tool('request_secret', { name, purpose: 'Group work' }, 'g-b2')
  const [request] = (await bench.view()).secretRequests.b2
  const blocked = pauseVaultWrite(t, bench.home)
  const answer = bench.call(endpoint, { requestId: request.id, value, scope: 'bot' })
  await blocked.started
  try {
    assert.equal((await bench.call('update-room', { id: 'r1', members: ['m1', 'c3'] })).ok, true)
    assert.equal((await bench.view()).secretRequests.b2[0].status, 'canceled')
  } finally {
    blocked.resume()
    await answer
  }
  const team = await bench.view()
  assert.equal(team.secretRequests.b2[0].status, 'canceled')
  assert.equal(team.inbox.items.some(item => item.ref === request.id), false)
  assert.deepEqual(bench.delivered, [])
})

test('a persistently rejected private answer stays available for retry', async (t) => {
  const bench = start()
  t.after(bench.stop)
  await bench.view()
  const db = rt.coordDb
  const work = db.createWork({ botId: 'b2', kind: 'room_work', roomId: 'r1', originKind: 'group', sessionId: 'g-b2' }).work
  await bench.tool('request_secret', { name: 'GROUP_TEST_KEY', purpose: 'Group work' }, 'g-b2')
  const [request] = (await bench.view()).secretRequests.b2
  const answer = () => bench.call('secret-cancel', { requestId: request.id })
  const deliver = rt.deliver
  rt.deliver = async () => { throw new Error('Injected delivery rejection') }
  assert.equal((await answer()).ok, false)
  const team = await bench.view()
  assert.equal(team.secretRequests.b2[0].status, 'pending')
  assert.equal(team.inbox.items.some(item => item.ref === request.id), true)
  assert.equal(db.listWaits({ workId: work.workId, status: 'open' }).length, 1)
  rt.deliver = deliver
  assert.equal((await answer()).ok, true)
  assert.deepEqual(bench.delivered.map(note => [note.sessionId, note.source.work]), [['g-b2', work.workId]])
})

for (const withWork of [true, false]) test(`restart delivers a settled private answer once (${withWork ? 'room work' : 'direct invite'})`, async (t) => {
  let bench = start()
  t.after(() => bench.stop())
  await bench.view()
  const work = withWork && rt.coordDb.createWork({
    botId: 'b2', kind: 'room_work', roomId: 'r1', originKind: 'group', sessionId: 'g-b2', meta: { kind: 'room_call' },
  }).work
  await bench.tool('request_secret', { name: 'GROUP_TEST_KEY', purpose: 'Group work' }, 'g-b2')
  const [request] = (await bench.view()).secretRequests.b2
  const stored = rt.state.secretRequests.b2[0]
  stored.status = 'canceled'
  stored.settledAt = Date.now()
  stored.answerPending = true
  await rt.save({ required: true })
  const home = bench.home
  await bench.ctx.dispose()
  bench = start({ home, restart: true })
  await bench.view()
  rt.queryDeliveryStatus = async () => ({ status: bench.delivered.length ? 'running' : 'not_found' })
  await rt.settleRoomBatches()
  await rt.settleRoomBatches()
  assert.deepEqual(bench.delivered.map(note => [note.sessionId, note.source.work]), [['g-b2', work ? work.workId : undefined]])
  if (work) assert.equal(rt.coordDb.getWork(work.workId).activeDeliveryKey, `secret:${request.id}`)
})

test('restart never delivers a superseded direct-invite private request', async (t) => {
  let bench = start()
  t.after(() => bench.stop())
  await bench.view()
  const args = { name: 'GROUP_TEST_KEY', purpose: 'Group work' }
  await bench.tool('request_secret', args, 'g-b2')
  await bench.tool('request_secret', args, 'g-b2')
  const [superseded, replacement] = (await bench.view()).secretRequests.b2
  assert.equal(superseded.status, 'canceled')
  assert.equal(replacement.status, 'pending')
  assert.equal(rt.coordDb.listWaits({ kind: 'secret' }).length, 0)
  const home = bench.home
  await bench.ctx.dispose()
  bench = start({ home, restart: true })
  await bench.view()
  await rt.settleRoomBatches()
  assert.equal(bench.delivered.length, 0)
  const team = await bench.view()
  assert.equal(team.inbox.items.some(item => item.ref === replacement.id), true)
  assert.equal(team.inbox.items.some(item => item.ref === superseded.id), false)
})

test('recovery of an already queued group answer does not issue a replacement reference', async (t) => {
  let bench = start()
  t.after(() => bench.stop())
  await bench.view()
  const work = rt.coordDb.createWork({
    botId: 'b2', kind: 'room_work', roomId: 'r1', originKind: 'group', sessionId: 'g-b2', meta: { kind: 'room_call' },
  }).work
  await bench.tool('request_secret', { name: 'GROUP_TEST_KEY', purpose: 'Group work' }, 'g-b2')
  assert.equal((await bench.call('secret-set', { name: 'READY_GROUP_KEY', value: fresh(), scope: 'all' })).ok, true)
  const [request] = rt.state.secretRequests.b2
  Object.assign(request, { name: 'READY_GROUP_KEY', status: 'saved', settledAt: Date.now(), answerPending: true, answerSessionId: 'g-b2' })
  await rt.save({ required: true })
  const home = bench.home
  await bench.ctx.dispose()
  bench = start({ home, restart: true })
  rt.queryDeliveryStatus = async () => ({ status: 'queued' })
  await bench.view()
  await rt.settleRoomBatches()
  assert.deepEqual(bench.delivered.map(note => note.source.role), [])
  const answer = rt.coordDb.listInbox(work.workId, { limit: Infinity }).find(message => message.kind === 'answer')
  assert.match(answer?.bodyPreview, /refresh it with list_secrets or request_secret/)
  assert.doesNotMatch(answer.bodyPreview, /DSH_SECRET_0REF_/)
})

for (const endpoint of ['update-room', 'delete-room']) test(`${endpoint} silently closes private requests for the dropped group Session`, async (t) => {
  const bench = start()
  t.after(bench.stop)
  await bench.view()
  const db = rt.coordDb
  const work = db.createWork({ botId: 'b2', kind: 'room_work', roomId: 'r1', originKind: 'group', sessionId: 'g-b2' }).work
  await bench.tool('request_secret', { name: 'GROUP_TEST_KEY', purpose: 'Group work' }, 'g-b2')
  await bench.tool('request_secret', { name: 'OWN_CHAT_KEY', purpose: 'Own chat work' }, 'b2')
  const before = await bench.view()
  const [group, own] = before.secretRequests.b2
  assert.equal(before.inbox.items.some(item => item.ref === group.id), true)
  assert.equal(db.listWaits({ workId: work.workId, kind: 'secret' })[0]?.status, 'open')

  const result = await bench.call(endpoint, { id: 'r1', members: ['m1', 'c3'] })
  assert.equal(result.ok, true, result.error?.message)
  const after = await bench.view()
  assert.equal(after.inbox.items.some(item => item.ref === group.id), false)
  assert.equal(after.inbox.items.some(item => item.ref === own.id), true)
  assert.equal(after.secretRequests.b2.find(entry => entry.id === group.id)?.status, 'canceled')
  assert.equal(db.listWaits({ workId: work.workId, kind: 'secret' })[0]?.status, 'cancelled')
  assert.equal((await bench.call('secret-cancel', { requestId: group.id })).ok, false)
  assert.deepEqual(bench.delivered, [])
})

test('the Inbox hides a legacy private group request whose Session no longer exists', async (t) => {
  const bench = start()
  t.after(bench.stop)
  await bench.view()
  rt.state.secretRequests = {
    b2: [{ id: 'stale-request', roomId: 'r1', sessionId: 'g-old', status: 'pending' }],
  }
  assert.equal((await bench.view()).inbox.items.some(item => item.ref === 'stale-request'), false)
  assert.equal((await bench.call('secret-cancel', { requestId: 'stale-request' })).ok, false)
})

test('stopping delegated group work silently closes its private request', async (t) => {
  const bench = start()
  t.after(bench.stop)
  await bench.view()
  const db = rt.coordDb
  const work = db.createWork({
    botId: 'b2', kind: 'room_work', roomId: 'r1', originKind: 'group', sessionId: 'g-b2', meta: { kind: 'room_call' },
  }).work
  await bench.tool('request_secret', { name: 'GROUP_TEST_KEY', purpose: 'Group work' }, 'g-b2')
  const [request] = (await bench.view()).secretRequests.b2
  assert.equal((await bench.call('stop-room-work', { roomId: 'r1' })).ok, true)
  const team = await bench.view()
  assert.equal(db.getWork(work.workId).status, 'stopped')
  assert.equal(team.inbox.items.some(item => item.ref === request.id), false)
  assert.equal(team.secretRequests.b2[0].status, 'canceled')
  assert.equal(db.listWaits({ workId: work.workId, status: 'open' }).length, 0)
  assert.deepEqual(bench.delivered, [])
})

for (const endpoint of ['stop-room-work', 'stop-member-work']) test(`${endpoint} closes a direct-invite card with no coordination wait`, async (t) => {
  const bench = start()
  t.after(bench.stop)
  await bench.view()
  await bench.tool('request_secret', { name: 'GROUP_TEST_KEY', purpose: 'Group work' }, 'g-b2')
  const [request] = (await bench.view()).secretRequests.b2
  assert.equal(rt.coordDb.listWaits({ kind: 'secret', targetId: `secret:${request.id}` }).length, 0)
  await bench.tool('request_secret', { name: 'OWN_CHAT_KEY', purpose: 'Own work' }, 'b2')
  assert.equal((await bench.call(endpoint, { roomId: 'r1', botId: 'b2' })).ok, true)
  const team = await bench.view()
  const answer = await bench.call('secret-cancel', { requestId: request.id })
  assert.deepEqual({
    status: team.secretRequests.b2[0].status,
    visible: team.inbox.items.some(item => item.ref === request.id),
    canCancel: answer.ok,
    deliveries: bench.delivered.length,
  }, { status: 'canceled', visible: false, canCancel: false, deliveries: 0 })
  assert.equal(team.secretRequests.b2[1].status, 'pending')
})

test('a private request survives a group member part switch and resumes the same work', async (t) => {
  const bench = start()
  t.after(bench.stop)
  await bench.view()
  const db = rt.coordDb
  const work = db.createWork({ botId: 'b2', kind: 'room_work', roomId: 'r1', originKind: 'group', sessionId: 'g-b2' }).work
  await bench.tool('request_secret', { name: 'GROUP_TEST_KEY', purpose: 'Group work' }, 'g-b2')
  const [request] = (await bench.view()).secretRequests.b2
  const room = rt.roomOf('r1')
  room.segments = { b2: [{ sessionId: 'g-b2' }] }
  room.sessions.b2 = 'g-b2-part2'
  await rt.save()
  assert.equal(rt.groupOwners.has('g-b2'), false)
  assert.equal((await bench.view()).inbox.items.some(item => item.ref === request.id), true)
  const saved = await bench.call('secret-set', { requestId: request.id, value: fresh(), scope: 'bot' })
  assert.equal(saved.ok, true, saved.error?.message)
  assert.deepEqual(bench.delivered.map(note => [note.sessionId, note.source.work]), [['g-b2-part2', work.workId]])
  assert.equal(db.getWork(work.workId).sessionId, 'g-b2-part2')
})

test('group secret requests never fall back to a foreground work or expose non-vault delivery', async (t) => {
  const bench = start()
  t.after(bench.stop)
  await bench.view()
  const db = rt.coordDb
  const own = db.ensureForegroundWork({ botId: 'b2', sessionId: 'b2' }).work
  const name = 'GROUP_TEST_KEY'
  const purpose = 'private group test purpose'
  rt.taskOwners.set('t-b2', { botId: 'b2', roomId: 'r1', taskId: 'task-b2' })
  const task = await bench.tool('request_secret', { name, purpose }, 't-b2', { agent: { id: 't-b2', session: { header: { id: 'b2' } } } })
  assert.equal(task.concluded, false)
  assert.match(task.text, /^Background tasks cannot show secret cards directly/)
  for (const delivery of ['ref', 'file']) {
    const result = await bench.tool('request_secret', { name, purpose, delivery, value: fresh() }, 'g-b2')
    assert.equal(result.concluded, false)
    assert.match(result.text, /vault/i)
    assert.equal(result.text.includes(name), false)
    assert.equal(result.text.includes(purpose), false)
  }
  assert.equal((await bench.view()).secretRequests.b2, undefined)
  assert.equal((await bench.tool('request_secret', { name, purpose }, 'g-b2')).concluded, true)
  assert.equal(db.listWaits({ workId: own.workId, kind: 'secret' }).length, 0)
  const [request] = (await bench.view()).secretRequests.b2
  delete rt.roomOf('r1').sessions.b2
  rt.groupOwners.delete('g-b2')
  assert.equal((await bench.call('secret-cancel', { requestId: request.id })).ok, false)
  assert.deepEqual(bench.delivered, [])
})

test('a deleted Bot leaves every scope list and takes its cards along', async (t) => {
  const bench = start()
  t.after(bench.stop)
  await bench.call('secret-set', { name: 'API_KEY', value: fresh(), scope: ['b2', 'c3'], purpose: 'p' })
  await bench.tool('request_secret', { name: 'OTHER_KEY', purpose: 'x' }, 'c3')
  assert.equal((await bench.call('delete-bot', { id: 'c3' })).ok, true)
  const team = await bench.view()
  assert.deepEqual(team.secrets[0].scope, ['b2'])
  assert.equal(team.secretRequests.c3, undefined)
  assert.deepEqual(JSON.parse(readFileSync(join(bench.home, 'secrets.json'), 'utf8')).secrets[0].scope, ['b2'])
})

test('replacement values exposed to the shell are redacted while the vault write is in flight', async (t) => {
  const bench = start()
  t.after(bench.stop)
  const name = 'DEMO_TOKEN'
  const initial = fresh()
  const replacement = fresh()
  assert.equal((await bench.call('secret-set', { name, value: initial })).ok, true)
  const blocked = pauseVaultWrite(t, bench.home)
  const save = bench.call('secret-set', { name, value: replacement })
  await blocked.started
  try {
    const value = bench.env('b2', 'echo $DSH_SECRET_DEMO_TOKEN').DSH_SECRET_DEMO_TOKEN
    assert.ok(value === initial || value === replacement)
    const execute = bench.listeners['tools/execute'].filter(listener => listener.name !== 'listOwnSchedules' && listener.name !== 'computerTrack' && listener.name !== 'bridgeBotPluginManager').at(-1)
    const result = await execute({}, async () => ({ isError: false, value: { stdout: value } }))
    assert.equal(result.value.stdout === '[secret:DEMO_TOKEN]', true)
  } finally {
    blocked.resume()
    await save
  }
  assert.equal((await save).ok, true)
})

for (const { endpoint, duplicate, fail } of [
  { endpoint: 'secret-set' },
  { endpoint: 'secret-delete' },
  { endpoint: 'secret-delete', duplicate: true },
  { endpoint: 'secret-set', fail: true },
]) test(`${endpoint} masks the previous value until persistence${duplicate ? ' and while another key saves it' : fail ? ' and after a failed write' : ''}`, async (t) => {
  const bench = start()
  t.after(bench.stop)
  const name = 'DEMO_TOKEN'
  const initial = fresh()
  const replacement = fresh()
  assert.equal((await bench.call('secret-set', { name, value: initial })).ok, true)
  if (duplicate) assert.equal((await bench.call('secret-set', { name: 'OTHER_TOKEN', value: initial })).ok, true)
  const previous = bench.env('b2', 'echo $DSH_SECRET_DEMO_TOKEN').DSH_SECRET_DEMO_TOKEN
  assert.ok(previous === initial)
  const execute = bench.listeners['tools/execute'].filter(listener => listener.name !== 'listOwnSchedules' && listener.name !== 'computerTrack' && listener.name !== 'bridgeBotPluginManager').at(-1)
  const redactOutput = async value => (await execute({}, async () => ({ isError: false, value: { stdout: value } }))).value.stdout
  const blocked = pauseVaultWrite(t, bench.home, { fail })
  const save = bench.call(endpoint, { name, value: replacement })
  await blocked.started
  try {
    assert.ok((await redactOutput(previous)) !== previous)
    if (fail) {
      const exposed = bench.env('b2', 'echo $DSH_SECRET_DEMO_TOKEN').DSH_SECRET_DEMO_TOKEN
      assert.ok((await redactOutput(exposed)) !== exposed)
    }
  } finally {
    blocked.resume()
    await save
  }
  assert.equal((await save).ok, !fail)
  assert.equal((await redactOutput(previous)) !== previous, Boolean(duplicate || fail))
  if (fail) assert.ok((await redactOutput(replacement)) !== replacement)
})

test('group local agents cannot open vault cards or answer existing ones', async (t) => {
  const bench = start()
  t.after(bench.stop)
  const prior = { name: 'PRIOR_KEY', purpose: 'Private work' }
  await bench.tool('request_secret', prior, 'g-b2')
  const [request] = (await bench.view()).secretRequests.b2
  rt.state.bots.b2.model = 'local-codex-cli/default'
  assert.equal(rt.isLocalAgentSession('g-b2'), true)
  const args = { name: 'MISSING_KEY', purpose: 'Private purpose' }
  const result = await bench.tool('request_secret', args, 'g-b2')
  assert.match(result.text, /Local agents cannot request vault keys from a group/)
  assert.equal(result.concluded, false)
  assert.equal(result.text.includes(args.name) || result.text.includes(args.purpose), false)
  const view = await bench.view()
  assert.equal(rt.state.secretRequests.b2.some(item => item.name === args.name), false)
  assert.equal(view.secretRequests.b2.some(item => item.id === request.id), false)
  assert.equal(view.inbox.items.some(item => item.ref === request.id), false)
  assert.equal((await bench.call('secret-set', { requestId: request.id, name: prior.name, value: fresh(), scope: ['b2'] })).ok, false)
  assert.deepEqual(bench.delivered, [])
  assert.equal((await bench.tool('request_secret', args, 'b2')).concluded, true)
})

test('group shells that could background and local CLI sessions receive no vault environment', async (t) => {
  const bench = start()
  t.after(bench.stop)
  const value = fresh()
  assert.equal((await bench.call('secret-set', { name: 'GROUP_TEST_KEY', value, scope: ['b2'] })).ok, true)
  const command = 'echo $DSH_SECRET_GROUP_TEST_KEY'
  assert.throws(() => bench.env('g-b2', command, 'bash', { timeoutMs: 10 }), /vault_shell/)
  assert.throws(() => bench.env('g-b2', command, 'bash', { run_in_background: true }), /vault_shell/)
  assert.deepEqual(bench.env('g-b2', 'sleep 1', 'bash', { timeoutMs: 10 }), {})
  assert.deepEqual(rt.secretEnvForSession('g-b2'), {})
  rt.workerOwners.set('group-worker', { botId: 'b2', roomId: 'r1', status: 'running' })
  assert.equal(rt.isGroupSession('group-worker'), true)
  assert.deepEqual(rt.secretEnvForSession('group-worker'), {})
  assert.throws(() => bench.env('group-worker', command, 'bash', { run_in_background: true }), /vault_shell/)
  assert.equal(rt.redactGroupVault('group-worker', 'GROUP_TEST_KEY'), '[secret]')
  assert.deepEqual(rt.secretEnvForSession('b2'), { DSH_SECRET_GROUP_TEST_KEY: value })
  assert.equal(rt.hiddenTeamToolsFor('b2').has('vault_shell'), true)
  assert.equal(rt.hiddenTeamToolsFor('g-b2').has('vault_shell'), false)
})

test('Codex replaces a group CLI process that previously received vault values', async (t) => {
  const bench = start()
  t.after(bench.stop)
  const value = fresh()
  assert.equal((await bench.call('secret-set', { name: 'GROUP_TEST_KEY', value, scope: ['b2'] })).ok, true)
  let oldHost = true
  const spawned = []
  const closed = []
  const adapter = new LocalAgentAdapter({
    customAgents: () => [],
    home: bench.home,
    record: () => undefined,
    secretEnvForSession: id => oldHost ? { DSH_SECRET_GROUP_TEST_KEY: value } : rt.secretEnvForSession(id),
    spawnEngine: (_kind, _route, spec) => {
      const id = spawned.push(spec.env)
      return { close: async () => { closed.push(id) } }
    },
  })
  t.after(() => adapter.dispose())
  const options = { sessionId: 'g-b2', provider: 'local-codex-cli', model: 'default' }
  const first = await adapter.liveFor(options, 'default')
  assert.equal(spawned[0].DSH_SECRET_GROUP_TEST_KEY, value)
  oldHost = false
  const next = await adapter.liveFor(options, 'default')
  assert.notEqual(next, first)
  assert.deepEqual(closed, [1])
  assert.equal(spawned[1]?.DSH_SECRET_GROUP_TEST_KEY, undefined)
})

test('group shell results hide key names and values across a completed rotation', async (t) => {
  const bench = start()
  t.after(bench.stop)
  const name = 'GROUP_TEST_KEY'
  const initial = fresh()
  const replacement = fresh()
  await bench.tool('request_secret', { name, purpose: 'Group work' }, 'g-b2')
  const [request] = (await bench.view()).secretRequests.b2
  assert.equal((await bench.call('secret-set', { requestId: request.id, value: initial })).ok, true)
  const execute = bench.listeners['tools/execute'].filter(listener => listener.name !== 'listOwnSchedules' && listener.name !== 'computerTrack' && listener.name !== 'bridgeBotPluginManager').at(-1)
  const command = 'echo $DSH_SECRET_GROUP_TEST_KEY'
  const exec = { name: 'vault_shell', agent: { id: 'g-b2' }, arguments: { command } }
  const output = stdout => ({ isError: false, value: { stdout } })
  const ordinary = await execute(exec, async () => output(initial))
  const started = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const running = execute(exec, async () => {
    const value = bench.env('g-b2', command, 'vault_shell').DSH_SECRET_GROUP_TEST_KEY
    started.resolve()
    await resume.promise
    return output(value)
  })
  await started.promise
  try {
    assert.equal((await bench.call('secret-set', { name, value: replacement })).ok, true)
  } finally {
    resume.resolve()
    await running
  }
  assert.deepEqual([ordinary.value.stdout === '[secret]', (await running).value.stdout === '[secret]'], [true, true])
})

test('group vault shell masks short values inside stdout and stderr', async (t) => {
  const bench = start()
  t.after(bench.stop)
  const value = '1749'
  assert.equal((await bench.call('secret-set', { name: 'PIN_KEY', value })).ok, true)
  const execute = bench.listeners['tools/execute'].filter(listener => listener.name !== 'listOwnSchedules' && listener.name !== 'computerTrack' && listener.name !== 'bridgeBotPluginManager').at(-1)
  const result = await execute({ name: 'vault_shell', agent: { id: 'g-b2' } }, async () => ({
    value: { stdout: `prefix${value}suffix`, stderr: `errorPIN${value}invalid` },
  }))
  assert.deepEqual(result.value, { stdout: 'prefix[secret]suffix', stderr: 'errorPIN[secret]invalid' })
})

test('group shell results mask the vault environment name, bare key, and purpose', async (t) => {
  const bench = start()
  t.after(bench.stop)
  const name = 'PRIVATE_KEY'
  const value = fresh()
  const purpose = 'private vault purpose'
  assert.equal((await bench.call('secret-set', { name, value, purpose })).ok, true)
  const execute = bench.listeners['tools/execute'].filter(listener => listener.name !== 'listOwnSchedules' && listener.name !== 'computerTrack' && listener.name !== 'bridgeBotPluginManager').at(-1)
  const result = await execute({ name: 'vault_shell', agent: { id: 'g-b2' } }, async () => ({
    value: { stdout: `DSH_SECRET_${name}=${value}`, stderr: `${name}: ${purpose}; NOT_PRIVATE_KEY` },
  }))
  assert.deepEqual(result.value, { stdout: '[secret]=[secret]', stderr: '[secret]: [secret]; NOT_PRIVATE_KEY' })
})

test('settings can save a key after its linked group work fails', async (t) => {
  const bench = start()
  t.after(bench.stop)
  await bench.view()
  const name = 'FAILED_GROUP_KEY'
  const db = rt.coordDb
  const { work } = db.createWork({ botId: 'b2', kind: 'room_work', roomId: 'r1', originKind: 'group', sessionId: 'g-b2' })
  await bench.tool('request_secret', { name, purpose: 'Group work' }, 'g-b2')
  const [request] = rt.state.secretRequests.b2
  assert.equal(db.listWaits({ workId: work.workId, status: 'open' }).length, 1)
  db.settleWork({ workId: work.workId, outcome: 'failed', force: true })
  const value = fresh()
  assert.equal((await bench.call('secret-set', { name, value })).ok, true)
  assert.equal(rt.secretValue(name), value)
  assert.equal(request.status, 'canceled')
  assert.notEqual(request.answerPending, true)
  assert.equal((await bench.view()).inbox.items.some(item => item.ref === request.id), false)
  assert.deepEqual(bench.delivered, [])
})

test('tool results and model requests lose the values', async (t) => {
  const bench = start()
  t.after(bench.stop)
  const value = fresh()
  await bench.call('secret-set', { name: 'DEMO_TOKEN', value })
  // The team tools' listener (working_directory) registers first; the schedule list's
  // registers after this one.
  const execute = bench.listeners['tools/execute'].filter(listener => listener.name !== 'listOwnSchedules' && listener.name !== 'computerTrack' && listener.name !== 'bridgeBotPluginManager').at(-1)
  const ok = await execute({}, async () => ({ isError: false, value: { kind: 'foreground', stdout: { text: `${value}\n`, truncated: false } }, content: [{ type: 'text', text: value }], meta: { stdout: value } }))
  assert.equal(ok.isError, false)
  assert.deepEqual(ok.value, { kind: 'foreground', stdout: { text: '[secret:DEMO_TOKEN]\n', truncated: false } })
  // The rest of a changed result stays whole and loses the values too: a wrapper
  // further out still reads its content and meta, and they are already redacted.
  assert.deepEqual(ok.content, [{ type: 'text', text: '[secret:DEMO_TOKEN]' }])
  assert.equal(ok.meta.stdout, '[secret:DEMO_TOKEN]')
  const logged = await (async () => {
    const result = await execute({}, async () => ({
      isError: false,
      value: { text: value },
      content: [{ type: 'text', text: `out ${value}` }],
      meta: { stdout: value },
      additionalContexts: [{ role: 'user', content: [{ type: 'text', text: value }] }],
    }))
    // A logging wrapper reads `content` right after its next() — before the
    // registry re-renders a success result from its value.
    assert.equal(result.content.length, 1)
    return result
  })()
  assert.equal(logged.content[0].text, 'out [secret:DEMO_TOKEN]')
  assert.equal(logged.meta.stdout, '[secret:DEMO_TOKEN]')
  assert.equal(logged.additionalContexts[0].content[0].text, '[secret:DEMO_TOKEN]')
  const failed = await execute({}, async () => ({ isError: true, error: { message: `bad ${value}` }, content: [{ type: 'text', text: `bad ${value}` }] }))
  assert.equal(failed.content[0].text, 'bad [secret:DEMO_TOKEN]')
  assert.equal(failed.error.message, 'bad [secret:DEMO_TOKEN]')
  const plain = { isError: false, value: 'nothing here' }
  assert.equal(await execute({}, async () => plain), plain)

  const stream = bench.listeners['llm/stream'].find(listener => listener.name === 'vaultStream')
  const passed = []
  const next = () => { passed.push(true); return (async function* () {})() }
  const options = {
    provider: 'p', model: 'm', sessionId: 'b2', system: `sys ${value}`,
    messages: [{ role: 'user', content: [{ type: 'text', text: `my key is ${value}` }] }, { role: 'tool', content: [{ type: 'text', text: value }] }],
  }
  stream(options, next)
  assert.equal(passed.length, 0)
  const sent = bench.streamed.at(-1)
  assert.equal(sent.system, 'sys [secret:DEMO_TOKEN]')
  assert.equal(sent.provider, 'p')
  assert.ok(!JSON.stringify(sent).includes(value))
  assert.ok(JSON.stringify(options).includes(value))
  // The rewritten request passes through, even when a value sits inside its own label.
  stream(sent, next)
  assert.equal(passed.length, 1)
  stream({ ...options, system: 'clean', messages: [] }, next)
  assert.equal(passed.length, 2)
})

function redactRequest(bench, messages, system) {
  const options = { provider: 'p', model: 'm', messages, system }
  let sent = options
  const before = bench.streamed.length
  bench.listeners['llm/stream'].find(listener => listener.name === 'vaultStream')(options, () => (async function* () {})())
  if (bench.streamed.length > before) sent = bench.streamed.at(-1)
  return sent
}

const freezeMessage = value => {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freezeMessage(child)
    Object.freeze(value)
  }
  return value
}

test('model message memo invalidates when a secret is added', async (t) => {
  const bench = start()
  t.after(bench.stop)
  await bench.call('secret-set', { name: 'FIRST', value: fresh() })
  const value = fresh()
  const message = freezeMessage({ role: 'user', content: [{ type: 'text', text: value }] })
  assert.equal(redactRequest(bench, [message]).messages[0], message)
  await bench.call('secret-set', { name: 'SECOND', value })
  assert.equal(redactRequest(bench, [message]).messages[0].content[0].text, '[secret:SECOND]')
})

test('model message memo invalidates when a secret is replaced or deleted', async (t) => {
  const bench = start()
  t.after(bench.stop)
  const first = fresh()
  const second = fresh()
  await bench.call('secret-set', { name: 'KEEP', value: fresh() })
  await bench.call('secret-set', { name: 'TOKEN', value: first })
  const message = freezeMessage({ role: 'user', content: [{ type: 'text', text: `${first} ${second}` }] })
  assert.equal(redactRequest(bench, [message]).messages[0].content[0].text, `[secret:TOKEN] ${second}`)
  await bench.call('secret-set', { name: 'TOKEN', value: second })
  assert.equal(redactRequest(bench, [message]).messages[0].content[0].text, `${first} [secret:TOKEN]`)
  await bench.call('secret-delete', { name: 'TOKEN' })
  assert.equal(redactRequest(bench, [message]).messages[0], message)
})

test('mutable model messages are redacted fresh after mutation', async (t) => {
  const bench = start()
  t.after(bench.stop)
  const value = fresh()
  await bench.call('secret-set', { name: 'TOKEN', value })
  const message = { role: 'user', content: [{ type: 'text', text: 'clean' }] }
  assert.equal(redactRequest(bench, [message]).messages[0], message)
  message.content[0].text = value
  assert.equal(redactRequest(bench, [message]).messages[0].content[0].text, '[secret:TOKEN]')
  message.content[0].text = 'clean again'
  assert.equal(redactRequest(bench, [message]).messages[0], message)
})

test('shallow-frozen model messages are redacted fresh after nested mutation', async (t) => {
  const bench = start()
  t.after(bench.stop)
  const value = fresh()
  await bench.call('secret-set', { name: 'TOKEN', value })
  const message = Object.freeze({ role: 'user', content: [{ type: 'text', text: 'clean' }] })
  assert.equal(redactRequest(bench, [message]).messages[0], message)
  message.content[0].text = value
  assert.equal(redactRequest(bench, [message]).messages[0].content[0].text, '[secret:TOKEN]')
  message.content.push({ type: 'text', text: value })
  assert.equal(redactRequest(bench, [message]).messages[0].content[1].text, '[secret:TOKEN]')
})

test('frozen accessor model messages are redacted fresh', async (t) => {
  const bench = start()
  t.after(bench.stop)
  const value = fresh()
  await bench.call('secret-set', { name: 'TOKEN', value })
  let text = 'clean'
  const message = Object.freeze({ role: 'user', get content() { return text } })
  assert.equal(redactRequest(bench, [message]).messages[0], message)
  text = value
  assert.equal(redactRequest(bench, [message]).messages[0].content, '[secret:TOKEN]')
})

test('frozen arrays with custom prototypes are redacted fresh', async (t) => {
  const bench = start()
  t.after(bench.stop)
  const value = fresh()
  await bench.call('secret-set', { name: 'TOKEN', value })
  const prototype = Object.create(Array.prototype)
  prototype[0] = Object.freeze({ type: 'text', text: 'clean' })
  const content = Object.freeze(Object.setPrototypeOf(new Array(1), prototype))
  const message = Object.freeze({ role: 'user', content })
  assert.equal(redactRequest(bench, [message]).messages[0], message)
  prototype[0] = Object.freeze({ type: 'text', text: value })
  assert.equal(redactRequest(bench, [message]).messages[0].content[0].text, '[secret:TOKEN]')
})

test('frozen sparse array proxies are redacted fresh', async (t) => {
  const bench = start()
  t.after(bench.stop)
  const value = fresh()
  await bench.call('secret-set', { name: 'TOKEN', value })
  let text = 'clean'
  let reads = 0
  const content = new Proxy(Object.freeze(new Array(1)), {
    has: (target, key) => key === '0' || Reflect.has(target, key),
    get: (target, key, receiver) => {
      if (key !== '0') return Reflect.get(target, key, receiver)
      reads++
      return text
    },
  })
  const message = Object.freeze({ role: 'user', content })
  assert.equal(redactDeep(content, text => text), content)
  assert.equal(reads, 1)
  assert.equal(redactRequest(bench, [message]).messages[0], message)
  text = value
  assert.equal(redactRequest(bench, [message]).messages[0].content[0], '[secret:TOKEN]')
})

test('cached redacted copies reject downstream mutation', async (t) => {
  const bench = start()
  t.after(bench.stop)
  const value = fresh()
  await bench.call('secret-set', { name: 'TOKEN', value })
  const message = freezeMessage({ role: 'user', content: [{ type: 'text', text: value }] })
  const first = redactRequest(bench, [message]).messages[0]
  assert.throws(() => { first.content[0].text = value }, TypeError)
  assert.throws(() => { first.content.push({ type: 'text', text: value }) }, TypeError)
  assert.equal(redactRequest(bench, [message]).messages[0].content[0].text, '[secret:TOKEN]')
})

test('memoized model messages equal the original deep redaction path', async (t) => {
  const bench = start()
  t.after(bench.stop)
  const value = `${fresh()} /+"\\ 中文`
  const entries = [{ name: 'TOKEN', value }, { name: 'PIN', value: '4821' }]
  for (const entry of entries) await bench.call('secret-set', entry)
  const messages = freezeMessage([
    { role: 'system', content: [{ type: 'text', text: value }] },
    { role: 'user', content: [{ type: 'text', text: 'clean' }, { type: 'text', text: encodeUrlComponent(value) }] },
    { role: 'assistant', content: [{ type: 'tool-call', arguments: { nested: [value, null, 42, true, { text: JSON.stringify(value) }] } }] },
    { role: 'tool', content: [{ type: 'text', text: '4821 x4821 中文4821中文' }], meta: { text: value } },
    { role: 'user', content: [] },
  ])
  const originalPath = Object.freeze(redactDeep)
  const expected = originalPath(messages, redactor(entries))
  const system = { text: value }
  const first = redactRequest(bench, messages, system)
  const second = redactRequest(bench, messages, system)
  assert.deepEqual(first.messages, expected)
  assert.deepEqual(second.messages, expected)
  assert.equal(second.messages[0], first.messages[0])
  assert.equal(second.messages[4], messages[4])
  assert.deepEqual(second.system, originalPath(system, redactor(entries)))
  assert.deepEqual(redactRequest(bench, []).messages, [])
})

test('a restarted host resolves its team Sessions and their keys before the first shell call', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-secrets-'))
  const value = fresh()
  writeFileSync(join(home, 'secrets.json'), JSON.stringify({ version: 1, secrets: [{ name: 'DEMO_TOKEN', value, purpose: 'p', scope: 'all', requestedBy: 'b2', createdAt: 1, updatedAt: 1 }] }))
  const bench = start({ home })
  t.after(bench.stop)
  // apply() has just returned: no endpoint or tool has run yet, but a restored
  // Session's first shell call already resolves its Bot and its variables.
  assert.deepEqual(bench.env('b2', 'echo $DSH_SECRET_DEMO_TOKEN'), { DSH_SECRET_DEMO_TOKEN: value })
  assert.deepEqual(bench.env('g-b2', 'echo $DSH_SECRET_DEMO_TOKEN', 'vault_shell'), { DSH_SECRET_DEMO_TOKEN: value })
  assert.deepEqual(bench.env('elsewhere', 'echo $DSH_SECRET_DEMO_TOKEN'), {})
})

test('a secrets file that cannot be read blocks every write instead of being overwritten', async (t) => {
  // A directory reads as EISDIR on every platform; no chmod games needed. It has to
  // exist before the plugin loads, or the first read has already found the file empty.
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-secrets-'))
  mkdirSync(join(home, 'secrets.json'))
  const bench = start({ home })
  t.after(bench.stop)
  const file = join(home, 'secrets.json')
  assert.deepEqual(rt.secretEnvForSession('b2'), {})
  const denied = await bench.call('secret-set', { name: 'TEST_TOKEN', value: '12345678' })
  assert.equal(denied.ok, false)
  assert.match(denied.error.message, /secrets\.json could not be read \(EISDIR\)\. DS Bot does not change it/)
  assert.ok(statSync(file).isDirectory())
  // While it stays unreadable, nothing is written; once it is gone, saving works.
  rmSync(file, { recursive: true })
  const saved = await bench.call('secret-set', { name: 'TEST_TOKEN', value: '12345678' })
  assert.equal(saved.ok, true, JSON.stringify(saved.error))
  assert.deepEqual(rt.secretEnvForSession('b2'), { DSH_SECRET_TEST_TOKEN: '12345678' })
})

test('secretEnvForSession returns empty when the encrypted store is locked and resolves once unlocked', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-secrets-locked-'))
  const value = fresh()
  const passphrase = `pass-${fresh()}`
  const first = start({ home })
  const saved = await first.call('secret-set', { name: 'LOCKED_TOKEN', value, scope: ['b2'] })
  assert.equal(saved.ok, true, JSON.stringify(saved.error))
  const encrypted = await first.call('secret-encrypt', { passphrase })
  assert.equal(encrypted.ok, true, JSON.stringify(encrypted.error))
  assert.deepEqual(rt.secretEnvForSession('b2'), { DSH_SECRET_LOCKED_TOKEN: value })
  await first.ctx.dispose()

  const second = start({ home })
  t.after(second.stop)
  await rt.loadSecrets()
  assert.equal((await second.call('secret-store', {})).value.locked, true)
  assert.deepEqual(rt.secretEnvForSession('b2'), {})
  assert.deepEqual(rt.secretEnvForSession('g-b2'), {})

  const unlocked = await second.call('secret-unlock', { passphrase })
  assert.equal(unlocked.ok, true, JSON.stringify(unlocked.error))
  assert.deepEqual(rt.secretEnvForSession('b2'), { DSH_SECRET_LOCKED_TOKEN: value })
  assert.deepEqual(rt.secretEnvForSession('c3'), {})
})

test('a room ledger keeps deleted vault matches without member sessions', async (t) => {
  const bench = start()
  t.after(bench.stop)
  await rt.load()
  const room = Object.values(rt.state.rooms).find(room => room.sessions?.b2 === 'g-b2')
  for (const botId of Object.keys(room.sessions)) await rt.dropGroupSession(room, botId)
  const entry = { name: 'ROOM_ONLY_KEY', purpose: 'private room purpose', value: fresh() }
  assert.equal((await bench.call('secret-set', entry)).ok, true)
  const text = `${entry.name}: ${entry.purpose}: ${entry.value}`
  const book = `group-${room.id}`
  const record = { seq: 1, who: 'User', text, time: Date.now() }
  rt.ledger.append(book, record)
  await rt.ledger.written(book)
  room.log = [record]
  room.seq = record.seq
  const check = async () => {
    assert.equal((await rt.groupLine(room.id, record.seq)).text, '[secret]: [secret]: [secret]')
    const result = await bench.call('state', {})
    assert.equal(result.value.rooms.find(entry => entry.id === room.id).preview, '[secret]: [secret]: [secret]')
  }
  await check()
  assert.equal((await bench.call('secret-delete', { name: entry.name })).ok, true)
  await check()
})

test('encrypted group tombstones survive restart and are purged only after retained posts are scrubbed', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-secrets-retained-'))
  const entry = { name: 'RETAINED_KEY', purpose: 'private retained purpose', value: fresh(), scope: ['b2'] }
  const passphrase = `pass-${fresh()}`
  const input = `${entry.name}: ${entry.purpose}: ${entry.value}`
  const first = start({ home })
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  try {
    assert.equal((await first.call('secret-set', entry)).ok, true)
    assert.equal((await first.call('secret-encrypt', { passphrase })).ok, true)
    assert.equal((await first.call('secret-delete', { name: entry.name })).ok, true)
    for (const raw of [entry.name, entry.purpose, entry.value]) {
      assert.ok(!readFileSync(join(home, 'secrets.json'), 'utf8').includes(raw))
      assert.ok(!readFileSync(join(home, 'state.json'), 'utf8').includes(raw))
    }
  } finally {
    await first.ctx.dispose()
  }

  const second = start({ home, restart: true })
  t.after(second.stop)
  await rt.load()
  assert.equal(rt.redactGroupVault('g-b2', input), '[hidden until vault unlocks]')
  const room = Object.values(rt.state.rooms).find(room => room.sessions?.b2 === 'g-b2')
  const book = `group-${room.id}`
  const ordinary = rt.logRoom(room, { who: 'You', text: 'ordinary room line' })
  const guarded = rt.logRoom(room, { who: 'You', text: input })
  await rt.ledger.written(book)
  assert.equal((await rt.groupLine(room.id, ordinary.seq)).text, '[hidden until vault unlocks]')
  assert.equal(rt.ledger.record(book, ordinary.seq).text, 'ordinary room line')
  assert.equal((await second.call('secret-unlock', { passphrase })).ok, true)
  assert.equal((await rt.groupLine(room.id, ordinary.seq)).text, 'ordinary room line')
  assert.equal((await rt.groupLine(room.id, guarded.seq)).text, '[secret]: [secret]: [secret]')
  assert.equal(rt.redactGroupVault('g-b2', input), '[secret]: [secret]: [secret]')
  const rawLine = { seq: (room.seq ?? 0) + 1, botId: 'b2', who: 'Writer', text: input, time: Date.now() }
  rt.ledger.append(book, rawLine)
  await rt.ledger.written(book)
  assert.equal(rt.ledger.record(book, rawLine.seq).text, input)
  await rt.dropGroupSession(room, 'b2')
  await rt.purgeGroupTombstones('b2')
  assert.equal((await rt.groupLine(room.id, rawLine.seq)).text, '[secret]: [secret]: [secret]')
  assert.equal(rt.ledger.record(book, rawLine.seq).text, '[secret]: [secret]: [secret]')
  assert.equal(rt.redactGroupVault(rt.sessionOfRoom(room), input), input)
})

test('the group model stream masks text without rewriting executable tool chunks', async (t) => {
  const bench = start()
  t.after(bench.stop)
  const entry = { name: 'STREAM_KEY', value: fresh(), purpose: 'private stream purpose' }
  assert.equal((await bench.call('secret-set', entry)).ok, true)
  const raw = `${entry.name}, ${entry.purpose}, ${entry.value}!`
  const tool = { type: 'tool-call-delta', index: 1, argumentsDelta: JSON.stringify({ command: `echo $DSH_SECRET_${entry.name}` }) }
  const hook = bench.listeners['llm/stream'].find(listener => listener.name === 'vaultStream' || /redactDeep/.test(String(listener)))
  const stream = hook({ sessionId: 'g-b2', messages: [] }, async function* () {
    yield { type: 'text-delta', index: 0, text: raw.slice(0, 5) }
    yield { type: 'text-delta', index: 0, text: raw.slice(5) }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: raw } }
    yield tool
    yield { type: 'reasoning-delta', index: 2, text: raw.slice(0, 5) }
    yield { type: 'reasoning-delta', index: 2, text: raw.slice(5) }
    yield { type: 'block-end', index: 2, block: { type: 'reasoning', text: raw } }
  })
  const chunks = await Array.fromAsync(stream)
  assert.equal(chunks[0].text + chunks[1].text, '[secret], [secret], [secret]!')
  assert.equal(chunks[2].block.text, '[secret], [secret], [secret]!')
  assert.equal(chunks[3], tool)
  assert.equal(chunks[4].text + chunks[5].text, '[secret], [secret], [secret]!')
  assert.equal(chunks[6].block.text, '[secret], [secret], [secret]!')
})

test('a secrets file that is not JSON is kept aside, and the store goes on', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-secrets-'))
  writeFileSync(join(home, 'secrets.json'), 'not a secrets file\n')
  const bench = start({ home })
  t.after(bench.stop)
  const saved = await bench.call('secret-set', { name: 'TEST_TOKEN', value: '12345678' })
  assert.equal(saved.ok, true, JSON.stringify(saved.error))
  const broken = readdirSync(home).filter(name => name.startsWith('secrets.json.broken-'))
  assert.deepEqual(broken.length, 1)
  assert.equal(readFileSync(join(home, broken[0]), 'utf8'), 'not a secrets file\n')
})

function stubCordisHost(ctx) {
  const noop = () => () => {}
  const services = {
    llm: { listProviders: () => [], registerAdapter: () => { const h = () => {}; h.replace = () => {}; return h } },
    tools: { register: noop, guard: noop, schemas: () => [] },
    systemPrompt: { section: noop },
    sessionController: { runningSessions: () => [], running: () => new Set(), list: () => [], get: () => undefined, resolveAgent: async () => undefined, watch: noop },
    sessions: { list: async () => [], get: async () => null, load: async () => null, on: noop },
    sessionTitle: { register: noop, setSource: noop },
    workspaceRegistry: { list: () => [], get: () => null },
    connection: { fetch: { register: noop }, ws: { register: noop } },
  }
  for (const [key, service] of Object.entries(services)) ctx.provide(key, service)
}

test('real Cordis ShellEnvRegistry resolves secrets after restart and reload across session shapes', async (t) => {
  const dshHome = mkdtempSync(join(tmpdir(), 'ds-bot-cordis-secrets-'))
  const team = join(dshHome, 'bot')
  mkdirSync(team, { recursive: true })
  const apiKey = fresh()
  const coderKey = fresh()
  writeFileSync(join(team, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['main'],
    bots: {
      main: { id: 'main', name: 'Chief', main: true },
      'empty-sid': { id: 'empty-sid', name: 'Empty', sessionId: '' },
      coder: {
        id: 'coder',
        name: 'Coder',
        sessionId: 'sess-coder-2',
        segments: [{ sessionId: 'sess-coder-1', workDir: '/a' }],
        openParts: [{ sessionId: 'sess-coder-open', segments: [{ sessionId: 'sess-coder-open-old' }] }],
      },
    },
    rooms: {
      r1: { id: 'r1', name: 'SecRoom', named: true, members: ['main', 'coder'], sessions: { main: 'grp-main-1' } },
    },
  }))
  writeFileSync(join(team, 'secrets.json'), JSON.stringify({
    version: 1,
    secrets: [
      { name: 'API_KEY', value: apiKey, purpose: 'p', scope: 'all', requestedBy: 'main', createdAt: 1, updatedAt: 1 },
      { name: 'CODER_KEY', value: coderKey, purpose: 'c', scope: ['coder'], requestedBy: 'coder', createdAt: 1, updatedAt: 1 },
    ],
  }))

  const ctx = new Context()
  stubCordisHost(ctx)
  await ctx.plugin(ShellEnvRegistry, { dshHome })
  const mount = async () => {
    const fiber = ctx.plugin({
      name: hostName,
      inject: hostInject,
      apply(c) { createRuntime(c, { home: team }) },
    })
    await fiber
    await new Promise(resolve => setImmediate(resolve))
    return fiber
  }

  let active = await mount()
  t.after(async () => {
    await active?.dispose?.()
    await ctx.stop?.()
    rmSync(dshHome, { recursive: true, force: true })
  })

  const collect = (agent, name = 'bash') => ctx.shellEnv.collect({ name, agent, arguments: { command: 'echo $DSH_SECRET_API_KEY $DSH_SECRET_CODER_KEY' } })
  const checkAll = () => {
    assert.equal(collect({ session: { header: { id: 'main' } } }).DSH_SECRET_API_KEY, apiKey)
    assert.equal(collect({ session: { header: { id: 'main' } } }).DSH_SECRET_CODER_KEY, undefined)
    assert.equal(collect({ session: { header: { id: 'empty-sid' } } }).DSH_SECRET_API_KEY, apiKey)
    assert.equal(collect({ session: { id: 'sess-coder-2', header: {} } }).DSH_SECRET_CODER_KEY, coderKey)
    assert.equal(collect({ session: { header: { id: 'sess-coder-1' } } }).DSH_SECRET_CODER_KEY, coderKey)
    assert.equal(collect({ session: { header: { id: 'sess-coder-open' } } }).DSH_SECRET_CODER_KEY, coderKey)
    assert.equal(collect({ session: { header: { id: 'sess-coder-open-old' } } }).DSH_SECRET_CODER_KEY, coderKey)
    assert.equal(collect({ session: { header: { id: 'grp-main-1' } } }, 'vault_shell').DSH_SECRET_API_KEY, apiKey)
    assert.equal(collect({ session: { header: { id: 'unrelated-chat' } } }).DSH_SECRET_API_KEY, undefined)
  }

  checkAll()
  await active.dispose()
  active = await mount()
  checkAll()
})

test('read-only host with secrets loaded before store.load does not touch files and picks up external updates', async (t) => {
  const dshHome = mkdtempSync(join(tmpdir(), 'ds-bot-ro-secrets-'))
  const team = join(dshHome, 'bot')
  mkdirSync(team, { recursive: true })

  writeFileSync(join(team, 'state.lock'), JSON.stringify({ pid: process.pid, startedAt: Date.now(), token: 'writer-host' }))
  writeFileSync(join(team, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['main'],
    bots: { main: { id: 'main', name: 'Chief', main: true } },
    rooms: {},
  }))
  const v1 = fresh()
  const secPath = join(team, 'secrets.json')
  writeFileSync(secPath, JSON.stringify({
    version: 1,
    secrets: [{ name: 'API_KEY', value: v1, purpose: 'p', scope: 'all', requestedBy: null, createdAt: 1, updatedAt: 1 }],
  }))
  chmodSync(secPath, 0o444)
  const modeBefore = statSync(secPath).mode & 0o777

  const ctx = new Context()
  stubCordisHost(ctx)
  await ctx.plugin(ShellEnvRegistry, { dshHome })
  let rt
  const fiber = ctx.plugin({
    name: 'ro-secrets-test',
    inject: ['shellEnv', 'tools', 'connection'],
    apply(c) {
      rt = { ctx: c, config: {}, home: team, statePath: join(team, 'state.json'), teamTools: [] }
      installDiagnostics(rt)
      installStore(rt)
      installSecrets(rt)
    },
  })
  await fiber
  await new Promise(resolve => setImmediate(resolve))
  t.after(async () => {
    await fiber.dispose()
    await ctx.stop?.()
    await new Promise(resolve => setTimeout(resolve, 20))
    rmSync(dshHome, { recursive: true, force: true })
  })

  // Before rt.load(), secrets must not chmod a locked team's secrets.json.
  assert.equal(statSync(secPath).mode & 0o777, modeBefore)

  // Calling collect before explicit rt.load() must load state & resolve secrets without modifying secrets.json mode.
  const first = ctx.shellEnv.collect({ agent: { session: { header: { id: 'main' } } }, arguments: { command: 'echo $DSH_SECRET_API_KEY $DSH_SECRET_NEW_KEY' } })
  assert.equal(first.DSH_SECRET_API_KEY, v1)
  await rt.load()
  assert.equal(statSync(secPath).mode & 0o777, modeBefore)

  // Writer updates an existing secret and adds a new key while this host stays read-only.
  chmodSync(secPath, 0o644)
  const v2 = fresh()
  const extra = fresh()
  writeFileSync(secPath, JSON.stringify({
    version: 1,
    secrets: [
      { name: 'API_KEY', value: v2, purpose: 'p', scope: 'all', requestedBy: null, createdAt: 1, updatedAt: 2 },
      { name: 'NEW_KEY', value: extra, purpose: 'n', scope: 'all', requestedBy: null, createdAt: 2, updatedAt: 2 },
    ],
  }))
  const second = ctx.shellEnv.collect({ agent: { session: { header: { id: 'main' } } }, arguments: { command: 'echo $DSH_SECRET_API_KEY $DSH_SECRET_NEW_KEY' } })
  assert.equal(second.DSH_SECRET_API_KEY, v2)
  await new Promise(resolve => setImmediate(resolve))
  const third = ctx.shellEnv.collect({ agent: { session: { header: { id: 'main' } } }, arguments: { command: 'echo $DSH_SECRET_API_KEY $DSH_SECRET_NEW_KEY' } })
  assert.equal(third.DSH_SECRET_NEW_KEY, extra)

  // Corrupt secrets file under read-only must not create .broken-* files on disk.
  writeFileSync(secPath, 'not valid json\n')
  await rt.refresh()
  const broken = readdirSync(team).filter(name => name.startsWith('secrets.json.broken-'))
  assert.deepEqual(broken, [])
})

test('multiline secrets normalize line endings, preserve internal lines into subprocess env, and reject null bytes', async (t) => {
  const bench = start()
  t.after(bench.stop)
  const line1 = `-----BEGIN TEST KEY-${fresh()}-----`
  const line2 = `  body-${fresh()}`
  const line3 = `-----END TEST KEY-----`
  const expected = `${line1}\n${line2}\n${line3}`
  const crlfRaw = `\r\n${line1}\r\n${line2}\r${line3}\r\n\r\n`

  const badNull = await bench.call('secret-set', { name: 'BAD_KEY', value: `${line1}\0${line2}` })
  assert.equal(badNull.ok, false)
  assert.match(badNull.error.message, /null bytes/)

  const saved = await bench.call('secret-set', { name: 'MULTI_KEY', purpose: 'multiline cert', value: crlfRaw, scope: 'all' })
  assert.equal(saved.ok, true, JSON.stringify(saved.error))
  const stored = JSON.parse(readFileSync(join(bench.home, 'secrets.json'), 'utf8')).secrets[0]
  assert.equal(stored.value, expected)

  const env = bench.env('b2', 'printf "%s" "$DSH_SECRET_MULTI_KEY"')
  assert.equal(env.DSH_SECRET_MULTI_KEY, expected)

  // Real subprocess contract: Node/OS environment passing preserves every line intact.
  const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(process.env.DSH_SECRET_MULTI_KEY ?? "")'], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
  })
  assert.equal(child.status, 0, child.stderr)
  assert.equal(child.stdout, expected)

  const team = await bench.view()
  assert.ok(!JSON.stringify(team).includes(line1))
  assert.ok(!JSON.stringify(team).includes(line2))
})

test('multiline redaction covers LF, CRLF, JSON-escaped, URL-encoded, and space-folded shell output', async (t) => {
  const bench = start()
  t.after(bench.stop)
  const line1 = `header-${fresh()}`
  const line2 = `  indented-${fresh()}`
  const line3 = `footer-${fresh()}`
  const lf = `${line1}\n${line2}\n${line3}`
  const crlf = `${line1}\r\n${line2}\r\n${line3}`
  const spaced = `${line1} ${line2} ${line3}`
  const collapsed = `${line1} ${line2.trim()} ${line3}`

  await bench.call('secret-set', { name: 'PEM_BLOCK', value: crlf })

  const legacyA = `a-${fresh()}`
  const legacyB = `b-${fresh()}`
  const legacyCrlf = `${legacyA}\r\n${legacyB}`
  const legacyLf = `${legacyA}\n${legacyB}`
  const redact = redactor([{ name: 'PEM_BLOCK', value: lf }, { name: 'LEGACY_CRLF', value: legacyCrlf }])
  assert.equal(redact(`out:\n${lf}\nend`), 'out:\n[secret:PEM_BLOCK]\nend')
  assert.equal(redact(`out:\r\n${crlf}\r\nend`), 'out:\r\n[secret:PEM_BLOCK]\r\nend')
  assert.equal(redact(`legacy:\r\n${legacyCrlf}\nand\n${legacyLf}`), 'legacy:\r\n[secret:LEGACY_CRLF]\nand\n[secret:LEGACY_CRLF]')
  assert.equal(redact(JSON.stringify({ key: lf })), '{"key":"[secret:PEM_BLOCK]"}')
  assert.equal(redact(JSON.stringify({ key: crlf })), '{"key":"[secret:PEM_BLOCK]"}')
  assert.equal(redact(`url?k=${encodeUrlComponent(lf)}&ok=1`), 'url?k=[secret:PEM_BLOCK]&ok=1')
  assert.equal(redact(`url?k=${encodeUrlComponent(crlf)}&ok=1`), 'url?k=[secret:PEM_BLOCK]&ok=1')
  assert.equal(redact(`echo ${spaced}`), 'echo [secret:PEM_BLOCK]')
  assert.equal(redact(`unquoted ${collapsed}`), 'unquoted [secret:PEM_BLOCK]')

  // A short multiline value (including a legacy 8-char CRLF value whose LF form is 7 chars)
  // still obeys Unicode word boundaries and does not fold into ordinary text.
  const shortRedact = redactor([
    { name: 'TINY', value: '12\n34' },
    { name: 'LEGACY_SHORT', value: '123\r\n456' },
  ])
  assert.equal(shortRedact('code 12\n34 done'), 'code [secret:TINY] done')
  assert.equal(shortRedact('code 12\r\n34 done'), 'code [secret:TINY] done')
  assert.equal(shortRedact('x12\n34y'), 'x12\n34y')
  assert.equal(shortRedact('12 34'), '12 34')
  assert.equal(shortRedact('abc123\n456def'), 'abc123\n456def')
  assert.equal(shortRedact(' 123\n456 '), ' [secret:LEGACY_SHORT] ')
  assert.equal(shortRedact('\u{10400}12\n34'), '\u{10400}12\n34')
  assert.equal(shortRedact('12\n34\u{1D7CF}'), '12\n34\u{1D7CF}')
  assert.equal(shortRedact('😀12\n34😀'), '😀[secret:TINY]😀')

  // Exact raw values win over synthetic space-folded forms from an earlier multiline secret.
  const partA = `alpha-${fresh()}`
  const partB = `beta-${fresh()}`
  const priorityRedact = redactor([
    { name: 'MULTI', value: `${partA}\n${partB}` },
    { name: 'EXACT', value: `${partA} ${partB}` },
  ])
  assert.equal(priorityRedact(`exact=${partA} ${partB}; multi=${partA}\n${partB}`), 'exact=[secret:EXACT]; multi=[secret:MULTI]')

  // Host pipeline redacts CRLF and collapsed output on both tools/execute and llm/stream.
  const execute = bench.listeners['tools/execute'].filter(listener => listener.name !== 'listOwnSchedules' && listener.name !== 'computerTrack' && listener.name !== 'bridgeBotPluginManager').at(-1)
  const toolRes = await execute({}, async () => ({
    isError: false,
    value: { stdout: { text: `win=${crlf}\nbash=${collapsed}\n` } },
    content: [{ type: 'text', text: crlf }],
  }))
  assert.equal(toolRes.value.stdout.text, 'win=[secret:PEM_BLOCK]\nbash=[secret:PEM_BLOCK]\n')
  assert.equal(toolRes.content[0].text, '[secret:PEM_BLOCK]')

  const sent = redactRequest(bench, [{ role: 'user', content: [{ type: 'text', text: `pasted:\r\n${crlf}` }] }], `sys ${collapsed}`)
  assert.equal(sent.messages[0].content[0].text, 'pasted:\r\n[secret:PEM_BLOCK]')
  assert.equal(sent.system, 'sys [secret:PEM_BLOCK]')
})

test('redactor handles large multiline secrets past V8 RegExp size limits without throwing or crashing', () => {
  // Single legal ~14 KiB indented multiline JSON whose URL-encoded CRLF form exceeds 32,767 chars.
  const makeLargeJson = (seed) => {
    const rows = Array.from({ length: 180 }, (_, i) => ({ k: `${seed}/${i}`, v: `a:b=c&d?e#${i}` }))
    return JSON.stringify({ items: rows }, null, 4)
  }
  const big = makeLargeJson('one')
  const bigCrlf = big.replace(/\n/g, '\r\n')
  const bigUrlCrlf = encodeUrlComponent(bigCrlf)
  assert.ok(big.length <= 16384, `big fixture should fit MAX_VALUE (${big.length})`)
  assert.ok(bigUrlCrlf.length > 32768, `URL-encoded CRLF should exceed V8 32 KiB RegExp atom limit (${bigUrlCrlf.length})`)

  const unrelated = fresh()
  const singleHuge = redactor([{ name: 'BIG_JSON', value: big }, { name: 'SHORT_TOK', value: unrelated }])
  assert.equal(singleHuge(`tok=${unrelated}`), 'tok=[secret:SHORT_TOK]')
  assert.equal(singleHuge(`raw=${big}`), 'raw=[secret:BIG_JSON]')
  assert.equal(singleHuge(`crlf=${bigCrlf}`), 'crlf=[secret:BIG_JSON]')
  assert.equal(singleHuge(`url=${bigUrlCrlf}`), 'url=[secret:BIG_JSON]')

  // 30 large (~14 KiB) multiline JSON secrets must build and run without V8 RegExp limits or crashes.
  const many = Array.from({ length: 30 }, (_, i) => ({ name: `KEY_${i}`, value: makeLargeJson(`k${i}`) }))
  const manyRedact = redactor(many)
  const clean = 'nothing secret in this log line'
  assert.equal(manyRedact(clean), clean)
  assert.equal(manyRedact(`hit ${many[17].value.replace(/\n/g, '\r\n')} ok`), 'hit [secret:KEY_17] ok')
})

test('request_secret rotate: true opens a replace card, preserves scope, retires old redaction, and rejects secret-allow', async (t) => {
  const bench = start()
  t.after(bench.stop)
  const oldVal = fresh()
  const newVal = fresh()

  // Seed a shared secret scoped to a subset of Bots (not 'all').
  const seed = await bench.call('secret-set', { name: 'MY_API_TOKEN', value: oldVal, purpose: 'Initial token', scope: ['m1', 'b2'] })
  assert.equal(seed.ok, true, JSON.stringify(seed.error))
  const createdAt = seed.value.createdAt

  // Without rotate: true, existing authorized key still short-circuits (backward compatible).
  const shortCircuit = await bench.tool('request_secret', { name: 'MY_API_TOKEN', purpose: 'Check' }, 'b2')
  assert.equal(shortCircuit.concluded, false)
  assert.match(shortCircuit.text, /MY_API_TOKEN is already saved and you may use it/)
  assert.deepEqual((await bench.view()).secretRequests.b2 ?? [], [])

  // With rotate: true, opens a kind: 'replace' card and concludes turn.
  const asked = await bench.tool('request_secret', { name: 'MY_API_TOKEN', purpose: 'Update expired token', rotate: true }, 'b2')
  assert.equal(asked.concluded, true)
  assert.match(asked.text, /card asking the user to update MY_API_TOKEN is on screen/)

  const team = await bench.view()
  const [req] = team.secretRequests.b2
  assert.equal(req.kind, 'replace')
  assert.equal(req.status, 'pending')
  assert.equal(req.name, 'MY_API_TOKEN')
  assert.equal(req.purpose, 'Update expired token')
  const inboxItem = team.inbox.items.find(item => item.kind === 'secret' && item.ref === req.id)
  assert.equal(inboxItem?.need, 'replace')

  // secret-allow must refuse a replace request.
  const allowAttempt = await bench.call('secret-allow', { requestId: req.id })
  assert.equal(allowAttempt.ok, false)
  assert.match(allowAttempt.error.message, /update the secret value/i)

  // Submitting new value via secret-set replaces the value and preserves original scope (even if client passes scope: 'all').
  const updated = await bench.call('secret-set', { requestId: req.id, value: newVal, scope: 'all' })
  assert.equal(updated.ok, true, JSON.stringify(updated.error))
  assert.deepEqual(updated.value.scope, ['m1', 'b2'], 'rotating a shared key must preserve its original scope')
  assert.equal(updated.value.createdAt, createdAt)

  // Shell env delivers the new value to authorized Bots, not unauthorized ones.
  assert.equal(bench.env('b2', 'echo $DSH_SECRET_MY_API_TOKEN').DSH_SECRET_MY_API_TOKEN, newVal)
  assert.equal(bench.env('m1', 'echo $DSH_SECRET_MY_API_TOKEN').DSH_SECRET_MY_API_TOKEN, newVal)
  assert.equal(bench.env('c3', 'echo $DSH_SECRET_MY_API_TOKEN').DSH_SECRET_MY_API_TOKEN, undefined)

  // Redaction switches from old value to new value.
  const redacted = redactRequest(bench, [{ role: 'user', content: [{ type: 'text', text: `${oldVal} ${newVal}` }] }])
  assert.equal(redacted.messages[0].content[0].text, `${oldVal} [secret:MY_API_TOKEN]`)

  // Bot receives update confirmation note.
  const note = bench.delivered.at(-1)
  assert.equal(note.sessionId, 'b2')
  assert.match(note.text, /^\[Secret card\]\nThe user updated MY_API_TOKEN for Chief, Writer\./)
})

test('canceling a rotate: true request keeps the existing secret untouched', async (t) => {
  const bench = start()
  t.after(bench.stop)
  const original = fresh()
  const seed = await bench.call('secret-set', { name: 'KEEP_TOKEN', value: original, purpose: 'Original', scope: ['b2'] })
  assert.equal(seed.ok, true)
  const beforeDisk = readFileSync(join(bench.home, 'secrets.json'), 'utf8')

  const asked = await bench.tool('request_secret', { name: 'KEEP_TOKEN', purpose: 'Rotate expired', rotate: true }, 'b2')
  assert.equal(asked.concluded, true)
  const [req] = (await bench.view()).secretRequests.b2
  assert.equal(req.kind, 'replace')

  const canceled = await bench.call('secret-cancel', { requestId: req.id })
  assert.equal(canceled.ok, true)
  assert.equal((await bench.view()).secretRequests.b2[0].status, 'canceled')
  assert.equal(bench.env('b2', 'echo $DSH_SECRET_KEEP_TOKEN').DSH_SECRET_KEEP_TOKEN, original)
  assert.equal(readFileSync(join(bench.home, 'secrets.json'), 'utf8'), beforeDisk)
  assert.match(bench.delivered.at(-1).text, /canceled your request to update KEEP_TOKEN; the existing key was kept unchanged/)
})

test('request_secret rotate: true enforces permission isolation, handles missing keys, and rejects non-vault delivery', async (t) => {
  const bench = start()
  t.after(bench.stop)
  const privateVal = fresh()

  // Private key belonging only to b2.
  assert.equal((await bench.call('secret-set', { name: 'PRIVATE_KEY', value: privateVal, scope: ['b2'] })).ok, true)

  // Unauthorized Bot c3 calling rotate: true MUST NOT get a replace card; falls back to normal allow card.
  const unauth = await bench.tool('request_secret', { name: 'PRIVATE_KEY', purpose: 'Try rotate', rotate: true }, 'c3')
  assert.equal(unauth.concluded, true)
  assert.match(unauth.text, /let you use PRIVATE_KEY/)
  const [c3Req] = (await bench.view()).secretRequests.c3
  assert.equal(c3Req.kind, 'allow', 'unauthorized Bot must never get a direct replace card')
  assert.equal(bench.env('b2', 'echo $DSH_SECRET_PRIVATE_KEY').DSH_SECRET_PRIVATE_KEY, privateVal)

  // Non-existent key with rotate: true opens a normal fill card.
  const brandNew = await bench.tool('request_secret', { name: 'NEW_ROTATE_KEY', purpose: 'First save', rotate: true }, 'b2')
  assert.equal(brandNew.concluded, true)
  assert.match(brandNew.text, /card asking the user for NEW_ROTATE_KEY is on screen/)
  assert.equal((await bench.view()).secretRequests.b2[0].kind, 'fill')

  // Non-vault deliveries reject rotate: true.
  const refErr = await bench.tool('request_secret', { name: 'REF_KEY', purpose: 'Ref', delivery: 'ref', rotate: true }, 'b2')
  assert.equal(refErr.concluded, false)
  assert.match(refErr.text, /only supported with delivery="vault"/)
  const fileErr = await bench.tool('request_secret', { name: 'FILE_KEY', purpose: 'File', delivery: 'file', rotate: true }, 'b2')
  assert.equal(fileErr.concluded, false)
  assert.match(fileErr.text, /only supported with delivery="vault"/)
})

test('group rotate: true stays Inbox-only, preserves non-groupPrivate catalog visibility, and updates vault_shell', async (t) => {
  const bench = start()
  t.after(bench.stop)
  await bench.view()
  const room = rt.roomOf('r1')
  room.sessions.m1 = 'g-m1'
  await rt.save()

  const oldVal = fresh()
  const newVal = fresh()
  const name = 'TEAM_SHARED_KEY'
  const purpose = 'Expired shared key'
  assert.equal((await bench.call('secret-set', { name, value: oldVal, scope: ['m1', 'b2'], purpose: 'Team API' })).ok, true)

  const asked = await bench.tool('request_secret', { name, purpose, rotate: true }, 'g-b2')
  assert.equal(asked.concluded, true)
  assert.match(asked.text, /Waiting for the user to answer a private request/)

  const team = await bench.view()
  const [req] = team.secretRequests.b2
  assert.equal(req.kind, 'replace')
  assert.equal(req.roomId, 'r1')
  assert.equal(team.inbox.items.find(i => i.ref === req.id)?.need, 'replace')

  const saved = await bench.call('secret-set', { requestId: req.id, value: newVal })
  assert.equal(saved.ok, true, JSON.stringify(saved.error))
  assert.deepEqual(saved.value.scope, ['m1', 'b2'])
  assert.equal(bench.env('g-b2', `echo $DSH_SECRET_${name}`, 'vault_shell')[`DSH_SECRET_${name}`], newVal)
  // Must not flip a regular team key into groupPrivate, so m1 still sees it in list_secrets.
  assert.match((await bench.tool('list_secrets', {}, 'm1')).text, new RegExp(name))
  // Group outputs must never expose private request details.
  const groupData = JSON.stringify([asked, room.log, bench.delivered])
  for (const detail of [name, purpose, oldVal, newVal]) {
    assert.equal(groupData.includes(detail), false, 'group rotation output exposed secret detail')
  }
})

test('reconcile keeps pending replace on metadata-only edits, settles on value update, and downgrades on revoke or delete', async (t) => {
  const bench = start()
  t.after(bench.stop)
  const v1 = fresh()
  const v2 = fresh()
  assert.equal((await bench.call('secret-set', { name: 'RECON_KEY', value: v1, scope: ['m1', 'b2'] })).ok, true)

  await bench.tool('request_secret', { name: 'RECON_KEY', purpose: 'Rotate 1', rotate: true }, 'b2')
  // Metadata-only update (purpose + adding c3) must NOT settle the pending replace request.
  assert.equal((await bench.call('secret-update', { name: 'RECON_KEY', purpose: 'New note', scope: ['m1', 'b2', 'c3'] })).ok, true)
  assert.equal((await bench.view()).secretRequests.b2[0].status, 'pending')
  assert.equal((await bench.view()).secretRequests.b2[0].kind, 'replace')

  // Revoking b2's access downgrades pending replace -> allow.
  assert.equal((await bench.call('secret-update', { name: 'RECON_KEY', scope: ['m1'] })).ok, true)
  assert.equal((await bench.view()).secretRequests.b2[0].status, 'pending')
  assert.equal((await bench.view()).secretRequests.b2[0].kind, 'allow')

  // Restoring access + opening a new replace request: updating the value via Settings settles it.
  assert.equal((await bench.call('secret-update', { name: 'RECON_KEY', scope: ['m1', 'b2'] })).ok, true)
  await bench.tool('request_secret', { name: 'RECON_KEY', purpose: 'Rotate 2', rotate: true }, 'b2')
  const pendingReq = (await bench.view()).secretRequests.b2.find(r => r.status === 'pending')
  assert.equal(pendingReq.kind, 'replace')
  assert.equal((await bench.call('secret-set', { name: 'RECON_KEY', value: v2 })).ok, true)
  assert.equal((await bench.view()).secretRequests.b2.find(r => r.id === pendingReq.id).status, 'saved')
  assert.match(bench.delivered.at(-1).text, /The user updated RECON_KEY, and you may use the new value now/)

  // Deleting the secret while a replace card is open transitions it to kind: 'fill'.
  await bench.tool('request_secret', { name: 'RECON_KEY', purpose: 'Rotate 3', rotate: true }, 'b2')
  const thirdReq = (await bench.view()).secretRequests.b2.find(r => r.status === 'pending')
  assert.equal(thirdReq.kind, 'replace')
  assert.equal((await bench.call('secret-delete', { name: 'RECON_KEY' })).ok, true)
  const afterDelete = (await bench.view()).secretRequests.b2.find(r => r.id === thirdReq.id)
  assert.equal(afterDelete.status, 'pending')
  assert.equal(afterDelete.kind, 'fill')
})

test('read-only window refuses request_secret rotate: true without creating a card', async (t) => {
  const bench = start()
  t.after(bench.stop)
  assert.equal((await bench.call('secret-set', { name: 'RO_TOKEN', value: fresh(), scope: ['b2'] })).ok, true)
  const origReadOnly = rt.readOnly
  rt.readOnly = () => 'Another DS Bot window owns the team right now.'
  t.after(() => { rt.readOnly = origReadOnly })

  const res = await bench.tool('request_secret', { name: 'RO_TOKEN', purpose: 'Rotate', rotate: true }, 'b2')
  assert.equal(res.concluded, false)
  assert.match(res.text, /^No card can be shown now\./)
  assert.deepEqual((await bench.view()).secretRequests.b2 ?? [], [])
})

test('group rotate: true does not persist group request.purpose onto a team secret with empty purpose', async (t) => {
  const bench = start()
  t.after(bench.stop)
  await bench.view()
  const name = 'EMPTY_PURPOSE_KEY'
  const groupPurpose = 'Sensitive group context'
  assert.equal((await bench.call('secret-set', { name, value: fresh(), scope: 'all', purpose: '' })).ok, true)

  const asked = await bench.tool('request_secret', { name, purpose: groupPurpose, rotate: true }, 'g-b2')
  assert.equal(asked.concluded, true)
  const [req] = (await bench.view()).secretRequests.b2
  assert.equal(req.kind, 'replace')

  const saved = await bench.call('secret-set', { requestId: req.id, value: fresh() })
  assert.equal(saved.ok, true, JSON.stringify(saved.error))
  assert.equal(saved.value.purpose, '', 'group-origin purpose must never be persisted onto a shared secret')
  const listed = await bench.tool('list_secrets', {}, 'm1')
  assert.equal(listed.text.includes(groupPurpose), false)
})

test('in-place rotation of an external 1Password secret with the same op:// reference settles sibling replace cards', async (t) => {
  const bench = start()
  t.after(bench.stop)
  const ref = 'op://Prod/API/token'
  assert.equal((await bench.call('secret-set', { name: 'OP_SHARED', reference: ref, scope: ['m1', 'b2'] })).ok, true)
  assert.equal((await bench.call('secret-set', { name: 'OP_ALIAS', reference: ref, scope: ['m1'] })).ok, true)

  // Both m1 and b2 request an in-place rotation for OP_SHARED.
  await bench.tool('request_secret', { name: 'OP_SHARED', purpose: 'Expired 1', rotate: true }, 'm1')
  await bench.tool('request_secret', { name: 'OP_SHARED', purpose: 'Expired 2', rotate: true }, 'b2')
  const before = await bench.view()
  const m1Req = before.secretRequests.m1[0]
  const b2Req = before.secretRequests.b2[0]
  assert.equal(m1Req.kind, 'replace')
  assert.equal(b2Req.kind, 'replace')

  // User confirms Update on m1's card keeping the same op:// reference.
  const updated = await bench.call('secret-set', { requestId: m1Req.id, reference: ref })
  assert.equal(updated.ok, true, JSON.stringify(updated.error))
  const after = await bench.view()
  assert.equal(after.secretRequests.m1[0].status, 'saved')
  assert.equal(after.secretRequests.b2[0].status, 'saved', 'sibling replace card must settle on in-place external ref rotation')
})

test('secret-set rejects stale kind: replace after out-of-band revoke or delete and preserves groupPrivate and narrow scope', async (t) => {
  const bench = start()
  t.after(bench.stop)
  await bench.view()
  const v1 = fresh()
  const v2 = fresh()
  const groupV1 = fresh()
  const groupV2 = fresh()
  const origReadOnly = rt.readOnly
  const secretsFile = join(bench.home, 'secrets.json')
  const writeDiskSecrets = (entries) => {
    const tmp = `${secretsFile}.${process.pid}.test.tmp`
    writeFileSync(tmp, JSON.stringify({ version: 1, secrets: entries }, null, 2), { mode: 0o600 })
    renameSync(tmp, secretsFile)
  }
  const forceReloadNext = async (entries) => {
    rt.readOnly = () => 'Another DS Bot window owns the team right now.'
    await bench.call('secret-store', {})
    writeDiskSecrets(entries)
    rt.readOnly = origReadOnly
  }

  // (a) Out-of-band revoke: stale replace must reject, downgrade to allow, never overwrite, never re-grant.
  assert.equal((await bench.call('secret-set', { name: 'TEAM_KEY', value: v1, scope: ['m1', 'b2'], purpose: 'Shared' })).ok, true)
  await bench.tool('request_secret', { name: 'TEAM_KEY', purpose: 'Rotate team key', rotate: true }, 'b2')
  const revokeReq = (await bench.view()).secretRequests.b2.find(r => r.name === 'TEAM_KEY' && r.status === 'pending')
  assert.equal(revokeReq.kind, 'replace')

  await forceReloadNext([{ name: 'TEAM_KEY', value: v1, purpose: 'Shared', scope: ['m1'], requestedBy: 'm1', createdAt: 1, updatedAt: 2 }])
  const rejectedRevoke = await bench.call('secret-set', { requestId: revokeReq.id, value: v2 })
  assert.equal(rejectedRevoke.ok, false)
  assert.match(rejectedRevoke.error.message, /Review the updated card/i)
  const afterRevoke = await bench.view()
  assert.equal(afterRevoke.secretRequests.b2.find(r => r.id === revokeReq.id).kind, 'allow')
  assert.equal(afterRevoke.secretRequests.b2.find(r => r.id === revokeReq.id).status, 'pending')
  assert.deepEqual(afterRevoke.secrets.find(s => s.name === 'TEAM_KEY').scope, ['m1'])
  assert.equal(rt.secretValue('TEAM_KEY'), v1)
  assert.equal(rt.canUseSecret('TEAM_KEY', 'b2'), false)

  // (b) Out-of-band delete of a group-origin replace request: reject, downgrade to fill, do not recreate;
  // subsequent fill without scope preserves groupPrivate: true and [botId] scope (never 'all').
  assert.equal((await bench.call('secret-set', { name: 'GROUP_ROT_KEY', value: groupV1, scope: ['b2'], purpose: '' })).ok, true)
  await bench.tool('request_secret', { name: 'GROUP_ROT_KEY', purpose: 'Group rotate', rotate: true }, 'g-b2')
  const groupReq = (await bench.view()).secretRequests.b2.find(r => r.name === 'GROUP_ROT_KEY' && r.status === 'pending')
  assert.equal(groupReq.kind, 'replace')
  assert.equal(groupReq.roomId, 'r1')

  await forceReloadNext([{ name: 'TEAM_KEY', value: v1, purpose: 'Shared', scope: ['m1'], requestedBy: 'm1', createdAt: 1, updatedAt: 2 }])
  const rejectedDelete = await bench.call('secret-set', { requestId: groupReq.id, value: groupV2, scope: 'all' })
  assert.equal(rejectedDelete.ok, false)
  assert.match(rejectedDelete.error.message, /Review the updated card/i)
  const afterDelete = await bench.view()
  const downgradedGroupReq = afterDelete.secretRequests.b2.find(r => r.id === groupReq.id)
  assert.equal(downgradedGroupReq.kind, 'fill')
  assert.equal(downgradedGroupReq.originKind, 'replace')
  assert.equal(afterDelete.secrets.some(s => s.name === 'GROUP_ROT_KEY'), false)

  // Legacy submit without expectedKind/scope after downgrade must keep groupPrivate: true and scope ['b2'].
  const recreated = await bench.call('secret-set', { requestId: groupReq.id, value: groupV2 })
  assert.equal(recreated.ok, true, JSON.stringify(recreated.error))
  assert.deepEqual(recreated.value.scope, ['b2'])
  assert.equal(JSON.parse(readFileSync(secretsFile, 'utf8')).secrets.find(s => s.name === 'GROUP_ROT_KEY').groupPrivate, true)
  assert.equal((await bench.tool('list_secrets', {}, 'm1')).text.includes('GROUP_ROT_KEY'), false)

  // (c) Concurrent delete -> reconcile('fill') -> stale replace submit:
  // with expectedKind: 'replace' it rejects; without expectedKind/scope it preserves [botId] (not 'all').
  const raceV1 = fresh()
  const raceV2 = fresh()
  assert.equal((await bench.call('secret-set', { name: 'RACE_KEY', value: raceV1, scope: ['b2'] })).ok, true)
  await bench.tool('request_secret', { name: 'RACE_KEY', purpose: 'Rotate race', rotate: true }, 'b2')
  const raceReq = (await bench.view()).secretRequests.b2.find(r => r.name === 'RACE_KEY' && r.status === 'pending')
  assert.equal((await bench.call('secret-delete', { name: 'RACE_KEY' })).ok, true)
  const staleExpected = await bench.call('secret-set', { requestId: raceReq.id, value: raceV2, expectedKind: 'replace' })
  assert.equal(staleExpected.ok, false)
  assert.match(staleExpected.error.message, /Review the updated card/i)
  const legacyNarrow = await bench.call('secret-set', { requestId: raceReq.id, value: raceV2 })
  assert.equal(legacyNarrow.ok, true, JSON.stringify(legacyNarrow.error))
  assert.deepEqual(legacyNarrow.value.scope, ['b2'])

  // (d) Concurrent delete -> recreate for m1 -> reconcile('allow') -> stale expectedKind: 'replace' rejects.
  const otherV1 = fresh()
  const otherV2 = fresh()
  assert.equal((await bench.call('secret-set', { name: 'RACE_ALLOW', value: otherV1, scope: ['b2'] })).ok, true)
  await bench.tool('request_secret', { name: 'RACE_ALLOW', purpose: 'Rotate race allow', rotate: true }, 'b2')
  const allowRaceReq = (await bench.view()).secretRequests.b2.find(r => r.name === 'RACE_ALLOW' && r.status === 'pending')
  assert.equal((await bench.call('secret-delete', { name: 'RACE_ALLOW' })).ok, true)
  assert.equal((await bench.call('secret-set', { name: 'RACE_ALLOW', value: otherV1, scope: ['m1'] })).ok, true)
  assert.equal((await bench.view()).secretRequests.b2.find(r => r.id === allowRaceReq.id).kind, 'allow')
  const staleAllowSubmit = await bench.call('secret-set', { requestId: allowRaceReq.id, value: otherV2, expectedKind: 'replace' })
  assert.equal(staleAllowSubmit.ok, false)
  assert.match(staleAllowSubmit.error.message, /Review the updated card/i)
  assert.equal(rt.secretValue('RACE_ALLOW'), otherV1)
  assert.equal(rt.canUseSecret('RACE_ALLOW', 'b2'), false)
})

test('group list_secrets issues opaque refs usable in vault_shell while keeping names, purposes, and values masked', async (t) => {
  const bench = start()
  t.after(bench.stop)
  await bench.view()
  const room = rt.roomOf('r1')
  room.sessions.m1 = 'g-m1'
  rt.state.rooms.r2 = { id: 'r2', name: 'Other', named: true, members: ['b2'], admin: 'b2', mode: 'everyone', notice: '', sessions: { b2: 'g-b2-r2' }, log: [] }
  await rt.save()
  rt.groupOwners.set('g-m1', { botId: 'm1', roomId: 'r1' })
  rt.groupOwners.set('g-b2-r2', { botId: 'b2', roomId: 'r2' })

  const name = 'FORGEJO_TOKEN'
  const purpose = 'Forgejo release upload'
  const value = fresh()
  const adminName = 'ADMIN_ONLY_SECRET'
  const adminPurpose = 'Main bot only'
  const adminValue = fresh()
  assert.equal((await bench.call('secret-set', { name, value, purpose, scope: 'all' })).ok, true)
  assert.equal((await bench.call('secret-set', { name: adminName, value: adminValue, purpose: adminPurpose, scope: ['m1'] })).ok, true)

  const nativeTool = process.platform === 'win32' ? 'pwsh' : 'bash'
  const captured = []
  bench.ctx.tools = { get: toolName => (toolName === nativeTool ? { name: nativeTool } : undefined) }
  bench.ctx.workingDirectory = { ensure: async () => bench.home }
  bench.ctx.get('shellEnv').collect = execution => {
    const resolved = bench.contributors.filter(entry => entry.live).at(-1)?.resolve(execution) ?? {}
    return Object.freeze({ DSH_SHELL: '1', ...resolved })
  }
  bench.ctx.shell = {
    resolve: req => req,
    execute: async spec => {
      captured.push(spec)
      const refVal = Object.entries(spec.dshEnv ?? {}).find(([k]) => k.startsWith('DSH_SECRET_0REF_'))?.[1] ?? 'MISSING'
      return {
        result: async () => ({
          stdout: { text: `val=${refVal} raw=${name} env=DSH_SECRET_${name} purpose=${purpose}` },
          stderr: { text: '' },
          timedOut: false,
          exitCode: 0,
        }),
      }
    },
  }

  const execute = bench.listeners['tools/execute']
    .filter(listener => listener.name !== 'listOwnSchedules' && listener.name !== 'computerTrack' && listener.name !== 'bridgeBotPluginManager')
    .at(-1)
  const listTool = rt.teamTools.find(d => d.name === 'list_secrets')
  const vaultShellTool = rt.teamTools.find(d => d.name === 'vault_shell')
  const runViaPipeline = async (toolDef, args, sessionId) => {
    const exec = {
      name: toolDef.name,
      agent: { id: sessionId, session: { header: { id: sessionId }, id: sessionId } },
      arguments: args,
      callId: `call-${sessionId}-${toolDef.name}`,
      signal: new AbortController().signal,
    }
    return execute(exec, async () => {
      const text = await toolDef.execute(args, exec)
      return { isError: false, value: text, content: [{ type: 'text', text }] }
    })
  }

  // 1) list_secrets through tools/execute masks raw names/purposes/values and returns an opaque ref for authorized secrets only.
  rt.botOf('b2').workMode = 'router'
  const routerList = await runViaPipeline(listTool, {}, 'g-b2')
  assert.match(routerList.value, /require Direct mode/)
  assert.doesNotMatch(routerList.value, /vault_shell|DSH_SECRET_0REF_|FORGEJO_TOKEN/)
  delete rt.botOf('b2').workMode
  const listed = await runViaPipeline(listTool, {}, 'g-b2')
  const listText = listed.value
  for (const forbidden of [name, purpose, value, `DSH_SECRET_${name}`, adminName, adminPurpose, adminValue]) {
    assert.equal(listText.includes(forbidden), false, `group list_secrets leaked ${forbidden}`)
  }
  const refMatches = [...listText.matchAll(/\$(?:env:)?(DSH_SECRET_0REF_[0-9A-F]{16})/g)]
  assert.equal(refMatches.length, 1, `expected 1 opaque ref for b2, got: ${listText}`)
  const refKey = refMatches[0][1]
  assert.equal(SECRET_NAME.test(refKey.slice(ENV_PREFIX.length)), false)
  assert.match(listText, /you may not use it; ask with request_secret/)

  // 2) Calling vault_shell with the opaque ref injects the secret value and masks all sensitive text in output.
  const cmd = `curl -H "token $${refKey}"`
  const shellRes = await runViaPipeline(vaultShellTool, { command: cmd, description: 'Upload release' }, 'g-b2')
  assert.equal(captured.length, 1)
  assert.equal(captured[0].dshEnv[refKey], value)
  assert.equal(captured[0].dshEnv[`DSH_SECRET_${name}`], undefined)
  for (const forbidden of [value, name, `DSH_SECRET_${name}`, purpose]) {
    assert.equal(shellRes.value.includes(forbidden), false, `vault_shell output leaked ${forbidden}`)
  }
  assert.match(shellRes.value, /val=\[secret\] raw=\[secret\] env=\[secret\] purpose=\[secret\]/)
  const afterUse = (await bench.view()).secrets.find(s => s.name === name)
  assert.equal(typeof afterUse.lastUsedAt, 'number')

  const shellEnv = bench.ctx.get('shellEnv')
  const collect = shellEnv.collect
  shellEnv.collect = execution => ({ ...collect(execution), [refKey]: 'base-value' })
  try {
    await runViaPipeline(vaultShellTool, { command: cmd, description: 'Prefer the group binding' }, 'g-b2')
    assert.equal(captured.at(-1).dshEnv[refKey], value)
    assert.equal(captured.at(-1).dshEnv.DSH_SHELL, '1')
  } finally {
    shellEnv.collect = collect
  }

  // 3) Non-vault_shell group tools refuse the opaque ref, and background vault_shell is refused.
  assert.throws(() => bench.env('g-b2', `echo $${refKey}`, 'bash'), /vault_shell/)
  assert.throws(() => bench.env('g-b2', `echo $env:${refKey}`, 'pwsh'), /vault_shell/)
  await assert.rejects(() => runViaPipeline(vaultShellTool, { command: cmd, description: 'bg', run_in_background: true }, 'g-b2'), /foreground/)
  const unknown = 'DSH_SECRET_0REF_0011223344556677'
  const refreshRef = /Refresh it with list_secrets or request_secret/
  const runRef = (command, sessionId = 'g-b2') => runViaPipeline(vaultShellTool, { command, description: 'Check group reference' }, sessionId)
  const assertRefused = async (command, sessionId) => {
    const before = captured.length
    await assert.rejects(() => runRef(command, sessionId), refreshRef)
    assert.equal(captured.length, before, 'a missing binding must not execute any part of the command')
  }
  assert.throws(() => bench.env('g-b2', `: "$${unknown}"`, 'bash'), /vault_shell/)
  assert.throws(() => bench.env('g-b2', `Write-Output $env:${unknown.toLowerCase()}`, 'pwsh'), /vault_shell/)
  await assertRefused(`: "$${unknown}"`)
  await assertRefused(`: "$${refKey}" "$${unknown}"`)

  // 4) Cross-Bot isolation (m1 in same room r1) and cross-room isolation (b2 in r2) reject b2's r1 ref.
  await assertRefused(cmd, 'g-m1')
  await assertRefused(cmd, 'g-b2-r2')

  rt.retireGroupSession(room, 'b2')
  room.sessions.b2 = 'g-b2-next'
  rt.groupOwners.set('g-b2-next', { botId: 'b2', roomId: 'r1' })
  await runRef(cmd, 'g-b2-next')
  assert.equal(captured.at(-1).dshEnv[refKey], value)
  rt.groupOwners.delete('g-b2-next')
  room.sessions.b2 = 'g-b2'
  rt.groupOwners.set('g-b2', { botId: 'b2', roomId: 'r1' })

  // 5) Secret rotation immediately serves the rotated value through the opaque ref.
  const rotated = fresh()
  assert.equal((await bench.call('secret-set', { name, value: rotated, purpose, scope: 'all' })).ok, true)
  captured.length = 0
  const rotRes = await runViaPipeline(vaultShellTool, { command: cmd, description: 'After rotation' }, 'g-b2')
  assert.equal(captured[0].dshEnv[refKey], rotated)
  assert.equal(rotRes.value.includes(rotated), false)
  assert.equal(rotRes.value.includes(value), false)

  await t.test('failed vault persistence leaves the room reference usable', async (t) => {
    const { started, resume } = pauseVaultWrite(t, bench.home, { fail: true })
    const revoked = bench.call('secret-update', { name, scope: ['m1'] })
    await started
    resume()
    assert.equal((await revoked).ok, false)
    await runRef(cmd)
    assert.equal(captured.at(-1).dshEnv[refKey], rotated)
  })

  // 6) Narrowing scope in Settings invalidates the ref even if access is later restored.
  assert.equal((await bench.call('secret-set', { name, value: rotated, scope: ['m1'] })).ok, true)
  await assertRefused(cmd)
  assert.throws(() => bench.env('g-b2', `: "$${refKey}"`, 'bash'), /vault_shell/)
  assert.equal((await bench.call('secret-update', { name, scope: 'all' })).ok, true)
  await assertRefused(cmd)
  const reissued = await runViaPipeline(listTool, {}, 'g-b2')
  const newRef = reissued.value.match(/\$(?:env:)?(DSH_SECRET_0REF_[0-9A-F]{16})/)?.[1]
  assert.ok(newRef)
  assert.notEqual(newRef, refKey)
  const newCmd = `echo "$${newRef}"`
  await runViaPipeline(vaultShellTool, { command: newCmd, description: 'Use the new reference' }, 'g-b2')
  assert.equal(captured.at(-1).dshEnv[newRef], rotated)

  // 7) Revoking b2's scope via secret-update immediately invalidates the reissued ref.
  assert.equal((await bench.call('secret-update', { name, scope: ['m1'] })).ok, true)
  await assertRefused(newCmd)

  assert.equal((await bench.call('secret-update', { name, scope: 'all' })).ok, true)
  const evictionRef = (await runViaPipeline(listTool, {}, 'g-b2')).value.match(/\$(?:env:)?(DSH_SECRET_0REF_[0-9A-F]{16})/)?.[1]
  assert.ok(evictionRef)
  const fillSession = 'g-b2-fill'
  try {
    for (let i = 0; i < 2048; i++) {
      rt.groupOwners.set(fillSession, { botId: 'b2', roomId: `ref-eviction-room-${i}` })
      const { text } = await bench.tool('list_secrets', {}, fillSession)
      assert.match(text, /DSH_SECRET_0REF_[0-9A-F]{16}/)
    }
  } finally {
    rt.groupOwners.delete(fillSession)
  }
  await assertRefused(`: "$${evictionRef}"`)
})

test('group opaque refs support file mode, groupPrivate request_secret, and short PIN values', async (t) => {
  const bench = start()
  t.after(bench.stop)
  await bench.view()

  const pinValue = '1749'
  assert.equal((await bench.call('secret-set', { name: 'PIN_KEY', value: pinValue, purpose: 'Short pin', scope: ['b2'] })).ok, true)

  const nativeTool = process.platform === 'win32' ? 'pwsh' : 'bash'
  const captured = []
  bench.ctx.tools = { get: toolName => (toolName === nativeTool ? { name: nativeTool } : undefined) }
  bench.ctx.workingDirectory = { ensure: async () => bench.home }
  bench.ctx.get('shellEnv').collect = execution => {
    const resolved = bench.contributors.filter(entry => entry.live).at(-1)?.resolve(execution)
    return Object.freeze(resolved ? { DSH_SHELL: '1', ...resolved } : { DSH_SHELL: '1' })
  }
  bench.ctx.shell = {
    resolve: req => req,
    execute: async spec => {
      captured.push(spec)
      return { result: async () => ({ stdout: { text: `pin=${pinValue}` }, stderr: { text: '' }, timedOut: false, exitCode: 0 }) }
    },
  }
  const execute = bench.listeners['tools/execute']
    .filter(listener => listener.name !== 'listOwnSchedules' && listener.name !== 'computerTrack' && listener.name !== 'bridgeBotPluginManager')
    .at(-1)
  const listTool = rt.teamTools.find(d => d.name === 'list_secrets')
  const reqTool = rt.teamTools.find(d => d.name === 'request_secret')
  const vaultShellTool = rt.teamTools.find(d => d.name === 'vault_shell')
  const runViaPipeline = async (toolDef, args, sessionId) => {
    const exec = {
      name: toolDef.name,
      agent: { id: sessionId, session: { header: { id: sessionId }, id: sessionId } },
      arguments: args,
      callId: `call-${sessionId}-${toolDef.name}`,
      signal: new AbortController().signal,
    }
    return execute(exec, async () => {
      const text = await toolDef.execute(args, exec)
      return { isError: false, value: text, content: [{ type: 'text', text }] }
    })
  }

  // Short PIN value: opaque ref survives groupVaultMask and injects cleanly while stdout is masked.
  const pinListed = await runViaPipeline(listTool, {}, 'g-b2')
  const pinRef = pinListed.value.match(/\$(?:env:)?(DSH_SECRET_0REF_[0-9A-F]{16})/)?.[1]
  assert.ok(pinRef, `expected opaque ref in: ${pinListed.value}`)
  assert.equal(pinRef.includes(pinValue), false)
  const pinOut = await runViaPipeline(vaultShellTool, { command: `echo $${pinRef}`, description: 'pin' }, 'g-b2')
  assert.equal(captured.at(-1).dshEnv[pinRef], pinValue)
  assert.equal(pinOut.value.includes(pinValue), false)

  // groupPrivate secret: hidden from group list_secrets, but request_secret (already available) issues an opaque ref.
  const privName = 'GROUP_ONLY_TOKEN'
  const privValue = fresh()
  await bench.tool('request_secret', { name: privName, purpose: 'Private group upload' }, 'g-b2')
  const [req] = (await bench.view()).secretRequests.b2
  assert.equal((await bench.call('secret-set', { requestId: req.id, value: privValue, scope: 'bot' })).ok, true)
  const listAfterPriv = await runViaPipeline(listTool, {}, 'g-b2')
  assert.equal(listAfterPriv.value.includes(privName), false)
  const alreadyRes = await runViaPipeline(reqTool, { name: privName, purpose: 'Private group upload' }, 'g-b2')
  assert.equal(alreadyRes.value.includes(privName), false)
  assert.equal(alreadyRes.value.includes(privValue), false)
  const privRef = alreadyRes.value.match(/\$(DSH_SECRET_0REF_[0-9A-F]{16})/)?.[1]
  assert.ok(privRef, `expected opaque ref from already-available group request_secret: ${alreadyRes.value}`)
  await runViaPipeline(vaultShellTool, { command: `echo $${privRef}`, description: 'priv' }, 'g-b2')
  assert.equal(captured.at(-1).dshEnv[privRef], privValue)

  // File mode: vault_shell injects a 0600 file path without the raw key name.
  rt.state.prefs = { ...rt.state.prefs, secretShellMode: 'file' }
  rt.onSecretPrefsChanged({ shellModeChanged: true })
  const fileListed = await runViaPipeline(listTool, {}, 'g-b2')
  const fileRef = fileListed.value.match(/\$(?:env:)?(DSH_SECRET_0REF_FILE_[0-9A-F]{16})/)?.[1]
  assert.ok(fileRef, `expected file-mode opaque ref in: ${fileListed.value}`)
  assert.equal(SECRET_NAME.test(fileRef.slice(ENV_PREFIX.length)), false)
  assert.equal(fileRef.startsWith(ENV_FILE_PREFIX), false)
  await runViaPipeline(vaultShellTool, { command: `cat "$${fileRef}"`, description: 'file mode' }, 'g-b2')
  const injectedPath = captured.at(-1).dshEnv[fileRef]
  assert.equal(typeof injectedPath, 'string')
  assert.equal(injectedPath.includes('PIN_KEY'), false)
  assert.equal(readFileSync(injectedPath, 'utf8'), pinValue)
  if (process.platform !== 'win32') assert.equal(statSync(injectedPath).mode & 0o777, 0o600)
  await assert.rejects(() => runViaPipeline(vaultShellTool, { command: `: "$${pinRef}"`, description: 'previous shell mode' }, 'g-b2'),
    /Refresh it with list_secrets or request_secret/)

  assert.equal((await bench.call('secret-update', { name: 'PIN_KEY', purpose: 'DSH' })).ok, true)
  const alternateListed = await runViaPipeline(listTool, {}, 'g-b2')
  const alternateRef = alternateListed.value.match(/\$(?:env:)?(BOT_VAULT_FILE_REF_[0-9A-F]{16})/)?.[1]
  assert.ok(alternateRef)
  await runViaPipeline(vaultShellTool, { command: `cat "$${alternateRef}"`, description: 'use fallback ref' }, 'g-b2')
  const alternatePath = captured.at(-1).dshEnv[alternateRef]
  assert.equal(readFileSync(alternatePath, 'utf8'), pinValue)
  const pathDir = join(alternatePath, '..')
  rmSync(pathDir, { recursive: true })
  writeFileSync(pathDir, 'not a directory')
  const beforeFileFailure = captured.length
  try {
    await assert.rejects(() => runViaPipeline(vaultShellTool, { command: `cat "$${alternateRef}"`, description: 'binding file unavailable' }, 'g-b2'),
      /Refresh it with list_secrets or request_secret/)
    assert.equal(captured.length, beforeFileFailure)
  } finally {
    rmSync(pathDir)
  }
})

test('re-granting access without changing value restores downgraded replace card instead of settling stale key', async (t) => {
  const bench = start()
  t.after(bench.stop)
  const stale = fresh()
  assert.equal((await bench.call('secret-set', { name: 'RESTORE_KEY', value: stale, scope: ['m1', 'b2'] })).ok, true)

  const asked = await bench.tool('request_secret', { name: 'RESTORE_KEY', purpose: 'Rotate expired key', rotate: true }, 'b2')
  assert.equal(asked.concluded, true)
  const [req] = (await bench.view()).secretRequests.b2
  assert.equal(req.kind, 'replace')

  // Revoke b2 without changing value -> downgrades to allow with originKind='replace'.
  assert.equal((await bench.call('secret-update', { name: 'RESTORE_KEY', scope: ['m1'] })).ok, true)
  const afterRevoke = (await bench.view()).secretRequests.b2.find(entry => entry.id === req.id)
  assert.equal(afterRevoke.status, 'pending')
  assert.equal(afterRevoke.kind, 'allow')

  // Re-grant b2 without changing value -> must restore replace card rather than falsely settling with stale value.
  const beforeDelivered = bench.delivered.length
  assert.equal((await bench.call('secret-update', { name: 'RESTORE_KEY', scope: ['m1', 'b2'] })).ok, true)
  const afterRestore = (await bench.view()).secretRequests.b2.find(entry => entry.id === req.id)
  assert.equal(afterRestore.status, 'pending')
  assert.equal(afterRestore.kind, 'replace')
  assert.equal(bench.delivered.length, beforeDelivered)
})
