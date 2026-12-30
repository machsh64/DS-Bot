import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const fresh = (prefix = 'val') => `${prefix}-${randomBytes(10).toString('hex')}`

function createFakeOpBinary(dir, { values = {} } = {}) {
  const statePath = join(dir, 'op-state.json')
  writeFileSync(statePath, JSON.stringify({ values }))
  const jsPath = join(dir, 'fake-op.mjs')
  writeFileSync(jsPath, `
import { readFileSync } from 'node:fs'

const state = JSON.parse(readFileSync(${JSON.stringify(statePath)}, 'utf8'))
const args = process.argv.slice(2)
let i = 0
while (i < args.length && args[i].startsWith('--')) i += 1
const cmd = args[i]

if (cmd === 'inject') {
  const idx = args.indexOf('-i')
  const tplPath = idx >= 0 ? args[idx + 1] : null
  if (!tplPath) { process.stderr.write('missing -i\\n'); process.exit(2) }
  const tpl = readFileSync(tplPath, 'utf8')
  const out = tpl.replace(/\\{\\{\\s*(op:\\/\\/[^\\s}]+)\\s*\\}\\}/g, (_m, ref) => {
    if (!(ref in state.values)) {
      process.stderr.write('item not found: ' + ref + '\\n')
      process.exit(1)
    }
    return state.values[ref]
  })
  process.stdout.write(out)
  process.exit(0)
}

if (cmd === 'read') {
  const ref = args.at(-1)
  if (!(ref in state.values)) {
    process.stderr.write('item not found: ' + ref + '\\n')
    process.exit(1)
  }
  process.stdout.write(state.values[ref])
  process.exit(0)
}

process.stderr.write('unknown command: ' + cmd + '\\n')
process.exit(2)
`)
  const scriptPath = join(dir, process.platform === 'win32' ? 'fake-op.cmd' : 'fake-op')
  if (process.platform === 'win32') {
    writeFileSync(scriptPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`)
  } else {
    writeFileSync(scriptPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`)
    chmodSync(scriptPath, 0o755)
  }
  const setValues = (nextValues) => writeFileSync(statePath, JSON.stringify({ values: nextValues }))
  return { bin: process.execPath, binArgs: [jsPath], setValues }
}

async function setupFileModeRuntime(t, { localVal, opVal }) {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-shell-file-prune-'))
  const home = join(dir, 'home')
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 })
  })
  const fakeOp = createFakeOpBinary(dir, { values: { 'op://Dev/App/token': opVal } })
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    prefs: { secretShellMode: 'file' },
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief', lab: 'deepseek', instructions: '', createdAt: 1 },
      bLocal: { id: 'bLocal', sessionId: 'bLocal', name: 'LocalOnly', role: 'Dev', model: 'local-codex-cli/default', instructions: '', createdAt: 2 },
      bMixed: { id: 'bMixed', sessionId: 'bMixed', name: 'Mixed', role: 'Dev', model: 'local-codex-cli/default', instructions: '', createdAt: 3 },
      bOpIdle: { id: 'bOpIdle', sessionId: 'bOpIdle', name: 'OpIdle', role: 'Dev', model: 'local-codex-cli/default', instructions: '', createdAt: 4 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  writeFileSync(join(home, 'secrets.json'), JSON.stringify({
    version: 1,
    secrets: [
      { name: 'LOCAL_API_KEY', value: localVal, scope: ['bLocal', 'bMixed'], purpose: 'Local key', createdAt: 1, updatedAt: 1 },
      { name: 'OP_TOKEN', kind: 'external', providerId: 'onepassword', reference: 'op://Dev/App/token', scope: ['bMixed', 'bOpIdle'], purpose: '1P key', createdAt: 2, updatedAt: 2 },
    ],
  }))
  ctx = fakeContext()
  const rt = createRuntime(ctx, {
    home,
    github: false,
    diagnosticsFile: false,
    secretProviders: { onepassword: { bin: fakeOp.bin, binArgs: fakeOp.binArgs } },
  })
  await rt.load()
  await rt.loadSecrets()

  const provider = 'local-codex-cli'
  const { adapter } = ctx.adapters.find(entry => entry.routes.includes(provider))
  const origSpawn = adapter.deps.spawnEngine
  t.mock.method(adapter.deps, 'spawnEngine', () => ({
    open: async () => ({ threadId: `t-${randomBytes(4).toString('hex')}`, resumed: true, next: () => new Promise(() => {}) }),
    cancel: () => {},
    closeSession: async () => {},
    forget: () => {},
    close: async () => {},
  }))
  t.after(() => { adapter.deps.spawnEngine = origSpawn })

  let secretNotifyCount = 0
  const origSecretsChanged = rt.secretsChanged
  rt.secretsChanged = () => {
    secretNotifyCount += 1
    origSecretsChanged?.()
  }

  const warm = sid => adapter.liveFor({ sessionId: sid, provider, model: 'default' }, 'workspace-write')
  const waitClosed = async (sid, live) => {
    for (let i = 0; i < 100 && (!live.dead || adapter.live.has(sid)); i += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(live.dead, true, `${sid} live must close`)
    assert.equal(adapter.live.has(sid), false, `${sid} removed from adapter.live`)
  }
  const settle = () => new Promise(resolve => setTimeout(resolve, 30))

  return {
    rt,
    adapter,
    fakeOp,
    warm,
    waitClosed,
    settle,
    getNotifyCount: () => secretNotifyCount,
    resetNotifyCount: () => { secretNotifyCount = 0 },
  }
}

test('Shell File Mode: invalidateExternal(providerId) prunes only invalidated external files and preserves valid local vault files for warm and running local agents', async (t) => {
  const localVal = fresh('local')
  const opVal = fresh('op')
  const { rt, adapter, warm, waitClosed, settle, getNotifyCount, resetNotifyCount } = await setupFileModeRuntime(t, { localVal, opVal })

  const liveLocal = await warm('bLocal')
  const liveMixed = await warm('bMixed')
  const liveOpIdle = await warm('bOpIdle')

  // Simulate an in-flight running turn on bMixed so secretsChanged() marks it stale rather than killing mid-turn.
  liveMixed.state = 'running'

  const localPathA = liveLocal.secrets.DSH_SECRET_FILE_LOCAL_API_KEY
  const localPathMixed = liveMixed.secrets.DSH_SECRET_FILE_LOCAL_API_KEY
  const opPathMixed = liveMixed.secrets.DSH_SECRET_FILE_OP_TOKEN
  const opPathIdle = liveOpIdle.secrets.DSH_SECRET_FILE_OP_TOKEN

  assert.equal(typeof localPathA, 'string')
  assert.equal(typeof localPathMixed, 'string')
  assert.equal(typeof opPathMixed, 'string')
  assert.equal(typeof opPathIdle, 'string')
  assert.equal(readFileSync(localPathA, 'utf8'), localVal)
  assert.equal(readFileSync(localPathMixed, 'utf8'), localVal)
  assert.equal(readFileSync(opPathMixed, 'utf8'), opVal)
  assert.equal(readFileSync(opPathIdle, 'utf8'), opVal)

  resetNotifyCount()
  const res = await rt.secretEndpoint('secret-refresh-external', { providerId: 'onepassword', resolve: false })
  assert.equal(res.refreshed, true)
  assert.equal(getNotifyCount(), 1, 'cached external invalidation notifies rt.secretsChanged')

  // Invalidated provider files are immediately unlinked and idle external-only session recycles.
  assert.equal(existsSync(opPathMixed), false, 'invalidated external file for bMixed must be unlinked')
  assert.equal(existsSync(opPathIdle), false, 'invalidated external file for bOpIdle must be unlinked')
  await waitClosed('bOpIdle', liveOpIdle)

  // Running mixed session is marked stale for post-turn recycle, yet its still-valid local secret file stays intact mid-turn.
  assert.equal(liveMixed.dead, false, 'running local-agent turn is not killed mid-turn')
  assert.equal(liveMixed.secretsStale, true, 'running mixed session marked stale after its external secret was invalidated')
  assert.equal(existsSync(localPathMixed), true, 'running mixed session local vault file must stay on disk mid-turn')
  assert.equal(readFileSync(localPathMixed, 'utf8'), localVal)
  assert.equal(rt.secretEnvForSession('bMixed').DSH_SECRET_FILE_LOCAL_API_KEY, localPathMixed, 'local vault file path stays stable')

  // Unrelated local-only Bot keeps its exact file on disk and stays warm without spurious recycle.
  await settle()
  assert.equal(existsSync(localPathA), true, 'unrelated local vault file must remain on disk')
  assert.equal(readFileSync(localPathA, 'utf8'), localVal)
  assert.equal(rt.secretEnvForSession('bLocal').DSH_SECRET_FILE_LOCAL_API_KEY, localPathA, 'unrelated Bot keeps identical shell file path')
  assert.equal(liveLocal.dead, false, 'unrelated warm local-agent session must not be recycled')
  assert.equal(adapter.live.get('bLocal'), liveLocal)
  assert.equal(rt.secrets.activeShellFilePaths().has(localPathA), true)
  assert.equal(rt.secrets.activeShellFilePaths().has(localPathMixed), true)
  assert.equal(rt.secrets.activeShellFilePaths().has(opPathMixed), false)
  assert.equal(rt.secrets.activeShellFilePaths().has(opPathIdle), false)
})

test('Shell File Mode: invalidateExternal() with hadCachedValues === false preserves valid local and other-provider files without dangling paths or spurious notifications', async (t) => {
  const localVal = fresh('local')
  const opVal = fresh('op')
  const { rt, adapter, warm, settle, getNotifyCount, resetNotifyCount } = await setupFileModeRuntime(t, { localVal, opVal })

  const liveLocal = await warm('bLocal')
  const liveOpIdle = await warm('bOpIdle')
  const localPath = liveLocal.secrets.DSH_SECRET_FILE_LOCAL_API_KEY
  const opPath = liveOpIdle.secrets.DSH_SECRET_FILE_OP_TOKEN
  assert.equal(readFileSync(localPath, 'utf8'), localVal)
  assert.equal(readFileSync(opPath, 'utf8'), opVal)

  // Case A: invalidating a different provider with no cached entries must touch neither local nor 1Password files.
  resetNotifyCount()
  await rt.secretEndpoint('secret-refresh-external', { providerId: 'other-provider', resolve: false })
  await settle()
  assert.equal(getNotifyCount(), 0, 'unrelated provider invalidation with no cached values does not emit secretsChanged')
  assert.equal(existsSync(localPath), true, 'local vault file stays on disk')
  assert.equal(readFileSync(localPath, 'utf8'), localVal)
  assert.equal(existsSync(opPath), true, 'other external provider file stays on disk')
  assert.equal(readFileSync(opPath, 'utf8'), opVal)
  assert.equal(rt.secretEnvForSession('bLocal').DSH_SECRET_FILE_LOCAL_API_KEY, localPath)
  assert.equal(rt.secretEnvForSession('bOpIdle').DSH_SECRET_FILE_OP_TOKEN, opPath)
  assert.equal(liveLocal.dead, false)
  assert.equal(liveOpIdle.dead, false)

  // Case B: invalidate 1Password once (emptying external cache), then invoke global refresh again when hadCachedValues === false.
  await rt.secretEndpoint('secret-refresh-external', { providerId: 'onepassword', resolve: false })
  assert.equal(existsSync(opPath), false)
  assert.equal(existsSync(localPath), true)

  resetNotifyCount()
  await rt.secretEndpoint('secret-refresh-external', { resolve: false })
  await settle()
  assert.equal(getNotifyCount(), 0, 'empty-cache global refresh preserves #3759 no-spurious-notification contract')
  assert.equal(existsSync(localPath), true, 'empty-cache refresh must not delete local vault file or leave dangling path')
  assert.equal(readFileSync(localPath, 'utf8'), localVal)
  assert.equal(rt.secretEnvForSession('bLocal').DSH_SECRET_FILE_LOCAL_API_KEY, localPath)
  assert.equal(liveLocal.dead, false)
  assert.equal(adapter.live.get('bLocal'), liveLocal)
})

test('Shell File Mode: onSecretPrefsChanged preserves local vault files on providersChanged-only updates and wipes all shell files on file -> env switch', async (t) => {
  const localVal = fresh('local')
  const opVal = fresh('op')
  const { rt, adapter, warm, waitClosed, settle } = await setupFileModeRuntime(t, { localVal, opVal })

  const liveLocal = await warm('bLocal')
  const liveMixed = await warm('bMixed')
  const liveOpIdle = await warm('bOpIdle')
  liveMixed.state = 'running'

  const localPathA = liveLocal.secrets.DSH_SECRET_FILE_LOCAL_API_KEY
  const localPathMixed = liveMixed.secrets.DSH_SECRET_FILE_LOCAL_API_KEY
  const opPathMixed = liveMixed.secrets.DSH_SECRET_FILE_OP_TOKEN
  const opPathIdle = liveOpIdle.secrets.DSH_SECRET_FILE_OP_TOKEN

  // 1. Provider prefs change while remaining in Shell File Mode: only external files unlink; local files stay intact.
  rt.onSecretPrefsChanged({ shellModeChanged: false, providersChanged: true })
  assert.equal(existsSync(opPathMixed), false, 'external file unlinked on providersChanged')
  assert.equal(existsSync(opPathIdle), false, 'external file unlinked on providersChanged')
  await waitClosed('bOpIdle', liveOpIdle)

  await settle()
  assert.equal(existsSync(localPathA), true, 'local vault file preserved on providersChanged in file mode')
  assert.equal(readFileSync(localPathA, 'utf8'), localVal)
  assert.equal(existsSync(localPathMixed), true, 'running mixed session local vault file preserved on providersChanged')
  assert.equal(readFileSync(localPathMixed, 'utf8'), localVal)
  assert.equal(rt.secretEnvForSession('bLocal').DSH_SECRET_FILE_LOCAL_API_KEY, localPathA)
  assert.equal(liveLocal.dead, false, 'local-only session stays warm when only provider prefs changed')
  assert.equal(adapter.live.get('bLocal'), liveLocal)

  // 2. Switching shell mode from file -> env wipes every shell file immediately and recycles remaining file-mode sessions.
  rt.state.prefs = { ...rt.state.prefs, secretShellMode: 'env' }
  rt.onSecretPrefsChanged({ shellModeChanged: true, providersChanged: false })
  assert.equal(existsSync(localPathA), false, 'switching file -> env must unlink all shell files')
  assert.equal(existsSync(localPathMixed), false, 'switching file -> env must unlink all shell files')
  assert.equal(rt.secrets.activeShellFilePaths().size, 0, 'no active shell file paths remain in env mode')
  await waitClosed('bLocal', liveLocal)
  assert.deepEqual(rt.secretEnvForSession('bLocal'), { DSH_SECRET_LOCAL_API_KEY: localVal })
})
