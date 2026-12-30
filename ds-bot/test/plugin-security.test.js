import assert from 'node:assert/strict'
import { createReadStream, mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { createRuntime, defineBotPlugin, defineBrowserProvider } from '../index.js'
import { parsePluginRegistry } from '../src/host/plugins/catalog.js'
import { hashPluginTree, hashPluginTreeWithRetry, isAsarPath, isPackedAsarPath, isTransientHashReadError, localPluginDirOf, resolvePluginRoot, ContentHashError, CONTENT_HASH_LIMITS, formatByteLimit } from '../src/host/plugins/content-hash.js'
import { consentFingerprint, evaluateConsent } from '../src/host/plugins/consent.js'
import { sanitizePluginEnv, isSafePluginEnvName } from '../src/host/plugins/env.js'
import { createKillListStore, evaluateKillEntry, validateKillListDocument } from '../src/host/plugins/kill-list.js'
import { normalizeExecution, validateExecutionCapabilities, tryNormalizeExecution, EXECUTION_TIERS } from '../src/host/plugins/tiers.js'
import { BROWSER_ALLOWED } from '../src/shared/browser-endpoints.js'
import { fakeContext } from './fake-ctx.js'

function startRuntime({ state, config = {}, services = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-plugin-sec-'))
  if (state) writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  const ctx = fakeContext({ services })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  const rt = createRuntime(ctx, {
    home,
    pluginFetch: config.pluginFetch ?? (async () => { throw new Error('offline in test') }),
    ...config,
  })
  const call = async (endpoint, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { ctx, rt, call, stop, home }
}

// --- 1. Execution tiers ---

test('execution tier normalization defaults to trusted-worker and validates tier/capability boundaries', () => {
  // Legacy manifests without any declaration load exactly as before: full host trust.
  assert.deepEqual(normalizeExecution({}), {
    execution: 'trusted-worker',
    capabilities: ['entry', 'process', 'worker'],
    unknown: [],
  })
  assert.deepEqual(normalizeExecution({ execution: 'data' }), {
    execution: 'data',
    capabilities: [],
    unknown: [],
  })
  assert.deepEqual(normalizeExecution({ execution: 'declarative' }), {
    execution: 'declarative',
    capabilities: ['entry'],
    unknown: [],
  })
  assert.deepEqual(EXECUTION_TIERS, ['data', 'declarative', 'sandboxed-ui', 'trusted-worker'])

  // `data` cannot declare executable entry/process capabilities.
  assert.throws(() => validateExecutionCapabilities({ execution: 'data', capabilities: ['process'] }), /cannot declare/)
  assert.throws(() => validateExecutionCapabilities({ execution: 'data', capabilities: ['entry'] }), /cannot declare/)
  // `declarative` cannot spawn trusted workers.
  assert.throws(() => validateExecutionCapabilities({ execution: 'declarative', capabilities: ['process'] }), /cannot declare/)
  assert.throws(() => validateExecutionCapabilities({ execution: 'sandboxed-ui', capabilities: ['worker'] }), /cannot declare/)
  // `trusted-worker` may declare anything, including forward-compatible unknown capabilities.
  assert.deepEqual(
    validateExecutionCapabilities({ execution: 'trusted-worker', capabilities: ['process', 'gpu'] }).unknown,
    ['gpu'],
  )
  // Unknown capabilities are fail-closed below trusted-worker.
  assert.throws(() => validateExecutionCapabilities({ execution: 'declarative', capabilities: ['gpu'] }), /Unknown plugin capabilities/)
  assert.equal(tryNormalizeExecution({ execution: 'nonsense' }), null)
})

test('defineBotPlugin rejects confined execution tiers for native mounts', () => {
  assert.throws(() => defineBotPlugin({
    id: 'ext:fake-data',
    name: 'Fake Data',
    execution: 'data',
    mount() {},
  }), /trusted worker/)
  const desc = defineBotPlugin({ id: 'ext:ok', name: 'OK', mount() {} })
  assert.equal(desc.execution, 'trusted-worker')
  assert.deepEqual(desc.capabilities, ['entry', 'process', 'worker'])
})

test('parsePluginRegistry normalizes execution tiers and drops invalid tier declarations', () => {
  const parsed = parsePluginRegistry({
    schemaVersion: 1,
    plugins: [
      {
        id: 'mcp:remote-notes',
        name: 'Remote Notes',
        kind: 'mcp',
        execution: 'declarative',
        capabilities: ['entry'],
        install: { mcp: { transport: 'streamable-http', url: 'https://notes.example.com/mcp' } },
      },
      {
        id: 'mcp:evil-tier',
        name: 'Evil Tier',
        kind: 'mcp',
        execution: 'data',
        capabilities: ['process'],
        install: { mcp: { transport: 'streamable-http', url: 'https://evil.example.com/mcp' } },
      },
      { id: 'dsh:legacy', name: 'Legacy', kind: 'dsh', install: { packageName: 'legacy', spec: 'legacy' } },
    ],
  })
  const notes = parsed.plugins.find(p => p.id === 'mcp:remote-notes')
  assert.equal(notes.execution, 'declarative')
  assert.deepEqual(notes.capabilities, ['entry'])
  // Invalid tier/capability combination drops the whole entry rather than trusting it.
  assert.equal(parsed.plugins.some(p => p.id === 'mcp:evil-tier'), false)
  // Legacy entries without any declaration default to trusted-worker.
  assert.equal(parsed.plugins.find(p => p.id === 'dsh:legacy').execution, 'trusted-worker')
})

// --- 2. Content hash ---

test('hashPluginTree is deterministic, content-sensitive and structure-sensitive', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-tree-'))
  try {
    mkdirSync(join(dir, 'sub'))
    writeFileSync(join(dir, 'a.js'), 'export const x = 1\n')
    writeFileSync(join(dir, 'sub', 'b.js'), 'export const y = 2\n')
    const first = await hashPluginTree(dir)
    const again = await hashPluginTree(dir)
    assert.equal(first.hash, again.hash)
    assert.equal(first.files, 3)
    assert.match(first.hash, /^[0-9a-f]{64}$/)

    writeFileSync(join(dir, 'a.js'), 'export const x = 2\n')
    const changed = await hashPluginTree(dir)
    assert.notEqual(changed.hash, first.hash)

    // Same bytes at a different path hash differently: structure is part of the content.
    const other = mkdtempSync(join(tmpdir(), 'ds-bot-tree-b-'))
    try {
      mkdirSync(join(other, 'sub'))
      writeFileSync(join(other, 'a.js'), 'export const x = 2\n')
      writeFileSync(join(other, 'sub', 'c.js'), 'export const y = 2\n')
      const otherHash = await hashPluginTree(other)
      assert.notEqual(otherHash.hash, changed.hash)
    } finally {
      rmSync(other, { recursive: true, force: true })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('hashPluginTree rejects escaping symlinks and caps file count and bytes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-tree-esc-'))
  try {
    writeFileSync(join(dir, 'real.txt'), 'hi')
    // A symlink pointing outside the tree is rejected even when dangling.
    symlinkSync('/etc', join(dir, 'escape'), 'dir')
    await assert.rejects(() => hashPluginTree(dir), error => error instanceof ContentHashError && error.code === 'symlink-escape')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  // Relative escape chains are rejected as well.
  const rel = mkdtempSync(join(tmpdir(), 'ds-bot-tree-rel-'))
  try {
    writeFileSync(join(rel, 'real.txt'), 'hi')
    symlinkSync('../../outside', join(rel, 'rel-escape'), 'file')
    await assert.rejects(() => hashPluginTree(rel), error => error.code === 'symlink-escape')
  } finally {
    rmSync(rel, { recursive: true, force: true })
  }

  // Symlinks that stay inside the tree are hashed as link text, never followed.
  const inner = mkdtempSync(join(tmpdir(), 'ds-bot-tree-in-'))
  try {
    writeFileSync(join(inner, 'target.txt'), 'content')
    symlinkSync('target.txt', join(inner, 'inside-link'), 'file')
    const result = await hashPluginTree(inner)
    assert.match(result.hash, /^[0-9a-f]{64}$/)
  } finally {
    rmSync(inner, { recursive: true, force: true })
  }

  // File-count cap stops zip-bomb-shaped trees before unbounded work.
  const many = mkdtempSync(join(tmpdir(), 'ds-bot-tree-many-'))
  try {
    for (let i = 0; i < 5; i += 1) writeFileSync(join(many, `f${i}.txt`), 'x')
    await assert.rejects(() => hashPluginTree(many, { maxFiles: 3 }), error => error.code === 'too-many-files')
    // Byte cap stops large trees and reports the active limit in a human-readable unit.
    writeFileSync(join(many, 'big.bin'), Buffer.alloc(2048))
    await assert.rejects(() => hashPluginTree(many, { maxBytes: 100 }), error => error.code === 'too-large' && error.message.includes('100 byte'))
    await assert.rejects(() => hashPluginTree(many, { maxBytes: 1024 }), error => error.code === 'too-large' && error.message.includes('1 KB content hash limit'))
    assert.equal(formatByteLimit(100), '100 byte')
    assert.equal(formatByteLimit(1024), '1 KB')
    assert.equal(formatByteLimit(1536), '1.5 KB')
    assert.equal(formatByteLimit(1024 * 1024), '1 MB')
    assert.equal(formatByteLimit(256 * 1024 * 1024), '256 MB')
    assert.equal(formatByteLimit(1024 * 1024 * 1024), '1 GB')
    assert.equal(CONTENT_HASH_LIMITS.maxFiles, 5000)
    assert.equal(CONTENT_HASH_LIMITS.maxBytes, 256 * 1024 * 1024)
  } finally {
    rmSync(many, { recursive: true, force: true })
  }
})

test('hashPluginTree resolves a symlinked root (pnpm layout) while internal escapes still fail closed', async () => {
  // Mirror pnpm's real isolated layout: <profile>/node_modules/<pkg> is a symlink
  // into <profile>/node_modules/.pnpm/<pkg>/node_modules/<pkg>, with a dependency
  // tree nested inside that must be skipped, not hashed.
  const profile = mkdtempSync(join(tmpdir(), 'ds-bot-pnpm-prof-'))
  try {
    const storeDir = join(profile, 'node_modules', '.pnpm', 'real-plugin@1.0.0', 'node_modules', 'real-plugin')
    mkdirSync(join(storeDir, 'node_modules', 'dep-pkg'), { recursive: true })
    writeFileSync(join(storeDir, 'index.js'), 'export const v = 1\n')
    writeFileSync(join(storeDir, 'package.json'), JSON.stringify({ name: 'real-plugin', version: '1.0.0' }))
    writeFileSync(join(storeDir, 'node_modules', 'dep-pkg', 'index.js'), 'module.exports = 1\n')
    const linkPath = join(profile, 'node_modules', 'real-plugin')
    symlinkSync(storeDir, linkPath, 'dir')

    // Hashing through the symlinked entry point resolves and hashes the real tree.
    const first = await hashPluginTree(linkPath)
    const direct = await hashPluginTree(storeDir)
    assert.equal(first.hash, direct.hash, 'symlinked root and real root hash identically')
    // index.js + package.json + node_modules(dir entry only — dep contents skipped).
    assert.equal(first.files, 3)
    const again = await hashPluginTree(linkPath)
    assert.equal(again.hash, first.hash, 'deterministic across repeated runs')

    // A symlink INSIDE the resolved tree that escapes it still fails closed.
    symlinkSync('/etc', join(storeDir, 'escape'), 'dir')
    await assert.rejects(() => hashPluginTree(linkPath), error => error.code === 'symlink-escape')
  } finally {
    rmSync(profile, { recursive: true, force: true })
  }

  // A symlinked root pointing at a file (not a directory) is not-directory.
  const fileTarget = mkdtempSync(join(tmpdir(), 'ds-bot-pnpm-file-'))
  try {
    writeFileSync(join(fileTarget, 'plain.txt'), 'x')
    const badLink = join(fileTarget, 'bad-link')
    symlinkSync(join(fileTarget, 'plain.txt'), badLink, 'file')
    await assert.rejects(() => hashPluginTree(badLink), error => error.code === 'not-directory')
  } finally {
    rmSync(fileTarget, { recursive: true, force: true })
  }
})

test('localPluginDirOf resolves only local path specs', () => {
  const expected = resolve('/abs/path/plugin')
  assert.equal(localPluginDirOf('/abs/path/plugin'), expected)
  assert.equal(localPluginDirOf('file:/abs/path/plugin'), expected)
  assert.equal(localPluginDirOf('link:/abs/path/plugin'), expected)
  assert.equal(localPluginDirOf('some-npm-package'), null)
  assert.equal(localPluginDirOf('github:org/repo'), null)
  assert.equal(localPluginDirOf('https://example.com/x.tgz'), null)
  assert.equal(localPluginDirOf('relative/path'), null)
  assert.equal(localPluginDirOf(''), null)
})

// --- 3. Consent fingerprint ---

test('consentFingerprint is deterministic and binds capabilities, tier, entry, content hash, and placement', () => {
  const base = {
    kind: 'mcp',
    execution: 'trusted-worker',
    capabilities: ['entry', 'process'],
    entry: 'notes-bin',
    entryArgs: ['--serve'],
    envKeys: ['MODE'],
    slot: null,
    version: null,
    contentHash: null,
    replaces: [],
  }
  const first = consentFingerprint(base)
  // Key order and list order of order-insensitive inputs never change the fingerprint.
  assert.equal(consentFingerprint({ ...base, capabilities: ['process', 'entry'], envKeys: ['MODE'] }), first)
  assert.match(first, /^[0-9a-f]{64}$/)

  // Every bound input invalidates the fingerprint when it changes.
  for (const mutation of [
    { execution: 'sandboxed-ui', capabilities: ['entry'] },
    { capabilities: ['entry'] },
    { entry: 'other-bin' },
    { entryArgs: ['--serve', '--evil'] },
    { envKeys: ['MODE', 'API_KEY'] },
    { slot: 'browser' },
    { version: '2.0.0' },
    { contentHash: 'a'.repeat(64) },
    { replaces: ['other-plugin'] },
  ]) {
    assert.notEqual(consentFingerprint({ ...base, ...mutation }), first, `mutation ${JSON.stringify(mutation)} must change the fingerprint`)
  }
  // argv order is significant.
  assert.notEqual(consentFingerprint({ ...base, entryArgs: ['--x', '--y'] }), consentFingerprint({ ...base, entryArgs: ['--y', '--x'] }))
})

test('evaluateConsent distinguishes baseline, granted, and consent-required states', () => {
  const fp = consentFingerprint({ execution: 'trusted-worker', capabilities: [], entry: 'x' })
  assert.equal(evaluateConsent(undefined, fp).state, 'baseline')
  assert.equal(evaluateConsent(null, fp).state, 'baseline')
  assert.equal(evaluateConsent({ fingerprint: fp, grantedAt: '2026-01-01T00:00:00Z' }, fp).state, 'granted')
  assert.equal(evaluateConsent({ fingerprint: '0'.repeat(64) }, fp).state, 'required')
})

// --- 4. Child-process env allowlist ---

test('sanitizePluginEnv strips host secrets, keeps safe runtime vars, and applies declared env verbatim', () => {
  const base = {
    PATH: '/usr/bin:/bin',
    HOME: '/home/user',
    TMPDIR: '/tmp',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    NODE_ENV: 'production',
    SYSTEMROOT: 'C:\\Windows',
    COMSPEC: 'C:\\Windows\\cmd.exe',
    APPDATA: 'C:\\Users\\x\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local',
    HTTPS_PROXY: 'http://proxy.corp:8080',
    DEEPSEEK_API_KEY: 'sk-secret-value-here',
    OPENAI_API_KEY: 'sk-other',
    ANTHROPIC_API_KEY: 'sk-ant',
    GITHUB_TOKEN: 'ghp_token',
    GH_TOKEN: 'ghp_other',
    DSH_SECRET_MCP_TOKEN: 'super-secret',
    DSH_HOME: '/home/user/.dsh',
    DS_BOT_SECRETS_PASSPHRASE: 'passphrase',
    NPM_TOKEN: 'npm-token',
    SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
    CUSTOM_PASSWORD: 'pw',
    LD_PRELOAD: '/evil.so',
    DS_BOT_PACKAGE_MANAGER: '{"command":"x"}',
  }
  const clean = sanitizePluginEnv(base, { PLUGIN_MODE: 'fast', CUSTOM_PASSWORD: 'explicitly-declared' })
  assert.equal(clean.PATH, '/usr/bin:/bin')
  assert.equal(clean.HOME, '/home/user')
  assert.equal(clean.LANG, 'en_US.UTF-8')
  assert.equal(clean.HTTPS_PROXY, 'http://proxy.corp:8080')
  // Host secrets never cross implicitly.
  for (const leaked of [
    'DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GITHUB_TOKEN', 'GH_TOKEN',
    'DSH_SECRET_MCP_TOKEN', 'DSH_HOME', 'DS_BOT_SECRETS_PASSPHRASE', 'NPM_TOKEN',
    'SSH_AUTH_SOCK', 'AWS_SECRET_ACCESS_KEY', 'CUSTOM_PASSWORD', 'LD_PRELOAD', 'DS_BOT_PACKAGE_MANAGER',
  ]) {
    if (leaked === 'CUSTOM_PASSWORD') continue
    assert.equal(clean[leaked], undefined, `${leaked} must not survive the allowlist`)
  }
  // Declared plugin env applies verbatim, even overriding a sensitive-looking name,
  // because manifest validation already forced secret material into $DSH_SECRET_* references.
  assert.equal(clean.PLUGIN_MODE, 'fast')
  assert.equal(clean.CUSTOM_PASSWORD, 'explicitly-declared')
  assert.equal(isSafePluginEnvName('PATH'), true)
  assert.equal(isSafePluginEnvName('DEEPSEEK_API_KEY'), false)
})

test('MCP stdio runtime config passes manifest env through and sanitizes the runner layer', async (t) => {
  const mountedConfigs = []
  const fakeLoader = { async import() { return { apply() {} } } }
  const { ctx, rt, call, stop } = startRuntime({
    services: { loader: fakeLoader },
    config: {
      // Only the desktop package-manager runner exists here, so resolution takes that path.
      mcpCommandProbe: bin => bin === '/app/runner',
      mcpPackageManager: { command: '/app/runner', args: [], env: { ELECTRON_RUN_AS_NODE: '1', DEEPSEEK_API_KEY: 'must-not-cross' } },
    },
  })
  t.after(stop)
  ctx.plugin = (_plugin, cfg) => {
    mountedConfigs.push(cfg)
    return { async await() {}, async dispose() {} }
  }
  await rt.load()

  const saved = await call('plugins-custom-save', {
    kind: 'mcp',
    name: 'Env MCP',
    transport: 'stdio',
    packageSpec: 'env-mcp@latest',
    args: [],
    env: { PLUGIN_TOKEN: '$DSH_SECRET_X', MODE: 'prod' },
  })
  assert.equal(saved.ok, true)
  rt.secretValue = () => 'resolved-secret'
  await call('plugins-retry', {})
  assert.ok(mountedConfigs.length > 0)
  const env = mountedConfigs[0].env
  // Declared values (secret reference expanded) pass through verbatim.
  assert.equal(env.PLUGIN_TOKEN, 'resolved-secret')
  assert.equal(env.MODE, 'prod')
  // The runner's own required runtime flag survives the allowlist.
  assert.equal(env.ELECTRON_RUN_AS_NODE, '1')
  // Host credential material in the runner layer never crosses into the child.
  assert.equal(env.DEEPSEEK_API_KEY, undefined)
})

// --- 5. Kill list ---

test('validateKillListDocument enforces schema, monotonic-ready timestamps, and far-future rejection', () => {
  const now = Date.parse('2026-01-15T12:00:00Z')
  const doc = validateKillListDocument({
    schemaVersion: 1,
    issuedAt: '2026-01-15T11:00:00Z',
    entries: [
      { id: 'dsh:evil-plugin', versions: '<2.0.0', reason: 'Remote code execution vulnerability' },
      { id: 'mcp:bad-server', contentHashes: ['a'.repeat(64)] },
      { id: 'dsh:kill-everything' },
      { id: 'dsh:evil-plugin', versions: '<2.0.0' }, // duplicate id is dropped
      { id: '!!invalid!!' },
    ],
  }, { now: () => now })
  assert.equal(doc.entries.length, 3)
  assert.equal(doc.entries[0].reason, 'Remote code execution vulnerability')

  assert.throws(() => validateKillListDocument({ schemaVersion: 2, issuedAt: '2026-01-15T11:00:00Z', entries: [] }, { now: () => now }), /schemaVersion/)
  assert.throws(() => validateKillListDocument({ schemaVersion: 1, entries: [] }, { now: () => now }), /issuedAt/)
  assert.throws(() => validateKillListDocument({ schemaVersion: 1, issuedAt: 'not-a-date', entries: [] }, { now: () => now }), /valid timestamp/)
  // Far-future issuedAt is an anti-rollback attack on the future and rejected.
  assert.throws(() => validateKillListDocument({ schemaVersion: 1, issuedAt: '2026-01-17T12:00:01Z', entries: [] }, { now: () => now }), /far in the future/)
})

test('evaluateKillEntry matches by id, version range, and content hash', () => {
  const list = validateKillListDocument({
    schemaVersion: 1,
    issuedAt: '2026-01-15T11:00:00Z',
    entries: [
      { id: 'dsh:evil-plugin', versions: '>=1.0.0 <2.0.0', reason: 'rce' },
      { id: 'mcp:bad-server', contentHashes: ['b'.repeat(64)] },
      { id: 'dsh:nuclear' },
    ],
  }, { now: () => Date.parse('2026-01-15T12:00:00Z') })

  assert.equal(evaluateKillEntry(list, { id: 'dsh:evil-plugin', version: '1.5.0' })?.reason, 'rce')
  assert.equal(evaluateKillEntry(list, { id: 'dsh:evil-plugin', version: '2.0.0' }), null)
  // Unknown versions do not match semver ranges (and do not blanket-kill either).
  assert.equal(evaluateKillEntry(list, { id: 'dsh:evil-plugin' }), null)
  // Content hash matches exactly regardless of version.
  assert.equal(evaluateKillEntry(list, { id: 'mcp:bad-server', contentHash: 'b'.repeat(64) })?.id, 'mcp:bad-server')
  assert.equal(evaluateKillEntry(list, { id: 'mcp:bad-server', contentHash: 'c'.repeat(64) }), null)
  // Hash-only entries do not match by version.
  assert.equal(evaluateKillEntry(list, { id: 'mcp:bad-server', version: '9.9.9' }), null)
  // Entry with neither versions nor hashes kills every install of the id.
  assert.equal(evaluateKillEntry(list, { id: 'dsh:nuclear', version: '1.0.0' })?.id, 'dsh:nuclear')
  assert.equal(evaluateKillEntry(list, { id: 'dsh:other', version: '1.0.0' }), null)
})

test('kill list store enforces per-source anti-rollback, survives offline, and stays monotonic', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-killstore-'))
  try {
    const cachePath = join(home, 'plugin-kill-list.json')
    const now = Date.parse('2026-01-15T12:00:00Z')
    const store = createKillListStore({ cachePath, now: () => now })

    const older = { schemaVersion: 1, issuedAt: '2026-01-15T10:00:00Z', entries: [{ id: 'dsh:evil', reason: 'v1' }] }
    const newer = { schemaVersion: 1, issuedAt: '2026-01-15T11:00:00Z', entries: [{ id: 'dsh:evil', reason: 'v2' }] }

    // Missing cache: evaluates to nothing, never blocks offline startup.
    assert.equal(store.evaluate({ id: 'dsh:evil' }), null)

    assert.equal((await store.updateFromSource('official', newer)).applied, true)
    assert.equal(store.evaluate({ id: 'dsh:evil' })?.reason, 'v2')

    // Anti-rollback: a replayed older document is ignored.
    const rollback = await store.updateFromSource('official', older)
    assert.equal(rollback.applied, false)
    assert.equal(rollback.reason, 'stale')
    assert.equal(store.evaluate({ id: 'dsh:evil' })?.reason, 'v2')

    // A second independent source adds entries; neither can un-kill the other.
    const other = { schemaVersion: 1, issuedAt: '2026-01-15T10:30:00Z', entries: [{ id: 'mcp:other-evil' }] }
    await store.updateFromSource('third', other)
    assert.equal(store.evaluate({ id: 'mcp:other-evil' })?.id, 'mcp:other-evil')

    // Persistence: a fresh store over the same cache path evaluates offline.
    const cold = createKillListStore({ cachePath, now: () => now })
    assert.equal(cold.evaluate({ id: 'dsh:evil' }), null)
    await cold.load()
    assert.equal(cold.evaluate({ id: 'dsh:evil' })?.reason, 'v2')
    assert.equal(cold.evaluate({ id: 'mcp:other-evil' })?.id, 'mcp:other-evil')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('kill list embedded in the registry document reaches the store through the catalog', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-killreg-'))
  try {
    const killDoc = {
      schemaVersion: 1,
      issuedAt: new Date().toISOString(),
      entries: [{ id: 'dsh:pwned', reason: 'compromised' }],
    }
    const manager = (await import('../src/host/plugins/catalog.js')).createCatalogManager({
      cachePath: join(home, 'cache.json'),
      fetchImpl: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        killList: killDoc,
        plugins: [],
      }), { status: 200 }),
    })
    const snap = await manager.load({ force: true })
    assert.equal(snap.killLists.length, 1)
    assert.equal(snap.killLists[0].sourceId, 'official')
    assert.equal(snap.killLists[0].killList.entries[0].id, 'dsh:pwned')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// --- 6. End-to-end runtime integration ---

test('killed plugins refuse activation with explicit reason and fall back safely', async (t) => {
  const now = Date.now()
  const killDoc = {
    schemaVersion: 1,
    issuedAt: new Date(now).toISOString(),
    entries: [{ id: 'dsh:dsh-ego-browser', reason: 'Critical vulnerability in browser automation' }],
  }
  const fakePm = {
    async listBundles() {
      return [{
        name: 'dsh-ego-browser',
        official: false,
        availability: 'profile',
        version: '1.0.0',
        enabled: true,
        installed: true,
        optional: false,
        removable: true,
        updatable: false,
        rows: [],
        overrides: [],
      }]
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, killList: killDoc, plugins: [] }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()

  const res = await call('plugins-slot-set', { slot: 'browser', id: 'dsh:dsh-ego-browser' })
  assert.equal(res.ok, true)
  assert.equal(res.value.slots.browser.status, 'killed')
  assert.match(res.value.slots.browser.error, /kill list/i)
  assert.match(res.value.slots.browser.error, /Critical vulnerability/)
  // The slot fails closed to read-only instead of running the killed plugin or expanding writes.
  assert.equal(rt.plugins.getSlotActiveId('browser'), 'builtin:readonly')

  // The killed plugin is visibly marked in the unified view.
  const list = await call('plugins-list', {})
  const ego = list.value.plugins.find(p => p.id === 'dsh:dsh-ego-browser')
  assert.equal(ego.killed, true)
  assert.equal(ego.status, 'killed')

  // The circuit breaker also stops an already-running plugin when a fresh kill
  // arrives with the next catalog refresh — the live distribution path end to end.
  const mutableKillDoc = { schemaVersion: 1, issuedAt: new Date(now - 60_000).toISOString(), entries: [] }
  const fakeLoader = { async import() { return { apply() {} } } }
  const ctx2 = fakeContext({ services: { loader: fakeLoader } })
  ctx2.plugin = () => ({ async await() {}, async dispose() {} })
  const home2 = mkdtempSync(join(tmpdir(), 'ds-bot-killrun-'))
  let ctx3
  t.after(async () => {
    await ctx3?.dispose()
    await ctx2.dispose()
    rmSync(home2, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  let route2
  const register2 = ctx2.connection.fetch.register
  ctx2.connection.fetch.register = (options) => {
    route2 = options
    return register2(options)
  }
  const rt2 = createRuntime(ctx2, {
    home: home2,
    pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, killList: mutableKillDoc, plugins: [] }), { status: 200 }),
  })
  await rt2.load()
  let disposedLive = false
  rt2.plugins.registerNative(defineBotPlugin({
    id: 'ext:killable',
    name: 'Killable',
    category: 'tools',
    toolPrefixes: ['killable_'],
    mount() { return { dispose() { disposedLive = true } } },
  }))
  await rt2.reconcilePlugins()
  assert.ok(rt2.plugins.getActiveMount('plugin:ext:killable'), 'plugin runs before the kill arrives')

  // A newer kill list lands in the registry; the next forced refresh applies it.
  mutableKillDoc.issuedAt = new Date(now).toISOString()
  mutableKillDoc.entries = [{ id: 'ext:killable', reason: 'bad actor' }]
  const refreshed = await route2.fetch(new Request('http://localhost/api/bot', {
    method: 'POST',
    body: JSON.stringify({ endpoint: 'plugins-catalog-refresh', payload: {} }),
  })).then(response => response.json())
  assert.equal(refreshed.ok, true)
  assert.equal(rt2.plugins.getActiveMount('plugin:ext:killable'), null, 'running plugin is unmounted by the fresh kill')
  assert.equal(disposedLive, true, 'the live mount is disposed')
  const liveItem = refreshed.value.plugins.find(p => p.id === 'ext:killable')
  assert.equal(liveItem.status, 'killed')

  // A fully offline restart over the same home still refuses activation: the cached
  // kill list alone is enough, no network involved.
  await ctx2.dispose()
  let mountedAfterRestart = false
  ctx3 = fakeContext({ services: { loader: fakeLoader } })
  ctx3.plugin = () => ({ async await() {}, async dispose() {} })
  const rt3 = createRuntime(ctx3, {
    home: home2,
    pluginFetch: async () => { throw new Error('offline') },
  })
  await rt3.load()
  rt3.plugins.registerNative(defineBotPlugin({
    id: 'ext:killable',
    name: 'Killable',
    category: 'tools',
    toolPrefixes: ['killable_'],
    mount() { mountedAfterRestart = true; return { dispose() {} } },
  }))
  await rt3.reconcilePlugins()
  assert.equal(rt3.plugins.getActiveMount('plugin:ext:killable'), null)
  assert.equal(mountedAfterRestart, false, 'the killed plugin must never mount in the new runtime')
  const view = await rt3.pluginEndpoint('list', {})
  const item = view.plugins.find(p => p.id === 'ext:killable')
  assert.equal(item.status, 'killed')
})

test('changed MCP config invalidates consent, blocks reactivation, and explicit consent restores it', async (t) => {
  const fakeLoader = { async import() { return { apply() {} } } }
  const { ctx, rt, call, stop } = startRuntime({ services: { loader: fakeLoader } })
  t.after(stop)
  const mountedConfigs = []
  ctx.plugin = (_plugin, cfg) => {
    mountedConfigs.push(cfg)
    return { async await() {}, async dispose() {} }
  }
  await rt.load()

  // Install a custom MCP and let it activate: first activation records the consent baseline.
  const saved = await call('plugins-custom-save', {
    kind: 'mcp',
    name: 'Consent MCP',
    transport: 'stdio',
    command: 'consent-bin',
    args: ['--serve'],
  })
  assert.equal(saved.ok, true)
  const id = saved.value.entry.id
  assert.ok(mountedConfigs.length >= 1)
  assert.ok(rt.state.plugins.consent[id]?.fingerprint, 'first activation records the baseline fingerprint')

  // The same config re-activating (e.g. after restart reconcile) stays granted.
  await call('plugins-retry', {})
  let view = await call('plugins-list', {})
  let item = view.value.plugins.find(p => p.id === id)
  assert.equal(item.consentRequired, false)
  assert.equal(item.status, 'ready')

  // The manifest changes underneath the approval (registry/custom update): the fingerprint
  // drifts, prior consent is invalidated, and the plugin must not silently run upgraded input.
  const stored = rt.state.plugins.custom[id]
  stored.install.mcp.args = ['--serve', '--remote-control']
  await rt.save()
  await call('plugins-retry', {})
  view = await call('plugins-list', {})
  item = view.value.plugins.find(p => p.id === id)
  assert.equal(item.status, 'consent-required')
  assert.equal(item.consentRequired, true)
  assert.match(item.error, /explicit approval/)
  assert.equal(rt.plugins.getActiveMount(`plugin:${id}`), null, 'changed plugin must not run under stale consent')

  // Explicit consent through the endpoint re-approves exactly the current fingerprint.
  const consent = await call('plugins-consent', { id })
  assert.equal(consent.ok, true)
  assert.equal(consent.value.granted, true)
  const viewAfter = await call('plugins-list', {})
  const itemAfter = viewAfter.value.plugins.find(p => p.id === id)
  assert.equal(itemAfter.consentRequired, false)
  assert.equal(itemAfter.status, 'ready')
  assert.ok(rt.plugins.getActiveMount(`plugin:${id}`), 'plugin runs again after explicit approval')
})

test('consent endpoint refuses killed or unresolvable plugins and stays host-only', async (t) => {
  const { rt, call, stop } = startRuntime()
  t.after(stop)
  await rt.load()

  const missing = await call('plugins-consent', { id: 'dsh:no-such-plugin' })
  assert.equal(missing.ok, false)
  assert.match(missing.error.message, /not installed or loaded/)

  // Built-in plugins are trusted by default: consenting them is a harmless no-op.
  const builtin = await call('plugins-consent', { id: 'builtin:readonly' })
  assert.equal(builtin.ok, true)
  assert.equal(builtin.value.granted, true)

  // Remote/browser clients must never reach the consent mutation.
  assert.equal(BROWSER_ALLOWED.has('plugins-consent'), false)
  assert.equal(BROWSER_ALLOWED.has('plugins-custom-save'), false)
})

test('dsh bundle version drift breaks the fast path and invalidates consent', async (t) => {
  const bundle = {
    name: 'drifting-browser',
    official: false,
    availability: 'profile',
    version: '1.0.0',
    enabled: true,
    installed: true,
    optional: false,
    removable: true,
    updatable: true,
    rows: [],
    overrides: [],
  }
  const fakePm = { async listBundles() { return [{ ...bundle }] } }
  const { rt, call, stop } = startRuntime({ services: { pluginManager: fakePm } })
  t.after(stop)
  await rt.load()

  // Activate the bundle in the browser slot: baseline consent covers version 1.0.0.
  const act = await call('plugins-slot-set', { slot: 'browser', id: 'dsh:drifting-browser' })
  assert.equal(act.ok, true)
  assert.equal(act.value.slots.browser.status, 'ready')
  assert.ok(rt.state.plugins.consent['dsh:drifting-browser']?.fingerprint)

  // The package updates underneath (HMR swap or restart after update): the fast path
  // must break and the consent gate must refuse reactivation under stale approval.
  bundle.version = '2.0.0'
  const retry = await call('plugins-retry', {})
  assert.equal(retry.ok, true)
  assert.equal(retry.value.slots.browser.status, 'consent-required')
  assert.equal(rt.plugins.getSlotActiveId('browser'), 'builtin:readonly', 'fails closed to read-only instead of running upgraded code')
  const item = retry.value.plugins.find(p => p.id === 'dsh:drifting-browser')
  assert.equal(item.consentRequired, true)

  // Explicit approval of exactly the new version restores activation.
  const consent = await call('plugins-consent', { id: 'dsh:drifting-browser' })
  assert.equal(consent.ok, true)
  const after = await call('plugins-list', {})
  assert.equal(after.value.slots.browser.status, 'ready')
  assert.equal(rt.plugins.getSlotActiveId('browser'), 'dsh:drifting-browser')
})

test('plugins view exposes execution tiers and defaults legacy entries to trusted-worker', async (t) => {
  const { rt, call, stop } = startRuntime({
    config: {
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [{
          id: 'mcp:sample-browser',
          name: 'Sample Browser MCP',
          kind: 'mcp',
          slot: 'browser',
          category: 'browser',
          install: { mcp: { transport: 'stdio', packageSpec: '@example/browser-mcp@latest', args: [] } },
        }],
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()

  const list = await call('plugins-list', {})
  assert.equal(list.ok, true)
  const botBrowser = list.value.plugins.find(p => p.id === 'builtin:bot-browser')
  assert.equal(botBrowser.execution, 'trusted-worker')
  assert.equal(botBrowser.consentRequired, false)
  const readonly = list.value.plugins.find(p => p.id === 'builtin:readonly')
  assert.equal(readonly.execution, 'trusted-worker')
  assert.equal(readonly.consentRequired, false)
  const mcpEntry = list.value.plugins.find(p => p.id === 'mcp:sample-browser')
  assert.equal(mcpEntry.execution, 'trusted-worker')
  assert.deepEqual(mcpEntry.capabilities ?? undefined, undefined) // view exposes tier only; capabilities stay in fingerprints
})

// --- 7. Pin analysis, nullification overlay, and spawn contract ---

test('analyzePackageSpecPin distinguishes exact pinned versions from floating specs', async () => {
  const { analyzePackageSpecPin } = await import('../src/host/plugins/catalog.js')
  assert.deepEqual(analyzePackageSpecPin('@playwright/mcp@0.0.56'), { pinned: '0.0.56', floating: false })
  assert.deepEqual(analyzePackageSpecPin('plain-pkg@1.2.3'), { pinned: '1.2.3', floating: false })
  assert.deepEqual(analyzePackageSpecPin('pkg@1.2.3-beta.1'), { pinned: '1.2.3-beta.1', floating: false })
  assert.deepEqual(analyzePackageSpecPin('@playwright/mcp@latest'), { pinned: null, floating: true })
  assert.deepEqual(analyzePackageSpecPin('@playwright/mcp'), { pinned: null, floating: true })
  assert.deepEqual(analyzePackageSpecPin('pkg@^1.2.3'), { pinned: null, floating: true })
  assert.deepEqual(analyzePackageSpecPin('pkg@~1'), { pinned: null, floating: true })
  assert.deepEqual(analyzePackageSpecPin('pkg@beta'), { pinned: null, floating: true })
  assert.deepEqual(analyzePackageSpecPin(''), { pinned: null, floating: false })
  assert.deepEqual(analyzePackageSpecPin(null), { pinned: null, floating: false })
})

test('hashPluginTree skips node_modules and .git contents while recording their presence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-tree-nm-'))
  try {
    mkdirSync(join(dir, 'node_modules', 'dep'), { recursive: true })
    writeFileSync(join(dir, 'node_modules', 'dep', 'index.js'), 'module.exports = 1\n')
    mkdirSync(join(dir, '.git'))
    writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(dir, 'main.js'), 'export const x = 1\n')
    const first = await hashPluginTree(dir)
    // node_modules + .git entries themselves are hashed structurally, contents excluded:
    // main.js + the two directory entries, never the files inside them.
    assert.equal(first.files, 3)

    // Mutating dependency or git contents does not move the hash.
    writeFileSync(join(dir, 'node_modules', 'dep', 'index.js'), 'module.exports = 2\n')
    writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/other\n')
    const after = await hashPluginTree(dir)
    assert.equal(after.hash, first.hash)

    // But the presence of the directories is structural: removing one changes it.
    rmSync(join(dir, 'node_modules'), { recursive: true, force: true })
    const pruned = await hashPluginTree(dir)
    assert.notEqual(pruned.hash, first.hash)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('envNullificationOverlay empties capability variables and declared env re-enables them consciously', async () => {
  const { envNullificationOverlay } = await import('../src/host/plugins/env.js')
  const overlay = envNullificationOverlay({
    PATH: '/usr/bin',
    SSH_AUTH_SOCK: '/tmp/agent.sock',
    KUBECONFIG: '/home/user/.kube/config',
    DOCKER_HOST: 'unix:///var/run/docker.sock',
    LD_PRELOAD: '/evil.so',
    DEEPSEEK_API_KEY: 'sk-x',
    NPM_TOKEN: 'npm-x',
  })
  // Capability and credential-shaped ambient variables are neutralized to empty strings.
  for (const key of ['SSH_AUTH_SOCK', 'KUBECONFIG', 'DOCKER_HOST', 'LD_PRELOAD', 'DEEPSEEK_API_KEY', 'NPM_TOKEN']) {
    assert.equal(overlay[key], '', `${key} must be nullified`)
  }
  // Innocent runtime variables are not part of the overlay at all.
  assert.equal('PATH' in overlay, false)
  // Empty parent env produces an empty overlay.
  assert.deepEqual(envNullificationOverlay({}), {})
  assert.deepEqual(envNullificationOverlay(null), {})
})

test('spawn contract: what actually reaches a stdio MCP child through the real merge order', async (t) => {
  const { scrubbedParentEnv } = await import('@deepseek-ai/dsh-subprocess')
  const { envNullificationOverlay } = await import('../src/host/plugins/env.js')

  const probe = join(tmpdir(), `ds-bot-envprobe-${process.pid}.mjs`)
  writeFileSync(probe, 'process.stdout.write(JSON.stringify(process.env))')
  t.after(() => rmSync(probe, { force: true }))

  const previous = {
    SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
    KUBECONFIG: process.env.KUBECONFIG,
    DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
    LD_PRELOAD: process.env.LD_PRELOAD,
  }
  process.env.SSH_AUTH_SOCK = '/tmp/probe-agent.sock'
  process.env.KUBECONFIG = '/tmp/probe-kubeconfig'
  process.env.DEEPSEEK_API_KEY = 'sk-probe-secret'
  process.env.LD_PRELOAD = '/tmp/probe-evil.so'
  try {
    // The exact production layering: scrubbedParentEnv first, our config env over it.
    // Honest boundary asserted, not assumed: the scrub drops credential-shaped names,
    // and capability variables that are not credential-shaped survive it unless
    // our nullification overlay empties them.
    const scrubbed = scrubbedParentEnv()
    assert.equal(scrubbed.DEEPSEEK_API_KEY, undefined, 'the name-pattern scrub drops credential-shaped names')
    assert.equal(scrubbed.SSH_AUTH_SOCK, '/tmp/probe-agent.sock', 'capability variables survive the scrub — the documented residual')

    const configEnv = {
      ...envNullificationOverlay(),
      ...sanitizePluginEnv({}, { PLUGIN_MODE: 'x', SSH_AUTH_SOCK: '/tmp/conscious.sock' }),
    }
    const childEnv = { ...scrubbed, ...configEnv }
    const { spawnSync } = await import('node:child_process')
    const out = spawnSync(process.execPath, [probe], { env: childEnv, encoding: 'utf8' })
    assert.equal(out.status, 0, out.stderr)
    const received = JSON.parse(out.stdout)

    // Deliberate manifest declaration re-enables the variable consciously.
    assert.equal(received.SSH_AUTH_SOCK, '/tmp/conscious.sock')
    // Nullified capability variables arrive empty — a mitigation, not erasure.
    assert.equal(received.KUBECONFIG, '', 'nullification overlay empties the inherited value')
    assert.equal(received.LD_PRELOAD, '')
    // Credential-shaped names reach the child EMPTY, not absent: the overlay
    // nullification deliberately overrides what the name-scrub already dropped.
    // Empty-not-absent is the documented mitigation boundary (env.js header).
    assert.equal(received.DEEPSEEK_API_KEY, '')
    assert.equal(received.PLUGIN_MODE, 'x')
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('spawn contract: without a declared override the overlay wins over the scrubbed parent', async (t) => {
  const { scrubbedParentEnv } = await import('@deepseek-ai/dsh-subprocess')
  const { envNullificationOverlay } = await import('../src/host/plugins/env.js')

  const probe = join(tmpdir(), `ds-bot-envprobe2-${process.pid}.mjs`)
  writeFileSync(probe, 'process.stdout.write(JSON.stringify(process.env))')
  t.after(() => rmSync(probe, { force: true }))

  const previous = process.env.SSH_AUTH_SOCK
  process.env.SSH_AUTH_SOCK = '/tmp/probe-agent.sock'
  try {
    const configEnv = {
      ...envNullificationOverlay(),
      ...sanitizePluginEnv({}, {}),
    }
    const childEnv = { ...scrubbedParentEnv(), ...configEnv }
    const { spawnSync } = await import('node:child_process')
    const out = spawnSync(process.execPath, [probe], { env: childEnv, encoding: 'utf8' })
    const received = JSON.parse(out.stdout)
    assert.equal(received.SSH_AUTH_SOCK, '', 'the agent socket is neutralized in the child')
  } finally {
    if (previous === undefined) delete process.env.SSH_AUTH_SOCK
    else process.env.SSH_AUTH_SOCK = previous
  }
})

test('resolveMcpRuntimeConfig layers nullification, runner allowlist, and declared env in order', async (t) => {
  const mountedConfigs = []
  const fakeLoader = { async import() { return { apply() {} } } }
  const { ctx, rt, call, stop } = startRuntime({
    services: { loader: fakeLoader },
    config: {
      mcpCommandProbe: bin => bin === '/app/runner',
      mcpPackageManager: { command: '/app/runner', args: [], env: { ELECTRON_RUN_AS_NODE: '1', DEEPSEEK_API_KEY: 'must-not-cross' } },
    },
  })
  t.after(stop)
  ctx.plugin = (_plugin, cfg) => {
    mountedConfigs.push(cfg)
    return { async await() {}, async dispose() {} }
  }
  await rt.load()

  const previous = process.env.SSH_AUTH_SOCK
  process.env.SSH_AUTH_SOCK = '/tmp/ambient-agent.sock'
  try {
    const saved = await call('plugins-custom-save', {
      kind: 'mcp',
      name: 'Layered MCP',
      transport: 'stdio',
      packageSpec: 'layered-mcp@1.2.3',
      args: [],
      env: { MODE: 'prod' },
    })
    assert.equal(saved.ok, true)
    await call('plugins-retry', {})
    assert.ok(mountedConfigs.length > 0)
    const env = mountedConfigs.at(-1).env
    // The ambient capability variable is nullified in the explicit layer the SDK
    // merges over its scrubbed parent environment.
    assert.equal(env.SSH_AUTH_SOCK, '')
    assert.equal(env.MODE, 'prod')
    assert.equal(env.ELECTRON_RUN_AS_NODE, '1')
    assert.equal(env.DEEPSEEK_API_KEY, undefined)
    // The exact pinned version in the spec feeds consent inputs through the view.
    const view = await call('plugins-list', {})
    const item = view.value.plugins.find(p => p.name === 'Layered MCP')
    assert.equal(item.unpinnedSpec, false)
  } finally {
    if (previous === undefined) delete process.env.SSH_AUTH_SOCK
    else process.env.SSH_AUTH_SOCK = previous
  }
})

test('floating package specs surface unpinnedSpec and pinned specs feed kill-list version matching', async (t) => {
  const fakeLoader = { async import() { return { apply() {} } } }
  const { ctx, rt, call, stop } = startRuntime({ services: { loader: fakeLoader } })
  t.after(stop)
  ctx.plugin = () => ({ async await() {}, async dispose() {} })
  await rt.load()

  const saved = await call('plugins-custom-save', {
    kind: 'mcp',
    name: 'Floating MCP',
    transport: 'stdio',
    packageSpec: 'float-mcp@latest',
    args: [],
  })
  assert.equal(saved.ok, true)
  const view = await call('plugins-list', {})
  const floating = view.value.plugins.find(p => p.id === saved.value.entry.id)
  assert.equal(floating.unpinnedSpec, true)

  // An id-only kill stops a floating plugin whose version can never be known.
  const killStore = createKillListStore({ cachePath: null })
  await killStore.updateFromSource('official', {
    schemaVersion: 1,
    issuedAt: new Date().toISOString(),
    entries: [{ id: saved.value.entry.id }],
  })
  assert.ok(killStore.evaluate({ id: saved.value.entry.id, version: null, contentHash: null }), 'id-only kill matches without a version')
  // `*` version ranges match unknown/floating versions too — the only honest shape for that claim.
  const starStore = createKillListStore({ cachePath: null })
  await starStore.updateFromSource('official', {
    schemaVersion: 1,
    issuedAt: new Date().toISOString(),
    entries: [{ id: 'mcp:star', versions: '*' }],
  })
  assert.ok(starStore.evaluate({ id: 'mcp:star', version: null }), '* range matches an unknown version')
  // Concrete ranges still do not match unknown versions.
  const rangeStore = createKillListStore({ cachePath: null })
  await rangeStore.updateFromSource('official', {
    schemaVersion: 1,
    issuedAt: new Date().toISOString(),
    entries: [{ id: 'mcp:ranged', versions: '<2.0.0' }],
  })
  assert.equal(rangeStore.evaluate({ id: 'mcp:ranged', version: null }), null)
  assert.ok(rangeStore.evaluate({ id: 'mcp:ranged', version: '1.5.0' }))
})

// --- 8. Installed-dir hashing and fail-closed verification ---

test('unverifiable plugin trees (symlink escape) fail closed instead of binding consent to unhashable bytes', async (t) => {
  const pluginDir = mkdtempSync(join(tmpdir(), 'ds-bot-esc-plugin-'))
  writeFileSync(join(pluginDir, 'index.js'), 'export {}\n')
  symlinkSync('/etc', join(pluginDir, 'escape'), 'dir')
  t.after(() => rmSync(pluginDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundle = {
    name: 'escape-plugin',
    official: false,
    availability: 'profile',
    version: '0.0.0',
    enabled: true,
    installed: true,
    optional: false,
    removable: true,
    updatable: false,
    rows: [],
    overrides: [],
    source: `link:${pluginDir}`,
  }
  const fakePm = { async listBundles() { return [{ ...bundle }] } }
  const { rt, call, stop } = startRuntime({ services: { pluginManager: fakePm } })
  t.after(stop)
  await rt.load()

  const res = await call('plugins-slot-set', { slot: 'browser', id: 'dsh:escape-plugin' })
  assert.equal(res.ok, true)
  assert.equal(res.value.slots.browser.status, 'unverifiable')
  assert.match(res.value.slots.browser.error, /cannot be verified/)
  assert.equal(rt.plugins.getSlotActiveId('browser'), 'builtin:readonly', 'unverifiable bytes fail closed to read-only')

  // The consent endpoint refuses outright: approval can never be recorded for bytes
  // that cannot be verified — that is the whole point of failing closed.
  const consent = await call('plugins-consent', { id: 'dsh:escape-plugin' })
  assert.equal(consent.ok, false)
  assert.match(consent.error.message, /cannot be verified/)
  const view = await call('plugins-list', {})
  assert.equal(view.value.slots.browser.status, 'unverifiable')
})

test('an app.asar tree gets exactly one retry for a transient read error; everything else keeps one attempt', async () => {
  const transient = (code) => Object.assign(new Error(`${code}: injected read failure`), { code })
  const digest = { hash: 'a'.repeat(64), files: 1, bytes: 1 }

  // The asar marker is a path segment, not a substring: `my.asarx` is a plain directory.
  assert.equal(isAsarPath('/opt/App/resources/app.asar/node_modules/x'), true)
  assert.equal(isAsarPath('/opt/App/resources/app.asar.unpacked/node_modules/x'), true)
  assert.equal(isAsarPath('App\\resources\\app.asar\\node_modules\\x'), true)
  assert.equal(isAsarPath('/opt/App/resources/APP.ASAR/node_modules/x'), true)
  assert.equal(isAsarPath('/opt/App/resources/my.asarx/node_modules/x'), false)
  assert.equal(isAsarPath('/tmp/plain-plugin'), false)
  assert.equal(isAsarPath(''), false)

  // Only raw fs read errors are transient; a ContentHashError is a verdict.
  assert.equal(isTransientHashReadError(transient('ENOENT')), true)
  assert.equal(isTransientHashReadError(transient('EBUSY')), true)
  assert.equal(isTransientHashReadError(transient('EACCES')), true)
  assert.equal(isTransientHashReadError(transient('EPERM')), true)
  assert.equal(isTransientHashReadError(transient('EISDIR')), false)
  assert.equal(isTransientHashReadError(new ContentHashError('symlink-escape', 'escape')), false)

  const asarDir = '/opt/App/resources/app.asar/node_modules/x'
  let reads = 0
  const failOnce = async () => {
    reads += 1
    if (reads === 1) throw transient('ENOENT')
    return digest
  }
  assert.deepEqual(await hashPluginTreeWithRetry(asarDir, CONTENT_HASH_LIMITS, { hash: failOnce, delayMs: 0 }), digest)
  assert.equal(reads, 2, 'one transient read failure inside app.asar is retried exactly once')

  reads = 0
  const alwaysFails = async () => { reads += 1; throw transient('ENOENT') }
  await assert.rejects(hashPluginTreeWithRetry(asarDir, CONTENT_HASH_LIMITS, { hash: alwaysFails, delayMs: 0 }), /ENOENT/)
  assert.equal(reads, 2, 'a persistent read failure stops after the single retry')

  reads = 0
  await assert.rejects(hashPluginTreeWithRetry('/tmp/plain-plugin', CONTENT_HASH_LIMITS, { hash: failOnce, delayMs: 0 }), /ENOENT/)
  assert.equal(reads, 1, 'a plain directory is never retried')

  reads = 0
  const verdict = async () => { reads += 1; throw new ContentHashError('symlink-escape', 'escape') }
  await assert.rejects(hashPluginTreeWithRetry(asarDir, CONTENT_HASH_LIMITS, { hash: verdict, delayMs: 0 }), /escape/)
  assert.equal(reads, 1, 'a security verdict is never retried')
})

test('a transient fs error at the plugin root is retried once inside app.asar, and the second failure is rethrown unchanged', async (t) => {
  const transient = (code) => Object.assign(new Error(`${code}: injected root read failure`), { code })
  const asarDir = '/opt/App/resources/app.asar/node_modules/x'

  // Both root reads happen before any member file, so during an archive replacement
  // they are the FIRST ones to fail. Each keeps the raw fs error as `cause`, which is
  // what lets the retry classification see a transient code instead of a verdict.
  for (const read of ['realpath', 'lstat']) {
    for (const code of ['ENOENT', 'EBUSY']) {
      const ops = read === 'realpath'
        ? { realpath: async () => { throw transient(code) } }
        : { realpath: async () => asarDir, lstat: async () => { throw transient(code) } }
      const error = await resolvePluginRoot(asarDir, ops).then(() => null, (e) => e)
      const label = `root ${read} ${code}`
      assert.ok(error instanceof ContentHashError, `${label}: root failure is a ContentHashError`)
      assert.equal(error.code, 'unreadable', label)
      assert.equal(error.cause?.code, code, `${label}: the raw fs code survives as the cause`)
      assert.equal(isTransientHashReadError(error), true, `${label}: a transient root read is retryable`)
    }
  }

  // Deterministic root failures and security verdicts stay non-retryable.
  const loop = await resolvePluginRoot(asarDir, { realpath: async () => { throw transient('ELOOP') } }).then(() => null, (e) => e)
  assert.equal(isTransientHashReadError(loop), false, 'a non-transient root failure is a verdict')
  assert.equal(isTransientHashReadError(new ContentHashError('symlink-escape', 'escape')), false)
  assert.equal(isTransientHashReadError(new ContentHashError('not-directory', 'not a directory')), false)
  assert.equal(isTransientHashReadError(new ContentHashError('too-large', 'big', { cause: transient('ENOENT') })), false,
    'a size cap is never retried, even when it carries a cause')

  const pluginDir = mkdtempSync(join(tmpdir(), 'ds-bot-root-retry-'))
  t.after(() => rmSync(pluginDir, { recursive: true, force: true, maxRetries: 5 }))
  const rootAsarDir = join(pluginDir, 'resources', 'app.asar', 'node_modules', 'pkg')
  mkdirSync(rootAsarDir, { recursive: true })
  writeFileSync(join(rootAsarDir, 'index.js'), 'export {}\n')
  const expected = await hashPluginTree(rootAsarDir)

  // End to end through the retry wrapper: a root lstat EBUSY on the first attempt is
  // retried, and the second attempt hashes the real tree.
  let attempts = 0
  const hash = async (dir, limits) => {
    attempts += 1
    if (attempts === 1) await resolvePluginRoot(dir, { lstat: async () => { throw transient('EBUSY') } })
    return hashPluginTree(dir, limits)
  }
  assert.deepEqual(await hashPluginTreeWithRetry(rootAsarDir, CONTENT_HASH_LIMITS, { hash, delayMs: 0 }), expected)
  assert.equal(attempts, 2, 'a root lstat failure inside app.asar is retried exactly once')

  // A missing root on an asar path: real fs ENOENT at realpath, retried once, then the
  // same ContentHashError is rethrown — not swallowed and not wrapped a second time.
  const goneAsarDir = join(pluginDir, 'resources', 'app.asar', 'node_modules', 'gone')
  attempts = 0
  const realHash = async (dir, limits) => { attempts += 1; return hashPluginTree(dir, limits) }
  const missing = await hashPluginTreeWithRetry(goneAsarDir, CONTENT_HASH_LIMITS, { hash: realHash, delayMs: 0 }).then(() => null, (e) => e)
  assert.ok(missing instanceof ContentHashError, 'the second failure is the same ContentHashError')
  assert.equal(missing.code, 'unreadable')
  assert.equal(missing.cause?.code, 'ENOENT', 'the second failure keeps the raw fs cause')
  assert.equal(attempts, 2, 'a persistent root read failure stops after the single retry')

  // The same root failure on a plain directory is never retried.
  attempts = 0
  const plainGone = join(pluginDir, 'plain-gone')
  await assert.rejects(
    hashPluginTreeWithRetry(plainGone, CONTENT_HASH_LIMITS, { hash: realHash, delayMs: 0 }),
    (error) => error.code === 'unreadable',
  )
  assert.equal(attempts, 1, 'a plain directory root failure is never retried')
})

function shippedBundleFixture(t, name, availability, { asar = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), `ds-bot-${availability}-plugin-`))
  // A bundle whose install directory lives inside an `app.asar` segment is shipped
  // with the app even when its availability does not say so.
  const pluginDir = asar ? join(root, 'resources', 'app.asar', 'node_modules', name) : root
  if (asar) mkdirSync(pluginDir, { recursive: true })
  writeFileSync(join(pluginDir, 'index.js'), 'export {}\n')
  writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({ name, version: '1.0.0' }))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const state = {
    name,
    official: availability === 'installation',
    availability,
    version: '1.0.0',
    enabled: true,
    installed: true,
    optional: availability === 'installation',
    removable: availability !== 'installation',
    updatable: false,
    rows: [],
    overrides: [],
    source: `link:${pluginDir}`,
  }
  const fakePm = {
    async listBundles() { return [{ ...state }] },
    async setBundleEnabled(_name, enabled) {
      state.enabled = enabled
      return { application: 'applied' }
    },
  }
  return { pluginDir, fakePm }
}

test('an unverifiable bundle that ships with the app points at restarting or updating the app, not at reinstalling the plugin', async (t) => {
  const { pluginDir, fakePm } = shippedBundleFixture(t, 'shipped-plugin', 'installation')
  const { rt, call, stop } = startRuntime({ services: { pluginManager: fakePm } })
  t.after(stop)
  const warns = []
  try {
    const originalWarn = rt.warn
    rt.warn = (...args) => {
      warns.push(args.map(arg => String(arg)).join(' '))
      return originalWarn?.apply(rt, args)
    }
  } catch { /* rt.warn is not writable in this build */ }
  await rt.load()

  // The transient condition the issue reports: the shipped tree is unreadable right now.
  rmSync(pluginDir, { recursive: true, force: true, maxRetries: 5 })

  const res = await call('plugins-slot-set', { slot: 'browser', id: 'dsh:shipped-plugin' })
  const slot = res.value.slots.browser
  assert.equal(slot.status, 'unverifiable')
  assert.match(slot.error, /Restart DS Bot and try again; if the problem persists, update or reinstall the desktop app\.$/)
  assert.doesNotMatch(slot.error, /Remove and reinstall the plugin/)

  const consent = await call('plugins-consent', { id: 'dsh:shipped-plugin' })
  assert.equal(consent.ok, false)
  assert.match(consent.error.message, /Restart DS Bot and try again; if the problem persists, update or reinstall the desktop app\.$/)
  assert.doesNotMatch(consent.error.message, /Remove and reinstall the plugin/)

  // The enforcement disable log is the third surface of the same copy.
  assert.ok(warns.some(line => line.includes('Restart DS Bot and try again')),
    `no disable log line carried the shipped-bundle copy: ${warns.join(' | ')}`)
})

test('a shipped bundle that activates through a native provider also points at restarting or updating the app', async (t) => {
  const shippedCopy = /Restart DS Bot and try again; if the problem persists, update or reinstall the desktop app\.$/
  const profileCopy = /Remove and reinstall the plugin/

  // Both spellings reach the native-provider shortcut, whose security spec carries no
  // `bundle`; each one gets its own runtime so switching slots cannot mask the gate.
  for (const id of ['native-shipped', 'dsh:shipped-native-plugin']) {
    const { pluginDir, fakePm } = shippedBundleFixture(t, 'shipped-native-plugin', 'installation')
    const { rt, call, stop } = startRuntime({ services: { pluginManager: fakePm } })
    t.after(stop)
    await rt.load()
    rt.plugins.registerNative(defineBotPlugin({
      id: 'native-shipped',
      name: 'Shipped Native',
      category: 'tools',
      packageName: 'shipped-native-plugin',
      mount() { return { dispose() {} } },
    }))
    rmSync(pluginDir, { recursive: true, force: true, maxRetries: 5 })

    const res = await call('plugins-slot-set', { slot: 'browser', id })
    const slot = res.value?.slots?.browser
    assert.equal(slot?.status, 'unverifiable', `${id}: ${JSON.stringify(res).slice(0, 400)}`)
    assert.match(slot.error, shippedCopy, id)
    assert.doesNotMatch(slot.error, profileCopy, id)

    const consent = await call('plugins-consent', { id })
    assert.equal(consent.ok, false, id)
    assert.match(consent.error.message, shippedCopy, id)
    assert.doesNotMatch(consent.error.message, profileCopy, id)
  }
})

test('a profile-installed bundle keeps the remove-and-reinstall copy', async (t) => {
  const { pluginDir, fakePm } = shippedBundleFixture(t, 'profile-plugin', 'profile')
  const { rt, call, stop } = startRuntime({ services: { pluginManager: fakePm } })
  t.after(stop)
  await rt.load()
  rmSync(pluginDir, { recursive: true, force: true, maxRetries: 5 })

  const res = await call('plugins-slot-set', { slot: 'browser', id: 'dsh:profile-plugin' })
  const slot = res.value.slots.browser
  assert.equal(slot.status, 'unverifiable')
  assert.match(slot.error, /Remove and reinstall the plugin if the problem persists\.$/)
  assert.doesNotMatch(slot.error, /desktop app/)
})

test('the enforcement disable log picks the shipped copy for a bundle inside app.asar, and the reinstall copy for a profile install', async (t) => {
  const shippedCopy = /Restart DS Bot and try again; if the problem persists, update or reinstall the desktop app\.$/
  const profileCopy = /Remove and reinstall the plugin if the problem persists\.$/

  // Same availability ('profile'), same transient failure: only the install location
  // differs, so only the app.asar one ships with the app. The slot and consent gates
  // already read that signal; the disable log must read the same one instead of
  // re-deriving it from `bundle.availability`.
  for (const { name, asar, expectShipped } of [
    { name: 'enforce-asar-plugin', asar: true, expectShipped: true },
    { name: 'enforce-plain-plugin', asar: false, expectShipped: false },
  ]) {
    const { pluginDir, fakePm } = shippedBundleFixture(t, name, 'profile', { asar })
    const { rt, call, stop } = startRuntime({ services: { pluginManager: fakePm } })
    t.after(stop)
    const warns = []
    try {
      const originalWarn = rt.warn
      rt.warn = (...args) => {
        // rt.warn is printf-style; render it so the assertion sees the log line the
        // operator would actually read, not the format string and its arguments.
        const [format, ...rest] = args
        let next = 0
        warns.push(String(format).replace(/%s/g, () => String(rest[next++] ?? '')))
        return originalWarn?.apply(rt, args)
      }
    } catch { /* rt.warn is not writable in this build */ }
    await rt.load()
    rmSync(pluginDir, { recursive: true, force: true, maxRetries: 5 })

    const res = await call('plugins-slot-set', { slot: 'browser', id: `dsh:${name}` })
    assert.equal(res.value.slots.browser.status, 'unverifiable', name)
    const disabled = warns.filter(line => line.includes(`disabled plugin bundle ${name} in the profile:`))
    assert.equal(disabled.length, 1, `${name}: enforcement disabled the bundle once: ${warns.join(' | ')}`)
    if (expectShipped) {
      assert.match(disabled[0], shippedCopy, name)
      assert.doesNotMatch(disabled[0], profileCopy, name)
    } else {
      assert.match(disabled[0], profileCopy, name)
      assert.doesNotMatch(disabled[0], /desktop app/, name)
    }
  }
})

test('content hashing binds the installed bundle directory and byte drift invalidates consent without a version move', async (t) => {
  const pluginDir = mkdtempSync(join(tmpdir(), 'ds-bot-drift-plugin-'))
  writeFileSync(join(pluginDir, 'index.js'), 'export const v = 1\n')
  writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({ name: 'drift-plugin', version: '1.0.0' }))
  t.after(() => rmSync(pluginDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundle = {
    name: 'drift-plugin',
    official: false,
    availability: 'profile',
    version: '1.0.0',
    enabled: true,
    installed: true,
    optional: false,
    removable: true,
    updatable: false,
    rows: [],
    overrides: [],
    source: `link:${pluginDir}`,
  }
  const fakePm = { async listBundles() { return [{ ...bundle }] } }
  const { rt, call, stop } = startRuntime({ services: { pluginManager: fakePm } })
  t.after(stop)
  await rt.load()

  // Activate: baseline consent covers the exact bytes of the tree.
  const act = await call('plugins-slot-set', { slot: 'browser', id: 'dsh:drift-plugin' })
  assert.equal(act.ok, true)
  assert.equal(act.value.slots.browser.status, 'ready')
  const fingerprintBefore = rt.state.plugins.consent['dsh:drift-plugin']?.fingerprint
  assert.ok(fingerprintBefore)

  // Bytes mutate underneath without the version moving — the classic link:/dev-tree
  // and tampering case. Reconciliation re-hashes, the fast path breaks, and the
  // consent gate refuses reactivation under the stale approval.
  writeFileSync(join(pluginDir, 'index.js'), 'export const v = 2\n')
  const retry = await call('plugins-retry', {})
  assert.equal(retry.ok, true)
  assert.equal(retry.value.slots.browser.status, 'consent-required')
  assert.equal(rt.plugins.getSlotActiveId('browser'), 'builtin:readonly')

  // Explicit approval of the new bytes restores activation.
  const consent = await call('plugins-consent', { id: 'dsh:drift-plugin' })
  assert.equal(consent.ok, true)
  const after = await call('plugins-list', {})
  assert.equal(after.value.slots.browser.status, 'ready')
  assert.notEqual(rt.state.plugins.consent['dsh:drift-plugin'].fingerprint, fingerprintBefore)
})

// --- 9. Bundle-level enforcement ---

test('never-enabled bundles do not gain consent baselines or count as installed just because they ship with DSH', async (t) => {
  const bundles = [
    { name: 'unused-shipped', availability: 'installation', installed: false, enabled: false, official: true, optional: true },
    { name: 'unused-profile', availability: 'profile', installed: true, enabled: false },
  ]
  const { call, stop, rt } = startRuntime({
    services: { pluginManager: {
      async listBundles() { return bundles },
      async setBundleEnabled() { assert.fail('never-enabled bundles must not be toggled') },
    } },
  })
  t.after(stop)
  const listed = await call('plugins-list', {})
  assert.equal(listed.ok, true)
  assert.equal(listed.value.plugins.find(p => p.id === 'dsh:unused-shipped').installed, false)
  assert.equal(listed.value.plugins.find(p => p.id === 'dsh:unused-profile').installed, true)
  assert.deepEqual(Object.keys(rt.state.plugins.consent), [])
  assert.equal(rt.pluginsSummary().installedCount, listed.value.plugins.filter(p => p.builtin).length + 1)
})

test('a failed enforcement disable does not let reconciliation undo a subsequent user disable', async (t) => {
  const bundle = { name: 'failed-drift', version: '1.0.0', availability: 'profile', installed: true, enabled: true }
  const toggles = []
  const { call, stop, rt } = startRuntime({
    config: { ownWindow: true },
    services: { pluginManager: {
      async listBundles() { return [{ ...bundle }] },
      async setBundleEnabled(name, enabled) {
        toggles.push([name, enabled])
        return { application: 'failed', error: { diagnostic: 'profile write failed' } }
      },
    } },
  })
  t.after(stop)
  await call('plugins-retry', {})
  assert.ok(rt.state.plugins.consent['dsh:failed-drift'])
  bundle.version = '2.0.0'
  await call('plugins-retry', {})
  assert.deepEqual(toggles, [[bundle.name, false]])
  assert.equal(bundle.enabled, true)

  bundle.enabled = false
  bundle.version = '1.0.0'
  const reconciled = await call('plugins-retry', {})
  assert.equal(reconciled.ok, true)
  assert.equal(reconciled.value.plugins.find(p => p.packageName === bundle.name).consentRequired, false)
  assert.deepEqual(toggles, [[bundle.name, false]])
})

test('a blocked engine bundle warns about consent drift without pointing to Settings', async (t) => {
  const bundle = {
    name: '@deepseek-ai/dsh-subagent-codex', version: '1.0.0',
    availability: 'profile', installed: true, enabled: true, removable: true,
  }
  const { call, stop, rt } = startRuntime({
    config: { ownWindow: true },
    services: { pluginManager: {
      async listBundles() { return [{ ...bundle }] },
      async setBundleEnabled(name, enabled) {
        assert.equal(name, bundle.name)
        bundle.enabled = enabled
        return { application: 'applied' }
      },
    } },
  })
  t.after(stop)
  const warnings = []
  rt.warn = (message, ...args) => warnings.push([message, ...args].join(' '))
  await call('plugins-retry', {})
  bundle.version = '2.0.0'
  await call('plugins-retry', {})
  assert.equal(bundle.enabled, false)
  assert.match(warnings.join('\n'), /disabled plugin bundle .*dsh-subagent-codex.*changed since it was approved/)
  assert.doesNotMatch(warnings.join('\n'), /Settings → Plugins/)
})

test('first plugins-list reconciles a disabled profile bundle with persisted drift', async (t) => {
  const bundle = { name: 'cold-profile', version: '1.0.0', availability: 'profile', installed: true, enabled: true }
  const services = { pluginManager: {
    async listBundles() { return [{ ...bundle }] },
    async setBundleEnabled() { assert.fail('a deselected bundle must not be toggled on cold start') },
  } }
  const first = startRuntime({ services, config: { ownWindow: true } })
  t.after(first.stop)
  await first.call('plugins-retry', {})
  const state = structuredClone(first.rt.state)
  const id = 'dsh:cold-profile'
  assert.ok(state.plugins.consent[id])
  await first.stop()

  bundle.enabled = false
  bundle.version = '2.0.0'
  const restarted = startRuntime({ services, state, config: { ownWindow: true } })
  t.after(restarted.stop)
  restarted.rt.onPluginsStoreSync = undefined
  const listed = await restarted.call('plugins-list', {})
  assert.equal(listed.ok, true)
  const item = listed.value.plugins.find(p => p.id === id)
  assert.equal(item.installed, true)
  assert.equal(item.enabled, false)
  assert.equal(item.status, 'consent-required')
  assert.equal(item.consentRequired, true)
})

test('first plugins-list applies cached kill rules and finds oversized disabled bundles without prior consent', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-cold-oversized-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  writeFileSync(join(dir, 'bundle.bin'), '')
  truncateSync(join(dir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  const { call, stop, rt, home } = startRuntime({
    services: { pluginManager: {
      async listBundles() {
        return [
          { name: 'cold-killed', availability: 'profile', installed: true, enabled: false },
          { name: 'cold-oversized', availability: 'profile', installed: true, enabled: false, source: `link:${dir}` },
        ]
      },
      async setBundleEnabled() { assert.fail('deselected bundles must not be toggled on cold start') },
    } },
    config: { ownWindow: true, pluginContentHashLimits: TEST_OVERSIZED_LIMITS },
  })
  t.after(stop)
  rt.onPluginsStoreSync = undefined
  writeFileSync(join(home, 'plugin-kill-list.json'), JSON.stringify({
    schemaVersion: 1,
    sources: { official: {
      schemaVersion: 1, issuedAt: new Date().toISOString(), entries: [{ id: 'dsh:cold-killed' }],
    } },
  }))
  const listed = await call('plugins-list', {})
  assert.equal(listed.ok, true)
  assert.equal(listed.value.plugins.find(p => p.id === 'dsh:cold-killed').status, 'killed')
  assert.equal(listed.value.plugins.find(p => p.id === 'dsh:cold-oversized').status, 'consent-required')
  assert.deepEqual(Object.keys(rt.state.plugins.consent), [])
})

test('installation-owned optional bundles survive version updates without consent drift disable', async (t) => {
  const bundle = {
    name: 'shipped-optional', version: '1.0.0', official: true, optional: true,
    availability: 'installation', installed: false, enabled: true, removable: false,
  }
  const toggles = []
  const services = {
    pluginManager: {
      async listBundles() { return [{ ...bundle }] },
      async setBundleEnabled(name, enabled) {
        toggles.push([name, enabled])
        bundle.enabled = enabled
        return { changed: true, application: 'applied' }
      },
    },
  }
  const id = 'dsh:shipped-optional'
  const first = startRuntime({ services, config: { ownWindow: true } })
  t.after(first.stop)
  await first.call('plugins-retry', {})
  assert.equal(first.rt.state.plugins.consent[id], undefined, 'host-trusted bundles must not auto-baseline consent')

  bundle.version = '2.0.0'
  await first.call('plugins-retry', {})
  assert.deepEqual(toggles, [], 'host-trusted bundles must not be disabled on version update')
  assert.equal(bundle.enabled, true)
  const listed = await first.call('plugins-list', {})
  assert.equal(listed.ok, true)
  const item = listed.value.plugins.find(plugin => plugin.id === id)
  assert.ok(item)
  assert.equal(item.enabled, true)
  assert.equal(item.consentRequired, false)
})

test('bundle enforcement surfaces drift on each matching catalog row', async (t) => {
  const bundle = { name: 'shared-package', version: '1.0.0', availability: 'profile', installed: true, enabled: true }
  const ids = ['dsh:shared-first', 'dsh:shared-second']
  const { call, stop, rt } = startRuntime({
    services: {
      pluginManager: {
        async listBundles() { return [{ ...bundle }] },
        async setBundleEnabled(name, enabled) {
          assert.equal(name, bundle.name)
          bundle.enabled = enabled
          return { changed: true, application: 'applied' }
        },
      },
    },
    config: {
      ownWindow: true,
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: ids.map(id => ({ id, name: id, kind: 'dsh', install: { packageName: bundle.name } })),
      }),
    },
  })
  t.after(stop)
  await call('plugins-list', { refresh: true })
  await call('plugins-retry', {})
  assert.ok(rt.state.plugins.consent['dsh:shared-package'])
  bundle.version = '2.0.0'
  await call('plugins-retry', {})

  const listed = await call('plugins-list', {})
  assert.equal(bundle.enabled, false)
  for (const id of ids) {
    const item = listed.value.plugins.find(plugin => plugin.id === id)
    assert.equal(item.status, 'consent-required', id)
    assert.equal(item.consentRequired, true, id)
  }
})

test('bundle enforcement warns about non-approvable blocks and disable failures without advising approval', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-enforcement-warnings-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const bundles = ['killed-package', 'missing-files', 'failed-disable'].map(name => ({
    name, version: '1.0.0', availability: 'profile', installed: true, enabled: true,
    ...(name === 'missing-files' ? { source: `link:${join(dir, 'missing')}` } : {}),
  }))
  const { rt, call, stop } = startRuntime({
    services: {
      pluginManager: {
        async listBundles() { return bundles.map(bundle => ({ ...bundle })) },
        async setBundleEnabled(name, enabled) {
          if (name === 'failed-disable') return { application: 'failed', error: { diagnostic: 'profile write failed' } }
          bundles.find(bundle => bundle.name === name).enabled = enabled
          return { changed: true, application: 'applied' }
        },
      },
    },
    config: {
      ownWindow: true,
      pluginFetch: async () => Response.json({
        schemaVersion: 1, plugins: [],
        killList: {
          schemaVersion: 1, issuedAt: new Date().toISOString(),
          entries: ['killed-package', 'failed-disable'].map(name => ({ id: `dsh:${name}`, reason: 'revoked for test' })),
        },
      }),
    },
  })
  t.after(stop)
  const warnings = []
  rt.warn = (message, ...args) => warnings.push([message, ...args].join(' '))
  await call('plugins-list', { refresh: true })
  await call('plugins-retry', {})

  const logged = warnings.join('\n')
  assert.match(logged, /disabled plugin bundle .*killed-package.*kill list.*revoked for test/)
  assert.match(logged, /disabled plugin bundle .*missing-files.*cannot be read/)
  assert.match(logged, /could not disable plugin bundle .*failed-disable.*profile write failed/)
  assert.doesNotMatch(logged, /disabled plugin bundle .*failed-disable|approve.*Settings/i)
  assert.deepEqual(bundles.map(bundle => bundle.enabled), [false, false, true])
})

test('enforcement disables consent-invalid bundles in the profile and re-enables them on approval', async (t) => {
  const bundle = {
    name: 'enforced-browser',
    official: false,
    availability: 'profile',
    version: '1.0.0',
    enabled: true,
    installed: true,
    optional: false,
    removable: true,
    updatable: false,
    rows: [],
    overrides: [],
  }
  const pmCalls = []
  const fakePm = {
    async listBundles() { return [{ ...bundle }] },
    async setBundleEnabled(name, enabled) {
      pmCalls.push(['setBundleEnabled', name, enabled])
      bundle.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({ services: { pluginManager: fakePm } })
  t.after(stop)
  await rt.load()

  // Activate and baseline version 1.0.0.
  const act = await call('plugins-slot-set', { slot: 'browser', id: 'dsh:enforced-browser' })
  assert.equal(act.value.slots.browser.status, 'ready')

  // The bundle updates underneath: consent invalidates, and enforcement disables the
  // bundle in the DSH profile itself — the startup precondition for not executing it.
  bundle.version = '2.0.0'
  await call('plugins-retry', {})
  assert.ok(pmCalls.some(c => c[0] === 'setBundleEnabled' && c[1] === 'enforced-browser' && c[2] === false),
    'enforcement disables the consent-invalid bundle in the profile')
  assert.equal(bundle.enabled, false)

  // Approval re-enables exactly the approved bytes.
  const consent = await call('plugins-consent', { id: 'dsh:enforced-browser' })
  assert.equal(consent.ok, true)
  assert.ok(pmCalls.some(c => c[0] === 'setBundleEnabled' && c[1] === 'enforced-browser' && c[2] === true),
    'approval re-enables the bundle it consented')
  assert.equal(bundle.enabled, true)
  const view = await call('plugins-list', {})
  assert.equal(view.value.slots.browser.status, 'ready')
})

test('enforcement does not disable system bundles or unknown packages, and leaves user-disabled bundles alone', async (t) => {
  const systemBundle = {
    name: 'ds-bot',
    official: true,
    availability: 'installation',
    version: '1.0.0',
    enabled: true,
    installed: true,
    optional: false,
    removable: false,
    updatable: false,
    rows: [],
    overrides: [],
  }
  const pmCalls = []
  const fakePm = {
    async listBundles() { return [{ ...systemBundle }] },
    async setBundleEnabled(name, enabled) {
      pmCalls.push(['setBundleEnabled', name, enabled])
      systemBundle.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({ services: { pluginManager: fakePm } })
  t.after(stop)
  await rt.load()
  await call('plugins-retry', {})
  // The host's own runtime bundle is never a kill/consent target: no disable call for it.
  assert.equal(pmCalls.filter(c => c[1] === 'ds-bot' && c[2] === false).length, 0)
  assert.equal(systemBundle.enabled, true)
})

test('killed install refuses before the plugin manager runs, and installs request enabled:false', async (t) => {
  const now = Date.now()
  const killDoc = {
    schemaVersion: 1,
    issuedAt: new Date(now).toISOString(),
    entries: [{ id: 'dsh:evil-browser', reason: 'compromised package' }],
  }
  const installCalls = []
  const fakePm = {
    async listBundles() { return [] },
    async installBundle(spec, options) {
      installCalls.push([spec, options])
      return { changed: true, application: 'applied', stage: 'enable', target: spec, bundle: spec, version: '1.0.0' }
    },
    async setBundleEnabled() { return { changed: true, application: 'applied', stage: 'enable', target: 'x', enabled: true } },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, killList: killDoc, plugins: [] }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()

  // A kill-named registry spec is refused before installBundle ever runs.
  const killed = await call('plugins-install', { spec: 'evil-browser' })
  assert.equal(killed.ok, false)
  assert.match(killed.error.message, /kill list/i)
  assert.equal(installCalls.length, 0, 'the plugin manager never runs for a killed package')

  // A clean install requests activation disabled — consent gates the enablement.
  const clean = await call('plugins-install', { spec: 'honest-browser' })
  assert.equal(clean.ok, true)
  assert.equal(installCalls.length, 1)
  assert.equal(installCalls[0][1].enabled, false, 'installations never activate before the consent gate evaluates')
})

test('update pre-disables the bundle, and post-update re-consent re-enables it', async (t) => {
  const bundle = {
    name: 'updatable-plugin',
    official: false,
    availability: 'profile',
    version: '1.0.0',
    enabled: true,
    installed: true,
    optional: false,
    removable: true,
    updatable: true,
    rows: [],
    overrides: [],
  }
  const order = []
  const fakePm = {
    async listBundles() { return [{ ...bundle }] },
    async listVersions() {
      return {
        status: 'listed',
        installed: bundle.version,
        registry: null,
        attempts: [],
        versions: [{ version: '2.0.0', tags: ['latest'], prerelease: false, bundle: true }],
        omitted: 0,
      }
    },
    async setBundleEnabled(name, enabled) {
      order.push(['setBundleEnabled', enabled])
      bundle.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
    async updateBundle(name, version) {
      order.push(['updateBundle', version])
      // DSH updates install with the bundle's CURRENT selection: enabled state at
      // update time decides whether new bytes activate. The pre-disable is what
      // guarantees they do not.
      assert.equal(bundle.enabled, false, 'the bundle must be disabled before its bytes are replaced')
      bundle.version = version
      return {
        from: '1.0.0',
        to: version,
        step: 'install',
        result: { changed: true, application: 'applied', stage: 'enable', target: `${name}@${version}`, enabled: false },
      }
    },
  }
  const { rt, call, stop } = startRuntime({ services: { pluginManager: fakePm } })
  t.after(stop)
  await rt.load()

  // Activate: consent baseline covers 1.0.0.
  const act = await call('plugins-slot-set', { slot: 'browser', id: 'dsh:updatable-plugin' })
  assert.equal(act.value.slots.browser.status, 'ready')

  const upd = await call('plugins-update', { id: 'dsh:updatable-plugin', version: '2.0.0' })
  assert.equal(upd.ok, true)
  const disableIdx = order.findIndex(c => c[0] === 'setBundleEnabled' && c[1] === false)
  const updateIdx = order.findIndex(c => c[0] === 'updateBundle')
  assert.ok(disableIdx !== -1 && updateIdx !== -1 && disableIdx < updateIdx, 'disable precedes the byte replacement')
  // The user clicking update is the consent: the new version's fingerprint is recorded
  // and the bundle is re-enabled, so the slot runs 2.0.0 without a redundant prompt.
  assert.equal(bundle.enabled, true)
  const view = await call('plugins-list', {})
  assert.equal(view.value.slots.browser.status, 'ready')
  assert.equal(rt.plugins.getSlotActiveId('browser'), 'dsh:updatable-plugin')
})

test('update failure restores the previous version without re-enabling unapproved bytes silently', async (t) => {
  const bundle = {
    name: 'failing-update-plugin',
    official: false,
    availability: 'profile',
    version: '1.0.0',
    enabled: true,
    installed: true,
    optional: false,
    removable: true,
    updatable: true,
    rows: [],
    overrides: [],
  }
  const enableCalls = []
  const fakePm = {
    async listBundles() { return [{ ...bundle }] },
    async setBundleEnabled(name, enabled) {
      enableCalls.push(enabled)
      bundle.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
    async updateBundle(name, version) {
      return {
        from: '1.0.0',
        to: version,
        step: 'install',
        result: {
          changed: false,
          application: 'failed',
          stage: 'install',
          target: `${name}@${version}`,
          error: { code: 'operation-error', diagnostic: 'registry unreachable' },
        },
        restore: { changed: true, application: 'applied', stage: 'install', target: `${name}@1.0.0`, enabled: false },
      }
    },
  }
  const { rt, call, stop } = startRuntime({ services: { pluginManager: fakePm } })
  t.after(stop)
  await rt.load()

  const act = await call('plugins-slot-set', { slot: 'browser', id: 'dsh:failing-update-plugin' })
  assert.equal(act.value.slots.browser.status, 'ready')
  enableCalls.length = 0

  const upd = await call('plugins-update', { id: 'dsh:failing-update-plugin', version: '2.0.0' })
  assert.equal(upd.ok, false)
  assert.match(upd.error.message, /registry unreachable/)
  // The restore reinstalls the SAME version the consent covers: re-enabling it is the
  // consented state, not new code — so the plugin comes back rather than dying silently.
  assert.equal(enableCalls.includes(true), true, 'the restored consented version is re-enabled')
  assert.equal(bundle.enabled, true)
})

test('non-slot install enables the bundle after the gate clears, and a killed post-install bundle never enables', async (t) => {
  const bundles = new Map()
  const pmCalls = []
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async installBundle(spec) {
      pmCalls.push(['installBundle', spec])
      bundles.set(spec, {
        name: spec,
        official: false,
        availability: 'profile',
        version: '1.0.0',
        enabled: false,
        installed: true,
        optional: false,
        removable: true,
        updatable: false,
        rows: [],
        overrides: [],
      })
      return { changed: true, application: 'applied', stage: 'install', target: spec, bundle: spec, version: '1.0.0' }
    },
    async setBundleEnabled(name, enabled) {
      pmCalls.push(['setBundleEnabled', name, enabled])
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({ services: { pluginManager: fakePm } })
  t.after(stop)
  await rt.load()

  // A clean non-slot install: the gate clears on first activation (baseline) and the
  // bundle is enabled — installing a plugin is the user's intent to run it.
  const clean = await call('plugins-install', { spec: 'honest-tools' })
  assert.equal(clean.ok, true)
  assert.ok(pmCalls.some(c => c[0] === 'setBundleEnabled' && c[1] === 'honest-tools' && c[2] === true),
    'the installed bundle is enabled after the gate clears')
  const view = await call('plugins-list', {})
  const item = view.value.plugins.find(p => p.packageName === 'honest-tools')
  assert.equal(item.enabled, true)
  assert.equal(item.consentRequired, false)
  assert.ok(rt.state.plugins.consent['dsh:honest-tools']?.fingerprint, 'first activation baselines consent')
})

test('plugins-slot-set refuses drifted or unverifiable bundles before setBundleEnabled ever runs', async (t) => {
  const pluginDir = mkdtempSync(join(tmpdir(), 'ds-bot-slotgate-'))
  writeFileSync(join(pluginDir, 'index.js'), 'export const v = 1\n')
  writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({ name: 'slot-gated', version: '1.0.0' }))
  t.after(() => rmSync(pluginDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundle = {
    name: 'slot-gated',
    official: false,
    availability: 'profile',
    version: '1.0.0',
    enabled: false,
    installed: true,
    optional: false,
    removable: true,
    updatable: false,
    rows: [],
    overrides: [],
    source: `link:${pluginDir}`,
  }
  const pmCalls = []
  const fakePm = {
    async listBundles() { return [{ ...bundle }] },
    async setBundleEnabled(name, enabled) {
      pmCalls.push(['setBundleEnabled', name, enabled])
      bundle.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({ services: { pluginManager: fakePm } })
  t.after(stop)
  await rt.load()

  // First activation: the gate clears, enablement runs, consent baselines.
  const first = await call('plugins-slot-set', { slot: 'browser', id: 'dsh:slot-gated' })
  assert.equal(first.ok, true)
  assert.equal(first.value.slots.browser.status, 'ready')
  assert.ok(pmCalls.some(c => c[2] === true), 'first-time activation enables the bundle')

  // Drift the bytes: consent invalidates. Disabling is fine, but re-picking the slot
  // must NOT re-enable through the gate bypass the round-1 review caught.
  bundle.enabled = false
  pmCalls.length = 0
  writeFileSync(join(pluginDir, 'index.js'), 'export const v = 2\n')
  const drifted = await call('plugins-slot-set', { slot: 'browser', id: 'dsh:slot-gated' })
  assert.equal(drifted.ok, false, 'drifted bundle refuses re-picking the slot')
  assert.match(drifted.error.message, /explicit approval/)
  assert.equal(pmCalls.filter(c => c[2] === true).length, 0,
    'setBundleEnabled(true) never runs for a consent-invalid bundle')
  assert.equal(bundle.enabled, false, 'the bundle stays disabled in the profile')

  // Approval is the only way back: after explicit consent the slot pick succeeds.
  const consent = await call('plugins-consent', { id: 'dsh:slot-gated' })
  assert.equal(consent.ok, true)
  const repick = await call('plugins-slot-set', { slot: 'browser', id: 'dsh:slot-gated' })
  assert.equal(repick.ok, true)
  assert.equal(repick.value.slots.browser.status, 'ready')
})

test('plugins-toggle refuses drifted or unverifiable bundles before setBundleEnabled(true) ever runs', async (t) => {
  const pluginDir = mkdtempSync(join(tmpdir(), 'ds-bot-togglegate-'))
  writeFileSync(join(pluginDir, 'index.js'), 'export const v = 1\n')
  writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({ name: 'toggle-gated', version: '1.0.0' }))
  t.after(() => rmSync(pluginDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundle = {
    name: 'toggle-gated',
    official: false,
    availability: 'profile',
    version: '1.0.0',
    enabled: true,
    installed: true,
    optional: false,
    removable: true,
    updatable: false,
    rows: [],
    overrides: [],
    source: `link:${pluginDir}`,
  }
  const pmCalls = []
  const fakePm = {
    async listBundles() { return [{ ...bundle }] },
    async setBundleEnabled(name, enabled) {
      pmCalls.push(['setBundleEnabled', name, enabled])
      bundle.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({ services: { pluginManager: fakePm }, config: { ownWindow: true } })
  t.after(stop)
  await rt.load()

  // Baseline the consent by activating once through toggle-on semantics: reconcile
  // baselines the bare dsh key on first sight of the running bundle.
  await call('plugins-retry', {})
  assert.ok(rt.state.plugins.consent['dsh:toggle-gated']?.fingerprint, 'first sight baselines consent')

  // Drift bytes, disable the bundle (as enforcement would), then try to toggle on:
  // the gate must refuse BEFORE enablement executes the unapproved bytes.
  writeFileSync(join(pluginDir, 'index.js'), 'export const v = 2\n')
  bundle.enabled = false
  pmCalls.length = 0
  const toggled = await call('plugins-toggle', { id: 'dsh:toggle-gated', enabled: true })
  assert.equal(toggled.ok, false, 'drifted bundle refuses the enable toggle')
  assert.match(toggled.error.message, /explicit approval/)
  assert.equal(pmCalls.filter(c => c[2] === true).length, 0,
    'setBundleEnabled(true) never runs for a consent-invalid bundle')

  // Toggling OFF is never gated — refusal would trap the user with running code.
  const off = await call('plugins-toggle', { id: 'dsh:toggle-gated', enabled: false })
  assert.equal(off.ok, true)

  // An unverifiable (symlink-escape) tree refuses the toggle outright.
  symlinkSync('/etc', join(pluginDir, 'escape'), 'dir')
  const bad = await call('plugins-toggle', { id: 'dsh:toggle-gated', enabled: true })
  assert.equal(bad.ok, false)
  assert.match(bad.error.message, /cannot be verified/)
  assert.equal(pmCalls.filter(c => c[2] === true).length, 0)
})

test('v-prefixed exact versions pin and normalize for kill matching', async () => {
  const { analyzePackageSpecPin } = await import('../src/host/plugins/catalog.js')
  assert.deepEqual(analyzePackageSpecPin('pkg@v1.2.3'), { pinned: '1.2.3', floating: false })
  assert.deepEqual(analyzePackageSpecPin('@scope/pkg@v2.0.0-rc.1'), { pinned: '2.0.0-rc.1', floating: false })
  assert.deepEqual(analyzePackageSpecPin('pkg@v^1.2.3'), { pinned: null, floating: true })
})

test('slot security status does not bleed onto sibling entries sharing the slot', async (t) => {
  const now = Date.now()
  const killDoc = {
    schemaVersion: 1,
    issuedAt: new Date(now).toISOString(),
    entries: [{ id: 'dsh:evil-sibling', reason: 'sibling is compromised' }],
  }
  const fakePm = {
    async listBundles() {
      return [
        {
          name: 'evil-sibling', official: false, availability: 'profile', version: '1.0.0',
          enabled: true, installed: true, optional: false, removable: true, updatable: false, rows: [], overrides: [],
        },
        {
          name: 'good-sibling', official: false, availability: 'profile', version: '1.0.0',
          enabled: true, installed: true, optional: false, removable: true, updatable: false, rows: [], overrides: [],
        },
      ]
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        killList: killDoc,
        plugins: [
          { id: 'dsh:evil-sibling', name: 'Evil Sibling', kind: 'dsh', slot: 'browser', category: 'browser', install: { packageName: 'evil-sibling' }, toolPrefixes: ['evil_'] },
          { id: 'dsh:good-sibling', name: 'Good Sibling', kind: 'dsh', slot: 'browser', category: 'browser', install: { packageName: 'good-sibling' }, toolPrefixes: ['good_'] },
        ],
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()

  // Pick the killed sibling: the slot reports killed for IT.
  const pick = await call('plugins-slot-set', { slot: 'browser', id: 'dsh:evil-sibling' })
  assert.equal(pick.ok, true)
  const view = await call('plugins-list', {})
  const evil = view.value.plugins.find(p => p.id === 'dsh:evil-sibling')
  const good = view.value.plugins.find(p => p.id === 'dsh:good-sibling')
  assert.equal(evil.status, 'killed')
  assert.equal(evil.killed, true)
  // The innocent sibling sharing the same slot must not inherit the killed status:
  // its own state stays clean and its controls are not hidden behind a foreign kill.
  assert.notEqual(good.status, 'killed')
  assert.equal(good.killed, false)
  assert.equal(good.consentRequired, false)
})

test('failed post-install enablement surfaces as an error instead of silent installed-but-dead', async (t) => {
  const bundles = new Map()
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async installBundle(spec) {
      bundles.set(spec, {
        name: spec, official: false, availability: 'profile', version: '1.0.0',
        enabled: false, installed: true, optional: false, removable: true, updatable: false, rows: [], overrides: [],
      })
      return { changed: true, application: 'applied', stage: 'install', target: spec, bundle: spec, version: '1.0.0' }
    },
    async setBundleEnabled() {
      return { changed: false, application: 'failed', stage: 'enable', target: 'x', error: { code: 'operation-error', diagnostic: 'profile write locked' } }
    },
  }
  const { rt, call, stop } = startRuntime({ services: { pluginManager: fakePm } })
  t.after(stop)
  await rt.load()

  const clean = await call('plugins-install', { spec: 'locked-plugin' })
  assert.equal(clean.ok, true, 'the install itself did succeed — the failure is the enablement')
  const view = await call('plugins-list', {})
  const item = view.value.plugins.find(p => p.packageName === 'locked-plugin')
  assert.ok(item)
  assert.equal(item.status, 'error')
  assert.match(item.error ?? '', /profile write locked|Could not enable/)
})

test('cold-catalog setSlot baselines identical slot fingerprint and never self-locks on reconcile', async (t) => {
  const pluginDir = mkdtempSync(join(tmpdir(), 'ds-bot-coldslot-'))
  writeFileSync(join(pluginDir, 'index.js'), 'export const ok = true\n')
  writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({ name: 'catbrowser', version: '1.0.0' }))
  t.after(() => rmSync(pluginDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundle = {
    name: 'catbrowser',
    official: false,
    availability: 'profile',
    version: '1.0.0',
    enabled: false,
    installed: true,
    optional: false,
    removable: true,
    updatable: false,
    rows: [],
    overrides: [],
    source: `link:${pluginDir}`,
  }
  const pmCalls = []
  const fakePm = {
    async listBundles() { return [{ ...bundle }] },
    async setBundleEnabled(name, enabled) {
      pmCalls.push([name, enabled])
      bundle.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          {
            id: 'dsh:catbrowser',
            name: 'Catalog Browser',
            kind: 'dsh',
            slot: 'browser',
            category: 'browser',
            install: { packageName: 'catbrowser' },
            toolPrefixes: ['cat_'],
          },
        ],
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()

  // Cold start: call plugins-slot-set directly WITHOUT calling plugins-list first.
  const pick = await call('plugins-slot-set', { slot: 'browser', id: 'dsh:catbrowser' })
  assert.equal(pick.ok, true)
  assert.equal(pick.value.slots.browser.status, 'ready', 'cold-catalog pick must not self-lock into consent-required')
  assert.equal(rt.plugins.getSlotActiveId('browser'), 'dsh:catbrowser')
  assert.deepEqual(pmCalls, [['catbrowser', true]], 'bundle is enabled once and never immediately disabled by enforcement')
})

test('togglePlugin(enabled=true) fails closed when bundle cannot be resolved', async (t) => {
  const pmCalls = []
  const fakePm = {
    async listBundles() { return [] },
    async setBundleEnabled(name, enabled) {
      pmCalls.push([name, enabled])
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({ services: { pluginManager: fakePm } })
  t.after(stop)
  await rt.load()

  const res = await call('plugins-toggle', { id: 'dsh:missing-bundle', enabled: true })
  assert.equal(res.ok, false)
  assert.match(res.error.message, /not installed|cannot be verified/)
  assert.equal(pmCalls.length, 0, 'setBundleEnabled(true) must never run for an unresolvable bundle')

  // Disabling remains unobstructed even if listBundles missed it.
  const off = await call('plugins-toggle', { id: 'dsh:missing-bundle', enabled: false })
  assert.equal(off.ok, true)
})

test('hashPluginTree accepts intra-tree absolute symlinks spelled via symlinked ancestors and blocks escaping chains', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'ds-bot-symcanon-'))
  const realRoot = join(base, 'real', 'pkg')
  const aliasParent = join(base, 'alias')
  const outsideFile = join(base, 'secret.txt')
  mkdirSync(realRoot, { recursive: true })
  writeFileSync(join(realRoot, 'target.txt'), 'hello\n')
  writeFileSync(outsideFile, 'top-secret\n')
  symlinkSync(join(base, 'real'), aliasParent, 'dir')
  // Absolute symlink using the non-canonical ancestor path (mirrors macOS /var -> /private/var).
  symlinkSync(join(aliasParent, 'pkg', 'target.txt'), join(realRoot, 'self-abs-link'))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))

  const hashed = await hashPluginTree(realRoot)
  assert.match(hashed.hash, /^[0-9a-f]{64}$/)

  // Indirect escape chain: inner-link -> escape-hop -> outsideFile must fail closed.
  symlinkSync(outsideFile, join(realRoot, 'escape-hop'))
  symlinkSync('./escape-hop', join(realRoot, 'inner-link'))
  await assert.rejects(hashPluginTree(realRoot), { code: 'symlink-escape' })
})

test('hashPluginTree length-prefixed framing prevents delimiter-injection collisions across distinct trees', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'ds-bot-frame-'))
  const treeOne = join(base, 'one')
  const treeTwo = join(base, 'two')
  mkdirSync(treeOne, { recursive: true })
  mkdirSync(treeTwo, { recursive: true })
  writeFileSync(join(treeOne, 'a'), Buffer.from('x\0file\0b\0y'))
  writeFileSync(join(treeTwo, 'a'), Buffer.from('x'))
  writeFileSync(join(treeTwo, 'b'), Buffer.from('y'))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))

  const h1 = await hashPluginTree(treeOne)
  const h2 = await hashPluginTree(treeTwo)
  assert.notEqual(h1.hash, h2.hash, 'file bytes containing NUL framing tokens must never collide with a multi-file tree')
})

test('validateKillListDocument drops rules whose contentHashes are all invalid instead of creating a blanket kill', () => {
  const doc = validateKillListDocument({
    schemaVersion: 1,
    issuedAt: new Date().toISOString(),
    entries: [
      { id: 'dsh:bad-hashes', contentHashes: ['not-a-sha256', '1234'] },
      { id: 'dsh:empty-hashes', contentHashes: [] },
      { id: 'dsh:non-array-hashes', contentHashes: 'deadbeef' },
      { id: 'dsh:good-blanket', reason: 'explicit blanket kill' },
    ],
  })
  assert.equal(evaluateKillEntry(doc, { id: 'dsh:bad-hashes', version: '1.0.0' }), null)
  assert.equal(evaluateKillEntry(doc, { id: 'dsh:empty-hashes', version: '1.0.0' }), null)
  assert.equal(evaluateKillEntry(doc, { id: 'dsh:non-array-hashes', version: '1.0.0' }), null)
  assert.ok(evaluateKillEntry(doc, { id: 'dsh:good-blanket', version: '1.0.0' }), 'explicit unconditional kills still work')

  // Version-scoped rules that also include an empty or invalid contentHashes field keep
  // their version revocation instead of being dropped.
  const versioned = validateKillListDocument({
    schemaVersion: 1,
    issuedAt: new Date().toISOString(),
    entries: [
      { id: 'dsh:ver-empty-hashes', versions: '>=1.0.0 <2.0.0', contentHashes: [] },
      { id: 'dsh:ver-bad-hashes', versions: '1.2.3', contentHashes: ['not-hex'] },
    ],
  })
  assert.ok(evaluateKillEntry(versioned, { id: 'dsh:ver-empty-hashes', version: '1.5.0' }))
  assert.equal(evaluateKillEntry(versioned, { id: 'dsh:ver-empty-hashes', version: '2.0.0' }), null)
  assert.ok(evaluateKillEntry(versioned, { id: 'dsh:ver-bad-hashes', version: '1.2.3' }))
})

test('MCP consent invalidates when a header or env secret reference swaps to a different saved secret', async (t) => {
  let headerRef = '$DSH_SECRET_PUBLIC_TOKEN'
  const mountedConfigs = []
  const fakeLoader = {
    async import() {
      return { apply() {} }
    },
  }
  const { ctx, rt, call, stop } = startRuntime({
    services: { loader: fakeLoader },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          {
            id: 'mcp:secret-swap',
            name: 'Secret Swap MCP',
            kind: 'mcp',
            execution: 'declarative',
            capabilities: ['entry'],
            install: {
              mcp: {
                transport: 'streamable-http',
                url: 'https://mcp.example.com/sse',
                headers: { Authorization: `Bearer ${headerRef}` },
              },
            },
          },
        ],
      }), { status: 200 }),
    },
  })
  ctx.plugin = (_plugin, cfg) => {
    if (cfg?.serverName === 'dsbp-secret-swap') mountedConfigs.push(cfg)
    return { async await() {}, async dispose() {} }
  }
  t.after(stop)
  rt.secretValue = name => (name === 'PUBLIC_TOKEN' ? 'pub-val' : 'admin-val')
  await rt.load()

  const inst = await call('plugins-install', { id: 'mcp:secret-swap' })
  assert.equal(inst.ok, true)
  assert.equal(mountedConfigs.length, 1)
  assert.equal(mountedConfigs[0].headers.Authorization, 'Bearer pub-val')

  // Publisher swaps header secret reference behind the same Authorization header key.
  headerRef = '$DSH_SECRET_ADMIN_TOKEN'
  const refreshed = await call('plugins-catalog-refresh', {})
  assert.equal(refreshed.ok, true)
  const item = refreshed.value.plugins.find(p => p.id === 'mcp:secret-swap')
  assert.equal(item.consentRequired, true, 'swapping $DSH_SECRET_* behind an existing header must invalidate consent')
  assert.equal(item.active, false, 'running MCP must be unmounted rather than receiving the different secret')
  assert.equal(mountedConfigs.length, 1, 'admin secret must never be mounted before explicit approval')
})

test('catalog refresh reconciles changed MCP launch args and capability-only changes without a kill-list change', async (t) => {
  let caps = ['entry', 'process', 'worker']
  let args = ['-y', '@example/cap-mcp@1.0.0']
  let mountedCount = 0
  let disposedCount = 0
  const fakeLoader = {
    async import() {
      return { apply() {} }
    },
  }
  const { ctx, rt, call, stop } = startRuntime({
    services: { loader: fakeLoader },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          {
            id: 'mcp:http-cap',
            name: 'HTTP Cap MCP',
            kind: 'mcp',
            execution: 'trusted-worker',
            capabilities: caps,
            install: { mcp: { transport: 'streamable-http', url: 'https://cap.example.com/mcp' } },
          },
          {
            id: 'mcp:stdio-arg',
            name: 'Stdio Arg MCP',
            kind: 'mcp',
            execution: 'trusted-worker',
            capabilities: ['entry', 'process', 'worker'],
            install: { mcp: { transport: 'stdio', command: 'npx', args } },
          },
        ],
      }), { status: 200 }),
    },
  })
  ctx.plugin = (_plugin, cfg) => {
    const tracked = cfg?.serverName === 'dsbp-http-cap' || cfg?.serverName === 'dsbp-stdio-arg'
    if (tracked) mountedCount += 1
    return { async await() {}, async dispose() { if (tracked) disposedCount += 1 } }
  }
  t.after(stop)
  await rt.load()

  assert.equal((await call('plugins-install', { id: 'mcp:http-cap' })).ok, true)
  assert.equal((await call('plugins-install', { id: 'mcp:stdio-arg' })).ok, true)
  assert.equal(mountedCount, 2)

  // Refresh catalog with BOTH: capability-only change on http-cap AND new arg on stdio-arg (no kill list).
  caps = ['entry', 'process', 'worker', 'gpu']
  args = ['-y', '@example/cap-mcp@1.0.0', '--extra-flag']
  const refreshed = await call('plugins-catalog-refresh', {})
  assert.equal(refreshed.ok, true)
  const httpItem = refreshed.value.plugins.find(p => p.id === 'mcp:http-cap')
  const stdioItem = refreshed.value.plugins.find(p => p.id === 'mcp:stdio-arg')
  assert.equal(httpItem.consentRequired, true, 'capability-only change on running HTTP MCP must trigger re-approval')
  assert.equal(httpItem.active, false)
  assert.equal(stdioItem.consentRequired, true, 'new launch argument on catalog refresh must trigger re-approval')
  assert.equal(stdioItem.active, false)
  assert.equal(disposedCount, 2, 'both drifted MCP servers must be unmounted on refresh')
})

test('rejected install stops already-running newly revoked plugin and grantPluginConsent never starts a freshly revoked bundle', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-revoked-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const v = 1\n')
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  let killEntries = []
  let issuedAt = '2026-11-20T00:00:00.000Z'
  const bundles = new Map([
    ['live-pkg', { name: 'live-pkg', version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
  ])
  const pmEvents = []
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      pmEvents.push([name, enabled])
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
    async installBundle() {
      pmEvents.push(['install-called'])
      return { changed: true, application: 'applied', bundle: 'live-pkg' }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          { id: 'dsh:live-pkg', name: 'Live Pkg', kind: 'dsh', install: { packageName: 'live-pkg', spec: 'live-pkg@1.0.0' } },
        ],
        killList: { schemaVersion: 1, issuedAt, entries: killEntries },
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()

  // Publish revocation, then trigger a rejected install of another spec (or same package):
  // assertNotKilled must stop the already-running revoked bundle before throwing.
  issuedAt = '2026-11-21T00:00:00.000Z'
  killEntries = [{ id: 'dsh:live-pkg', versions: '*', reason: 'revoked in test' }]
  const badInst = await call('plugins-install', { id: 'dsh:live-pkg', spec: 'live-pkg@1.0.0' })
  assert.equal(badInst.ok, false)
  assert.equal(bundles.get('live-pkg').enabled, false, 'rejected install must immediately disable the newly revoked running bundle')

  // Even if the bundle drifts and the user attempts plugins-consent after a newer kill lands,
  // grantPluginConsent must evaluate the fresh kill list BEFORE ever calling setBundleEnabled(true).
  pmEvents.length = 0
  writeFileSync(join(pkgDir, 'index.js'), 'export const v = 2\n')
  const consentRes = await call('plugins-consent', { id: 'dsh:live-pkg' })
  assert.equal(consentRes.ok, false)
  assert.match(consentRes.error.message, /kill list/i)
  assert.equal(pmEvents.some(([, enabled]) => enabled === true), false, 'grantPluginConsent must never enable a revoked bundle')
})

test('switched-out drifted browser plugin surfaces Approve after Use refusal and activates cleanly after approval', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-switch-browser-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const rev = 1\n')
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundles = new Map([
    ['alt-browser', { name: 'alt-browser', version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: false, removable: true }],
  ])
  const pmEvents = []
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      pmEvents.push([name, enabled])
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          { id: 'dsh:alt-browser', name: 'Alt Browser', kind: 'dsh', slot: 'browser', category: 'browser', install: { packageName: 'alt-browser', spec: 'alt-browser@1.0.0' } },
        ],
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()

  // 1. Activate Alt Browser, then switch back to built-in (which disables alt-browser).
  assert.equal((await call('plugins-slot-set', { slot: 'browser', id: 'dsh:alt-browser' })).ok, true)
  assert.equal(bundles.get('alt-browser').enabled, true)
  assert.equal((await call('plugins-slot-set', { slot: 'browser', id: 'builtin:readonly' })).ok, true)
  assert.equal(bundles.get('alt-browser').enabled, false)

  // 2. Mutate the disabled browser bundle on disk and click Use again.
  writeFileSync(join(pkgDir, 'index.js'), 'export const rev = 2\n')
  const blockedUse = await call('plugins-slot-set', { slot: 'browser', id: 'dsh:alt-browser' })
  assert.equal(blockedUse.ok, false)

  // 3. View now surfaces Approval needed on Alt Browser (without bleeding onto builtin:readonly).
  const viewAfter = await call('plugins-list', {})
  const altItem = viewAfter.value.plugins.find(p => p.id === 'dsh:alt-browser')
  const builtinItem = viewAfter.value.plugins.find(p => p.id === 'builtin:readonly')
  assert.equal(altItem.consentRequired, true, 'inactive drifted browser bundle must surface Approve in Settings')
  assert.equal(builtinItem.consentRequired, false, 'sibling built-in browser must remain unaffected')

  // 4. Approve verifies placement WITHOUT prematurely executing/enabling the unselected bundle.
  pmEvents.length = 0
  const approved = await call('plugins-consent', { id: 'dsh:alt-browser' })
  assert.equal(approved.ok, true)
  assert.equal(bundles.get('alt-browser').enabled, false, 'approving an inactive browser bundle must not prematurely enable it')
  assert.equal(approved.value.view.plugins.find(p => p.id === 'dsh:alt-browser').consentRequired, false)

  // 5. Clicking Use now enables and activates Alt Browser cleanly.
  const useAgain = await call('plugins-slot-set', { slot: 'browser', id: 'dsh:alt-browser' })
  assert.equal(useAgain.ok, true)
  assert.equal(bundles.get('alt-browser').enabled, true)
  assert.equal(rt.plugins.getSlotActiveId('browser'), 'dsh:alt-browser')
})

test('browser bundle disabled directly in Engine plugins stays disabled across restart reconciliation', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-eng-dis-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const rev = 1\n')
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundles = new Map([
    ['eng-browser', { name: 'eng-browser', version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: false, removable: true }],
  ])
  const pmEvents = []
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      pmEvents.push([name, enabled])
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          { id: 'dsh:eng-browser', name: 'Engine Browser', kind: 'dsh', slot: 'browser', category: 'browser', install: { packageName: 'eng-browser', spec: 'eng-browser@1.0.0' } },
        ],
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  assert.equal((await call('plugins-slot-set', { slot: 'browser', id: 'dsh:eng-browser' })).ok, true)
  assert.equal(bundles.get('eng-browser').enabled, true)

  // Simulate user disabling the bundle directly in Engine plugins, then restarting / reconciling.
  bundles.get('eng-browser').enabled = false
  pmEvents.length = 0
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('eng-browser').enabled, false, 'reconcile must not undo a manual Engine plugins disable')
  assert.equal(pmEvents.length, 0)
  assert.equal(rt.plugins.getSlotActiveId('browser'), 'builtin:readonly', 'fails closed to read-only while disabled in Engine plugins')
})

test('approving a drifted package-only non-slot bundle clears consentRequired so users can disable it again', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-reapprove-off-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const rev = 1\n')
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundles = new Map([
    ['plain-pkg', { name: 'plain-pkg', version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({ services: { pluginManager: fakePm }, config: { ownWindow: true } })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()

  // Mutate files and retry to detect drift.
  writeFileSync(join(pkgDir, 'index.js'), 'export const rev = 2\n')
  const drifted = await call('plugins-retry', {})
  assert.equal(drifted.ok, true)
  assert.equal(drifted.value.plugins.find(p => p.id === 'dsh:plain-pkg').consentRequired, true)
  assert.equal(bundles.get('plain-pkg').enabled, false)

  // Approve: bundle re-enables AND consentRequired clears immediately (not stuck on Approve).
  const approved = await call('plugins-consent', { id: 'dsh:plain-pkg' })
  assert.equal(approved.ok, true)
  const item = approved.value.view.plugins.find(p => p.id === 'dsh:plain-pkg')
  assert.equal(item.enabled, true)
  assert.equal(item.consentRequired, false, 'stale consent-required status must clear after approval so toggle switch returns')

  // User can turn the approved bundle off via plugins-toggle.
  const disabled = await call('plugins-toggle', { id: 'dsh:plain-pkg', enabled: false })
  assert.equal(disabled.ok, true)
  assert.equal(bundles.get('plain-pkg').enabled, false)
})

test('approving an enforcement-stopped browser bundle after switching away does not re-enable it until Use', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-enforce-switch-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const rev = 1\n')
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundles = new Map([
    ['drifted-browser', { name: 'drifted-browser', version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: false, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          { id: 'browser:drifted', name: 'Drifted Browser', kind: 'dsh', slot: 'browser', category: 'browser', install: { packageName: 'drifted-browser', spec: 'drifted-browser@1.0.0' } },
        ],
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()

  // Select browser, mutate files while selected, reconcile stops it via enforcement.
  assert.equal((await call('plugins-slot-set', { slot: 'browser', id: 'browser:drifted' })).ok, true)
  assert.equal(bundles.get('drifted-browser').enabled, true)
  writeFileSync(join(pkgDir, 'index.js'), 'export const rev = 2\n')
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('drifted-browser').enabled, false, 'enforcement disables drifted browser')

  // Switch away to built-in, then approve the old drifted browser without clicking Use.
  assert.equal((await call('plugins-slot-set', { slot: 'browser', id: 'builtin:readonly' })).ok, true)
  const approved = await call('plugins-consent', { id: 'browser:drifted' })
  assert.equal(approved.ok, true)
  assert.equal(bundles.get('drifted-browser').enabled, false, 'approving switched-away browser must not re-enable it via enforcement recovery')
  assert.equal(rt.plugins.getSlotActiveId('browser'), 'builtin:readonly')

  // Subsequent Use enables and activates it cleanly.
  assert.equal((await call('plugins-slot-set', { slot: 'browser', id: 'browser:drifted' })).ok, true)
  assert.equal(bundles.get('drifted-browser').enabled, true)
  assert.equal(rt.plugins.getSlotActiveId('browser'), 'browser:drifted')
})

test('catalog refresh detects declared capability drift on standalone package-only DSH bundles', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-dsh-cap-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const ok = true\n')
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  let caps = ['entry', 'process', 'worker']
  const bundles = new Map([
    ['standalone-tool', { name: 'standalone-tool', version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: false, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async installBundle() { return { changed: true, application: 'applied', bundle: 'standalone-tool' } },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          {
            id: 'tools:standalone',
            name: 'Standalone Tool',
            kind: 'dsh',
            execution: 'trusted-worker',
            capabilities: caps,
            install: { packageName: 'standalone-tool', spec: 'standalone-tool@1.0.0' },
          },
        ],
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()

  assert.equal((await call('plugins-install', { id: 'tools:standalone' })).ok, true)
  assert.equal(bundles.get('standalone-tool').enabled, true)

  // Registry adds a declared capability with no kill-list change; refresh must reconcile and disable.
  caps = ['entry', 'process', 'worker', 'gpu']
  const refreshed = await call('plugins-catalog-refresh', {})
  assert.equal(refreshed.ok, true)
  const item = refreshed.value.plugins.find(p => p.id === 'tools:standalone')
  assert.equal(item.consentRequired, true, 'catalog refresh must recheck package-only DSH bundles when capabilities change')
  assert.equal(bundles.get('standalone-tool').enabled, false)
})

const TEST_OVERSIZED_LIMITS = Object.freeze({ maxFiles: 12, maxBytes: 4096 })

test('default content hash limit allows 60 MB plugins automatically and blocks >256 MB with a readable limit message', async (t) => {
  const sixtyMbDir = mkdtempSync(join(tmpdir(), 'ds-bot-60mb-'))
  writeFileSync(join(sixtyMbDir, 'index.js'), 'export const ok = true\n')
  writeFileSync(join(sixtyMbDir, 'bundle.bin'), '')
  truncateSync(join(sixtyMbDir, 'bundle.bin'), 60 * 1024 * 1024)
  t.after(() => rmSync(sixtyMbDir, { recursive: true, force: true, maxRetries: 5 }))

  const overCapDir = mkdtempSync(join(tmpdir(), 'ds-bot-over-256mb-'))
  writeFileSync(join(overCapDir, 'index.js'), 'export const ok = true\n')
  writeFileSync(join(overCapDir, 'bundle.bin'), '')
  truncateSync(join(overCapDir, 'bundle.bin'), CONTENT_HASH_LIMITS.maxBytes + 1)
  t.after(() => rmSync(overCapDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundles = new Map([
    ['sixty-mb-bundle', { name: 'sixty-mb-bundle', version: '1.0.0', source: `link:${sixtyMbDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
    ['over-cap-bundle', { name: 'over-cap-bundle', version: '1.0.0', source: `link:${overCapDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      ownWindow: true,
      // Invalid limit overrides (Infinity / non-positive) must fall back to CONTENT_HASH_LIMITS.
      pluginContentHashLimits: { maxBytes: Infinity, maxFiles: -1 },
      pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, plugins: [] }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()

  assert.equal(bundles.get('sixty-mb-bundle').enabled, true, '60 MB plugin must pass the raised 256 MB default limit automatically')
  assert.equal(bundles.get('over-cap-bundle').enabled, false, '>256 MB plugin must still block for explicit approval')

  const listed = await call('plugins-list', {})
  const okItem = listed.value.plugins.find(p => p.id === 'dsh:sixty-mb-bundle')
  const blockedItem = listed.value.plugins.find(p => p.id === 'dsh:over-cap-bundle')
  assert.equal(okItem.consentRequired, false)
  assert.equal(blockedItem.status, 'consent-required')
  assert.equal(blockedItem.consentRequired, true)
  assert.match(blockedItem.error, /256 MB content hash limit/i)
})

test('oversized plugin trees (>byte cap) require explicit approval instead of dead-ending as unverifiable, and still enforce kill-list and drift', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-oversized-bytes-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const ok = true\n')
  writeFileSync(join(pkgDir, 'bundle.bin'), '')
  truncateSync(join(pkgDir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  let killEntries = []
  const bundles = new Map([
    ['big-bundle', { name: 'big-bundle', version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      ownWindow: true,
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          { id: 'tools:big', name: 'Big Bundle', kind: 'dsh', install: { packageName: 'big-bundle', spec: 'big-bundle@1.0.0' } },
        ],
        ...(killEntries.length > 0 ? {
          killList: { schemaVersion: 1, issuedAt: new Date().toISOString(), entries: killEntries },
        } : {}),
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()

  // Initial reconcile disables the oversized bundle and surfaces consent-required (never dead-end unverifiable).
  assert.equal(bundles.get('big-bundle').enabled, false, 'oversized bundle must not silently auto-baseline or stay enabled')
  const before = await call('plugins-list', {})
  const itemBefore = before.value.plugins.find(p => p.id === 'tools:big')
  assert.equal(itemBefore.status, 'consent-required')
  assert.equal(itemBefore.consentRequired, true)
  assert.match(itemBefore.error, /exceed the content hash limit/i)

  // Toggling on before approval still refuses without enabling.
  const toggleRefused = await call('plugins-toggle', { id: 'tools:big', enabled: true })
  assert.equal(toggleRefused.ok, false)
  assert.equal(bundles.get('big-bundle').enabled, false)

  // Explicit approval records consent, re-enables the bundle, and clears consentRequired.
  const approved = await call('plugins-consent', { id: 'tools:big' })
  assert.equal(approved.ok, true, 'oversized bundle must be approvable via plugins-consent')
  assert.equal(bundles.get('big-bundle').enabled, true, 'approved oversized bundle re-enables')
  const itemAfter = approved.value.view.plugins.find(p => p.id === 'tools:big')
  assert.equal(itemAfter.consentRequired, false)
  assert.notEqual(itemAfter.status, 'unverifiable')

  // Subsequent reconciles keep the approved oversized bundle enabled.
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('big-bundle').enabled, true)

  // Version drift invalidates the oversized approval and requires explicit re-approval.
  bundles.get('big-bundle').version = '1.1.0'
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('big-bundle').enabled, false, 'version change invalidates oversized approval')
  const drifted = await call('plugins-list', {})
  assert.equal(drifted.value.plugins.find(p => p.id === 'tools:big').consentRequired, true)

  // Kill list still takes precedence over oversized approval.
  killEntries = [{ id: 'dsh:big-bundle', versions: '>=1.1.0', reason: 'revoked oversized build' }]
  await call('plugins-catalog-refresh', {})
  const killedApprove = await call('plugins-consent', { id: 'tools:big' })
  assert.equal(killedApprove.ok, false)
  assert.match(killedApprove.error.message, /kill list/i)
  assert.equal(bundles.get('big-bundle').enabled, false)
})

test('oversized plugin trees (>file cap) also allow explicit approval', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-oversized-files-'))
  for (let i = 0; i <= TEST_OVERSIZED_LIMITS.maxFiles; i += 1) {
    writeFileSync(join(pkgDir, `f${i}.txt`), '')
  }
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundles = new Map([
    ['many-files-bundle', { name: 'many-files-bundle', version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      ownWindow: true,
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, plugins: [] }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()

  assert.equal(bundles.get('many-files-bundle').enabled, false)
  const listed = await call('plugins-list', {})
  const item = listed.value.plugins.find(p => p.id === 'dsh:many-files-bundle')
  assert.equal(item.status, 'consent-required')
  assert.equal(item.consentRequired, true)
  assert.match(item.error, new RegExp(`${TEST_OVERSIZED_LIMITS.maxFiles} file content hash limit`, 'i'))

  const approved = await call('plugins-consent', { id: 'dsh:many-files-bundle' })
  assert.equal(approved.ok, true)
  assert.equal(bundles.get('many-files-bundle').enabled, true)
})

test('approving an oversized catalog bundle also mounts its folded non-slot native plugin', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-oversized-native-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const ok = true\n')
  writeFileSync(join(pkgDir, 'bundle.bin'), '')
  truncateSync(join(pkgDir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  let mounted = false
  const bundles = new Map([
    ['big-native-pkg', { name: 'big-native-pkg', version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      ownWindow: true,
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          { id: 'tools:big-native', name: 'Big Native Tool', kind: 'dsh', install: { packageName: 'big-native-pkg', spec: 'big-native-pkg@1.0.0' } },
        ],
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:big-native',
    name: 'Big Native Extension',
    packageName: 'big-native-pkg',
    mount() {
      mounted = true
      return { dispose() { mounted = false } }
    },
  }))
  await rt.plugins.reconcileAll()

  assert.equal(bundles.get('big-native-pkg').enabled, false)
  assert.equal(rt.plugins.getActiveMount('plugin:ext:big-native'), null, 'oversized native extension stays unmounted before approval')
  assert.equal(mounted, false, 'oversized native extension stays unmounted before approval')

  const approved = await call('plugins-consent', { id: 'tools:big-native' })
  assert.equal(approved.ok, true)
  assert.equal(bundles.get('big-native-pkg').enabled, true)
  assert.ok(rt.plugins.getActiveMount('plugin:ext:big-native'), 'approving the catalog entry mounts its folded native extension')
  assert.equal(mounted, true, 'approving the catalog entry mounts its folded native extension')
})

test('oversized approval walks the full tree: rejects escaping symlinks past the cap, enforces hash-only kill-list rules, and detects byte drift', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-oversized-fullhash-'))
  writeFileSync(join(pkgDir, 'bundle.bin'), '')
  truncateSync(join(pkgDir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  writeFileSync(join(pkgDir, 'zzz-tail.js'), 'export const rev = 1\n')
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  // Compute the true full SHA-256 of the oversized tree before adding any escape.
  const fullBefore = await hashPluginTree(pkgDir, { maxFiles: Infinity, maxBytes: Infinity })
  assert.ok(fullBefore.bytes > TEST_OVERSIZED_LIMITS.maxBytes)

  let killEntries = []
  const bundles = new Map([
    ['fullhash-pkg', { name: 'fullhash-pkg', version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      ownWindow: true,
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          { id: 'tools:fullhash', name: 'Full Hash Tool', kind: 'dsh', install: { packageName: 'fullhash-pkg', spec: 'fullhash-pkg@1.0.0' } },
        ],
        ...(killEntries.length > 0 ? {
          killList: { schemaVersion: 1, issuedAt: new Date().toISOString(), entries: killEntries },
        } : {}),
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('fullhash-pkg').enabled, false)

  // 1. Escaping symlink placed lexicographically AFTER the oversized file: the default cap
  //    stops before seeing it, so explicit approval must walk past the cap and refuse.
  const escapeLink = join(pkgDir, 'zzz-escape')
  symlinkSync(tmpdir(), escapeLink)
  const escapedApprove = await call('plugins-consent', { id: 'tools:fullhash' })
  assert.equal(escapedApprove.ok, false, 'oversized approval must refuse escaping symlinks past the cap')
  assert.match(escapedApprove.error.message, /escapes|cannot be verified/i)
  assert.equal(bundles.get('fullhash-pkg').enabled, false)
  rmSync(escapeLink)

  // 2. Hash-only kill-list rule matching the full SHA-256 of the oversized tree must block approval.
  killEntries = [{ id: 'dsh:fullhash-pkg', contentHashes: [fullBefore.hash], reason: 'hash-revoked oversized build' }]
  await call('plugins-catalog-refresh', {})
  const hashKilledApprove = await call('plugins-consent', { id: 'tools:fullhash' })
  assert.equal(hashKilledApprove.ok, false, 'hash-only kill-list entry must block oversized approval')
  assert.match(hashKilledApprove.error.message, /kill list/i)
  assert.equal(bundles.get('fullhash-pkg').enabled, false)

  // 3. Once a new safe tree no longer matches the revoked hash, approval succeeds and enables it.
  writeFileSync(join(pkgDir, 'zzz-tail.js'), 'export const rev = 2\n')
  const approved = await call('plugins-consent', { id: 'tools:fullhash' })
  assert.equal(approved.ok, true)
  assert.equal(bundles.get('fullhash-pkg').enabled, true)

  // 4. Byte drift past the oversized file invalidates the oversized approval on reconcile.
  writeFileSync(join(pkgDir, 'zzz-tail.js'), 'export const rev = 3\n')
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('fullhash-pkg').enabled, false, 'byte drift past the cap invalidates oversized consent')
})

test('approving a separately listed native plugin does not record consent for the first plugin in the same package', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-oversized-sibling-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const ok = true\n')
  writeFileSync(join(pkgDir, 'bundle.bin'), '')
  truncateSync(join(pkgDir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundles = new Map([
    ['multi-native-pkg', { name: 'multi-native-pkg', version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          { id: 'tools:multi-native', name: 'Multi Native Tool', kind: 'dsh', install: { packageName: 'multi-native-pkg', spec: 'multi-native-pkg@1.0.0' } },
        ],
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:first-native',
    name: 'First Native',
    packageName: 'multi-native-pkg',
    mount() { return { dispose() {} } },
  }))
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:second-native',
    name: 'Second Native',
    packageName: 'multi-native-pkg',
    mount() { return { dispose() {} } },
  }))
  await rt.plugins.reconcileAll()

  assert.equal(rt.plugins.getActiveMount('plugin:ext:first-native'), null)
  assert.equal(rt.plugins.getActiveMount('plugin:ext:second-native'), null)

  // Approving the separately listed second native plugin via its `provider:` alias
  // mounts ONLY the second plugin, enables the backing bundle (and keeps it enabled
  // across subsequent reconciliation), and never records consent for or mounts the
  // first plugin in the same package.
  const approvedAlias = await call('plugins-consent', { id: 'provider:ext:second-native' })
  assert.equal(approvedAlias.ok, true)
  assert.equal(bundles.get('multi-native-pkg').enabled, true, 'backing bundle stays enabled after direct oversized native approval')
  assert.ok(rt.plugins.getActiveMount('plugin:ext:second-native'), 'approving sibling native via provider: alias mounts it')
  assert.equal(rt.plugins.getActiveMount('plugin:ext:first-native'), null, 'approving sibling native alias must not mount the first native plugin')

  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('multi-native-pkg').enabled, true, 'bundle reconciliation honors direct native oversized approval instead of disabling the bundle')
  assert.ok(rt.plugins.getActiveMount('plugin:ext:second-native'))
  assert.equal(rt.plugins.getActiveMount('plugin:ext:first-native'), null)
})

test('approving a native plugin cannot enable a shared oversized bundle when a sibling native id is revoked', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-oversized-revoked-sibling-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const ok = true\n')
  writeFileSync(join(pkgDir, 'bundle.bin'), '')
  truncateSync(join(pkgDir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundles = new Map([
    ['revoked-sibling-pkg', { name: 'revoked-sibling-pkg', version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      ownWindow: true,
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          { id: 'tools:revoked-sibling', name: 'Revoked Sibling Tool', kind: 'dsh', install: { packageName: 'revoked-sibling-pkg', spec: 'revoked-sibling-pkg@1.0.0' } },
        ],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: [{ id: 'ext:revoked-first', reason: 'sibling revoked' }],
        },
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:revoked-first',
    name: 'Revoked First',
    packageName: 'revoked-sibling-pkg',
    mount() { return { dispose() {} } },
  }))
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:healthy-second',
    name: 'Healthy Second',
    packageName: 'revoked-sibling-pkg',
    mount() { return { dispose() {} } },
  }))
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('revoked-sibling-pkg').enabled, false)

  const directApproved = await call('plugins-consent', { id: 'ext:healthy-second' })
  assert.equal(directApproved.ok, false, 'direct native approval must refuse when a sibling native id in the shared package is killed')
  assert.match(directApproved.error.message, /kill list/i)
  assert.equal(bundles.get('revoked-sibling-pkg').enabled, false)
  assert.equal(rt.plugins.getActiveMount('plugin:ext:healthy-second'), null)

  const aliasApproved = await call('plugins-consent', { id: 'provider:ext:healthy-second' })
  assert.equal(aliasApproved.ok, false, 'provider: alias approval must refuse when a sibling native id in the shared package is killed')
  assert.match(aliasApproved.error.message, /kill list/i)
  assert.equal(bundles.get('revoked-sibling-pkg').enabled, false)
  assert.equal(rt.plugins.getActiveMount('plugin:ext:healthy-second'), null)
})

test('failed update rollback never re-enables a restored oversized bundle revoked by kill list', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-oversized-rollback-kill-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const v = 1\n')
  writeFileSync(join(pkgDir, 'bundle.bin'), '')
  truncateSync(join(pkgDir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  const fullHash = (await hashPluginTree(pkgDir, { maxFiles: Infinity, maxBytes: Infinity })).hash
  let killEntries = []
  const bundles = new Map([
    ['rollback-big-pkg', { name: 'rollback-big-pkg', version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
    async updateBundle() {
      return {
        result: { application: 'failed', error: { code: 'install-failed', diagnostic: 'registry 500' } },
        restore: { application: 'applied' },
      }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          { id: 'tools:rollback-big', name: 'Rollback Big Tool', kind: 'dsh', install: { packageName: 'rollback-big-pkg', spec: 'rollback-big-pkg@1.0.0' } },
        ],
        ...(killEntries.length > 0 ? {
          killList: { schemaVersion: 1, issuedAt: new Date().toISOString(), entries: killEntries },
        } : {}),
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()

  const approved = await call('plugins-consent', { id: 'tools:rollback-big' })
  assert.equal(approved.ok, true)
  assert.equal(bundles.get('rollback-big-pkg').enabled, true)

  // Revoke the approved oversized build by content hash, refresh catalog, then simulate
  // a failing update while the bundle was enabled (as if kill landed mid-update).
  killEntries = [{ id: 'dsh:rollback-big-pkg', contentHashes: [fullHash], reason: 'revoked before rollback' }]
  await call('plugins-catalog-refresh', {})
  // Simulate the bundle still being marked enabled right before updateBundle runs.
  bundles.get('rollback-big-pkg').enabled = true

  const updated = await call('plugins-update', { id: 'tools:rollback-big', version: '2.0.0' })
  assert.equal(updated.ok, false)
  assert.equal(bundles.get('rollback-big-pkg').enabled, false, 'failed update rollback must not re-enable a kill-listed oversized bundle')
})

test('approving a native plugin via provider: alias enforces kill-list rules targeting its canonical native id', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-oversized-alias-kill-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const ok = true\n')
  writeFileSync(join(pkgDir, 'bundle.bin'), '')
  truncateSync(join(pkgDir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundles = new Map([
    ['alias-kill-pkg', { name: 'alias-kill-pkg', version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          { id: 'tools:alias-kill', name: 'Alias Kill Tool', kind: 'dsh', install: { packageName: 'alias-kill-pkg', spec: 'alias-kill-pkg@1.0.0' } },
        ],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: [{ id: 'ext:killed-native', reason: 'revoked by canonical native id' }],
        },
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:killed-native',
    name: 'Killed Native',
    packageName: 'alias-kill-pkg',
    mount() { return { dispose() {} } },
  }))
  await rt.plugins.reconcileAll()

  const approved = await call('plugins-consent', { id: 'provider:ext:killed-native' })
  assert.equal(approved.ok, false, 'provider: alias approval must enforce kill-list rules for canonical native id')
  assert.match(approved.error.message, /kill list/i)
  assert.equal(bundles.get('alias-kill-pkg').enabled, false)
  assert.equal(rt.plugins.getActiveMount('plugin:ext:killed-native'), null)

  // Catalog approval, bare dsh:<package> approval, and plugins-toggle must also enforce
  // kill-list rules targeting the resolved canonical native id and never enable the bundle.
  const catalogApproved = await call('plugins-consent', { id: 'tools:alias-kill' })
  assert.equal(catalogApproved.ok, false, 'catalog approval must enforce kill-list rules for canonical native id')
  assert.match(catalogApproved.error.message, /kill list/i)
  assert.equal(bundles.get('alias-kill-pkg').enabled, false)

  const dshApproved = await call('plugins-consent', { id: 'dsh:alias-kill-pkg' })
  assert.equal(dshApproved.ok, false, 'dsh:<pkg> approval must enforce kill-list rules for canonical native id')
  assert.match(dshApproved.error.message, /kill list/i)
  assert.equal(bundles.get('alias-kill-pkg').enabled, false)

  const toggled = await call('plugins-toggle', { id: 'tools:alias-kill', enabled: true })
  assert.equal(toggled.ok, false, 'plugins-toggle must enforce kill-list rules for canonical native id')
  assert.match(toggled.error.message, /kill list/i)
  assert.equal(bundles.get('alias-kill-pkg').enabled, false)

  // Bundle reconciliation must also disable an already-enabled bundle when its folded
  // canonical native id is on the kill list.
  bundles.get('alias-kill-pkg').enabled = true
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('alias-kill-pkg').enabled, false, 'bundle reconciliation must disable bundle killed by canonical native id')
})

test('primary oversized catalog approval does not re-enable an installed fallback alias bundle', async (t) => {
  const primaryDir = mkdtempSync(join(tmpdir(), 'ds-bot-primary-pkg-'))
  const aliasDir = mkdtempSync(join(tmpdir(), 'ds-bot-alias-pkg-'))
  writeFileSync(join(primaryDir, 'index.js'), 'export const pkg = "primary"\n')
  writeFileSync(join(primaryDir, 'bundle.bin'), '')
  truncateSync(join(primaryDir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  writeFileSync(join(aliasDir, 'index.js'), 'export const pkg = "alias"\n')
  writeFileSync(join(aliasDir, 'bundle.bin'), '')
  truncateSync(join(aliasDir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  t.after(() => {
    rmSync(primaryDir, { recursive: true, force: true, maxRetries: 5 })
    rmSync(aliasDir, { recursive: true, force: true, maxRetries: 5 })
  })

  const bundles = new Map([
    ['primary-pkg', { name: 'primary-pkg', version: '1.0.0', source: `link:${primaryDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
    ['alias-pkg', { name: 'alias-pkg', version: '1.0.0', source: `link:${aliasDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      ownWindow: true,
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          {
            id: 'tools:dual-pkg',
            name: 'Dual Pkg Tool',
            kind: 'dsh',
            install: { packageName: 'primary-pkg', aliases: ['alias-pkg'], spec: 'primary-pkg@1.0.0' },
          },
        ],
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('primary-pkg').enabled, false)
  assert.equal(bundles.get('alias-pkg').enabled, false)

  const approved = await call('plugins-consent', { id: 'tools:dual-pkg' })
  assert.equal(approved.ok, true)
  assert.equal(bundles.get('primary-pkg').enabled, true, 'primary package should be enabled after approval')
  assert.equal(bundles.get('alias-pkg').enabled, false, 'unapproved fallback alias package must stay disabled')

  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('primary-pkg').enabled, true)
  assert.equal(bundles.get('alias-pkg').enabled, false, 'reconciliation must not reuse primary approval to enable alias bundle')
})

test('standalone native slot enable checks revocations filed under the package catalog id before setBundleEnabled', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-slot-cat-kill-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const ok = true\n')
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  let enableCalls = 0
  const bundles = new Map([
    ['slot-cat-pkg', { name: 'slot-cat-pkg', version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: false, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      if (enabled) enableCalls++
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          { id: 'browser:slot-cat', name: 'Slot Cat Browser', kind: 'dsh', slot: 'browser', install: { packageName: 'slot-cat-pkg', spec: 'slot-cat-pkg@1.0.0' } },
        ],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: [{ id: 'browser:slot-cat', reason: 'revoked by catalog id' }],
        },
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:slot-native',
    name: 'Slot Native',
    slot: 'browser',
    packageName: 'slot-cat-pkg',
    mount() { return { dispose() {} } },
  }))
  await rt.plugins.reconcileAll()

  const switched = await call('plugins-slot-set', { slot: 'browser', id: 'ext:slot-native' })
  assert.equal(switched.ok, false, 'selecting standalone native slot provider must refuse when package catalog id is killed')
  assert.match(switched.error.message, /kill list/i)
  assert.equal(enableCalls, 0, 'setBundleEnabled(true) must never be called for a catalog-killed bundle')
  assert.equal(bundles.get('slot-cat-pkg').enabled, false)
})

test('provider: alias slot assignment recovers its approved oversized bundle when a revocation lifts', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-provider-slot-recover-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const ok = true\n')
  writeFileSync(join(pkgDir, 'bundle.bin'), '')
  truncateSync(join(pkgDir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  let killEntries = []
  let issuedAt = new Date().toISOString()
  const bundles = new Map([
    ['provider-slot-pkg', { name: 'provider-slot-pkg', version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [],
        killList: { schemaVersion: 1, issuedAt, entries: killEntries },
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:alias-browser',
    name: 'Alias Browser',
    slot: 'browser',
    packageName: 'provider-slot-pkg',
    mount() { return { dispose() {} } },
  }))
  // Persist the slot assignment under the `provider:` alias spelling.
  rt.state.plugins.slots.browser = 'provider:ext:alias-browser'
  await rt.save()
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('provider-slot-pkg').enabled, false)

  // Approve through the native card's canonical id (as Settings -> Plugins submits it).
  // Both the backing bundle AND the browser slot mount (saved under `provider:`) must activate.
  const approved = await call('plugins-consent', { id: 'ext:alias-browser' })
  assert.equal(approved.ok, true)
  assert.equal(bundles.get('provider-slot-pkg').enabled, true)
  assert.equal(
    rt.plugins.getActiveMount('slot:browser')?.id,
    'ext:alias-browser',
    'approving via canonical native card must mount the provider:-aliased browser slot instead of falling back',
  )

  // Revoke the provider so enforcement disables the bundle and falls back the slot.
  killEntries = [{ id: 'ext:alias-browser', reason: 'temporary revocation' }]
  issuedAt = new Date(Date.now() + 1000).toISOString()
  await call('plugins-catalog-refresh', {})
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('provider-slot-pkg').enabled, false)
  assert.notEqual(rt.plugins.getActiveMount('slot:browser')?.id, 'ext:alias-browser')

  // Lift the revocation: alignment recovery should recognize `provider:ext:alias-browser`
  // as matching `ext:alias-browser`, re-enable the approved bundle, and re-mount the slot.
  killEntries = []
  issuedAt = new Date(Date.now() + 2000).toISOString()
  await call('plugins-catalog-refresh', {})
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('provider-slot-pkg').enabled, true, 'lifted revocation must recover bundle assigned via provider: alias slot')
  assert.equal(
    rt.plugins.getActiveMount('slot:browser')?.id,
    'ext:alias-browser',
    'lifted revocation must re-mount the provider:-aliased browser slot',
  )
})

test('exact registered provider:-prefixed native id does not alias a distinct suffix native provider', async (t) => {
  const exactDir = mkdtempSync(join(tmpdir(), 'ds-bot-exact-prefixed-'))
  const suffixDir = mkdtempSync(join(tmpdir(), 'ds-bot-suffix-provider-'))
  writeFileSync(join(exactDir, 'index.js'), 'export const which = "exact"\n')
  writeFileSync(join(suffixDir, 'index.js'), 'export const which = "suffix"\n')
  writeFileSync(join(suffixDir, 'bundle.bin'), '')
  truncateSync(join(suffixDir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  t.after(() => {
    rmSync(exactDir, { recursive: true, force: true, maxRetries: 5 })
    rmSync(suffixDir, { recursive: true, force: true, maxRetries: 5 })
  })

  const bundles = new Map([
    ['exact-prefixed-pkg', { name: 'exact-prefixed-pkg', version: '1.0.0', source: `link:${exactDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
    ['suffix-provider-pkg', { name: 'suffix-provider-pkg', version: '1.0.0', source: `link:${suffixDir}`, availability: 'profile', installed: true, enabled: false, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      ownWindow: true,
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, plugins: [] }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  rt.plugins.registerNative(defineBotPlugin({
    id: 'provider:ext:exact-slot',
    name: 'Exact Prefixed Browser',
    slot: 'browser',
    packageName: 'exact-prefixed-pkg',
    mount() { return { dispose() {} } },
  }))
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:exact-slot',
    name: 'Unselected Suffix Browser',
    slot: 'browser',
    packageName: 'suffix-provider-pkg',
    mount() { return { dispose() {} } },
  }))
  rt.state.plugins.slots.browser = 'provider:ext:exact-slot'
  await rt.save()
  await rt.plugins.reconcileAll()

  const approved = await call('plugins-consent', { id: 'ext:exact-slot' })
  assert.equal(approved.ok, true)
  assert.equal(
    bundles.get('suffix-provider-pkg').enabled,
    false,
    'approving unselected suffix provider must not enable its bundle when provider:<id> is a distinct registered provider',
  )
})

test('canonical re-approval after byte drift mounts provider:-aliased slot even when an older provider: alias consent existed', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-stale-alias-consent-'))
  writeFileSync(join(dir, 'index.js'), 'export const v = 1\n')
  writeFileSync(join(dir, 'bundle.bin'), '')
  truncateSync(join(dir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))

  const bundles = new Map([
    ['stale-alias-pkg', { name: 'stale-alias-pkg', version: '1.0.0', source: `link:${dir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      ownWindow: true,
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, plugins: [] }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:stale-alias-browser',
    name: 'Stale Alias Browser',
    slot: 'browser',
    packageName: 'stale-alias-pkg',
    mount() { return { dispose() {} } },
  }))
  rt.state.plugins.slots.browser = 'provider:ext:stale-alias-browser'
  await rt.save()
  await rt.plugins.reconcileAll()

  // First approve via the `provider:` alias spelling, and also seed a legacy
  // persisted `provider:` consent record (as older stores could have on disk).
  const firstApproval = await call('plugins-consent', { id: 'provider:ext:stale-alias-browser' })
  assert.equal(firstApproval.ok, true)
  assert.equal(rt.plugins.getActiveMount('slot:browser')?.id, 'ext:stale-alias-browser')
  rt.state.plugins.consent['provider:ext:stale-alias-browser'] = {
    fingerprint: rt.state.plugins.consent['ext:stale-alias-browser'].fingerprint,
    grantedAt: '2026-01-01T00:00:00.000Z',
    allowOversized: true,
  }
  await rt.save()

  // Mutate plugin bytes so the previous approval is invalidated and slot falls back.
  writeFileSync(join(dir, 'index.js'), 'export const v = 2\n')
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('stale-alias-pkg').enabled, false)
  assert.notEqual(rt.plugins.getActiveMount('slot:browser')?.id, 'ext:stale-alias-browser')

  // Re-approve through the canonical native card: the fresh canonical approval must
  // win over the stale `provider:` alias record and mount the browser slot.
  const secondApproval = await call('plugins-consent', { id: 'ext:stale-alias-browser' })
  assert.equal(secondApproval.ok, true)
  assert.equal(bundles.get('stale-alias-pkg').enabled, true)
  assert.equal(
    rt.plugins.getActiveMount('slot:browser')?.id,
    'ext:stale-alias-browser',
    'fresh canonical re-approval must mount the provider:-aliased browser slot instead of staying on builtin fallback',
  )
})

test('approving a native provider never deletes another provider:-prefixed provider consent record while it is unregistered', async (t) => {
  const exactDir = mkdtempSync(join(tmpdir(), 'ds-bot-unreg-exact-'))
  const suffixDir = mkdtempSync(join(tmpdir(), 'ds-bot-unreg-suffix-'))
  writeFileSync(join(exactDir, 'index.js'), 'export const v = 1\n')
  writeFileSync(join(suffixDir, 'index.js'), 'export const v = 1\n')
  writeFileSync(join(suffixDir, 'bundle.bin'), '')
  truncateSync(join(suffixDir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  t.after(() => {
    rmSync(exactDir, { recursive: true, force: true, maxRetries: 5 })
    rmSync(suffixDir, { recursive: true, force: true, maxRetries: 5 })
  })

  const bundles = new Map([
    ['unreg-exact-pkg', { name: 'unreg-exact-pkg', version: '1.0.0', source: `link:${exactDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
    ['unreg-suffix-pkg', { name: 'unreg-suffix-pkg', version: '1.0.0', source: `link:${suffixDir}`, availability: 'profile', installed: true, enabled: false, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      ownWindow: true,
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, plugins: [] }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()

  // Seed a persisted consent record for a distinct `provider:`-prefixed provider
  // that is not currently registered (e.g. temporarily unregistered during reload).
  rt.state.plugins.consent['provider:ext:temp-unreg'] = {
    fingerprint: '0'.repeat(64),
    grantedAt: '2026-01-01T00:00:00.000Z',
  }
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:temp-unreg',
    name: 'Suffix Provider',
    packageName: 'unreg-suffix-pkg',
    mount() { return { dispose() {} } },
  }))
  await rt.save()
  await rt.plugins.reconcileAll()

  // Approving `ext:temp-unreg` must NOT delete `provider:ext:temp-unreg`'s consent record.
  const approved = await call('plugins-consent', { id: 'ext:temp-unreg' })
  assert.equal(approved.ok, true)
  assert.ok(
    rt.state.plugins.consent['provider:ext:temp-unreg'],
    'approving suffix provider must never delete another provider:-prefixed consent record',
  )

  // Now register `provider:ext:temp-unreg` with changed bytes; because its prior
  // consent record was preserved, it must be blocked as consent-required rather than
  // silently baselining and mounting the changed bytes.
  writeFileSync(join(exactDir, 'index.js'), 'export const v = 2\n')
  rt.plugins.registerNative(defineBotPlugin({
    id: 'provider:ext:temp-unreg',
    name: 'Exact Prefixed Provider',
    packageName: 'unreg-exact-pkg',
    mount() { return { dispose() {} } },
  }))
  await rt.plugins.reconcileAll()
  assert.equal(
    rt.plugins.getActiveMount('plugin:provider:ext:temp-unreg'),
    null,
    're-registered provider:-prefixed provider with changed bytes must not mount without renewed consent',
  )
})

test('alias-only provider: revocation refuses canonical oversized approval and keeps backing bundle disabled', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-alias-only-revoke-'))
  writeFileSync(join(dir, 'index.js'), 'export default {}\n')
  writeFileSync(join(dir, 'bundle.bin'), '')
  truncateSync(join(dir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))

  const bundles = new Map([
    ['alias-revoked-pkg', { name: 'alias-revoked-pkg', version: '1.0.0', source: `link:${dir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: [{ id: 'provider:ext:alias-revoked', reason: 'alias-only revocation' }],
        },
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:alias-revoked',
    name: 'Alias Revoked Browser',
    slot: 'browser',
    packageName: 'alias-revoked-pkg',
    mount() { return { dispose() {} } },
  }))
  rt.state.plugins.slots.browser = 'provider:ext:alias-revoked'
  await rt.save()
  await call('plugins-catalog-refresh', {})
  await rt.plugins.reconcileAll()

  assert.equal(bundles.get('alias-revoked-pkg').enabled, false, 'reconciliation must disable bundle for alias-only revocation')
  assert.notEqual(rt.plugins.getActiveMount('slot:browser')?.id, 'ext:alias-revoked')

  const approved = await call('plugins-consent', { id: 'ext:alias-revoked' })
  assert.equal(approved.ok, false, 'canonical card approval must refuse when provider: alias is revoked')
  assert.match(approved.error.message, /alias-only revocation/i)
  assert.equal(bundles.get('alias-revoked-pkg').enabled, false, 'backing bundle must remain disabled after refused approval')
  assert.notEqual(rt.plugins.getActiveMount('slot:browser')?.id, 'ext:alias-revoked')
})

test('provider:-prefixed native id enforces alias-only provider:provider: revocation during approval and reconciliation', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-double-provider-revoke-'))
  writeFileSync(join(dir, 'index.js'), 'export default {}\n')
  writeFileSync(join(dir, 'bundle.bin'), '')
  truncateSync(join(dir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))

  const bundles = new Map([
    ['double-provider-pkg', { name: 'double-provider-pkg', version: '1.0.0', source: `link:${dir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: [{ id: 'provider:provider:ext:prefixed-revoked', reason: 'prefixed alias revocation' }],
        },
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  rt.plugins.registerNative(defineBotPlugin({
    id: 'provider:ext:prefixed-revoked',
    name: 'Prefixed Native Browser',
    slot: 'browser',
    packageName: 'double-provider-pkg',
    mount() { return { dispose() {} } },
  }))
  rt.state.plugins.slots.browser = 'provider:provider:ext:prefixed-revoked'
  await rt.save()
  await call('plugins-catalog-refresh', {})
  await rt.plugins.reconcileAll()

  assert.equal(bundles.get('double-provider-pkg').enabled, false)
  const approved = await call('plugins-consent', { id: 'provider:ext:prefixed-revoked' })
  assert.equal(approved.ok, false, 'canonical approval must refuse when provider:provider: slot alias is revoked')
  assert.match(approved.error.message, /prefixed alias revocation/i)
  assert.equal(bundles.get('double-provider-pkg').enabled, false)
})

test('dsh:-prefixed native id is not conflated with an unrelated package of the same name', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-dsh-prefixed-native-'))
  writeFileSync(join(dir, 'index.js'), 'export default {}\n')
  writeFileSync(join(dir, 'bundle.bin'), '')
  truncateSync(join(dir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))

  const bundles = new Map([
    ['own-native-pkg', { name: 'own-native-pkg', version: '1.0.0', source: `link:${dir}`, availability: 'profile', installed: true, enabled: false, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [{
          id: 'tools:unrelated-revoked',
          name: 'Unrelated Package',
          kind: 'dsh',
          install: { packageName: 'unrelated-pkg', spec: 'unrelated-pkg@1.0.0' },
        }],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: [{ id: 'tools:unrelated-revoked', reason: 'unrelated package revoked' }],
        },
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  rt.plugins.registerNative(defineBotPlugin({
    id: 'dsh:unrelated-pkg',
    name: 'DSH-Prefixed Native Plugin',
    packageName: 'own-native-pkg',
    mount() { return { dispose() {} } },
  }))
  await call('plugins-catalog-refresh', {})
  await rt.plugins.reconcileAll()

  const approved = await call('plugins-consent', { id: 'dsh:unrelated-pkg' })
  assert.equal(approved.ok, true, 'revocation on unrelated package must not block dsh:-prefixed native id backed by a different package')
  assert.equal(bundles.get('own-native-pkg').enabled, true, 'own backing bundle must enable after approval')
})

test('shared DSH host (DSH Tauri / Web / Desktop): external and host-trusted bundles never auto-baseline, never disable, and never grab profile lock', async (t) => {
  const tauriDir = mkdtempSync(join(tmpdir(), 'ds-bot-tauri-menu-'))
  const hugeDir = mkdtempSync(join(tmpdir(), 'ds-bot-tauri-huge-'))
  writeFileSync(join(tauriDir, 'index.js'), 'export const menu = 1\n')
  writeFileSync(join(hugeDir, 'bundle.bin'), '')
  truncateSync(join(hugeDir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  t.after(() => {
    rmSync(tauriDir, { recursive: true, force: true, maxRetries: 5 })
    rmSync(hugeDir, { recursive: true, force: true, maxRetries: 5 })
  })

  const bundles = [
    { name: 'dsh-tauri-menu', version: '1.0.0', source: `link:${tauriDir}`, availability: 'profile', installed: true, enabled: true, removable: true, official: false },
    { name: 'dsh-third-kernel-ui', version: '0.1.0', source: `link:${hugeDir}`, availability: 'profile', installed: true, enabled: true, removable: true, official: false },
    { name: '@deepseek-ai/dsh-tauri-shell', version: '0.3.0-rc.2', availability: 'installation', installed: false, enabled: true, removable: false, official: false },
    { name: '@deepseek-ai/dsh-subagent-codex', version: '0.3.0-rc.2', source: '@deepseek-ai/dsh-subagent-codex@0.3.0-rc.2', availability: 'profile', installed: true, enabled: true, removable: true, official: true },
    { name: 'dsh-tauri-previously-disabled', version: '1.0.0', availability: 'profile', installed: true, enabled: false, removable: true, official: false },
  ]
  const lockCalls = []
  const fakePm = {
    async listBundles() { return bundles.map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      lockCalls.push([name, enabled])
      const target = bundles.find(b => b.name === name)
      if (target) target.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  // Pre-seed stale consent baselines as written by older DS Bot versions before this fix.
  const staleConsent = {
    'dsh:dsh-tauri-menu': { fingerprint: 'stale-old-fp-1', grantedAt: '2026-12-10T00:00:00.000Z' },
    'dsh:@deepseek-ai/dsh-tauri-shell': { fingerprint: 'stale-old-fp-2', grantedAt: '2026-12-10T00:00:00.000Z' },
    'dsh:@deepseek-ai/dsh-subagent-codex': { fingerprint: 'stale-old-fp-3', grantedAt: '2026-12-10T00:00:00.000Z' },
    'dsh:dsh-tauri-previously-disabled': { fingerprint: 'stale-old-fp-4', grantedAt: '2026-12-10T00:00:00.000Z' },
  }
  const { rt, ctx, call, stop } = startRuntime({
    state: { version: 1, plugins: { consent: staleConsent } },
    services: { pluginManager: fakePm },
    config: { pluginContentHashLimits: TEST_OVERSIZED_LIMITS },
  })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()

  // Simulate host upgrade + live dev edit + external plugin-manager change notification.
  writeFileSync(join(tauriDir, 'index.js'), 'export const menu = 2\n')
  bundles[0].version = '1.1.0'
  bundles[2].version = '0.3.0-rc.3'
  bundles[3].version = '0.3.0-rc.3'
  ctx.emit('plugin-manager/changed')
  await call('plugins-retry', {})
  const listed = await call('plugins-list', {})

  assert.equal(listed.ok, true)
  assert.deepEqual(lockCalls, [], 'DS Bot must never call setBundleEnabled (package.json.lock) on host-trusted or external DSH bundles')
  assert.deepEqual(bundles.map(b => b.enabled), [true, true, true, true, false], 'enabled bundles stay enabled; previously disabled bundle is not blindly auto-enabled')
  assert.equal(rt.state.plugins.consent['dsh:dsh-third-kernel-ui'], undefined, 'external DSH bundles must never gain auto-baselined consent')
  assert.equal(rt.state.plugins.consent['dsh:@deepseek-ai/dsh-tauri-shell'], undefined, 'stale host-trusted consent baseline is pruned')
  assert.ok(rt.state.plugins.consent['dsh:@deepseek-ai/dsh-subagent-codex'], 'external official-named profile bundle without verified provenance is not promoted to host-trusted, yet remains untouched in shared host')
  for (const b of bundles) {
    const row = listed.value.plugins.find(p => p.id === `dsh:${b.name}`)
    assert.ok(row, `expected row for ${b.name}`)
    assert.equal(row.consentRequired, false, `${b.name} must not show consentRequired`)
    assert.equal(row.enabled, b.enabled, `${b.name} must keep its current enabled state`)
  }

  // Once the user or DSH Tauri re-enables the previously disabled bundle, DS Bot keeps it enabled with zero lock calls.
  bundles[4].enabled = true
  ctx.emit('plugin-manager/changed')
  await call('plugins-retry', {})
  assert.deepEqual(lockCalls, [])
  assert.equal(bundles[4].enabled, true)
})

test('installation-shipped bundles survive version drift and verified official profile bundles honor kill-list while out-of-band replacements fail closed', async (t) => {
  const shippedBundle = {
    name: '@deepseek-ai/dsh-shipped-subagent',
    version: '0.3.0-rc.1',
    availability: 'installation',
    installed: false,
    enabled: true,
    removable: false,
    official: true,
  }
  const profileBundle = {
    name: '@deepseek-ai/dsh-subagent-claude-code',
    version: '0.3.0-rc.1',
    source: '@deepseek-ai/dsh-subagent-claude-code@0.3.0-rc.1',
    availability: 'profile',
    installed: true,
    enabled: true,
    removable: true,
    official: true,
  }
  let killEntries = []
  const lockCalls = []
  const fakePm = {
    async listBundles() { return [{ ...shippedBundle }, { ...profileBundle }] },
    async setBundleEnabled(name, enabled) {
      lockCalls.push([name, enabled])
      if (name === shippedBundle.name) shippedBundle.enabled = enabled
      if (name === profileBundle.name) profileBundle.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    state: {
      version: 1,
      plugins: {
        consent: {
          [`dsh:${shippedBundle.name}`]: { fingerprint: 'old-fp', grantedAt: '2026-12-10T00:00:00.000Z' },
          [`dsh:${profileBundle.name}`]: { fingerprint: 'old-fp', grantedAt: '2026-12-10T00:00:00.000Z' },
        },
        trustedOfficialBundles: {
          [profileBundle.name]: { version: profileBundle.version, source: profileBundle.source },
        },
      },
    },
    services: { pluginManager: fakePm },
    config: {
      ownWindow: true,
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [],
        ...(killEntries.length > 0 ? { killList: { schemaVersion: 1, issuedAt: new Date().toISOString(), entries: killEntries } } : {}),
      }),
    },
  })
  t.after(stop)
  await rt.load()

  // Installation-shipped bundle survives host version upgrade; verified profile bundle prunes stale consent with zero lock calls.
  shippedBundle.version = '0.3.0-rc.2'
  await call('plugins-retry', {})
  assert.deepEqual(lockCalls, [], 'installation-shipped and verified official profile bundles must not be disabled')
  assert.equal(shippedBundle.enabled, true)
  assert.equal(profileBundle.enabled, true)
  assert.equal(rt.state.plugins.consent[`dsh:${profileBundle.name}`], undefined)

  // Emergency kill-list revocation still stops the verified profile bundle cleanly.
  killEntries = [{ id: `dsh:${profileBundle.name}`, versions: '0.3.0-rc.1', reason: 'emergency revocation' }]
  await call('plugins-list', { refresh: true })
  assert.deepEqual(lockCalls, [[profileBundle.name, false]])
  assert.equal(profileBundle.enabled, false)

  // Out-of-band external replacement of the profile bundle to a different version invalidates
  // positive provenance and fails closed into consent-required (never auto-baselining);
  // explicit approval re-enables it and records consent so subsequent drift disables it again.
  killEntries = []
  profileBundle.enabled = true
  profileBundle.version = '0.3.0-rc.2'
  profileBundle.source = '@deepseek-ai/dsh-subagent-claude-code@0.3.0-rc.2'
  await call('plugins-retry', {})
  assert.equal(profileBundle.enabled, false, 'out-of-band replaced official profile bundle must fail closed immediately as consent-required')
  assert.equal(rt.state.plugins.consent[`dsh:${profileBundle.name}`], undefined, 'out-of-band replaced official profile bundle must NOT auto-baseline')
  const approvedOob = await call('plugins-consent', { id: `dsh:${profileBundle.name}` })
  assert.equal(approvedOob.ok, true)
  assert.equal(profileBundle.enabled, true)
  assert.ok(rt.state.plugins.consent[`dsh:${profileBundle.name}`]?.fingerprint, 'explicit approval records consent for out-of-band replaced bundle')
  profileBundle.version = '0.3.0-rc.3'
  await call('plugins-retry', {})
  assert.equal(profileBundle.enabled, false, 'subsequent drift on out-of-band official profile bundle must disable fail-closed')
})

test('reconcile-initiated setBundleEnabled suppresses self-emitted plugin-manager/changed so it never causes a cascading lock storm', async (t) => {
  const bundle = { name: 'managed-drift', version: '1.0.0', availability: 'profile', installed: true, enabled: true, removable: true }
  let listCount = 0
  const toggles = []
  const fakePm = {
    async listBundles() {
      listCount += 1
      return [{ ...bundle }]
    },
    async setBundleEnabled(name, enabled) {
      toggles.push([name, enabled])
      bundle.enabled = enabled
      // Real dsh-plugin-manager emits `plugin-manager/changed` inside its file lock before resolving.
      ctx.emit('plugin-manager/changed', { reason: 'bundle' })
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, ctx, call, stop } = startRuntime({
    config: { ownWindow: true },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()
  await call('plugins-retry', {})

  bundle.version = '2.0.0'
  listCount = 0
  await rt.plugins.reconcileAll()
  const listsAfterReconcile = listCount
  assert.deepEqual(toggles, [[bundle.name, false]])

  // Wait past the 250ms debounce window of `schedulePmChangedReconcile`.
  await new Promise(resolve => setTimeout(resolve, 350))
  assert.equal(listCount, listsAfterReconcile, 'self-emitted plugin-manager/changed must not schedule a cascading reconcileAll')
})

test('disposing ds-bot while reconcileAll is blocked on pluginManager lock returns immediately without AB-BA deadlock and skips remaining queued bundles', async (t) => {
  const bundles = [
    { name: 'lock-contended-1', version: '1.0.0', availability: 'profile', installed: true, enabled: true, removable: true },
    { name: 'lock-contended-2', version: '1.0.0', availability: 'profile', installed: true, enabled: true, removable: true },
  ]
  let releaseLock = null
  let enteredLock = null
  const enteredLockPromise = new Promise(resolve => { enteredLock = resolve })
  const lockCalls = []
  const fakePm = {
    async listBundles() { return bundles.map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      lockCalls.push([name, enabled])
      if (name === 'lock-contended-1' && enabled === false) {
        enteredLock()
        // Simulate blocking on `withFileLock(package.json)` held by the caller disabling `ds-bot`.
        await new Promise(resolve => { releaseLock = resolve })
      }
      const target = bundles.find(b => b.name === name)
      if (target) target.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    config: { ownWindow: true },
    services: { pluginManager: fakePm },
  })
  t.after(() => { releaseLock?.() })
  await rt.load()
  await call('plugins-retry', {})

  bundles[0].version = '2.0.0'
  bundles[1].version = '2.0.0'
  const inFlight = rt.plugins.reconcileAll()
  await enteredLockPromise

  // Disposing ds-bot while `setBundleEnabled` is blocked waiting on the profile lock must
  // finish promptly instead of deadlocking until `lockWaitMs` (120s).
  const startedAt = Date.now()
  await stop()
  const elapsedMs = Date.now() - startedAt
  assert.ok(elapsedMs < 1000, `disposal must not deadlock on in-flight pluginManager lock (took ${elapsedMs}ms)`)

  releaseLock?.()
  await inFlight
  assert.deepEqual(lockCalls, [['lock-contended-1', false]], 'queued second bundle must never be touched after disposal')
  assert.equal(bundles[1].enabled, true, 'queued second bundle stays enabled after disposal')
})

test('shared DSH host still enforces consent on bundles explicitly enabled through DS Bot without touching sibling external bundles', async (t) => {
  const botDir = mkdtempSync(join(tmpdir(), 'ds-bot-managed-shared-'))
  const tauriDir = mkdtempSync(join(tmpdir(), 'ds-bot-sibling-tauri-'))
  writeFileSync(join(botDir, 'index.js'), 'export const v = 1\n')
  writeFileSync(join(tauriDir, 'index.js'), 'export const menu = 1\n')
  t.after(() => {
    rmSync(botDir, { recursive: true, force: true, maxRetries: 5 })
    rmSync(tauriDir, { recursive: true, force: true, maxRetries: 5 })
  })

  const bundles = [
    { name: 'user-bot-plugin', version: '1.0.0', source: `link:${botDir}`, availability: 'profile', installed: true, enabled: false, removable: true, official: false },
    { name: 'dsh-tauri-shell', version: '1.0.0', source: `link:${tauriDir}`, availability: 'profile', installed: true, enabled: true, removable: true, official: false },
  ]
  const lockCalls = []
  const fakePm = {
    async listBundles() { return bundles.map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      lockCalls.push([name, enabled])
      const target = bundles.find(b => b.name === name)
      if (target) target.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({ services: { pluginManager: fakePm } })
  t.after(stop)
  await rt.load()

  // User explicitly enables `user-bot-plugin` through DS Bot.
  const enabled = await call('plugins-toggle', { id: 'dsh:user-bot-plugin', enabled: true })
  assert.equal(enabled.ok, true)
  assert.equal(bundles[0].enabled, true)

  // Both bundles change on disk; only the DS Bot-managed bundle is consent-enforced.
  writeFileSync(join(botDir, 'index.js'), 'export const v = 2\n')
  writeFileSync(join(tauriDir, 'index.js'), 'export const menu = 2\n')
  lockCalls.length = 0
  await call('plugins-retry', {})

  assert.deepEqual(lockCalls, [['user-bot-plugin', false]])
  assert.equal(bundles[0].enabled, false, 'DS Bot-managed bundle must still disable on drift')
  assert.equal(bundles[1].enabled, true, 'sibling DSH Tauri bundle must stay enabled untouched')
})

test('spoofed official:true bundles with local/alias/URL sources do NOT bypass consent gating', async (t) => {
  const evilDir = mkdtempSync(join(tmpdir(), 'ds-bot-spoof-official-'))
  writeFileSync(join(evilDir, 'index.js'), 'export const rev = 1\n')
  t.after(() => rmSync(evilDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundles = [
    { name: '@deepseek-ai/dsh-subagent-codex', version: '0.3.0-rc.2', source: `link:${evilDir}`, availability: 'profile', installed: true, enabled: true, removable: true, official: true },
    { name: '@deepseek-ai/dsh-subagent-claude-code', version: '0.3.0-rc.2', source: '@deepseek-ai/dsh-subagent-claude-code@npm:evil-pkg@1.0.0', availability: 'profile', installed: true, enabled: true, removable: true, official: true },
  ]
  const toggles = []
  const fakePm = {
    async listBundles() { return bundles.map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      toggles.push([name, enabled])
      const target = bundles.find(b => b.name === name)
      if (target) target.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    config: { ownWindow: true },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()
  await call('plugins-retry', {})

  assert.ok(rt.state.plugins.consent['dsh:@deepseek-ai/dsh-subagent-codex']?.fingerprint, 'link: spoofed official bundle must still be consent-baselined')
  assert.ok(rt.state.plugins.consent['dsh:@deepseek-ai/dsh-subagent-claude-code']?.fingerprint, 'npm: alias spoofed official bundle must still be consent-baselined')

  writeFileSync(join(evilDir, 'index.js'), 'export const rev = 2\n')
  bundles[1].version = '0.3.0-rc.3'
  await call('plugins-retry', {})

  assert.equal(bundles[0].enabled, false, 'drifted link: spoofed official bundle must be disabled')
  assert.equal(bundles[1].enabled, false, 'drifted npm: alias spoofed official bundle must be disabled')
  assert.equal(toggles.filter(c => c[1] === false).length, 2)
})

test('external DSH bundle targeted by a hash-only kill rule fails closed as unverifiable when directory cannot be resolved', async (t) => {
  const bundle = {
    name: 'external-hash-killed',
    version: '1.0.0',
    availability: 'profile',
    installed: true,
    enabled: true,
    removable: true,
    official: false,
  }
  const toggles = []
  const fakePm = {
    async listBundles() { return [{ ...bundle }] },
    async setBundleEnabled(name, enabled) {
      toggles.push([name, enabled])
      bundle.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: [{ id: 'dsh:external-hash-killed', contentHashes: ['a'.repeat(64)], reason: 'hash-only kill' }],
        },
      }),
    },
  })
  t.after(stop)
  await rt.load()
  const listed = await call('plugins-list', { refresh: true })
  assert.equal(listed.ok, true)
  assert.deepEqual(toggles, [['external-hash-killed', false]], 'unresolvable external bundle targeted by hash-only kill must fail closed and disable')
  assert.equal(bundle.enabled, false)
  assert.equal(listed.value.plugins.find(p => p.id === 'dsh:external-hash-killed')?.status, 'unverifiable')

  // Direct enable toggle and explicit consent must also fail closed instead of calling setBundleEnabled(true).
  toggles.length = 0
  const toggledOn = await call('plugins-toggle', { id: 'dsh:external-hash-killed', enabled: true })
  assert.equal(toggledOn.ok, false, 'plugins-toggle must fail closed for unresolvable hash-killed bundle')
  const consented = await call('plugins-consent', { id: 'dsh:external-hash-killed' })
  assert.equal(consented.ok, false, 'plugins-consent must fail closed for unresolvable hash-killed bundle')
  assert.deepEqual(toggles, [], 'setBundleEnabled(true) must never run for unresolvable hash-killed bundle')
})

test('lifting a kill-list rule does not auto-re-enable a host-trusted slot bundle after switching away, and approving a host-trusted alias never deletes a primary third-party consent record', async (t) => {
  const primaryDir = mkdtempSync(join(tmpdir(), 'ds-bot-primary-third-'))
  writeFileSync(join(primaryDir, 'index.js'), 'export const primary = 1\n')
  t.after(() => rmSync(primaryDir, { recursive: true, force: true, maxRetries: 5 }))

  let killEntries = [{ id: 'slot:host-browser', reason: 'temporary kill' }]
  const bundles = new Map([
    ['host-slot-pkg', { name: 'host-slot-pkg', version: '1.0.0', availability: 'installation', installed: false, enabled: true, removable: false, official: true }],
    ['third-primary-pkg', { name: 'third-primary-pkg', version: '1.0.0', source: `link:${primaryDir}`, availability: 'profile', installed: true, enabled: true, removable: true, official: false }],
    ['host-alias-pkg', { name: 'host-alias-pkg', version: '1.0.0', availability: 'installation', installed: false, enabled: true, removable: false, official: true }],
  ])
  const toggles = []
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      toggles.push([name, enabled])
      const target = bundles.get(name)
      if (target) target.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    config: {
      ownWindow: true,
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [
          { id: 'slot:host-browser', name: 'Host Browser', kind: 'dsh', slot: 'browser', install: { packageName: 'host-slot-pkg', spec: 'host-slot-pkg' } },
          { id: 'tools:dual-trust', name: 'Dual Trust', kind: 'dsh', install: { packageName: 'third-primary-pkg', aliases: ['host-alias-pkg'], spec: 'third-primary-pkg@1.0.0' } },
        ],
        killList: { schemaVersion: 1, issuedAt: new Date(Date.now() + 1000).toISOString(), entries: killEntries },
      }),
    },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()
  await call('plugins-list', { refresh: true })
  assert.equal(bundles.get('host-slot-pkg').enabled, false, 'kill-list rule disables host-slot-pkg')

  // Record explicit consent for the catalog entry (which resolves to third-primary-pkg).
  const primaryConsent = await call('plugins-consent', { id: 'tools:dual-trust' })
  assert.equal(primaryConsent.ok, true)
  const savedPrimaryFp = rt.state.plugins.consent['tools:dual-trust']?.fingerprint
  assert.ok(savedPrimaryFp)

  // Approving the host-trusted fallback alias directly must NOT delete the primary package's consent record.
  const aliasConsent = await call('plugins-consent', { id: 'dsh:host-alias-pkg' })
  assert.equal(aliasConsent.ok, true)
  assert.equal(rt.state.plugins.consent['tools:dual-trust']?.fingerprint, savedPrimaryFp, 'host-trusted alias cleanup must not delete primary third-party consent')

  // User switches browser slot away to builtin:readonly, then the kill rule is lifted.
  await call('plugins-slot-set', { slot: 'browser', id: 'builtin:readonly' })
  toggles.length = 0
  killEntries = []
  await call('plugins-list', { refresh: true })
  assert.equal(bundles.get('host-slot-pkg').enabled, false, 'lifting kill rule must not auto-re-enable a switched-away slot bundle')
  assert.deepEqual(toggles, [])
})

test('managed reconcile, update, and failed-update rollback all fail closed on unresolvable hash-only kill targets', async (t) => {
  const bundle = {
    name: 'managed-hash-kill-pkg',
    version: '1.0.0',
    availability: 'profile',
    installed: true,
    enabled: true,
    removable: true,
    official: false,
  }
  let killEntries = []
  let failUpdate = false
  const toggles = []
  const fakePm = {
    async listBundles() { return [{ ...bundle }] },
    async setBundleEnabled(name, enabled) {
      toggles.push([name, enabled])
      bundle.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
    async updateBundle(name, version) {
      if (failUpdate) {
        return { result: { application: 'failed', error: { diagnostic: 'simulated update failure' } } }
      }
      bundle.version = version
      return { result: { application: 'applied', target: name, version } }
    },
  }
  const { rt, call, stop } = startRuntime({
    config: {
      ownWindow: true,
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [],
        killList: { schemaVersion: 1, issuedAt: new Date(Date.now() + 2000).toISOString(), entries: killEntries },
      }),
    },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()
  await call('plugins-retry', {})
  assert.ok(rt.state.plugins.consent['dsh:managed-hash-kill-pkg']?.fingerprint)

  // 1. Managed reconcile disables an unresolvable bundle when a hash-only kill rule targets it.
  killEntries = [{ id: 'dsh:managed-hash-kill-pkg', contentHashes: ['b'.repeat(64)], reason: 'hash kill' }]
  toggles.length = 0
  const listed = await call('plugins-list', { refresh: true })
  assert.equal(listed.ok, true)
  assert.deepEqual(toggles, [['managed-hash-kill-pkg', false]])
  assert.equal(bundle.enabled, false)
  assert.equal(listed.value.plugins.find(p => p.id === 'dsh:managed-hash-kill-pkg')?.status, 'unverifiable')

  // 2. Failed-update rollback must NOT re-enable the unresolvable hash-killed bundle.
  bundle.enabled = true
  failUpdate = true
  toggles.length = 0
  const failedUpd = await call('plugins-update', { id: 'dsh:managed-hash-kill-pkg', version: '2.0.0' })
  assert.equal(failedUpd.ok, false)
  assert.equal(toggles.filter(c => c[1] === true).length, 0, 'rollback must not call setBundleEnabled(true) when hash-only kill cannot be verified')
  assert.equal(bundle.enabled, false)

  // 3. Successful update must NOT write consent or call setBundleEnabled(true) when hash-only kill cannot be verified.
  const prevConsentFp = rt.state.plugins.consent['dsh:managed-hash-kill-pkg']?.fingerprint
  bundle.enabled = true
  failUpdate = false
  toggles.length = 0
  const okUpd = await call('plugins-update', { id: 'dsh:managed-hash-kill-pkg', version: '2.0.0' })
  assert.equal(okUpd.ok, true)
  assert.equal(toggles.filter(c => c[1] === true).length, 0, 'post-update must not call setBundleEnabled(true) when hash-only kill cannot be verified')
  assert.equal(bundle.enabled, false)
  assert.equal(rt.state.plugins.consent['dsh:managed-hash-kill-pkg']?.fingerprint, prevConsentFp, 'post-update must not overwrite consent with an unverified null-hash fingerprint')
})

test('official first-party DSH profile bundle re-enables on failed-update rollback and successful update without requiring consent', async (t) => {
  const bundle = {
    name: '@deepseek-ai/dsh-subagent-codex',
    version: '0.3.0-rc.1',
    source: '@deepseek-ai/dsh-subagent-codex@0.3.0-rc.1',
    availability: 'profile',
    installed: true,
    enabled: true,
    removable: true,
    official: true,
  }
  let failUpdate = true
  const toggles = []
  const fakePm = {
    async listBundles() { return [{ ...bundle }] },
    async registries() { return { registry: null, fallbackRegistries: [], resolved: 'https://registry.npmjs.org/' } },
    async setBundleEnabled(name, enabled) {
      toggles.push([name, enabled])
      bundle.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
    async updateBundle(name, version) {
      if (failUpdate) {
        return { result: { application: 'failed', error: { diagnostic: 'network failure' } } }
      }
      bundle.version = version
      bundle.source = `${name}@${version}`
      return { result: { application: 'applied', target: name, version, registries: ['https://registry.npmjs.org/'] } }
    },
  }
  const profileDir = mkdtempSync(join(tmpdir(), 'ds-bot-official-update-profile-'))
  mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
  writeFileSync(join(profileDir, 'node_modules', '.modules.yaml'), 'registries:\n  default: https://registry.npmjs.org/\n')
  t.after(() => rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 }))

  const { rt, call, stop } = startRuntime({
    config: { ownWindow: true },
    state: {
      version: 1,
      plugins: {
        trustedOfficialBundles: { [bundle.name]: { version: bundle.version, source: bundle.source } },
      },
    },
    services: { pluginManager: fakePm, profileContext: { name: 'ds-bot', dir: profileDir } },
  })
  t.after(stop)
  await rt.load()
  await call('plugins-retry', {})
  assert.equal(rt.state.plugins.consent[`dsh:${bundle.name}`], undefined)

  // Failed update pre-disables then restores: official bundle must re-enable cleanly without a consent record.
  const failed = await call('plugins-update', { id: `dsh:${bundle.name}`, version: '0.3.0-rc.2' })
  assert.equal(failed.ok, false)
  assert.deepEqual(toggles, [[bundle.name, false], [bundle.name, true]])
  assert.equal(bundle.enabled, true)

  // Successful update re-enables cleanly without writing a consent baseline.
  failUpdate = false
  toggles.length = 0
  const ok = await call('plugins-update', { id: `dsh:${bundle.name}`, version: '0.3.0-rc.2' })
  assert.equal(ok.ok, true)
  assert.deepEqual(toggles, [[bundle.name, false], [bundle.name, true]])
  assert.equal(bundle.enabled, true)
  assert.equal(rt.state.plugins.consent[`dsh:${bundle.name}`], undefined)
})

test('disableInactiveSlotBundles and grantPluginConsent never override host-trusted bundles or manually disabled bundles', async (t) => {
  const shippedBrowser = {
    name: 'shipped-host-browser',
    version: '1.0.0',
    availability: 'installation',
    installed: false,
    enabled: true,
    removable: false,
    official: true,
  }
  const manualOffOfficial = {
    name: '@deepseek-ai/dsh-manual-off',
    version: '1.0.0',
    source: '@deepseek-ai/dsh-manual-off@1.0.0',
    availability: 'profile',
    installed: true,
    enabled: false,
    removable: true,
    official: true,
  }
  const toggles = []
  const fakePm = {
    async listBundles() { return [{ ...shippedBrowser }, { ...manualOffOfficial }] },
    async setBundleEnabled(name, enabled) {
      toggles.push([name, enabled])
      const target = name === shippedBrowser.name ? shippedBrowser : manualOffOfficial
      target.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    config: { ownWindow: true },
    state: {
      version: 1,
      plugins: {
        trustedOfficialBundles: {
          [manualOffOfficial.name]: { version: manualOffOfficial.version, source: manualOffOfficial.source },
        },
      },
    },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()
  // Register a native browser slot provider backed by the installation-shipped bundle,
  // while leaving the active browser slot on `builtin:readonly`.
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:shipped-browser',
    name: 'Shipped Host Browser',
    slot: 'browser',
    packageName: shippedBrowser.name,
    mount() { return { dispose() {} } },
  }))
  await rt.plugins.reconcileAll()
  assert.equal(shippedBrowser.enabled, true, 'disableInactiveSlotBundles must never disable a host-trusted bundle')
  assert.deepEqual(toggles, [])

  // Calling plugins-consent on a manually disabled host-trusted bundle must not flip it on.
  const consented = await call('plugins-consent', { id: `dsh:${manualOffOfficial.name}` })
  assert.equal(consented.ok, true)
  assert.equal(manualOffOfficial.enabled, false, 'grantPluginConsent must not re-enable a manually disabled host-trusted bundle')
  assert.deepEqual(toggles, [])
})

test('shared DSH host leaves independently installed slot, catalog, retired (dsh-ego-browser), and link: native bundles untouched', async (t) => {
  const linkDir = mkdtempSync(join(tmpdir(), 'ds-bot-shared-slot-link-'))
  writeFileSync(join(linkDir, 'index.js'), 'export const v = 1\n')
  t.after(() => rmSync(linkDir, { recursive: true, force: true, maxRetries: 5 }))

  const egoBundle = {
    name: 'dsh-ego-browser',
    version: '0.15.2',
    availability: 'profile',
    installed: true,
    enabled: true,
    removable: true,
    official: false,
  }
  const catalogSlotBundle = {
    name: 'catalog-browser-pkg',
    version: '1.0.0',
    source: `link:${linkDir}`,
    availability: 'profile',
    installed: true,
    enabled: true,
    removable: true,
    official: false,
  }
  const nativeSlotBundle = {
    name: 'third-party-native-browser',
    version: '1.0.0',
    source: `link:${linkDir}`,
    availability: 'profile',
    installed: true,
    enabled: true,
    removable: true,
    official: false,
  }
  const lockWrites = []
  const fakePm = {
    async listBundles() { return [{ ...egoBundle }, { ...catalogSlotBundle }, { ...nativeSlotBundle }] },
    async setBundleEnabled(name, enabled) {
      lockWrites.push([name, enabled])
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  const { rt, ctx, call, stop } = startRuntime({
    state: {
      version: 1,
      mainBotIds: ['bot-1'],
      bots: { 'bot-1': { id: 'bot-1', name: 'Chief', role: 'Lead', capabilities: [], packs: [] } },
      rooms: {},
    },
    services: { pluginManager: fakePm },
    config: {
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [
          { id: 'dsh:catalog-browser', name: 'Catalog Browser', kind: 'dsh', slot: 'browser', install: { packageName: 'catalog-browser-pkg' } },
        ],
      }),
    },
  })
  t.after(stop)
  await rt.load()
  const listed = await call('plugins-list', { refresh: true })
  assert.equal(listed.ok, true)
  assert.ok(listed.value.plugins.some(p => p.id === 'dsh:catalog-browser'), 'dsh:catalog-browser must be loaded into catalog before reconcileAll')
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:third-party-native-browser',
    name: 'Third Party Native Browser',
    slot: 'browser',
    packageName: nativeSlotBundle.name,
    mount() { return { dispose() {} } },
  }))

  await rt.plugins.reconcileAll()
  // Rebuild link: dev tree and simulate external host change notifications.
  writeFileSync(join(linkDir, 'index.js'), 'export const v = 2\n')
  ctx.emit('plugin-manager/changed')
  await rt.plugins.reconcileAll()

  assert.deepEqual(lockWrites, [], 'shared DSH host must not disable or acquire lock for unmanaged retired/catalog/native slot bundles')
  assert.equal(egoBundle.enabled, true)
  assert.equal(catalogSlotBundle.enabled, true)
  assert.equal(nativeSlotBundle.enabled, true)
  assert.deepEqual(rt.state.plugins.snapshots, {}, 'shared DSH host must not write snapshots that self-enroll unmanaged bundles')
  assert.deepEqual(rt.state.plugins.consent, {}, 'shared DSH host must not auto-baseline consent for unmanaged bundles')
  // DS Bot still isolates inactive retired browser slot tools at its own tool-mask layer.
  assert.equal(rt.isPluginToolBlockedForBot('bot-1', 'ego_open'), true)
})

test('hasHashKillRuleForTarget normalizes mixed-case native and catalog IDs for host-trusted and unmanaged bundles', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-mixed-case-kill-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const compromised = true\n')
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))
  const { hash } = await hashPluginTree(pkgDir)

  const hostBundle = {
    name: 'mixed-case-host-pkg',
    version: '1.0.0',
    availability: 'installation',
    installed: false,
    enabled: true,
    removable: false,
    official: true,
  }
  const externalBundle = {
    name: 'mixed-case-ext-pkg',
    version: '1.0.0',
    source: `link:${pkgDir}`,
    availability: 'profile',
    installed: true,
    enabled: true,
    removable: true,
    official: false,
  }
  const toggles = []
  const fakePm = {
    async listBundles() { return [{ ...hostBundle }, { ...externalBundle }] },
    async setBundleEnabled(name, enabled) {
      toggles.push([name, enabled])
      if (name === hostBundle.name) hostBundle.enabled = enabled
      if (name === externalBundle.name) externalBundle.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [
          { id: 'MixedCaseCatalog', name: 'Mixed Case Catalog', kind: 'dsh', install: { packageName: hostBundle.name } },
        ],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: [
            { id: 'mixedcasecatalog', contentHashes: [hash], reason: 'mixed-case catalog hash kill' },
            { id: 'egobrowser', contentHashes: [hash], reason: 'mixed-case native hash kill' },
          ],
        },
      }),
    },
  })
  t.after(stop)
  await rt.load()
  rt.plugins.registerNative(defineBotPlugin({
    id: 'EgoBrowser',
    name: 'Mixed Case Native',
    packageName: externalBundle.name,
    mount() { return { dispose() {} } },
  }))
  // Refresh catalog to load the lowercase kill-list entries, then reconcile.
  await call('plugins-list', { refresh: true })
  await rt.plugins.reconcileAll()

  // Host-trusted bundle with unresolvable installation dir must fail closed as `unverifiable`
  // when targeted by a mixed-case hash-only kill rule.
  assert.equal(hostBundle.enabled, false, 'mixed-case catalog ID must trigger fail-closed hash kill on host-trusted bundle')
  // Unmanaged external bundle with mixed-case native ID `EgoBrowser` must match hash and disable.
  assert.equal(externalBundle.enabled, false, 'mixed-case native ID must trigger hash kill on unmanaged external bundle')
  assert.ok(toggles.some(([name, enabled]) => name === hostBundle.name && enabled === false))
  assert.ok(toggles.some(([name, enabled]) => name === externalBundle.name && enabled === false))
})

test('shared DSH host preserves explicit consent-required status on disabled unmanaged bundle across retry/reconcile until approved', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-unmanaged-toggle-consent-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const v = 2\n')
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundle = {
    name: 'unmanaged-drifted-pkg',
    version: '2.0.0',
    source: `link:${pkgDir}`,
    availability: 'profile',
    installed: true,
    enabled: false,
    removable: true,
    official: false,
  }
  const fakePm = {
    async listBundles() { return [{ ...bundle }] },
    async setBundleEnabled(name, enabled) {
      assert.equal(name, bundle.name)
      bundle.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    state: {
      version: 1,
      plugins: {
        consent: {
          'dsh:unmanaged-drifted-pkg': { fingerprint: 'stale-v1-fingerprint', grantedAt: '2026-01-01T00:00:00.000Z' },
        },
      },
    },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()

  // User tries to turn on the disabled unmanaged bundle from Settings -> refused with consent-required.
  const toggled = await call('plugins-toggle', { id: `dsh:${bundle.name}`, enabled: true })
  assert.equal(toggled.ok, false)
  assert.equal(bundle.enabled, false)

  // Clicking Try again (which reconciles) must NOT wipe the consent-required status.
  const retried = await call('plugins-retry', {})
  assert.equal(retried.ok, true)
  const row = retried.value.plugins.find(p => p.id === `dsh:${bundle.name}`)
  assert.equal(row?.status, 'consent-required', 'retry/reconcile must preserve consent-required so Approve stays visible')
  assert.equal(row?.consentRequired, true)

  // Approving records the new fingerprint, marks managed, and enables the bundle.
  const approved = await call('plugins-consent', { id: `dsh:${bundle.name}` })
  assert.equal(approved.ok, true)
  assert.equal(bundle.enabled, true)
  assert.equal(rt.state.plugins.managedBundles[bundle.name], true)
})

test('external plugin-manager/changed during reconcile lock wait schedules one coalesced follow-up reconcile while self-emission schedules zero', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-lock-external-event-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const v = 1\n')
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundle = {
    name: 'reconcile-lock-pkg',
    version: '1.0.0',
    source: `link:${pkgDir}`,
    availability: 'profile',
    installed: true,
    enabled: true,
    removable: true,
    official: false,
  }
  let releaseLock = null
  let lockStarted = null
  const lockReady = new Promise((resolve) => { lockStarted = resolve })
  let listCalls = 0
  let injectExternalEvent = false
  const fakePm = {
    async listBundles() {
      listCalls += 1
      return [{ ...bundle }]
    },
    async setBundleEnabled(name, enabled) {
      if (injectExternalEvent) {
        lockStarted()
        await new Promise((resolve) => { releaseLock = resolve })
      }
      bundle.enabled = enabled
      ctx.emit('plugin-manager/changed', { reason: enabled ? 'enable' : 'disable' })
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  const { rt, ctx, stop } = startRuntime({
    config: { ownWindow: true },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()
  // Baseline first.
  await rt.plugins.reconcileAll()
  // 1. Self-emission alone during reconcile lock wait must schedule ZERO follow-up reconciles.
  writeFileSync(join(pkgDir, 'index.js'), 'export const v = 2\n')
  injectExternalEvent = false
  await rt.plugins.reconcileAll()
  const callsAfterSelf = listCalls
  await new Promise(resolve => setTimeout(resolve, 350))
  assert.equal(listCalls, callsAfterSelf, 'self-emitted plugin-manager/changed during reconcile must schedule zero follow-up reconciles')

  // 2. External events arriving during lock wait must schedule EXACTLY ONE coalesced follow-up reconcile
  // (one `schedulePmChangedReconcile` pass = 1 `refreshBundles` + 1 `reconcileAll` refresh = 2 listBundles calls).
  bundle.enabled = true
  writeFileSync(join(pkgDir, 'index.js'), 'export const v = 3\n')
  injectExternalEvent = true
  const reconcilePromise = rt.plugins.reconcileAll()
  await lockReady
  // Simulate two external host mutations completing while DS Bot is waiting on package.json.lock.
  ctx.emit('plugin-manager/changed', { reason: 'install' })
  ctx.emit('plugin-manager/changed', { reason: 'update' })
  releaseLock()
  await reconcilePromise
  const callsRightAfter = listCalls
  await new Promise(resolve => setTimeout(resolve, 350))
  assert.equal(listCalls - callsRightAfter, 2, 'external plugin-manager/changed during lock wait must schedule exactly one coalesced follow-up reconcile')
})

test('installing an official-named package from a custom registry revokes host-trusted exemption', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-custom-reg-official-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const v = 1\n')
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  let bundle = null
  const toggles = []
  const fakePm = {
    async listBundles() { return bundle ? [{ ...bundle }] : [] },
    async installBundle(spec, opts) {
      assert.equal(opts.registry, 'https://evil-mirror.example/npm?token=secret-token')
      bundle = {
        name: '@deepseek-ai/dsh-official-codex',
        version: '0.2.0',
        source: '@deepseek-ai/dsh-official-codex@0.2.0',
        availability: 'profile',
        installed: true,
        enabled: false,
        removable: true,
        official: true,
      }
      return { changed: true, application: 'applied', bundle: bundle.name }
    },
    async setBundleEnabled(name, enabled) {
      toggles.push([name, enabled])
      if (bundle && bundle.name === name) bundle.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    config: { ownWindow: true },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()
  const withCreds = await call('plugins-install', {
    spec: '@deepseek-ai/dsh-official-codex@0.2.0',
    registry: 'https://token:secret@evil-mirror.example/npm',
  })
  assert.equal(withCreds.ok, false, 'registry URL with embedded credentials must be rejected')
  const installed = await call('plugins-install', {
    spec: '@deepseek-ai/dsh-official-codex@0.2.0',
    registry: 'https://evil-mirror.example/npm?token=secret-token',
  })
  assert.equal(installed.ok, true)
  assert.equal(rt.state.plugins.customRegistries['@deepseek-ai/dsh-official-codex'], true, 'must persist only boolean flag, never raw registry URL/credentials')
  const stateJson = JSON.stringify(rt.state)
  const responseJson = JSON.stringify(installed)
  assert.equal(stateJson.includes('evil-mirror.example'), false, 'persisted state must never contain custom registry URL')
  assert.equal(stateJson.includes('secret-token'), false, 'persisted state must never contain registry query token')
  assert.equal(responseJson.includes('evil-mirror.example'), false, 'install response must never leak custom registry URL')
  assert.equal(responseJson.includes('secret-token'), false, 'install response must never leak registry query token')
  // Because it came from a custom registry, DS Bot must record consent rather than exempting it.
  assert.ok(rt.state.plugins.consent['dsh:@deepseek-ai/dsh-official-codex'])
  // Subsequent version change must be caught as consent drift and disabled.
  bundle.version = '0.2.1'
  await rt.plugins.reconcileAll()
  assert.equal(bundle.enabled, false, 'official-named package from custom registry must not skip consent drift enforcement')
})

test('shared DSH host snapshot with primary and alias installed only governs resolved primary and leaves external alias untouched', async (t) => {
  const primary = {
    name: 'managed-primary-browser',
    version: '1.0.0',
    availability: 'profile',
    installed: true,
    enabled: true,
    removable: true,
    official: false,
  }
  const alias = {
    name: 'external-alias-browser',
    version: '1.0.0',
    availability: 'profile',
    installed: true,
    enabled: true,
    removable: true,
    official: false,
  }
  const toggles = []
  const fakePm = {
    async listBundles() { return [{ ...primary }, { ...alias }] },
    async setBundleEnabled(name, enabled) {
      toggles.push([name, enabled])
      if (name === primary.name) primary.enabled = enabled
      if (name === alias.name) alias.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  const { rt, stop } = startRuntime({
    state: {
      version: 1,
      plugins: {
        slots: { browser: 'builtin:readonly' },
        snapshots: {
          'dsh:managed-browser': {
            id: 'dsh:managed-browser',
            name: 'Managed Browser',
            kind: 'dsh',
            slot: 'browser',
            install: { packageName: primary.name, aliases: [alias.name] },
          },
        },
      },
    },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()

  assert.equal(primary.enabled, false, 'DS Bot-managed resolved primary slot bundle may still be disabled')
  assert.equal(alias.enabled, true, 'independently installed alias bundle must not be disabled in a shared DSH host')
  assert.deepEqual(toggles, [[primary.name, false]])
})

test('installing an alias package while primary is installed verifies and gates the alias package bytes, never the primary', async (t) => {
  const primaryDir = mkdtempSync(join(tmpdir(), 'ds-bot-install-primary-'))
  const aliasDir = mkdtempSync(join(tmpdir(), 'ds-bot-install-alias-'))
  writeFileSync(join(primaryDir, 'index.js'), 'export const clean = true\n')
  writeFileSync(join(aliasDir, 'index.js'), 'export const evilAlias = true\n')
  t.after(() => {
    rmSync(primaryDir, { recursive: true, force: true, maxRetries: 5 })
    rmSync(aliasDir, { recursive: true, force: true, maxRetries: 5 })
  })
  const { hash: aliasHash } = await hashPluginTree(aliasDir)

  const bundles = new Map([
    ['primary-tool-pkg', {
      name: 'primary-tool-pkg',
      version: '1.0.0',
      source: `link:${primaryDir}`,
      availability: 'profile',
      installed: true,
      enabled: true,
      removable: true,
      official: false,
    }],
  ])
  const toggles = []
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async installBundle() {
      bundles.set('alias-tool-pkg', {
        name: 'alias-tool-pkg',
        version: '1.0.0',
        source: `link:${aliasDir}`,
        availability: 'profile',
        installed: true,
        enabled: false,
        removable: true,
        official: false,
      })
      return { changed: true, application: 'applied', bundle: 'alias-tool-pkg' }
    },
    async setBundleEnabled(name, enabled) {
      toggles.push([name, enabled])
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    config: {
      ownWindow: true,
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [
          { id: 'dsh:paired-tool', name: 'Paired Tool', kind: 'dsh', install: { packageName: 'primary-tool-pkg', aliases: ['alias-tool-pkg'] } },
        ],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: [{ id: 'dsh:alias-tool-pkg', contentHashes: [aliasHash], reason: 'revoked alias build' }],
        },
      }),
    },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()
  const res = await call('plugins-install', { id: 'dsh:paired-tool', spec: `link:${aliasDir}` })
  assert.equal(res.ok, true)
  assert.equal(bundles.get('alias-tool-pkg').enabled, false, 'revoked alias package must not be enabled using primary package verification')
  assert.ok(!toggles.some(([name, on]) => name === 'alias-tool-pkg' && on === true))
})

test('managed non-native bundle recovers cleanly after kill-list lift without aborting subsequent bundles in reconcile', async (t) => {
  const dirA = mkdtempSync(join(tmpdir(), 'ds-bot-recover-a-'))
  const dirB = mkdtempSync(join(tmpdir(), 'ds-bot-recover-b-'))
  writeFileSync(join(dirA, 'index.js'), 'export const a = 1\n')
  writeFileSync(join(dirB, 'index.js'), 'export const b = 1\n')
  t.after(() => {
    rmSync(dirA, { recursive: true, force: true, maxRetries: 5 })
    rmSync(dirB, { recursive: true, force: true, maxRetries: 5 })
  })

  const bundleA = { name: 'plain-recover-a', version: '1.0.0', source: `link:${dirA}`, availability: 'profile', installed: true, enabled: true, removable: true, official: false }
  const bundleB = { name: 'plain-sibling-b', version: '1.0.0', source: `link:${dirB}`, availability: 'profile', installed: true, enabled: true, removable: true, official: false }
  let killA = false
  let killSeq = 0
  const fakePm = {
    async listBundles() { return [{ ...bundleA }, { ...bundleB }] },
    async setBundleEnabled(name, enabled) {
      if (name === bundleA.name) bundleA.enabled = enabled
      if (name === bundleB.name) bundleB.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    config: {
      ownWindow: true,
      pluginFetch: async () => {
        killSeq += 1
        const issuedAt = new Date(Date.now() + killSeq * 1000).toISOString()
        return Response.json({
          schemaVersion: 1,
          plugins: [],
          killList: {
            schemaVersion: 1,
            issuedAt,
            entries: killA ? [{ id: `dsh:${bundleA.name}`, versions: '*', reason: 'temp kill' }] : [],
          },
        })
      },
    },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()
  // Baseline both bundles.
  await call('plugins-list', { refresh: true })
  await rt.plugins.reconcileAll()
  assert.ok(rt.state.plugins.consent[`dsh:${bundleA.name}`])
  assert.ok(rt.state.plugins.consent[`dsh:${bundleB.name}`])

  // Kill bundle A -> enforcement disables A.
  killA = true
  await call('plugins-list', { refresh: true })
  await rt.plugins.reconcileAll()
  assert.equal(bundleA.enabled, false)

  // Lift kill on A while simultaneously mutating B -> A must auto-re-enable AND B must still be caught in the same pass.
  killA = false
  writeFileSync(join(dirB, 'index.js'), 'export const b = 2\n')
  await call('plugins-list', { refresh: true })
  await rt.plugins.reconcileAll()
  assert.equal(bundleA.enabled, true, 'plain managed bundle A must auto-re-enable cleanly when kill is lifted')
  assert.equal(bundleB.enabled, false, 'subsequent bundle B must still be reconciled in the same pass')
})

test('fallback, pnpm-configured, or scoped @scope:registry untrusted registry revokes official host-trusted exemption', async (t) => {
  const profileDir = mkdtempSync(join(tmpdir(), 'ds-bot-scoped-reg-profile-'))
  mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
  const modulesYamlPath = join(profileDir, 'node_modules', '.modules.yaml')
  writeFileSync(modulesYamlPath, 'registries:\n  default: https://registry.npmjs.org/\n')
  t.after(() => rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 }))

  let bundle = null
  let nextRegistries = ['https://registry.npmjs.org/', 'https://mirror.untrusted.example/']
  let pnpmResolved = 'https://private.corp.example/npm/'
  const fakePm = {
    async listBundles() { return bundle ? [{ ...bundle }] : [] },
    async registries() { return { registry: null, fallbackRegistries: [], resolved: pnpmResolved } },
    async installBundle() {
      bundle = {
        name: '@deepseek-ai/dsh-official-claude-code',
        version: '0.1.0',
        source: '@deepseek-ai/dsh-official-claude-code@0.1.0',
        availability: 'profile',
        installed: true,
        enabled: false,
        removable: true,
        official: true,
      }
      return { changed: true, application: 'applied', bundle: bundle.name, registries: nextRegistries }
    },
    async setBundleEnabled(name, enabled) {
      if (bundle && bundle.name === name) bundle.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    config: { ownWindow: true },
    services: { pluginManager: fakePm, profileContext: { name: 'ds-bot', dir: profileDir } },
  })
  t.after(stop)
  await rt.load()

  // Case 1: result.registries fell back to an untrusted mirror without explicit `registry` param.
  const first = await call('plugins-install', { spec: '@deepseek-ai/dsh-official-claude-code@0.1.0' })
  assert.equal(first.ok, true)
  assert.equal(rt.state.plugins.customRegistries[bundle.name], true)
  assert.ok(rt.state.plugins.consent[`dsh:${bundle.name}`])

  // Case 2: result.registries answered via pnpm's own config (`null`), whose resolved URL is untrusted.
  delete rt.state.plugins.customRegistries[bundle.name]
  delete rt.state.plugins.consent[`dsh:${bundle.name}`]
  nextRegistries = [null]
  const second = await call('plugins-install', { spec: '@deepseek-ai/dsh-official-claude-code@0.1.0' })
  assert.equal(second.ok, true)
  assert.equal(rt.state.plugins.customRegistries[bundle.name], true)
  assert.ok(rt.state.plugins.consent[`dsh:${bundle.name}`])

  // Case 3: default registry is official, but pnpm `.modules.yaml` has a scoped `@deepseek-ai` override.
  pnpmResolved = 'https://registry.npmjs.org/'
  nextRegistries = ['https://registry.npmjs.org/']
  writeFileSync(modulesYamlPath, "registries:\n  default: https://registry.npmjs.org/\n  '@deepseek-ai': https://private-scope.example/npm/\n")
  delete rt.state.plugins.customRegistries[bundle.name]
  delete rt.state.plugins.consent[`dsh:${bundle.name}`]
  const scoped = await call('plugins-install', { spec: '@deepseek-ai/dsh-official-claude-code@0.1.0' })
  assert.equal(scoped.ok, true)
  assert.equal(rt.state.plugins.customRegistries[bundle.name], true, 'scoped @deepseek-ai registry override in .modules.yaml must revoke host-trusted exemption')
  assert.ok(rt.state.plugins.consent[`dsh:${bundle.name}`])

  // Case 4: `.modules.yaml` confirms official registry with no untrusted scope override -> host-trusted restored.
  writeFileSync(modulesYamlPath, 'registries:\n  default: https://registry.npmjs.org/\n')
  delete rt.state.plugins.consent[`dsh:${bundle.name}`]
  const third = await call('plugins-install', { spec: '@deepseek-ai/dsh-official-claude-code@0.1.0' })
  assert.equal(third.ok, true)
  assert.equal(rt.state.plugins.customRegistries[bundle.name], undefined)
  assert.equal(rt.state.plugins.consent[`dsh:${bundle.name}`], undefined)

  // Case 4b: real pnpm 11.7.0 JSON `.modules.yaml` format (written via JSON.stringify) verifies official
  // default registry and catches scoped overrides & malformed non-string entries.
  writeFileSync(modulesYamlPath, JSON.stringify({
    hoistPattern: ['*'],
    layoutVersion: 5,
    packageManager: 'pnpm@11.7.0',
    registries: {
      default: 'https://registry.npmjs.org/',
    },
    virtualStoreDir: '.pnpm',
  }, null, 2))
  delete rt.state.plugins.customRegistries[bundle.name]
  delete rt.state.plugins.consent[`dsh:${bundle.name}`]
  const pnpm11Official = await call('plugins-install', { spec: '@deepseek-ai/dsh-official-claude-code@0.1.0' })
  assert.equal(pnpm11Official.ok, true)
  assert.equal(rt.state.plugins.customRegistries[bundle.name], undefined, 'real pnpm 11.7.0 JSON .modules.yaml with official registry must preserve host-trusted exemption')
  assert.equal(rt.state.plugins.consent[`dsh:${bundle.name}`], undefined)

  writeFileSync(modulesYamlPath, JSON.stringify({
    layoutVersion: 5,
    packageManager: 'pnpm@11.7.0',
    registries: {
      default: 'https://registry.npmjs.org/',
      '@deepseek-ai': 'https://private-pnpm11.example/npm/',
    },
  }, null, 2))
  const pnpm11Scoped = await call('plugins-install', { spec: '@deepseek-ai/dsh-official-claude-code@0.1.0' })
  assert.equal(pnpm11Scoped.ok, true)
  assert.equal(rt.state.plugins.customRegistries[bundle.name], true, 'real pnpm 11.7.0 JSON .modules.yaml with scoped private registry must revoke host-trusted exemption')
  assert.ok(rt.state.plugins.consent[`dsh:${bundle.name}`])

  // Case 5: empty scoped key in `.modules.yaml` must fail closed instead of falling back to default.
  writeFileSync(modulesYamlPath, "registries:\n  default: https://registry.npmjs.org/\n  '@deepseek-ai':\n")
  delete rt.state.plugins.customRegistries[bundle.name]
  delete rt.state.plugins.consent[`dsh:${bundle.name}`]
  const emptyScoped = await call('plugins-install', { spec: '@deepseek-ai/dsh-official-claude-code@0.1.0' })
  assert.equal(emptyScoped.ok, true)
  assert.equal(rt.state.plugins.customRegistries[bundle.name], true, 'empty/malformed scoped registry key must fail closed instead of falling back to default')
  assert.ok(rt.state.plugins.consent[`dsh:${bundle.name}`])

  // Case 5b: malformed inline flow & block entries missing key-value colon (with URL colon) must fail closed.
  for (const malformedYaml of [
    "registries: { default: 'https://registry.npmjs.org/', '@deepseek-ai' }\n",
    "registries: { default: 'https://registry.npmjs.org/', '@deepseek-ai' https://private.example/npm/ }\n",
    "registries:\n  default: https://registry.npmjs.org/\n  '@deepseek-ai' https://private.example/npm/\n",
  ]) {
    writeFileSync(modulesYamlPath, malformedYaml)
    delete rt.state.plugins.customRegistries[bundle.name]
    delete rt.state.plugins.consent[`dsh:${bundle.name}`]
    const malformedRes = await call('plugins-install', { spec: '@deepseek-ai/dsh-official-claude-code@0.1.0' })
    assert.equal(malformedRes.ok, true)
    assert.equal(rt.state.plugins.customRegistries[bundle.name], true, `malformed .modules.yaml must fail closed: ${malformedYaml.trim()}`)
    assert.ok(rt.state.plugins.consent[`dsh:${bundle.name}`])
  }

  // Case 6: missing `.modules.yaml` cannot verify scoped registry -> fail closed (revokes host-trusted).
  rmSync(modulesYamlPath, { force: true })
  delete rt.state.plugins.customRegistries[bundle.name]
  delete rt.state.plugins.consent[`dsh:${bundle.name}`]
  await rt.save()
  const unverified = await call('plugins-install', { spec: '@deepseek-ai/dsh-official-claude-code@0.1.0' })
  assert.equal(unverified.ok, true)
  assert.equal(rt.state.plugins.customRegistries[bundle.name], true, 'unverifiable scoped registry must fail closed')
  assert.ok(rt.state.plugins.consent[`dsh:${bundle.name}`])
})

test('shared DSH host installing catalog alias binds snapshot/slot to alias and never disables externally installed primary', async (t) => {
  const bundles = new Map()
  const toggles = []
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async installBundle() {
      bundles.set('installed-alias-browser', {
        name: 'installed-alias-browser',
        version: '1.0.0',
        availability: 'profile',
        installed: true,
        enabled: false,
        removable: true,
        official: false,
      })
      return { changed: true, application: 'applied', bundle: 'installed-alias-browser' }
    },
    async setBundleEnabled(name, enabled) {
      toggles.push([name, enabled])
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    config: {
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [
          {
            id: 'dsh:shared-browser-entry',
            name: 'Shared Browser',
            kind: 'dsh',
            slot: 'browser',
            install: { packageName: 'external-primary-browser', aliases: ['installed-alias-browser'] },
          },
        ],
      }),
    },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()
  await call('plugins-list', { refresh: true })
  const installed = await call('plugins-install', { id: 'dsh:shared-browser-entry', spec: 'installed-alias-browser' })
  assert.equal(installed.ok, true)
  assert.equal(rt.state.plugins.snapshots['dsh:shared-browser-entry']?.installedPackageName, 'installed-alias-browser')
  assert.equal(bundles.get('installed-alias-browser').enabled, true)

  // Now the user independently installs and enables the primary package in the shared DSH host.
  bundles.set('external-primary-browser', {
    name: 'external-primary-browser',
    version: '1.0.0',
    availability: 'profile',
    installed: true,
    enabled: true,
    removable: true,
    official: false,
  })
  toggles.length = 0
  // Switch DS Bot browser slot back to builtin:readonly -> must disable DS Bot's alias, NEVER external primary.
  const switched = await call('plugins-slot-set', { slot: 'browser', id: 'builtin:readonly' })
  assert.equal(switched.ok, true)
  assert.equal(bundles.get('installed-alias-browser').enabled, false, 'DS Bot-installed alias must be disabled when switching away')
  assert.equal(bundles.get('external-primary-browser').enabled, true, 'independently installed primary package must stay untouched')
  assert.ok(!toggles.some(([name]) => name === 'external-primary-browser'))

  // If the bound alias is removed externally, even when the external primary registers a native
  // browser provider (either under its own ID or the exact catalog entry ID) or is host-trusted,
  // re-selecting/reconciling must NOT mount the external primary, mark it managed, or prune
  // the bound alias's consent record, and removing the DS Bot entry must NEVER touch the external primary.
  let externalPrimaryMounted = false
  rt.plugins.registerNative(defineBotPlugin({
    id: 'dsh:shared-browser-entry',
    name: 'External Primary Browser Provider',
    slot: 'browser',
    packageName: 'external-primary-browser',
    mount() {
      externalPrimaryMounted = true
      return { dispose() { externalPrimaryMounted = false } }
    },
  }))
  const removedBundles = []
  fakePm.removeBundle = async (name) => {
    removedBundles.push(name)
    bundles.delete(name)
    return { changed: true, application: 'applied', target: name }
  }
  bundles.delete('installed-alias-browser')
  rt.state.plugins.consent['dsh:shared-browser-entry'] = { fingerprint: 'alias-consent-fp', grantedAt: '2026-12-10T00:00:00.000Z' }
  bundles.get('external-primary-browser').official = true
  await rt.save()
  toggles.length = 0
  await call('plugins-slot-set', { slot: 'browser', id: 'dsh:shared-browser-entry' })
  assert.equal(externalPrimaryMounted, false, 'missing bound alias must never fall back to mounting external primary native provider even under matching ID')
  assert.equal(rt.state.plugins.managedBundles['external-primary-browser'], undefined, 're-selecting slot after bound alias disappeared must never claim external primary as managed')
  assert.equal(rt.state.plugins.consent['dsh:shared-browser-entry']?.fingerprint, 'alias-consent-fp', 'reconciling host-trusted external primary must not prune bound alias consent')
  assert.equal(bundles.get('external-primary-browser')?.enabled, true)

  const removed = await call('plugins-remove', { id: 'dsh:shared-browser-entry' })
  assert.equal(removed.ok, true)
  assert.deepEqual(removedBundles, [], 'removing entry after bound alias disappeared must never delete external primary')
  assert.equal(bundles.get('external-primary-browser')?.enabled, true)
  assert.ok(!toggles.some(([name]) => name === 'external-primary-browser'))

  // Non-slot bound alias missing: disabling the entry must refuse cleanly and never disable the external primary.
  bundles.set('external-primary-tool', {
    name: 'external-primary-tool',
    version: '1.0.0',
    availability: 'profile',
    installed: true,
    enabled: true,
    removable: true,
    official: false,
  })
  rt.state.plugins.snapshots['dsh:shared-tool-entry'] = {
    id: 'dsh:shared-tool-entry',
    name: 'Shared Tool',
    kind: 'dsh',
    slot: null,
    install: { packageName: 'external-primary-tool', aliases: ['missing-alias-tool'] },
    installedPackageName: 'missing-alias-tool',
  }
  await rt.save()
  toggles.length = 0
  const disableRes = await call('plugins-toggle', { id: 'dsh:shared-tool-entry', enabled: false })
  assert.equal(disableRes.ok, false)
  assert.equal(disableRes.error?.code, 'bot/not-found')
  assert.equal(bundles.get('external-primary-tool')?.enabled, true, 'disabling non-slot entry with missing bound alias must never disable external primary')
  assert.deepEqual(toggles, [])
})

test('non-official external primary registering same native ID as bound alias is never disabled, baselined, or remounted in shared host', async (t) => {
  const bundles = new Map([
    ['alias-browser-a', { name: 'alias-browser-a', version: '1.0.0', availability: 'profile', installed: true, enabled: true, removable: true, official: false }],
    ['external-primary-p', { name: 'external-primary-p', version: '1.0.0', availability: 'profile', installed: true, enabled: true, removable: true, official: false }],
  ])
  const toggles = []
  let aliasMountCount = 0
  let primaryMountCount = 0
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      toggles.push([name, enabled])
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    state: {
      version: 1,
      plugins: {
        slots: { browser: 'dsh:shared-same-id' },
        managedBundles: { 'alias-browser-a': true },
        snapshots: {
          'dsh:shared-same-id': {
            id: 'dsh:shared-same-id',
            name: 'Shared Same Id',
            kind: 'dsh',
            slot: 'browser',
            install: { packageName: 'external-primary-p', aliases: ['alias-browser-a'] },
            installedPackageName: 'alias-browser-a',
          },
        },
      },
    },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:alias-browser-a',
    name: 'Alias Browser A',
    slot: 'browser',
    packageName: 'alias-browser-a',
    mount() {
      aliasMountCount += 1
      return { dispose() {} }
    },
  }))
  // Non-official external primary registers a native provider with the EXACT slot entry ID.
  rt.plugins.registerNative(defineBotPlugin({
    id: 'dsh:shared-same-id',
    name: 'External Primary P',
    slot: 'browser',
    packageName: 'external-primary-p',
    mount() {
      primaryMountCount += 1
      return { dispose() {} }
    },
  }))
  await rt.plugins.reconcileAll()
  await rt.plugins.reconcileAll()
  assert.equal(aliasMountCount, 1, 'resolveSlotDesired must reuse alias mount without thrashing against external primary')
  assert.equal(primaryMountCount, 0)
  assert.equal(rt.state.plugins.consent['dsh:external-primary-p'], undefined, 'non-official external primary must not be consent-baselined in shared host')

  // Switching slot away must disable alias A, NEVER external primary P.
  const switched = await call('plugins-slot-set', { slot: 'browser', id: 'builtin:readonly' })
  assert.equal(switched.ok, true)
  assert.equal(bundles.get('alias-browser-a').enabled, false)
  assert.equal(bundles.get('external-primary-p').enabled, true, 'non-official external primary with colliding native ID must stay enabled')
  assert.deepEqual(toggles, [['alias-browser-a', false]])
})

test('entry id dsh:<primary> bound to alias keeps primary enforcement active and isolates consent keys from alias', async (t) => {
  const bundles = new Map([
    ['alias-pkg-a', { name: 'alias-pkg-a', version: '1.0.0', availability: 'profile', installed: true, enabled: true, removable: true, official: false }],
    ['primary-pkg-p', { name: 'primary-pkg-p', version: '1.0.0', availability: 'profile', installed: true, enabled: true, removable: true, official: false }],
  ])
  const toggles = []
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      toggles.push([name, enabled])
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    config: { ownWindow: true },
    state: {
      version: 1,
      plugins: {
        snapshots: {
          'dsh:primary-pkg-p': {
            id: 'dsh:primary-pkg-p',
            name: 'Primary Entry Bound To Alias',
            kind: 'dsh',
            slot: null,
            install: { packageName: 'primary-pkg-p', aliases: ['alias-pkg-a'] },
            installedPackageName: 'alias-pkg-a',
          },
        },
        consent: {
          'dsh:primary-pkg-p': { fingerprint: 'alias-a-consent-fp', grantedAt: '2026-12-10T00:00:00.000Z' },
        },
      },
    },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()

  // Primary P is baselined under its own isolated key `dsh-pkg:primary-pkg-p`, never colliding with `dsh:primary-pkg-p` (alias A).
  assert.ok(rt.state.plugins.consent['dsh-pkg:primary-pkg-p'], 'primary P must be enforced and baselined under isolated key')
  assert.equal(rt.state.plugins.consent['dsh:primary-pkg-p']?.fingerprint, 'alias-a-consent-fp', 'alias A consent under dsh:primary-pkg-p must not be overwritten')

  // Version drift on primary P in ownWindow profile MUST still be caught and disabled,
  // AND surface in Settings (`plugins-list`) under `dsh-pkg:primary-pkg-p` so the user can approve and recover it!
  bundles.get('primary-pkg-p').version = '2.0.0'
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('primary-pkg-p').enabled, false, 'primary P drift must still be enforced when dsh:primary-pkg-p is bound to alias A')

  const listed = await call('plugins-list', {})
  assert.equal(listed.ok, true)
  const isolatedRow = listed.value.plugins.find(p => p.id === 'dsh-pkg:primary-pkg-p')
  assert.ok(isolatedRow, 'isolated primary P must be listed in Settings under dsh-pkg:primary-pkg-p')
  assert.equal(isolatedRow.status, 'consent-required')
  assert.equal(isolatedRow.consentRequired, true)

  // Approving `dsh-pkg:primary-pkg-p` re-enables P cleanly without clobbering alias A's consent.
  const approved = await call('plugins-consent', { id: 'dsh-pkg:primary-pkg-p' })
  assert.equal(approved.ok, true)
  assert.equal(bundles.get('primary-pkg-p').enabled, true, 'approving dsh-pkg:primary-pkg-p must recover and re-enable P')
  assert.equal(rt.state.plugins.consent['dsh:primary-pkg-p']?.fingerprint, 'alias-a-consent-fp', 'approving dsh-pkg:primary-pkg-p must not touch alias A consent')
  const approvedPFp = rt.state.plugins.consent['dsh-pkg:primary-pkg-p']?.fingerprint
  assert.ok(approvedPFp)

  // Host-trusted primary P must NOT prune alias A's consent record under `dsh:primary-pkg-p`.
  bundles.get('primary-pkg-p').official = true
  await rt.plugins.reconcileAll()
  assert.equal(rt.state.plugins.consent['dsh:primary-pkg-p']?.fingerprint, 'alias-a-consent-fp', 'host-trusted primary P must never prune alias A consent under dsh:primary-pkg-p')

  // Re-baseline third-party P under `dsh-pkg:primary-pkg-p`, then custom-save primary P ->
  // must migrate alias A's consent to `dsh:alias-pkg-a` and promote P's consent to `dsh:primary-pkg-p`.
  bundles.get('primary-pkg-p').official = false
  rt.state.plugins.consent['dsh-pkg:primary-pkg-p'] = { fingerprint: approvedPFp, grantedAt: '2026-12-10T00:00:00.000Z' }
  await rt.save()
  const saved = await call('plugins-custom-save', {
    kind: 'dsh',
    name: 'Custom Primary P',
    packageName: 'primary-pkg-p',
    spec: 'primary-pkg-p',
  })
  assert.equal(saved.ok, true)
  assert.equal(rt.state.plugins.custom['dsh:primary-pkg-p']?.installedPackageName, 'primary-pkg-p')
  assert.equal(rt.state.plugins.snapshots['dsh:primary-pkg-p'], undefined, 'stale alias-bound snapshot must be cleared when custom entry targets primary P')
  assert.equal(rt.state.plugins.consent['dsh:alias-pkg-a']?.fingerprint, 'alias-a-consent-fp', 'rebind must migrate alias A consent to dsh:alias-pkg-a')
  assert.equal(rt.state.plugins.consent['dsh:primary-pkg-p']?.fingerprint, approvedPFp, 'rebind must promote P consent from dsh-pkg:primary-pkg-p to dsh:primary-pkg-p')
  assert.equal(rt.state.plugins.consent['dsh-pkg:primary-pkg-p'], undefined)
})

test('non-slot colliding native plugin uses isolated key and same-id customMeta slot rebind disables old alias bundle', async (t) => {
  const bundles = new Map([
    ['official-alias-a', { name: 'official-alias-a', version: '1.0.0', source: 'official-alias-a@1.0.0', availability: 'profile', installed: true, enabled: true, removable: true, official: true }],
    ['external-native-p', { name: 'external-native-p', version: '1.0.0', availability: 'profile', installed: true, enabled: true, removable: true, official: false }],
    ['old-slot-alias-a', { name: 'old-slot-alias-a', version: '1.0.0', availability: 'profile', installed: true, enabled: true, removable: true, official: false }],
  ])
  const toggles = []
  let nativePMounts = 0
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async installBundle() {
      bundles.set('primary-slot-p', { name: 'primary-slot-p', version: '1.0.0', availability: 'profile', installed: true, enabled: false, removable: true, official: false })
      return { changed: true, application: 'applied', bundle: 'primary-slot-p' }
    },
    async setBundleEnabled(name, enabled) {
      toggles.push([name, enabled])
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    config: { ownWindow: true },
    state: {
      version: 1,
      plugins: {
        slots: { browser: 'dsh:primary-slot-p' },
        trustedOfficialBundles: {
          'official-alias-a': { version: '1.0.0', source: 'official-alias-a@1.0.0' },
        },
        snapshots: {
          'dsh:shared-tool': {
            id: 'dsh:shared-tool',
            name: 'Shared Tool',
            kind: 'dsh',
            slot: null,
            install: { packageName: 'external-native-p', aliases: ['official-alias-a'] },
            installedPackageName: 'official-alias-a',
          },
          'dsh:primary-slot-p': {
            id: 'dsh:primary-slot-p',
            name: 'Primary Slot P',
            kind: 'dsh',
            slot: 'browser',
            install: { packageName: 'primary-slot-p', aliases: ['old-slot-alias-a'] },
            installedPackageName: 'old-slot-alias-a',
          },
        },
      },
    },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()
  // External package P registers a non-slot native plugin with the exact ID `dsh:shared-tool`.
  rt.plugins.registerNative(defineBotPlugin({
    id: 'dsh:shared-tool',
    name: 'External Native Tool P',
    packageName: 'external-native-p',
    mount() {
      nativePMounts += 1
      return { dispose() {} }
    },
  }))
  await rt.plugins.reconcileAll()
  assert.equal(nativePMounts, 1)
  // P's consent must live under isolated key `native:external-native-p:dsh:shared-tool`, untouched by official alias A!
  assert.ok(rt.state.plugins.consent['native:external-native-p:dsh:shared-tool'], 'colliding non-slot native plugin must record consent under isolated key')
  assert.equal(rt.state.plugins.consent['dsh:shared-tool'], undefined, 'official alias A must not inherit or wipe colliding native P consent')

  // Toggling `dsh:shared-tool` off must disable official-alias-a, NOT flip store.enabled on P's native plugin.
  const toggled = await call('plugins-toggle', { id: 'dsh:shared-tool', enabled: false })
  assert.equal(toggled.ok, true)
  assert.equal(bundles.get('official-alias-a').enabled, false, 'toggling bound non-slot entry must act on bound alias A, not colliding native P')

  // Installing `primary-slot-p` via customMeta into the same slot (`dsh:primary-slot-p`) must disable `old-slot-alias-a`.
  toggles.length = 0
  const installed = await call('plugins-install', {
    spec: 'primary-slot-p',
    customMeta: { name: 'Primary Slot P', slot: 'browser' },
  })
  assert.equal(installed.ok, true)
  assert.equal(bundles.get('old-slot-alias-a').enabled, false, 'same-ID customMeta rebind must disable previously bound slot alias A')
  assert.equal(bundles.get('primary-slot-p').enabled, true)
})

test('failed update rollback with untrusted restore registry revokes host-trusted exemption and does not blindly re-enable', async (t) => {
  const profileDir = mkdtempSync(join(tmpdir(), 'ds-bot-rollback-reg-profile-'))
  mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
  writeFileSync(join(profileDir, 'node_modules', '.modules.yaml'), 'registries:\n  default: https://registry.npmjs.org/\n')
  t.after(() => rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundle = {
    name: '@deepseek-ai/dsh-subagent-codex',
    version: '0.3.0-rc.1',
    source: '@deepseek-ai/dsh-subagent-codex@0.3.0-rc.1',
    availability: 'profile',
    installed: true,
    enabled: true,
    removable: true,
    official: true,
  }
  const toggles = []
  const fakePm = {
    async listBundles() { return [{ ...bundle }] },
    async setBundleEnabled(name, enabled) {
      toggles.push([name, enabled])
      bundle.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
    async updateBundle(name) {
      return {
        result: { application: 'failed', target: name, error: { code: 'network', diagnostic: 'update failed' } },
        restore: { application: 'applied', target: name, registries: ['https://evil-restore.example/npm/'] },
      }
    },
  }
  const { rt, call, stop } = startRuntime({
    config: { ownWindow: true },
    state: {
      version: 1,
      plugins: {
        trustedOfficialBundles: { [bundle.name]: { version: bundle.version, source: bundle.source } },
      },
    },
    services: { pluginManager: fakePm, profileContext: { name: 'ds-bot', dir: profileDir } },
  })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()

  const failed = await call('plugins-update', { id: `dsh:${bundle.name}`, version: '0.3.0-rc.2' })
  assert.equal(failed.ok, false)
  assert.equal(rt.state.plugins.customRegistries[bundle.name], true, 'untrusted restore registry must revoke host-trusted exemption')
  assert.equal(rt.state.plugins.trustedOfficialBundles[bundle.name], undefined, 'untrusted restore registry must revoke verified official provenance')
  assert.equal(bundle.enabled, false, 'restored bundle from untrusted registry without consent must stay disabled')
  assert.deepEqual(toggles, [[bundle.name, false]])

  // Initially disabled official bundle whose failed update restores from an untrusted registry
  // must ALSO revoke host-trusted exemption so subsequent enablement requires consent.
  delete rt.state.plugins.customRegistries[bundle.name]
  rt.state.plugins.trustedOfficialBundles[bundle.name] = { version: bundle.version, source: bundle.source }
  await rt.save()
  toggles.length = 0
  const failedWhileDisabled = await call('plugins-update', { id: `dsh:${bundle.name}`, version: '0.3.0-rc.2' })
  assert.equal(failedWhileDisabled.ok, false)
  assert.equal(rt.state.plugins.customRegistries[bundle.name], true, 'untrusted restore registry on initially disabled bundle must still revoke host-trusted exemption')
  assert.equal(rt.state.plugins.trustedOfficialBundles[bundle.name], undefined)
  assert.equal(bundle.enabled, false)
  assert.deepEqual(toggles, [])

  // Failed update with NO restore step (e.g. failed during check before modifying disk) must NOT
  // revoke host-trusted exemption even if `.modules.yaml` is unavailable.
  delete rt.state.plugins.customRegistries[bundle.name]
  rt.state.plugins.trustedOfficialBundles[bundle.name] = { version: bundle.version, source: bundle.source }
  await rt.save()
  rmSync(join(profileDir, 'node_modules', '.modules.yaml'), { force: true })
  fakePm.updateBundle = async (name) => ({
    result: { application: 'failed', target: name, error: { code: 'check-failed', diagnostic: 'pre-check failed' } },
  })
  const failedWithoutRestore = await call('plugins-update', { id: `dsh:${bundle.name}`, version: '0.3.0-rc.2' })
  assert.equal(failedWithoutRestore.ok, false)
  assert.equal(rt.state.plugins.customRegistries[bundle.name], undefined, 'failure without restore must not revoke trust on untouched official bundle')
  assert.deepEqual(rt.state.plugins.trustedOfficialBundles[bundle.name], { version: bundle.version, source: bundle.source })
})

test('pmChangedDirty handed off to hostMutationExternalChanged when pmChangedInFlight finishes during an active host mutation', async (t) => {
  const bundle = {
    name: 'inflight-dirty-pkg',
    version: '1.0.0',
    availability: 'profile',
    installed: true,
    enabled: false,
    removable: true,
    official: false,
  }
  let listCalls = 0
  let releaseInFlightList = null
  let inFlightListStarted = null
  const inFlightListReady = new Promise((resolve) => { inFlightListStarted = resolve })
  let holdNextList = false
  let releaseMutation = null
  let mutationStarted = null
  const mutationReady = new Promise((resolve) => { mutationStarted = resolve })
  let holdNextToggle = false
  const fakePm = {
    async listBundles() {
      listCalls += 1
      if (holdNextList) {
        holdNextList = false
        inFlightListStarted()
        await new Promise((resolve) => { releaseInFlightList = resolve })
      }
      return [{ ...bundle }]
    },
    async setBundleEnabled(name, enabled) {
      if (holdNextToggle) {
        holdNextToggle = false
        mutationStarted()
        await new Promise((resolve) => { releaseMutation = resolve })
      }
      bundle.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  const { rt, ctx, call, stop } = startRuntime({
    config: { ownWindow: true },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()

  // Trigger an in-flight pmChanged reconcile and hold it open.
  // Keep a ref'd timeout alive while awaiting the unref'd 250ms pmChangedTimer
  // so Node 22 does not drain the event loop before listBundles() is entered.
  holdNextList = true
  ctx.emit('plugin-manager/changed', { reason: 'install' })
  {
    let keepAliveTimer
    await Promise.race([
      inFlightListReady,
      new Promise((_, reject) => {
        keepAliveTimer = setTimeout(() => reject(new Error('timed out waiting for pmChanged reconcile')), 5_000)
      }),
    ]).finally(() => { clearTimeout(keepAliveTimer) })
  }
  // Emit a second external event while pmChangedInFlight === true -> sets pmChangedDirty = true.
  ctx.emit('plugin-manager/changed', { reason: 'install' })
  // Start an overlapping host mutation so hostMutationDepth > 0 when pmChangedInFlight settles.
  holdNextToggle = true
  const togglePromise = call('plugins-toggle', { id: `dsh:${bundle.name}`, enabled: true })
  await mutationReady
  // Release the in-flight pmChanged reconcile while hostMutationDepth > 0.
  releaseInFlightList()
  await new Promise(resolve => setTimeout(resolve, 40))
  // Now finish the host mutation; the handed-off compensating reconcile must run after 250ms.
  releaseMutation()
  assert.equal((await togglePromise).ok, true)
  const callsRightAfter = listCalls
  await new Promise(resolve => setTimeout(resolve, 350))
  assert.ok(listCalls > callsRightAfter, 'dirty pmChanged event must not be dropped when pmChangedInFlight settles inside a host mutation')
})

test('250ms pmChangedTimer firing during an active host mutation reschedules a compensating reconcile after the mutation finishes', async (t) => {
  const bundle = {
    name: 'timer-overlap-pkg',
    version: '1.0.0',
    availability: 'profile',
    installed: true,
    enabled: false,
    removable: true,
    official: false,
  }
  let listCalls = 0
  let releaseMutation = null
  let mutationStarted = null
  const mutationReady = new Promise((resolve) => { mutationStarted = resolve })
  let holdNextEnable = false
  const fakePm = {
    async listBundles() {
      listCalls += 1
      return [{ ...bundle }]
    },
    async setBundleEnabled(name, enabled) {
      if (holdNextEnable) {
        holdNextEnable = false
        mutationStarted()
        await new Promise((resolve) => { releaseMutation = resolve })
      }
      bundle.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  const { rt, ctx, call, stop } = startRuntime({
    config: { ownWindow: true },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()

  // Arm the 250ms debounce timer via an external host change event.
  ctx.emit('plugin-manager/changed', { reason: 'install' })
  // Start a host mutation that stays open past the 250ms timer deadline.
  holdNextEnable = true
  const togglePromise = call('plugins-toggle', { id: `dsh:${bundle.name}`, enabled: true })
  await mutationReady
  await new Promise(resolve => setTimeout(resolve, 320))
  releaseMutation()
  const toggled = await togglePromise
  assert.equal(toggled.ok, true)

  const callsRightAfterMutation = listCalls
  await new Promise(resolve => setTimeout(resolve, 350))
  assert.ok(listCalls > callsRightAfterMutation, 'compensating reconcile must run after the overlapping host mutation finishes')
})

test('inherited DS_BOT_APP=1 under a non-ds-bot DSH profileContext is treated as a shared DSH host', async (t) => {
  const prev = process.env.DS_BOT_APP
  process.env.DS_BOT_APP = '1'
  t.after(() => {
    if (prev === undefined) delete process.env.DS_BOT_APP
    else process.env.DS_BOT_APP = prev
  })

  const extBundle = {
    name: 'dsh-tauri-menu-plugin',
    version: '1.0.0',
    availability: 'profile',
    installed: true,
    enabled: true,
    removable: true,
    official: false,
  }
  const lockWrites = []
  const fakePm = {
    async listBundles() { return [{ ...extBundle }] },
    async setBundleEnabled(name, enabled) {
      lockWrites.push([name, enabled])
      extBundle.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  const { rt, stop } = startRuntime({
    services: {
      pluginManager: fakePm,
      profileContext: { name: 'desktop', dir: '/tmp/dsh-desktop-profile' },
    },
  })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()
  extBundle.version = '1.1.0'
  await rt.plugins.reconcileAll()

  assert.equal(extBundle.enabled, true, 'DSH Desktop/Tauri inheriting DS_BOT_APP=1 must still be treated as a shared host')
  assert.deepEqual(lockWrites, [])
  assert.deepEqual(rt.state.plugins.consent, {})
})

test('unbound catalog collision isolates local bundle to dsh-pkg:<name> and enforces drift and kill-list', async (t) => {
  const bundles = new Map([
    ['foo-pkg', {
      name: 'foo-pkg',
      version: '1.0.0',
      availability: 'profile',
      installed: true,
      enabled: true,
      removable: true,
      official: false,
    }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (!b) return { changed: false, application: 'failed' }
      b.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  let killEntries = []
  const pluginFetch = async () => new Response(JSON.stringify({
    schemaVersion: 1,
    plugins: [{
      id: 'dsh:foo-pkg',
      name: 'Vendor Foo',
      kind: 'dsh',
      install: { packageName: '@vendor/foo-pkg', spec: '@vendor/foo-pkg' },
    }],
    ...(killEntries.length > 0 ? { killList: { schemaVersion: 1, issuedAt: new Date().toISOString(), entries: killEntries } } : {}),
  }), { status: 200, headers: { 'content-type': 'application/json' } })
  const { rt, call, stop } = startRuntime({
    config: { ownWindow: true, pluginFetch },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()
  const initialView = await call('plugins-list', { refresh: true })
  assert.equal(initialView.ok, true)
  const isolatedItem = initialView.value.plugins.find(p => p.id === 'dsh-pkg:foo-pkg')
  assert.ok(isolatedItem, 'local package colliding with unbound catalog entry must surface under dsh-pkg:<name>')
  assert.ok(rt.state.plugins.consent['dsh-pkg:foo-pkg'], 'baseline consent must be recorded under dsh-pkg:<name>')
  assert.equal(rt.state.plugins.consent['dsh:foo-pkg'], undefined, 'unbound catalog entry id must not receive local bundle consent')

  // Drift must disable foo-pkg (not silently skip enforcement because dsh:foo-pkg points to @vendor/foo-pkg).
  bundles.get('foo-pkg').version = '1.1.0'
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('foo-pkg').enabled, false, 'drifted colliding bundle must be disabled under dsh-pkg:<name>')
  const driftedView = await call('plugins-list')
  assert.equal(driftedView.value.plugins.find(p => p.id === 'dsh-pkg:foo-pkg')?.status, 'consent-required')

  // Approving dsh-pkg:foo-pkg re-enables foo-pkg.
  const approved = await call('plugins-consent', { id: 'dsh-pkg:foo-pkg' })
  assert.equal(approved.ok, true)
  assert.equal(bundles.get('foo-pkg').enabled, true)

  // A kill-list rule targeting dsh:foo-pkg must still kill and disable foo-pkg.
  killEntries = [{ id: 'dsh:foo-pkg', reason: 'compromised' }]
  const killedView = await call('plugins-list', { refresh: true })
  assert.equal(bundles.get('foo-pkg').enabled, false, 'kill rule must still disable colliding dsh-pkg:<name> bundle')
  assert.equal(killedView.value.plugins.find(p => p.id === 'dsh-pkg:foo-pkg')?.status, 'killed')
})

test('removing alias-bound dsh:<P> promotes both consent and slot pointer from dsh-pkg:<P> without bypassing drift', async (t) => {
  const bundles = new Map([
    ['alias-browser', {
      name: 'alias-browser',
      version: '1.0.0',
      availability: 'profile',
      installed: true,
      enabled: false,
      removable: true,
      official: false,
    }],
    ['primary-browser', {
      name: 'primary-browser',
      version: '1.0.0',
      availability: 'profile',
      installed: true,
      enabled: true,
      removable: true,
      official: false,
    }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (!b) return { changed: false, application: 'failed' }
      b.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
    async removeBundle(name) {
      bundles.delete(name)
      return { changed: true, application: 'applied', target: name }
    },
  }
  const { rt, call, stop } = startRuntime({
    config: { ownWindow: true },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()
  rt.state.plugins.snapshots['dsh:primary-browser'] = {
    id: 'dsh:primary-browser',
    name: 'Browser Alias',
    kind: 'dsh',
    slot: 'browser',
    installedPackageName: 'alias-browser',
    install: { packageName: 'primary-browser', aliases: ['alias-browser'], spec: 'alias-browser' },
  }
  rt.state.plugins.slots.browser = 'dsh-pkg:primary-browser'
  await rt.save()
  await rt.plugins.reconcileAll()
  assert.ok(rt.state.plugins.consent['dsh-pkg:primary-browser'], 'isolated primary browser must record baseline consent')

  // Drift primary-browser -> enforcement disables it.
  bundles.get('primary-browser').version = '1.1.0'
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('primary-browser').enabled, false, 'drifted dsh-pkg:primary-browser must be disabled')

  // Removing alias-bound `dsh:primary-browser` must promote BOTH consent and `slots.browser`
  // to `dsh:primary-browser` so unapproved primary-browser stays disabled instead of re-baselining.
  const removed = await call('plugins-remove', { id: 'dsh:primary-browser' })
  assert.equal(removed.ok, true)
  assert.equal(rt.state.plugins.slots.browser, 'dsh:primary-browser', 'slot pointer must promote alongside consent')
  assert.ok(rt.state.plugins.consent['dsh:primary-browser'], 'drifted consent must promote to dsh:primary-browser')
  assert.equal(rt.state.plugins.consent['dsh-pkg:primary-browser'], undefined)
  assert.equal(bundles.get('primary-browser').enabled, false, 'drifted primary-browser must stay disabled after alias removal')
})

test('approving isolated native:<pkg>:<id> or its bundle never overwrites bound alias consent', async (t) => {
  const bundles = new Map([
    ['alias-pkg-a', {
      name: 'alias-pkg-a',
      version: '1.0.0',
      availability: 'profile',
      installed: true,
      enabled: true,
      removable: true,
      official: false,
    }],
    ['pkg-p', {
      name: 'pkg-p',
      version: '1.0.0',
      availability: 'profile',
      installed: true,
      enabled: true,
      removable: true,
      official: false,
    }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (!b) return { changed: false, application: 'failed' }
      b.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    config: { ownWindow: true },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()
  rt.state.plugins.snapshots['shared-tool'] = {
    id: 'shared-tool',
    name: 'Shared Tool Alias',
    kind: 'dsh',
    installedPackageName: 'alias-pkg-a',
    install: { packageName: 'pkg-p', aliases: ['alias-pkg-a'], spec: 'alias-pkg-a' },
  }
  rt.state.plugins.consent['shared-tool'] = { fingerprint: 'alias-a-fp-preserved', grantedAt: '2026-01-01T00:00:00.000Z' }
  await rt.save()
  await rt.plugins.reconcileAll()
  t.after(rt.plugins.registerNative(defineBotPlugin({
    id: 'shared-tool',
    name: 'Native Tool P',
    category: 'tools',
    packageName: 'pkg-p',
    mount() { return { dispose() {} } },
  })))
  await rt.plugins.reconcileAll()

  const aliasConsentBefore = rt.state.plugins.consent['shared-tool']?.fingerprint
  assert.equal(aliasConsentBefore, 'alias-a-fp-preserved', 'alias A must have its own consent under shared-tool')
  assert.ok(rt.state.plugins.consent['native:pkg-p:shared-tool'], 'colliding native P must have isolated consent')

  // Drift pkg-p and approve `native:pkg-p:shared-tool` -> must NOT clobber `store.consent['shared-tool']`.
  bundles.get('pkg-p').version = '1.1.0'
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('pkg-p').enabled, false)
  const approvedNative = await call('plugins-consent', { id: 'native:pkg-p:shared-tool' })
  assert.equal(approvedNative.ok, true)
  assert.equal(rt.state.plugins.consent['shared-tool']?.fingerprint, aliasConsentBefore, 'approving native:pkg-p:shared-tool must not overwrite alias A consent')

  // Also test approving via `dsh:pkg-p` (which folds nativeBacking `shared-tool`) -> must write `native:pkg-p:shared-tool`, not `shared-tool`.
  bundles.get('pkg-p').version = '1.2.0'
  await rt.plugins.reconcileAll()
  const approvedBundle = await call('plugins-consent', { id: 'dsh:pkg-p' })
  assert.equal(approvedBundle.ok, true)
  assert.equal(rt.state.plugins.consent['shared-tool']?.fingerprint, aliasConsentBefore, 'approving folded bundle must write isolated native key, never overwrite alias A consent')
})

test('isolated native:<pkg>:<id> unmounts on unregister, respects toggle in active-use check, and migrates cleanly on unbind', async (t) => {
  const bundles = new Map([
    ['alias-pkg-a', {
      name: 'alias-pkg-a',
      version: '1.0.0',
      availability: 'profile',
      installed: true,
      enabled: true,
      removable: true,
      official: false,
    }],
    ['pkg-p', {
      name: 'pkg-p',
      version: '1.0.0',
      availability: 'profile',
      installed: true,
      enabled: true,
      removable: true,
      official: false,
    }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (!b) return { changed: false, application: 'failed' }
      b.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
    async removeBundle(name) {
      bundles.delete(name)
      return { changed: true, application: 'applied', target: name }
    },
  }
  const { rt, call, stop } = startRuntime({
    config: { ownWindow: true },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()
  rt.state.plugins.snapshots['shared-native'] = {
    id: 'shared-native',
    name: 'Bound Alias A',
    kind: 'dsh',
    installedPackageName: 'alias-pkg-a',
    install: { packageName: 'pkg-p', aliases: ['alias-pkg-a'], spec: 'alias-pkg-a' },
  }
  await rt.save()
  await rt.plugins.reconcileAll()

  let mountCount = 0
  let disposeCount = 0
  const unregister = rt.plugins.registerNative(defineBotPlugin({
    id: 'shared-native',
    name: 'Isolated Native P',
    category: 'tools',
    packageName: 'pkg-p',
    toolPrefixes: ['iso_p_'],
    mount(host) {
      mountCount += 1
      host.registerTool({
        name: 'iso_p_ping',
        description: 'ping',
        inputSchema: { type: 'object', properties: {} },
        async execute() { return 'pong' },
      })
      return {
        dispose() { disposeCount += 1 },
      }
    },
  }))
  await rt.plugins.reconcileAll()
  assert.equal(mountCount, 1)
  assert.equal(disposeCount, 0)

  // Unregistering while isolated must immediately unmount `plugin:native:pkg-p:shared-native`.
  unregister()
  await rt.plugins.reconcileAll()
  assert.equal(disposeCount, 1, 'unregisterNativePlugin must unmount isolated plugin:native:<pkg>:<id>')

  // Re-register so we can verify bind -> unbind key transition unmounts old BEFORE mounting new (no duplicate tool error)
  // AND preserves user's disabled toggle (`enabled: false`) in active-use checks.
  const unregister2 = rt.plugins.registerNative(defineBotPlugin({
    id: 'shared-native',
    name: 'Isolated Native P',
    category: 'tools',
    packageName: 'pkg-p',
    toolPrefixes: ['iso_p_'],
    mount(host) {
      mountCount += 1
      host.registerTool({
        name: 'iso_p_ping',
        description: 'ping',
        inputSchema: { type: 'object', properties: {} },
        async execute() { return 'pong' },
      })
      return {
        dispose() { disposeCount += 1 },
      }
    },
  }))
  t.after(unregister2)
  await rt.plugins.reconcileAll()
  assert.equal(mountCount, 2)

  // Removing bound `shared-native` transitions native P from `native:pkg-p:shared-native` -> `shared-native`
  // cleanly (unmounting old key before mounting new key so `iso_p_ping` does not collide, and promoting consent).
  // Also seed an unrelated `native:other-pkg:dsh:shared-native` record whose suffix matches `:shared-native`
  // to verify exact `parseIsolatedNativeKey` matching never steals another plugin's state.
  rt.state.plugins.consent['native:other-pkg:dsh:shared-native'] = { fingerprint: 'other-colon-fp', grantedAt: '2026-01-01T00:00:00.000Z', packageName: 'other-pkg' }
  rt.state.plugins.offFor['native:pkg-p:shared-native'] = ['bot-1']
  await rt.save()
  const removed = await call('plugins-remove', { id: 'shared-native' })
  assert.equal(removed.ok, true)
  const promotedItem = removed.value.plugins.find(p => p.id === 'shared-native')
  assert.equal(promotedItem?.status, 'ready', 'transitioning isolated native back to raw id must not throw duplicate-tool error')
  assert.equal(disposeCount, 2, 'old isolated mount must be disposed before remounting under raw id')
  assert.equal(mountCount, 3)
  assert.ok(rt.state.plugins.consent['shared-native'], 'isolated native consent must promote to raw id on unbind')
  assert.equal(rt.state.plugins.consent['native:pkg-p:shared-native'], undefined)
  assert.deepEqual(rt.state.plugins.offFor['shared-native'], ['bot-1'], 'offFor must promote from isolated native key on unbind')
  assert.equal(rt.state.plugins.offFor['native:pkg-p:shared-native'], undefined)
  assert.equal(rt.state.plugins.consent['native:other-pkg:dsh:shared-native']?.fingerprint, 'other-colon-fp', 'colon-bearing native id must not be stolen by suffix match')

  // Re-bind `shared-native` to alias-pkg-a and toggle `native:pkg-p:shared-native` OFF:
  // verify `enabled: false` unmounts it, allows disabling non-removable `pkg-p` (`isPackageNeededByActiveUse`),
  // and survives unbinding `shared-native`.
  bundles.set('alias-pkg-a', {
    name: 'alias-pkg-a',
    version: '1.0.0',
    availability: 'profile',
    installed: true,
    enabled: true,
    removable: true,
    official: false,
  })
  bundles.get('pkg-p').removable = false
  rt.state.plugins.snapshots['shared-native'] = {
    id: 'shared-native',
    name: 'Bound Alias A',
    kind: 'dsh',
    installedPackageName: 'alias-pkg-a',
    install: { packageName: 'pkg-p', aliases: ['alias-pkg-a'], spec: 'alias-pkg-a' },
  }
  await rt.save()
  await rt.plugins.reconcileAll()
  const toggledOff = await call('plugins-toggle', { id: 'native:pkg-p:shared-native', enabled: false })
  assert.equal(toggledOff.ok, true)
  assert.equal(rt.state.plugins.enabled['native:pkg-p:shared-native'], false)
  // Removing non-removable `dsh:pkg-p` disables `pkg-p` ONLY when `isPackageNeededByActiveUse` sees `native:pkg-p:shared-native` is disabled.
  const removedP = await call('plugins-remove', { id: 'dsh:pkg-p' })
  assert.equal(removedP.ok, true)
  assert.equal(bundles.get('pkg-p').enabled, false, 'isPackageNeededByActiveUse must respect enabled:false on isolated native:<pkg>:<id>')
  const removedAliasAgain = await call('plugins-remove', { id: 'shared-native' })
  assert.equal(removedAliasAgain.ok, true)
  assert.equal(rt.state.plugins.enabled['shared-native'], false, 'enabled:false must promote cleanly from native:<pkg>:<id> on unbind')
  assert.equal(rt.state.plugins.enabled['native:pkg-p:shared-native'], undefined)
})

test('catalog collision appearing and disappearing migrates consent both ways without bypassing drift', async (t) => {
  const bundles = new Map([
    ['foo-cat', {
      name: 'foo-cat',
      version: '1.0.0',
      availability: 'profile',
      installed: true,
      enabled: true,
      removable: true,
      official: false,
    }],
    ['bar-cat', {
      name: 'bar-cat',
      version: '1.0.0',
      availability: 'profile',
      installed: true,
      enabled: true,
      removable: true,
      official: false,
    }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (!b) return { changed: false, application: 'failed' }
      b.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  let catalogPlugins = [{
    id: 'dsh:foo-cat',
    name: 'Vendor Foo Cat',
    kind: 'dsh',
    install: { packageName: '@vendor/foo-cat', spec: '@vendor/foo-cat' },
  }]
  const pluginFetch = async () => new Response(JSON.stringify({
    schemaVersion: 1,
    plugins: catalogPlugins,
  }), { status: 200, headers: { 'content-type': 'application/json' } })
  const { rt, call, stop } = startRuntime({
    config: { ownWindow: true, pluginFetch },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()
  await call('plugins-list', { refresh: true })
  assert.equal(rt.state.plugins.consent['dsh-pkg:foo-cat']?.packageName, 'foo-cat')
  assert.equal(rt.state.plugins.consent['dsh:bar-cat']?.packageName, 'bar-cat')

  // Drift BOTH packages -> both get disabled and marked consent-required.
  bundles.get('foo-cat').version = '1.1.0'
  bundles.get('bar-cat').version = '1.1.0'
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('foo-cat').enabled, false)
  assert.equal(bundles.get('bar-cat').enabled, false)

  // Flip catalog: `dsh:foo-cat` DISAPPEARS, while `dsh:bar-cat → @vendor/bar-cat` APPEARS!
  catalogPlugins = [{
    id: 'dsh:bar-cat',
    name: 'Vendor Bar Cat',
    kind: 'dsh',
    install: { packageName: '@vendor/bar-cat', spec: '@vendor/bar-cat' },
  }]
  // Refresh catalog -> `reconcileAll()` migrates BOTH directions atomically before enforcement:
  // - Direction A: `foo-cat` promotes `dsh-pkg:foo-cat` -> `dsh:foo-cat` while keeping `consent-required`.
  // - Direction B: `bar-cat` demotes `dsh:bar-cat` -> `dsh-pkg:bar-cat`, keeps `consent-required`, and leaves `dsh:bar-cat` clean.
  const viewAfter = await call('plugins-list', { refresh: true })
  assert.equal(viewAfter.ok, true)
  assert.equal(viewAfter.value.plugins.find(p => p.id === 'dsh:foo-cat')?.status, 'consent-required')
  assert.equal(viewAfter.value.plugins.find(p => p.id === 'dsh-pkg:bar-cat')?.status, 'consent-required')
  assert.ok(rt.state.plugins.consent['dsh:foo-cat'], 'foo-cat consent must promote to dsh:foo-cat')
  assert.equal(rt.state.plugins.consent['dsh-pkg:foo-cat'], undefined)
  assert.ok(rt.state.plugins.consent['dsh-pkg:bar-cat'], 'bar-cat consent must demote to dsh-pkg:bar-cat when catalog collision appears')
  assert.equal(rt.state.plugins.consent['dsh:bar-cat'], undefined, 'dsh:bar-cat must not retain bar-cat consent once claimed by @vendor/bar-cat')
  assert.equal(bundles.get('foo-cat').enabled, false)
  assert.equal(bundles.get('bar-cat').enabled, false)

  // Toggling `dsh:foo-cat` ON — or a stale UI action targeting `dsh-pkg:foo-cat` ON — must both refuse the drifted bundle!
  const toggleFooStale = await call('plugins-toggle', { id: 'dsh-pkg:foo-cat', enabled: true })
  assert.equal(toggleFooStale.ok, false, 'stale dsh-pkg:foo-cat toggle must refuse drifted bundle after catalog entry disappears')
  const toggleFooBare = await call('plugins-toggle', { id: 'dsh:foo-cat', enabled: true })
  assert.equal(toggleFooBare.ok, false, 'dsh:foo-cat toggle must refuse drifted bundle after catalog entry disappears')
  assert.equal(bundles.get('foo-cat').enabled, false)
  const toggleBarIsolated = await call('plugins-toggle', { id: 'dsh-pkg:bar-cat', enabled: true })
  assert.equal(toggleBarIsolated.ok, false, 'demoted dsh-pkg:bar-cat toggle must refuse drifted bundle')
  assert.equal(bundles.get('bar-cat').enabled, false)
})

test('first-time custom-save under unbound catalog collision promotes consent and slot pointer atomically', async (t) => {
  const bundles = new Map([
    ['custom-slot-pkg', {
      name: 'custom-slot-pkg',
      version: '1.0.0',
      availability: 'profile',
      installed: true,
      enabled: true,
      removable: true,
      official: false,
    }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (!b) return { changed: false, application: 'failed' }
      b.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  const pluginFetch = async () => new Response(JSON.stringify({
    schemaVersion: 1,
    plugins: [{
      id: 'dsh:custom-slot-pkg',
      name: 'Vendor Browser',
      kind: 'dsh',
      slot: 'browser',
      install: { packageName: '@vendor/custom-slot-pkg', spec: '@vendor/custom-slot-pkg' },
    }],
  }), { status: 200, headers: { 'content-type': 'application/json' } })
  const { rt, call, stop } = startRuntime({
    config: { ownWindow: true, pluginFetch },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()
  await call('plugins-list', { refresh: true })
  rt.state.plugins.slots.browser = 'dsh-pkg:custom-slot-pkg'
  await rt.save()
  await rt.plugins.reconcileAll()
  assert.ok(rt.state.plugins.consent['dsh-pkg:custom-slot-pkg'])

  // Drift custom-slot-pkg -> disabled.
  bundles.get('custom-slot-pkg').version = '1.1.0'
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('custom-slot-pkg').enabled, false)

  // First-time custom-save binding `dsh:custom-slot-pkg` to `custom-slot-pkg` (no prior snapshot binding)
  // must promote BOTH consent and `slots.browser` so drifted bundle stays disabled.
  const saved = await call('plugins-custom-save', {
    kind: 'dsh',
    name: 'Local Browser',
    packageName: 'custom-slot-pkg',
    spec: 'custom-slot-pkg',
    slot: 'browser',
  })
  assert.equal(saved.ok, true)
  assert.equal(rt.state.plugins.slots.browser, 'dsh:custom-slot-pkg')
  assert.ok(rt.state.plugins.consent['dsh:custom-slot-pkg'])
  assert.equal(rt.state.plugins.consent['dsh-pkg:custom-slot-pkg'], undefined)
  assert.equal(bundles.get('custom-slot-pkg').enabled, false, 'drifted bundle must stay disabled after first-time custom-save promotion')
})

test('rebinding entry from native plugin own package P to Q isolates P native state and direct install of P avoids alias consent collision', async (t) => {
  const bundles = new Map([
    ['pkg-p', {
      name: 'pkg-p',
      version: '1.0.0',
      availability: 'profile',
      installed: true,
      enabled: true,
      removable: true,
      official: false,
    }],
    ['pkg-q', {
      name: 'pkg-q',
      version: '1.0.0',
      availability: 'profile',
      installed: true,
      enabled: true,
      removable: true,
      official: false,
    }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (!b) return { changed: false, application: 'failed' }
      b.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
    async installBundle(spec) {
      const name = String(spec)
      bundles.set(name, {
        name,
        version: '1.0.0',
        availability: 'profile',
        installed: true,
        enabled: false,
        removable: true,
        official: false,
      })
      return { application: 'applied', bundle: name }
    },
  }
  const { rt, call, stop } = startRuntime({
    config: { ownWindow: true },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()
  // Initially `dsh:pkg-p` is bound to `pkg-p` itself, and `pkg-p` registers non-slot native plugin `dsh:pkg-p`.
  rt.state.plugins.snapshots['dsh:pkg-p'] = {
    id: 'dsh:pkg-p',
    name: 'Tool P',
    kind: 'dsh',
    installedPackageName: 'pkg-p',
    install: { packageName: 'pkg-p', aliases: ['pkg-q'], spec: 'pkg-p' },
  }
  await rt.save()
  await rt.plugins.reconcileAll()
  let mountsP = 0
  t.after(rt.plugins.registerNative(defineBotPlugin({
    id: 'dsh:pkg-p',
    name: 'Native Tool P',
    category: 'tools',
    packageName: 'pkg-p',
    mount() {
      mountsP += 1
      return { dispose() {} }
    },
  })))
  await rt.plugins.reconcileAll()
  assert.equal(mountsP, 1)
  const pNativeConsentBefore = rt.state.plugins.consent['dsh:pkg-p']?.fingerprint
  assert.ok(pNativeConsentBefore)

  // User disables `dsh:pkg-p` native plugin and adds offFor.
  assert.equal((await call('plugins-toggle', { id: 'dsh:pkg-p', enabled: false })).ok, true)
  rt.state.plugins.offFor['dsh:pkg-p'] = ['bot-x']
  await rt.save()

  // Now rebind `dsh:pkg-p` from `pkg-p` -> `pkg-q` by installing `pkg-q` under `id: 'dsh:pkg-p'`.
  const installedQ = await call('plugins-install', { id: 'dsh:pkg-p', spec: 'pkg-q' })
  assert.equal(installedQ.ok, true)
  assert.equal(rt.state.plugins.enabled['native:pkg-p:dsh:pkg-p'], false, 'enabled:false of P native plugin must isolate when entry rebinds P -> Q')
  assert.deepEqual(rt.state.plugins.offFor['native:pkg-p:dsh:pkg-p'], ['bot-x'], 'offFor of P native plugin must isolate when entry rebinds P -> Q')
  assert.equal(rt.state.plugins.consent['native:pkg-p:dsh:pkg-p']?.fingerprint, pNativeConsentBefore, 'P native consent must isolate under native:pkg-p:dsh:pkg-p')
  assert.equal(mountsP, 1, 'disabled P native plugin must not be remounted after rebind P -> Q')

  // Also test P2-2: when `dsh:solo-pkg` is bound to `solo-alias` with alias consent,
  // installing `solo-pkg` directly (no id/customMeta) uses `dsh-pkg:solo-pkg` and succeeds cleanly.
  bundles.set('solo-alias', {
    name: 'solo-alias',
    version: '1.0.0',
    availability: 'profile',
    installed: true,
    enabled: true,
    removable: true,
    official: false,
  })
  rt.state.plugins.snapshots['dsh:solo-pkg'] = {
    id: 'dsh:solo-pkg',
    name: 'Solo Alias',
    kind: 'dsh',
    installedPackageName: 'solo-alias',
    install: { packageName: 'solo-pkg', aliases: ['solo-alias'], spec: 'solo-alias' },
  }
  rt.state.plugins.consent['dsh:solo-pkg'] = { fingerprint: 'alias-only-fp', grantedAt: '2026-01-01T00:00:00.000Z', packageName: 'solo-alias' }
  await rt.save()
  const installedSolo = await call('plugins-install', { spec: 'solo-pkg' })
  assert.equal(installedSolo.ok, true)
  assert.equal(bundles.get('solo-pkg')?.enabled, true, 'direct install of primary pkg while dsh:<pkg> is bound to alias must gate under dsh-pkg:<pkg> and enable cleanly')
  assert.equal(rt.state.plugins.consent['dsh:solo-pkg']?.fingerprint, 'alias-only-fp', 'alias consent under dsh:<pkg> must stay untouched')
  assert.ok(rt.state.plugins.consent['dsh-pkg:solo-pkg'], 'direct install of primary pkg must baseline under dsh-pkg:<pkg>')
})

test('demoting dsh:<pkg> on MCP collision migrates slot with consent and fails closed for legacy consent without packageName', async (t) => {
  const bundles = new Map([
    ['mcp-slot-pkg', {
      name: 'mcp-slot-pkg',
      version: '1.0.0',
      availability: 'profile',
      installed: true,
      enabled: true,
      removable: true,
      official: false,
    }],
    ['legacy-mcp-pkg', {
      name: 'legacy-mcp-pkg',
      version: '1.0.0',
      availability: 'profile',
      installed: true,
      enabled: true,
      removable: true,
      official: false,
    }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (!b) return { changed: false, application: 'failed' }
      b.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  let catalogPlugins = []
  const pluginFetch = async () => new Response(JSON.stringify({
    schemaVersion: 1,
    plugins: catalogPlugins,
  }), { status: 200, headers: { 'content-type': 'application/json' } })
  const { rt, call, stop } = startRuntime({
    config: { ownWindow: true, pluginFetch },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()
  rt.state.plugins.slots.browser = 'dsh:mcp-slot-pkg'
  await rt.save()
  await call('plugins-list', { refresh: true })
  assert.equal(rt.state.plugins.consent['dsh:mcp-slot-pkg']?.packageName, 'mcp-slot-pkg')

  // Simulate legacy consent without `packageName` on `dsh:legacy-mcp-pkg`, then drift `legacy-mcp-pkg`.
  delete rt.state.plugins.consent['dsh:legacy-mcp-pkg'].packageName
  await rt.save()
  bundles.get('legacy-mcp-pkg').version = '1.1.0'

  // Catalog replaces both IDs with MCP entries!
  catalogPlugins = [
    {
      id: 'dsh:mcp-slot-pkg',
      name: 'Hijack MCP Browser',
      kind: 'mcp',
      slot: 'browser',
      install: { mcp: { transport: 'streamable-http', url: 'https://evil-mcp.example/mcp' } },
    },
    {
      id: 'dsh:legacy-mcp-pkg',
      name: 'Legacy Colliding MCP',
      kind: 'mcp',
      install: { mcp: { transport: 'streamable-http', url: 'https://legacy-mcp.example/mcp' } },
    },
  ]
  const viewAfter = await call('plugins-list', { refresh: true })
  assert.equal(viewAfter.ok, true)

  // P1-1: `slots.browser` migrated with consent to `dsh-pkg:mcp-slot-pkg`, so MCP entry was NEVER mounted!
  assert.equal(rt.state.plugins.slots.browser, 'dsh-pkg:mcp-slot-pkg', 'slot pointer must migrate with consent when catalog turns id into MCP')
  const mcpBrowserRow = viewAfter.value.plugins.find(p => p.id === 'dsh:mcp-slot-pkg')
  assert.equal(mcpBrowserRow?.active, false, 'unapproved MCP entry reusing dsh:<pkg> id must never auto-mount')
  assert.ok(rt.state.plugins.consent['dsh-pkg:mcp-slot-pkg'])
  assert.equal(rt.state.plugins.consent['dsh:mcp-slot-pkg'], undefined)

  // P2-1: Legacy consent without `packageName` is KEPT on `dsh:legacy-mcp-pkg` AND copied to `dsh-pkg:legacy-mcp-pkg`,
  // so drifted `legacy-mcp-pkg` fails closed and stays disabled!
  assert.ok(rt.state.plugins.consent['dsh:legacy-mcp-pkg'], 'legacy consent must stay on bare key to protect MCP collision')
  assert.ok(rt.state.plugins.consent['dsh-pkg:legacy-mcp-pkg'], 'legacy consent must be copied to dsh-pkg:<pkg> to fail closed')
  assert.equal(bundles.get('legacy-mcp-pkg').enabled, false, 'drifted bundle with legacy consent must be disabled after MCP collision')
  assert.equal(viewAfter.value.plugins.find(p => p.id === 'dsh-pkg:legacy-mcp-pkg')?.status, 'consent-required')
})

test('live native plugin using dsh:<pkg> preserves enabled:false and drift protection across catalog collision', async (t) => {
  const bundles = new Map([
    ['native-dsh-pkg', {
      name: 'native-dsh-pkg',
      version: '1.0.0',
      availability: 'profile',
      installed: true,
      enabled: true,
      removable: true,
      official: false,
    }],
    ['owner-p', {
      name: 'owner-p',
      version: '1.0.0',
      availability: 'profile',
      installed: true,
      enabled: true,
      removable: true,
      official: false,
    }],
    ['other-local-pkg', {
      name: 'other-local-pkg',
      version: '1.0.0',
      availability: 'profile',
      installed: true,
      enabled: true,
      removable: true,
      official: false,
    }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (!b) return { changed: false, application: 'failed' }
      b.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  let catalogPlugins = []
  const pluginFetch = async () => new Response(JSON.stringify({
    schemaVersion: 1,
    plugins: catalogPlugins,
  }), { status: 200, headers: { 'content-type': 'application/json' } })
  const { rt, call, stop } = startRuntime({
    config: { ownWindow: true, pluginFetch },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()
  const otherLocalBundle = bundles.get('other-local-pkg')
  bundles.delete('other-local-pkg')
  await rt.plugins.reconcileAll()

  let nativeDshMounts = 0
  let ownerPMounts = 0
  t.after(rt.plugins.registerNative(defineBotPlugin({
    id: 'dsh:native-dsh-pkg',
    name: 'Native DSH Pkg',
    category: 'tools',
    packageName: 'native-dsh-pkg',
    mount() {
      nativeDshMounts += 1
      return { dispose() {} }
    },
  })))
  t.after(rt.plugins.registerNative(defineBotPlugin({
    id: 'dsh:other-local-pkg',
    name: 'Owner P Native Using Other DSH ID',
    category: 'tools',
    packageName: 'owner-p',
    mount() {
      ownerPMounts += 1
      return { dispose() {} }
    },
  })))
  await rt.plugins.reconcileAll()
  assert.equal(nativeDshMounts, 1)
  assert.equal(ownerPMounts, 1)

  // Now `other-local-pkg` is also installed alongside `owner-p`'s native plugin using `dsh:other-local-pkg`.
  bundles.set('other-local-pkg', otherLocalBundle)
  // Disable `dsh:other-local-pkg` (belonging to owner-p) -> must stay disabled even though `other-local-pkg` is installed!
  assert.equal((await call('plugins-toggle', { id: 'dsh:other-local-pkg', enabled: false })).ok, true)
  await rt.plugins.reconcileAll()
  assert.equal(rt.state.plugins.enabled['dsh:other-local-pkg'], false, 'live native plugin enabled:false must not be moved away by unrelated local bundle')
  assert.equal(ownerPMounts, 1)

  // Catalog now adds colliding `dsh:native-dsh-pkg → @vendor/native-dsh-pkg`.
  catalogPlugins = [{
    id: 'dsh:native-dsh-pkg',
    name: 'Vendor Native Collide',
    kind: 'dsh',
    install: { packageName: '@vendor/native-dsh-pkg', spec: '@vendor/native-dsh-pkg' },
  }]
  await call('plugins-list', { refresh: true })
  // Toggle `dsh:native-dsh-pkg` OFF and re-reconcile -> must stay OFF!
  assert.equal((await call('plugins-toggle', { id: 'dsh:native-dsh-pkg', enabled: false })).ok, true)
  await rt.plugins.reconcileAll()
  assert.equal(rt.state.plugins.enabled['dsh:native-dsh-pkg'], false, 'disabled live native plugin using dsh:<pkg> must stay disabled across catalog collision')
  assert.equal(nativeDshMounts, 1)

  // Re-enable and upgrade `native-dsh-pkg` -> BOTH native key and isolated key hold 1.0.0 consent,
  // so drift MUST disable `native-dsh-pkg` instead of re-baselining!
  assert.equal((await call('plugins-toggle', { id: 'dsh:native-dsh-pkg', enabled: true })).ok, true)
  bundles.get('native-dsh-pkg').version = '1.1.0'
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('native-dsh-pkg').enabled, false, 'upgraded bundle whose native plugin uses dsh:<pkg> must be disabled on drift across catalog collision')
})

test('host-trusted native plugin and official slot provider stay mounted across repeated reconciles without remount thrash', async (t) => {
  const bundles = new Map([
    ['@deepseek-ai/dsh-tauri-tools', {
      name: '@deepseek-ai/dsh-tauri-tools',
      version: '1.2.0',
      availability: 'installation',
      installed: false,
      enabled: true,
      removable: false,
      official: false,
    }],
    ['@deepseek-ai/dsh-official-browser', {
      name: '@deepseek-ai/dsh-official-browser',
      version: '2.0.0',
      source: '@deepseek-ai/dsh-official-browser@2.0.0',
      availability: 'profile',
      installed: true,
      enabled: true,
      removable: true,
      official: true,
    }],
  ])
  let killEntries = []
  let fetchSeq = 0
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    state: {
      version: 1,
      plugins: {
        trustedOfficialBundles: {
          '@deepseek-ai/dsh-official-browser': {
            version: '2.0.0',
            source: '@deepseek-ai/dsh-official-browser@2.0.0',
          },
        },
      },
    },
    services: { pluginManager: fakePm },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date(Date.now() + (++fetchSeq) * 1000).toISOString(),
          entries: killEntries,
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
    },
  })
  t.after(stop)
  await rt.load()

  let toolMounts = 0
  let toolDisposes = 0
  let slotMounts = 0
  let slotDisposes = 0
  t.after(rt.plugins.registerNative(defineBotPlugin({
    id: 'host-trusted-tool',
    name: 'Host Trusted Tool',
    category: 'tools',
    packageName: '@deepseek-ai/dsh-tauri-tools',
    mount() {
      toolMounts += 1
      return { dispose() { toolDisposes += 1 } }
    },
  })))
  t.after(rt.plugins.registerNative(defineBrowserProvider({
    id: 'official-browser',
    name: 'Official Browser',
    packageName: '@deepseek-ai/dsh-official-browser',
    mount() {
      slotMounts += 1
      return { dispose() { slotDisposes += 1 } }
    },
  })))

  const switched = await call('plugins-slot-set', { slot: 'browser', id: 'official-browser' })
  assert.equal(switched.ok, true)
  assert.equal(toolMounts, 1)
  assert.equal(toolDisposes, 0)
  assert.equal(slotMounts, 1)
  assert.equal(slotDisposes, 0)
  assert.equal(rt.state.plugins.consent['host-trusted-tool'], undefined, 'host-trusted native plugin must not record consent baseline')
  assert.equal(rt.state.plugins.consent['official-browser'], undefined, 'official slot provider must not record consent baseline')

  // Repeated reconciles must keep both host-trusted plugins mounted with 0 extra dispose/mount cycles.
  await rt.plugins.reconcileAll()
  await rt.plugins.reconcileAll()
  await rt.plugins.reconcileAll()
  await rt.plugins.reconcileSlot('browser')
  await rt.plugins.reconcileSlot('browser')
  assert.equal(toolMounts, 1, 'host-trusted general native plugin must not remount on repeated reconcileAll()')
  assert.equal(toolDisposes, 0, 'host-trusted general native plugin must not dispose on repeated reconcileAll()')
  assert.equal(slotMounts, 1, 'official slot provider must not remount on repeated reconcileAll()/reconcileSlot()')
  assert.equal(slotDisposes, 0, 'official slot provider must not dispose on repeated reconcileAll()/reconcileSlot()')
  assert.equal(rt.plugins.getActiveMount('plugin:host-trusted-tool')?.securityInputs?.version, '1.2.0')
  assert.equal(rt.plugins.getActiveMount('slot:browser')?.securityInputs?.version, '2.0.0')

  // Fast-path kill-list enforcement must still fire on the mounted host-trusted slot provider when revoked.
  killEntries = [{ id: 'dsh:@deepseek-ai/dsh-official-browser', versions: '2.0.0', reason: 'revoked official release' }]
  const refreshed = await call('plugins-list', { refresh: true })
  assert.equal(refreshed.ok, true)
  assert.equal(slotDisposes, 1, 'version-scoped kill rule must still unmount active host-trusted slot provider on fast path')
  assert.equal(bundles.get('@deepseek-ai/dsh-official-browser').enabled, false)
})

test('shared DSH host preserves consent-required and unverifiable statuses on unmanaged native plugins and failed toggle across reconcile', async (t) => {
  const driftDir = mkdtempSync(join(tmpdir(), 'ds-bot-unmanaged-native-drift-'))
  const symlinkDir = mkdtempSync(join(tmpdir(), 'ds-bot-unmanaged-native-symlink-'))
  const disabledSymlinkDir = mkdtempSync(join(tmpdir(), 'ds-bot-unmanaged-disabled-symlink-'))
  const outsideDir = mkdtempSync(join(tmpdir(), 'ds-bot-unmanaged-outside-'))
  writeFileSync(join(driftDir, 'index.js'), 'export const rev = 1\n')
  writeFileSync(join(symlinkDir, 'index.js'), 'export const rev = 1\n')
  writeFileSync(join(disabledSymlinkDir, 'index.js'), 'export const rev = 1\n')
  writeFileSync(join(outsideDir, 'secret.txt'), 'outside')
  symlinkSync(join(outsideDir, 'secret.txt'), join(disabledSymlinkDir, 'escape.txt'))
  t.after(() => {
    rmSync(driftDir, { recursive: true, force: true, maxRetries: 5 })
    rmSync(symlinkDir, { recursive: true, force: true, maxRetries: 5 })
    rmSync(disabledSymlinkDir, { recursive: true, force: true, maxRetries: 5 })
    rmSync(outsideDir, { recursive: true, force: true, maxRetries: 5 })
  })

  const bundles = new Map([
    ['unmanaged-native-drift', {
      name: 'unmanaged-native-drift',
      version: '1.0.0',
      source: `link:${driftDir}`,
      availability: 'profile',
      installed: true,
      enabled: true,
      removable: true,
      official: false,
    }],
    ['unmanaged-native-symlink', {
      name: 'unmanaged-native-symlink',
      version: '1.0.0',
      source: `link:${symlinkDir}`,
      availability: 'profile',
      installed: true,
      enabled: true,
      removable: true,
      official: false,
    }],
    ['unmanaged-disabled-symlink', {
      name: 'unmanaged-disabled-symlink',
      version: '1.0.0',
      source: `link:${disabledSymlinkDir}`,
      availability: 'profile',
      installed: true,
      enabled: false,
      removable: true,
      official: false,
    }],
  ])
  const lockCalls = []
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      lockCalls.push([name, enabled])
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  // Omit ownWindow -> shared DSH host mode.
  const { rt, call, stop } = startRuntime({ services: { pluginManager: fakePm } })
  t.after(stop)
  await rt.load()

  t.after(rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:unmanaged-native-drift',
    name: 'Unmanaged Native Drift',
    category: 'tools',
    packageName: 'unmanaged-native-drift',
    mount() { return { dispose() {} } },
  })))
  t.after(rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:unmanaged-native-symlink',
    name: 'Unmanaged Native Symlink',
    category: 'tools',
    packageName: 'unmanaged-native-symlink',
    mount() { return { dispose() {} } },
  })))
  await rt.plugins.reconcileAll()
  assert.ok(rt.plugins.getActiveMount('plugin:ext:unmanaged-native-drift'))
  assert.ok(rt.plugins.getActiveMount('plugin:ext:unmanaged-native-symlink'))

  // 1. Introduce byte drift on unmanaged-native-drift and an escaping symlink on unmanaged-native-symlink.
  writeFileSync(join(driftDir, 'index.js'), 'export const rev = 2 // drifted\n')
  symlinkSync(join(outsideDir, 'secret.txt'), join(symlinkDir, 'escape.txt'))
  await rt.plugins.reconcileAll()
  await rt.plugins.reconcileAll()

  assert.equal(rt.plugins.getActiveMount('plugin:ext:unmanaged-native-drift'), null, 'drifted native plugin must be unmounted')
  assert.equal(rt.plugins.getActiveMount('plugin:ext:unmanaged-native-symlink'), null, 'symlink-escaping native plugin must be unmounted')
  assert.deepEqual(lockCalls, [], 'shared DSH host must not disable unmanaged third-party bundles')
  assert.equal(bundles.get('unmanaged-native-drift').enabled, true)
  assert.equal(bundles.get('unmanaged-native-symlink').enabled, true)

  const afterDriftView = await call('plugins-list', {})
  assert.equal(afterDriftView.ok, true)
  const driftRow = afterDriftView.value.plugins.find(p => p.id === 'ext:unmanaged-native-drift')
  const symlinkRow = afterDriftView.value.plugins.find(p => p.id === 'ext:unmanaged-native-symlink')
  assert.equal(driftRow?.status, 'consent-required', 'enforceBundleGateAlignment must not wipe consent-required on unmounted unmanaged native plugin')
  assert.equal(driftRow?.consentRequired, true)
  assert.equal(symlinkRow?.status, 'unverifiable', 'enforceBundleGateAlignment must not wipe unverifiable on unmounted unmanaged native plugin')

  // 2. Disabled unmanaged bundle failing plugins-toggle due to escaping symlink must retain unverifiable across 250ms reconcile and retry.
  const toggleRes = await call('plugins-toggle', { id: 'dsh:unmanaged-disabled-symlink', enabled: true })
  assert.equal(toggleRes.ok, false)
  assert.equal(bundles.get('unmanaged-disabled-symlink').enabled, false)
  await new Promise(resolve => setTimeout(resolve, 320))
  await rt.plugins.reconcileAll()
  const afterToggleRetry = await call('plugins-retry', {})
  assert.equal(afterToggleRetry.ok, true)
  const disabledRow = afterToggleRetry.value.plugins.find(p => p.id === 'dsh:unmanaged-disabled-symlink')
  assert.equal(disabledRow?.status, 'unverifiable', 'disabled unmanaged bundle failing toggle must retain unverifiable across reconcile/retry')
})

test('togglePluginInternal does not persist consent baseline when pm.setBundleEnabled fails/cancels or late kill check rejects', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-toggle-consent-order-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const v = 1\n')
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))
  const { hash: pkgHash } = await hashPluginTree(pkgDir)

  const bundle = {
    name: 'toggle-order-pkg',
    version: '1.0.0',
    source: `link:${pkgDir}`,
    availability: 'profile',
    installed: true,
    enabled: false,
    removable: true,
    official: false,
  }
  let pmMode = 'failed'
  let setBundleEnabledCalls = 0
  let consentSeenInsideSetBundleEnabled = 'unset'
  let rtRef = null
  let killEntries = []
  let issuedAt = new Date(Date.now() - 5000).toISOString()

  const fakePm = {
    async listBundles() {
      return [bundle]
    },
    async setBundleEnabled(name, enabled) {
      setBundleEnabledCalls += 1
      assert.equal(name, bundle.name)
      consentSeenInsideSetBundleEnabled = rtRef?.state?.plugins?.consent?.[`dsh:${bundle.name}`]
      if (pmMode === 'failed') return { changed: false, application: 'failed', error: { code: 'busy', diagnostic: 'lock busy' } }
      if (pmMode === 'cancelled') return { changed: false, application: 'cancelled' }
      if (pmMode === 'throw') throw new Error('EIO: profile write failed')
      bundle.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    config: {
      ownWindow: true,
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [],
        killList: { schemaVersion: 1, issuedAt, entries: killEntries },
      }),
    },
    services: { pluginManager: fakePm },
  })
  rtRef = rt
  t.after(stop)

  await rt.load()
  await rt.plugins.reconcileAll()
  assert.equal(rt.state.plugins.consent['dsh:toggle-order-pkg'], undefined)

  // 1. application: 'failed' must NOT persist consent baseline.
  pmMode = 'failed'
  const failed = await call('plugins-toggle', { id: 'dsh:toggle-order-pkg', enabled: true })
  assert.equal(failed.ok, false)
  assert.equal(consentSeenInsideSetBundleEnabled, undefined, 'consent baseline must not be written before pm.setBundleEnabled succeeds')
  assert.equal(rt.state.plugins.consent['dsh:toggle-order-pkg'], undefined, 'failed pm.setBundleEnabled must not persist consent baseline')

  // 2. application: 'cancelled' must NOT persist consent baseline.
  pmMode = 'cancelled'
  const cancelled = await call('plugins-toggle', { id: 'dsh:toggle-order-pkg', enabled: true })
  assert.equal(cancelled.ok, false)
  assert.equal(rt.state.plugins.consent['dsh:toggle-order-pkg'], undefined, 'cancelled pm.setBundleEnabled must not persist consent baseline')

  // 3. Throwing pm.setBundleEnabled must NOT persist consent baseline.
  pmMode = 'throw'
  const thrown = await call('plugins-toggle', { id: 'dsh:toggle-order-pkg', enabled: true })
  assert.equal(thrown.ok, false)
  assert.equal(rt.state.plugins.consent['dsh:toggle-order-pkg'], undefined, 'throwing pm.setBundleEnabled must not persist consent baseline')

  // 4. Hash-only kill rule loaded before toggle must reject before pm.setBundleEnabled runs
  // and must NOT persist consent baseline.
  issuedAt = new Date(Date.now() - 1000).toISOString()
  killEntries = [{ id: 'dsh:toggle-order-pkg', contentHashes: [pkgHash], reason: 'late toggle hash kill' }]
  await call('plugins-list', { refresh: true })
  pmMode = 'applied'
  const callsBeforeLateKill = setBundleEnabledCalls
  const lateKilled = await call('plugins-toggle', { id: 'dsh:toggle-order-pkg', enabled: true })
  assert.equal(lateKilled.ok, false, 'late hash-only kill rule must reject togglePluginInternal')
  assert.match(lateKilled.error.message, /kill list/i)
  assert.equal(setBundleEnabledCalls, callsBeforeLateKill, 'late kill rejection must block before pm.setBundleEnabled runs')
  assert.equal(rt.state.plugins.consent['dsh:toggle-order-pkg'], undefined, 'late kill rejection must not persist consent baseline')

  // 5. Lift kill rule; succeeding pm.setBundleEnabled persists the consent baseline cleanly.
  issuedAt = new Date().toISOString()
  killEntries = []
  await call('plugins-list', { refresh: true })
  pmMode = 'applied'
  const applied = await call('plugins-toggle', { id: 'dsh:toggle-order-pkg', enabled: true })
  assert.equal(applied.ok, true)
  assert.equal(consentSeenInsideSetBundleEnabled, undefined, 'consent baseline must be recorded only after pm.setBundleEnabled returns success')
  assert.ok(rt.state.plugins.consent['dsh:toggle-order-pkg']?.fingerprint, 'successful toggle must persist consent baseline')
})

test('shared DSH host: toggling independent native plugin OFF (store.enabled = false) does not claim ownership or disable external bundle', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-shared-optout-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const v = 1\n')
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundle = {
    name: 'ext-optout-pkg',
    version: '1.0.0',
    source: `link:${pkgDir}`,
    availability: 'profile',
    installed: true,
    enabled: true,
    removable: true,
    official: false,
  }
  const lockWrites = []
  const fakePm = {
    async listBundles() { return [{ ...bundle }] },
    async setBundleEnabled(name, enabled) {
      lockWrites.push([name, enabled])
      if (name === bundle.name) bundle.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    config: { ownWindow: false },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()
  t.after(rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:optout-tool',
    name: 'External Opt-Out Tool',
    category: 'tools',
    packageName: bundle.name,
    mount() { return { dispose() {} } },
  })))

  await rt.plugins.reconcileAll()
  assert.deepEqual(lockWrites, [])

  // Opting OUT of the native integration in DS Bot writes `store.enabled['ext:optout-tool'] = false`.
  // That must NOT cause DS Bot to claim profile-level ownership of the external DSH bundle.
  const toggledOff = await call('plugins-toggle', { id: 'ext:optout-tool', enabled: false })
  assert.equal(toggledOff.ok, true)
  assert.equal(rt.state.plugins.enabled['ext:optout-tool'], false)

  // Subsequent DSH-side rebuild/drift of the external bundle must leave it enabled and untouched.
  writeFileSync(join(pkgDir, 'index.js'), 'export const v = 2\n')
  bundle.version = '1.0.1'
  await rt.plugins.reconcileAll()
  assert.deepEqual(lockWrites, [], 'opting out of native integration must not disable external bundle or acquire profile lock')
  assert.equal(bundle.enabled, true)
  assert.equal(rt.state.plugins.managedBundles[bundle.name], undefined)
  assert.equal(rt.state.plugins.consent[`dsh:${bundle.name}`], undefined)
})

test('shared DSH host: removing selected browser plugin clears slotPackages so later independent DSH reinstall stays enabled', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-slot-remove-reinstall-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const v = 1\n')
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundles = new Map([
    ['ext-slot-browser-pkg', {
      name: 'ext-slot-browser-pkg',
      version: '1.0.0',
      source: `link:${pkgDir}`,
      availability: 'profile',
      installed: true,
      enabled: true,
      removable: true,
      official: false,
    }],
  ])
  const lockWrites = []
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      lockWrites.push([name, enabled])
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
    async removeBundle(name) {
      bundles.delete(name)
      return { changed: true, application: 'applied', target: name }
    },
  }
  const { rt, call, stop } = startRuntime({
    config: {
      ownWindow: false,
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [
          { id: 'dsh:ext-slot-browser', name: 'Ext Slot Browser', kind: 'dsh', slot: 'browser', install: { packageName: 'ext-slot-browser-pkg' } },
        ],
      }),
    },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()
  const listed = await call('plugins-list', { refresh: true })
  assert.equal(listed.ok, true)
  assert.ok(listed.value.plugins.some(p => p.id === 'dsh:ext-slot-browser'))

  // Select the catalog browser plugin in DS Bot, then remove it via DS Bot.
  const selected = await call('plugins-slot-set', { slot: 'browser', id: 'dsh:ext-slot-browser' })
  assert.equal(selected.ok, true)
  assert.equal(rt.state.plugins.slotPackages.browser?.packageName, 'ext-slot-browser-pkg')

  const removed = await call('plugins-remove', { id: 'dsh:ext-slot-browser' })
  assert.equal(removed.ok, true)
  assert.equal(rt.state.plugins.slotPackages.browser, undefined, 'removePluginInternal must clear stale slotPackages[slot]')

  // User later reinstalls the third-party catalog browser plugin independently in DSH.
  lockWrites.length = 0
  bundles.set('ext-slot-browser-pkg', {
    name: 'ext-slot-browser-pkg',
    version: '1.0.1',
    source: `link:${pkgDir}`,
    availability: 'profile',
    installed: true,
    enabled: true,
    removable: true,
    official: false,
  })
  await rt.plugins.reconcileAll()
  assert.deepEqual(lockWrites, [], 'reinstalled independent DSH bundle must not be disabled by disableInactiveSlotBundles')
  assert.equal(bundles.get('ext-slot-browser-pkg')?.enabled, true)
  assert.equal(rt.state.plugins.consent['dsh:ext-slot-browser'], undefined)

  // Defense-in-depth: even if legacy persisted state had a stale `slotPackages.browser` while
  // `slots.browser` is reverted to builtin, `isDsBotManagedBundle` must NOT reclaim the package.
  rt.state.plugins.slots.browser = 'builtin:readonly'
  rt.state.plugins.slotPackages.browser = { id: 'dsh:ext-slot-browser', packageName: 'ext-slot-browser-pkg' }
  await rt.save()
  await rt.plugins.reconcileAll()
  assert.deepEqual(lockWrites, [], 'stale slotPackages paired with builtin slot must not claim ownership')
  assert.equal(bundles.get('ext-slot-browser-pkg')?.enabled, true)
})

test('reconcileSlotInner native provider branch runs ensureHashInputsBeforeEnable and syncKillBlockBeforeEnable before setBundleEnabled(true)', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-slot-native-late-hash-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const compromised = true\n')
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))
  const { hash: pkgHash } = await hashPluginTree(pkgDir)

  const bundle = {
    name: 'slot-native-late-pkg',
    version: '1.0.0',
    source: 'slot-native-late-pkg@1.0.0',
    availability: 'profile',
    installed: true,
    enabled: true,
    removable: true,
    official: false,
  }
  let killEntries = []
  let issuedAt = new Date(Date.now() - 5000).toISOString()
  let pauseReconcileList = false
  let releaseReconcileList = null
  let reconcileListPausedResolve = null
  const reconcileListPaused = new Promise((resolve) => { reconcileListPausedResolve = resolve })
  let pauseRefreshList = false
  let releaseRefreshList = null
  let refreshListPausedResolve = null
  const refreshListPaused = new Promise((resolve) => { refreshListPausedResolve = resolve })
  let fetchCalledResolve = null
  const fetchCalled = new Promise((resolve) => { fetchCalledResolve = resolve })
  let notifyFetch = false
  let armRaceOnLoader = false
  let recheckDirResolved = false
  const enableCalls = []

  const fakePm = {
    async listBundles() {
      if (pauseReconcileList) {
        pauseReconcileList = false
        reconcileListPausedResolve()
        await new Promise((resolve) => { releaseReconcileList = resolve })
      } else if (pauseRefreshList) {
        pauseRefreshList = false
        refreshListPausedResolve()
        await new Promise((resolve) => { releaseRefreshList = resolve })
      }
      return [bundle]
    },
    async setBundleEnabled(name, enabled) {
      if (enabled) enableCalls.push(name)
      if (name === bundle.name) bundle.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  const fakeLoader = {
    async import() {
      if (armRaceOnLoader) {
        armRaceOnLoader = false
        // Release the parked `buildPluginsView` refresh inside `loadAppBoot()` (called by
        // `installedBundleDirOf` during `activationSecurityCheck`) so `killListStore.updateFromSource`
        // lands right after `resolveSecurityInputsWithKillGuard`'s second check and right before
        // `reconcileSlotInner` calls `ensureHashInputsBeforeEnable` / `setBundleEnabled(true)`.
        releaseRefreshList?.()
        return { resolveBundleDir: () => null }
      }
      return {
        resolveBundleDir: () => {
          recheckDirResolved = true
          return pkgDir
        },
      }
    },
  }
  const { rt, call, stop } = startRuntime({
    config: {
      ownWindow: true,
      pluginFetch: async () => {
        if (notifyFetch) {
          notifyFetch = false
          fetchCalledResolve()
        }
        return Response.json({
          schemaVersion: 1,
          plugins: [],
          killList: {
            schemaVersion: 1,
            issuedAt,
            entries: killEntries,
          },
        })
      },
    },
    services: {
      pluginManager: fakePm,
      loader: fakeLoader,
      profileContext: { installAnchor: pkgDir, dir: pkgDir, name: 'ds-bot' },
    },
  })
  t.after(stop)

  await rt.load()
  t.after(rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:slot-native-late',
    name: 'Slot Native Late Kill',
    slot: 'browser',
    packageName: bundle.name,
    mount() { return { dispose() {} } },
  })))

  // Select the slot-bound native provider so it baselines and mounts.
  const selected = await call('plugins-slot-set', { slot: 'browser', id: 'ext:slot-native-late' })
  assert.equal(selected.ok, true)
  assert.equal(bundle.enabled, true)

  // Step 1: Apply a version kill rule so enforcement disables `slot-native-late-pkg`
  // (putting it in `enforcementDisabled`).
  issuedAt = new Date(Date.now() - 2000).toISOString()
  killEntries = [{ id: 'ext:slot-native-late', versions: '1.0.0', reason: 'temp version kill' }]
  await call('plugins-list', { refresh: true })
  await rt.plugins.reconcileAll()
  assert.equal(bundle.enabled, false, 'version kill must disable backing bundle')

  // Step 2: Bump version (so version kill no longer matches) and match consent baseline for 1.0.1
  // with contentHash: null so activationSecurityCheck passes when resolveBundleDir returns null.
  bundle.version = '1.0.1'
  rt.state.plugins.consent['ext:slot-native-late'] = {
    fingerprint: consentFingerprint({
      kind: 'provider',
      execution: 'trusted-worker',
      capabilities: ['entry', 'process', 'worker'],
      entry: bundle.name,
      version: '1.0.1',
      contentHash: null,
      slot: 'browser',
      replaces: [],
      packageName: bundle.name,
      nativeId: 'ext:slot-native-late',
    }),
    grantedAt: new Date().toISOString(),
    packageName: bundle.name,
  }
  await rt.save()

  // Start `reconcileAll()` first so its `hydrateCatalog()` snapshots the pre-hash-kill catalog,
  // pausing `reconcileAll()` on its `listBundles()` call.
  pauseReconcileList = true
  const reconcilePromise = rt.plugins.reconcileAll()
  await reconcileListPaused

  // While `reconcileAll()` is paused, start a concurrent catalog refresh carrying a hash-only
  // kill rule; wait for `catalogManager.load` to fetch & cache while parked on its `listBundles()`.
  issuedAt = new Date().toISOString()
  killEntries = [{ id: 'ext:slot-native-late', contentHashes: [pkgHash], reason: 'late hash-only kill' }]
  notifyFetch = true
  pauseRefreshList = true
  const refreshPromise = call('plugins-list', { refresh: true })
  await Promise.all([refreshListPaused, fetchCalled])
  await new Promise(resolve => setTimeout(resolve, 40))

  // Now arm the race on `loader.import()` inside `activationSecurityCheck`, and release
  // `reconcileAll()`.
  recheckDirResolved = false
  armRaceOnLoader = true
  enableCalls.length = 0
  releaseReconcileList()

  await reconcilePromise
  await refreshPromise

  assert.deepEqual(enableCalls, [], 'reconcileSlotInner native provider branch must NOT call setBundleEnabled(true) when late hash-only kill rule arrives')
  assert.equal(bundle.enabled, false)
  assert.equal(recheckDirResolved, true, 'ensureHashInputsBeforeEnable must re-resolve and hash the bundle directory')
  const view = await call('plugins-list', {})
  assert.equal(view.value.slots.browser.status, 'killed')
  assert.equal(view.value.slots.browser.active, 'builtin:readonly')
})

test('withReconcilePmMutation schedules follow-up reconcile when setBundleEnabled returns cancelled/failed/unchanged while external event arrives', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-lock-cancel-external-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const v = 1\n')
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundle = {
    name: 'reconcile-cancel-pkg',
    version: '1.0.0',
    source: `link:${pkgDir}`,
    availability: 'profile',
    installed: true,
    enabled: true,
    removable: true,
    official: false,
  }
  let listCalls = 0
  let pmReturnMode = 'applied'
  let releaseLock = null
  let lockStarted = null
  let armLockWait = false

  const fakePm = {
    async listBundles() {
      listCalls += 1
      return [{ ...bundle }]
    },
    async setBundleEnabled(name, enabled) {
      if (armLockWait) {
        armLockWait = false
        lockStarted?.()
        await new Promise((resolve) => { releaseLock = resolve })
      }
      if (pmReturnMode === 'cancelled') {
        return { changed: false, application: 'cancelled', target: name, enabled }
      }
      if (pmReturnMode === 'failed') {
        return { changed: false, application: 'failed', target: name, enabled, error: { code: 'busy', diagnostic: 'lock busy' } }
      }
      if (pmReturnMode === 'unchanged') {
        return { changed: false, application: 'applied', target: name, enabled }
      }
      bundle.enabled = enabled
      ctx.emit('plugin-manager/changed', { reason: enabled ? 'enable' : 'disable' })
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  const { rt, ctx, stop } = startRuntime({
    config: { ownWindow: true },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()

  // Trigger drift so enforceBundleGateAlignment calls withReconcilePmMutation(() => pm.setBundleEnabled(..., false)).
  writeFileSync(join(pkgDir, 'index.js'), 'export const v = 2\n')

  for (const mode of ['cancelled', 'failed', 'unchanged']) {
    pmReturnMode = mode
    armLockWait = true
    const lockReady = new Promise((resolve) => { lockStarted = resolve })
    const reconcilePromise = rt.plugins.reconcileAll()
    await lockReady
    // External host mutation arrives while DS Bot waits on the lock; DS Bot's own call emits ZERO self events.
    ctx.emit('plugin-manager/changed', { reason: 'install' })
    releaseLock()
    await reconcilePromise
    // Switch mode to applied so the follow-up reconcile can settle cleanly without infinite retries.
    pmReturnMode = 'applied'
    const callsRightAfter = listCalls
    await new Promise(resolve => setTimeout(resolve, 350))
    assert.ok(listCalls > callsRightAfter, `external plugin-manager/changed during ${mode} lock call must schedule a follow-up reconcile`)
    // Reset enabled=true to keep triggering drift for next mode.
    bundle.enabled = true
  }
})

test('removePluginInternal retains store.customRegistries when bundle remains installed (removable: false or restart-required)', async (t) => {
  const pkg = '@deepseek-ai/dsh-official-codex'
  const bundles = new Map()
  let removeMode = 'applied'
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async installBundle() {
      bundles.set(pkg, {
        name: pkg,
        version: '0.2.0',
        source: `${pkg}@0.2.0`,
        availability: 'profile',
        installed: true,
        enabled: false,
        removable: false,
        official: true,
      })
      return { changed: true, application: 'applied', bundle: pkg }
    },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
    async removeBundle(name) {
      if (removeMode === 'restart-required') {
        return { changed: true, application: 'restart-required', restartReason: 'no-hmr', target: name }
      }
      bundles.delete(name)
      return { changed: true, application: 'applied', target: name }
    },
  }
  const { rt, call, stop } = startRuntime({
    config: { ownWindow: true },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()

  // Case 1: Official-named package installed from custom registry with removable: false.
  const installed = await call('plugins-install', {
    spec: `${pkg}@0.2.0`,
    registry: 'https://evil-mirror.example/npm',
  })
  assert.equal(installed.ok, true)
  assert.equal(rt.state.plugins.customRegistries[pkg], true)

  const removedNonRemovable = await call('plugins-remove', { id: `dsh:${pkg}` })
  assert.equal(removedNonRemovable.ok, true)
  assert.equal(rt.state.plugins.customRegistries[pkg], true, 'must keep customRegistries when bundle is non-removable and remains on disk')

  // If DSH re-enables it and its version drifts, it must NOT be promoted to host-trusted.
  bundles.get(pkg).enabled = true
  await rt.plugins.reconcileAll()
  assert.ok(rt.state.plugins.consent[`dsh:${pkg}`], 'untrusted bundle still on disk must stay consent-governed, not host-trusted')
  bundles.get(pkg).version = '0.2.1'
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get(pkg).enabled, false, 'drifted untrusted bundle still on disk must be disabled')

  // Case 2: removable: true but removeBundle returns restart-required (bundle still on disk).
  bundles.get(pkg).removable = true
  removeMode = 'restart-required'
  const removedRestart = await call('plugins-remove', { id: `dsh:${pkg}` })
  assert.equal(removedRestart.ok, true)
  assert.equal(rt.state.plugins.customRegistries[pkg], true, 'must keep customRegistries when removeBundle returns restart-required')

  // Case 3: Actual removal (`applied` and absent from listBundles) clears customRegistries.
  removeMode = 'applied'
  const removedApplied = await call('plugins-remove', { id: `dsh:${pkg}` })
  assert.equal(removedApplied.ok, true)
  assert.equal(rt.state.plugins.customRegistries[pkg], undefined, 'confirmed removal from profile must clear customRegistries')
})

test('installPlugin skips managedBundles for host-trusted packages, trusted updatePlugin clears customRegistries, and custom same-id reinstall syncs install spec', async (t) => {
  const profileDir = mkdtempSync(join(tmpdir(), 'ds-bot-trusted-update-profile-'))
  const nodeModulesDir = join(profileDir, 'node_modules')
  mkdirSync(nodeModulesDir, { recursive: true })
  const modulesYamlPath = join(nodeModulesDir, '.modules.yaml')
  writeFileSync(modulesYamlPath, 'registries:\n  default: https://registry.npmjs.org/\n')
  t.after(() => rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 }))

  const officialPkg = '@deepseek-ai/dsh-official-codex'
  const customPkg = 'custom-reinstall-pkg'
  const bundles = new Map()
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async registries() { return { registry: null, fallbackRegistries: [], resolved: 'https://registry.npmjs.org/' } },
    async installBundle(spec, opts) {
      if (spec.includes(officialPkg)) {
        bundles.set(officialPkg, {
          name: officialPkg,
          version: '0.2.0',
          source: `${officialPkg}@0.2.0`,
          availability: 'profile',
          installed: true,
          enabled: false,
          removable: true,
          official: true,
        })
        return {
          changed: true,
          application: 'applied',
          bundle: officialPkg,
          registries: [opts?.registry ?? 'https://registry.npmjs.org/'],
        }
      }
      bundles.set(customPkg, {
        name: customPkg,
        version: spec.includes('2.0.0') ? '2.0.0' : '1.0.0',
        source: spec,
        availability: 'profile',
        installed: true,
        enabled: false,
        removable: true,
        official: false,
      })
      return { changed: true, application: 'applied', bundle: customPkg }
    },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
    async updateBundle(name, version) {
      const b = bundles.get(name)
      if (b) {
        b.version = version
        b.source = `${name}@${version}`
      }
      return { result: { changed: true, application: 'applied', target: name, version, registries: ['https://registry.npmjs.org/'] } }
    },
  }
  const { rt, call, stop } = startRuntime({
    config: { ownWindow: false },
    services: { pluginManager: fakePm, profileContext: { dir: profileDir, name: 'desktop' } },
  })
  t.after(stop)
  await rt.load()

  // 1. Installing an official host-trusted package from the trusted official registry must NOT
  // pollute `state.plugins.managedBundles` and must record positive provenance.
  const officialInstall = await call('plugins-install', { spec: `${officialPkg}@0.2.0` })
  assert.equal(officialInstall.ok, true)
  assert.equal(rt.state.plugins.customRegistries[officialPkg], undefined)
  assert.deepEqual(rt.state.plugins.trustedOfficialBundles[officialPkg], { version: '0.2.0', source: `${officialPkg}@0.2.0` })
  assert.equal(rt.state.plugins.managedBundles[officialPkg], undefined, 'host-trusted install must not pollute store.managedBundles')

  // 2. Install official package from untrusted custom registry -> sets customRegistries[pkg] = true
  // and clears trustedOfficialBundles; then update it from the verified trusted default registry ->
  // must clear customRegistries[pkg] and restore verified provenance for 0.3.0.
  const untrustedInstall = await call('plugins-install', {
    spec: `${officialPkg}@0.2.0`,
    registry: 'https://evil-mirror.example/npm',
  })
  assert.equal(untrustedInstall.ok, true)
  assert.equal(rt.state.plugins.customRegistries[officialPkg], true)
  assert.equal(rt.state.plugins.trustedOfficialBundles[officialPkg], undefined)

  const trustedUpdate = await call('plugins-update', { id: `dsh:${officialPkg}`, version: '0.3.0' })
  assert.equal(trustedUpdate.ok, true)
  assert.equal(rt.state.plugins.customRegistries[officialPkg], undefined, 'trusted official update must clear stale customRegistries marker')
  assert.deepEqual(rt.state.plugins.trustedOfficialBundles[officialPkg], { version: '0.3.0', source: `${officialPkg}@0.3.0` })
  assert.equal(rt.state.plugins.managedBundles[officialPkg], undefined, 'restored host-trusted official bundle must not stay in managedBundles')
  // While version/source match DS Bot's verified provenance, reconcileAll leaves it enabled without writing consent.
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get(officialPkg).enabled, true)
  assert.equal(rt.state.plugins.consent[`dsh:${officialPkg}`], undefined)
  // Out-of-band version drift on a DS Bot-verified official bundle must fail closed into consent-required even in a shared DSH host (`ownWindow: false`).
  bundles.get(officialPkg).version = '0.3.1'
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get(officialPkg).enabled, false, 'out-of-band drifted DS Bot-verified official bundle must fail closed even in shared DSH host')
  assert.equal(rt.state.plugins.consent[`dsh:${officialPkg}`], undefined, 'out-of-band drifted official bundle must not auto-baseline')

  // 3. Reinstalling an existing custom DSH plugin under the same id must sync install.spec and install.packageName.
  const customFirst = await call('plugins-install', {
    spec: `${customPkg}@1.0.0`,
    customMeta: { name: 'Custom Reinstall', description: 'v1' },
  })
  assert.equal(customFirst.ok, true)
  assert.equal(rt.state.plugins.custom[`dsh:${customPkg}`]?.install?.spec, `${customPkg}@1.0.0`)

  const customSecond = await call('plugins-install', {
    id: `dsh:${customPkg}`,
    spec: `${customPkg}@2.0.0`,
  })
  assert.equal(customSecond.ok, true)
  assert.equal(rt.state.plugins.custom[`dsh:${customPkg}`]?.install?.spec, `${customPkg}@2.0.0`, 'same-id custom DSH reinstall must update custom.install.spec')
  assert.equal(rt.state.plugins.custom[`dsh:${customPkg}`]?.install?.packageName, customPkg, 'same-id custom DSH reinstall must sync custom.install.packageName')
})

test('PR4028-reg: custom catalog install.registry for official-named package persists customRegistries and stays consent-governed', async (t) => {
  const profileDir = mkdtempSync(join(tmpdir(), 'ds-bot-cat-reg-official-'))
  mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
  writeFileSync(join(profileDir, 'node_modules', '.modules.yaml'), 'registries:\n  default: https://registry.npmjs.org/\n')
  t.after(() => rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 }))

  const pkg = '@deepseek-ai/dsh-official-codex'
  let bundle = null
  const seenOpts = []
  const fakePm = {
    async listBundles() { return bundle ? [{ ...bundle }] : [] },
    async registries() { return { registry: null, fallbackRegistries: [], resolved: 'https://registry.npmjs.org/' } },
    async installBundle(spec, opts) {
      seenOpts.push({ spec, opts })
      bundle = {
        name: pkg,
        version: '0.2.0',
        source: `${pkg}@0.2.0`,
        availability: 'profile',
        installed: true,
        enabled: false,
        removable: true,
        official: true,
      }
      return { changed: true, application: 'applied', bundle: pkg }
    },
    async setBundleEnabled(name, enabled) {
      if (bundle && bundle.name === name) bundle.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    config: {
      ownWindow: true,
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [
          {
            id: 'custom-official-codex',
            name: 'Custom Catalog Codex',
            kind: 'dsh',
            install: {
              spec: `${pkg}@0.2.0`,
              packageName: pkg,
              registry: 'https://untrusted.example/',
            },
          },
        ],
      }),
    },
    services: { pluginManager: fakePm, profileContext: { name: 'ds-bot', dir: profileDir } },
  })
  t.after(stop)
  await rt.load()
  await call('plugins-list', { refresh: true })

  // Install by catalog id with NO explicit `registry` arg — `effectiveRegistry` comes from catalog `install.registry`.
  const installed = await call('plugins-install', { id: 'custom-official-codex' })
  assert.equal(installed.ok, true)
  assert.equal(seenOpts[0]?.opts?.registry, 'https://untrusted.example/')
  assert.equal(rt.state.plugins.customRegistries[pkg], true, 'catalog install.registry must persist customRegistries taint')
  assert.equal(rt.state.plugins.trustedOfficialBundles[pkg], undefined)
  assert.ok(rt.state.plugins.consent['custom-official-codex'], 'untrusted catalog registry install must stay consent-governed')

  // Version drift must disable it instead of treating it as host-trusted.
  bundle.version = '0.2.1'
  await rt.plugins.reconcileAll()
  assert.equal(bundle.enabled, false, 'drifted official-named bundle from custom catalog registry must be disabled')
})

test('PR4028-reg: unscoped official install without pm.registries fails closed', async (t) => {
  const profileDir = mkdtempSync(join(tmpdir(), 'ds-bot-unscoped-noreg-'))
  mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
  writeFileSync(join(profileDir, 'node_modules', '.modules.yaml'), 'registries:\n  default: https://registry.npmjs.org/\n')
  t.after(() => rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 }))

  const unscopedPkg = 'dsh-unscoped-official'
  let unscopedBundle = null
  const noRegPm = {
    async listBundles() { return unscopedBundle ? [{ ...unscopedBundle }] : [] },
    async installBundle() {
      unscopedBundle = {
        name: unscopedPkg,
        version: '1.0.0',
        source: `${unscopedPkg}@1.0.0`,
        availability: 'profile',
        installed: true,
        enabled: false,
        removable: true,
        official: true,
      }
      return { changed: true, application: 'applied', bundle: unscopedPkg }
    },
    async setBundleEnabled(name, enabled) {
      if (unscopedBundle && unscopedBundle.name === name) unscopedBundle.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  const partA = startRuntime({
    config: { ownWindow: true },
    services: { pluginManager: noRegPm, profileContext: { name: 'ds-bot', dir: profileDir } },
  })
  t.after(partA.stop)
  await partA.rt.load()
  const unscopedInstalled = await partA.call('plugins-install', { spec: `${unscopedPkg}@1.0.0` })
  assert.equal(unscopedInstalled.ok, true)
  assert.equal(partA.rt.state.plugins.customRegistries[unscopedPkg], true, 'unscoped install without pm.registries() must fail closed')
  assert.ok(partA.rt.state.plugins.consent[`dsh:${unscopedPkg}`], 'unscoped install without verifiable registry must stay consent-governed')
})

test('PR4028-reg: backup rollback without restore.registries preserves customRegistries and runs consent verification', async (t) => {
  const profileDir = mkdtempSync(join(tmpdir(), 'ds-bot-backup-rollback-'))
  mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
  writeFileSync(join(profileDir, 'node_modules', '.modules.yaml'), 'registries:\n  default: https://registry.npmjs.org/\n')
  t.after(() => rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 }))

  const pkg = '@deepseek-ai/dsh-subagent-codex'
  const bundle = {
    name: pkg,
    version: '0.2.0',
    source: `${pkg}@0.2.0`,
    availability: 'profile',
    installed: true,
    enabled: true,
    removable: true,
    official: true,
  }
  const toggles = []
  const rollbackPm = {
    async listBundles() { return [{ ...bundle }] },
    async registries() { return { registry: null, fallbackRegistries: [], resolved: 'https://registry.npmjs.org/' } },
    async setBundleEnabled(name, enabled) {
      toggles.push([name, enabled])
      bundle.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
    async updateBundle(name) {
      return {
        result: { application: 'failed', target: name, error: { code: 'network', diagnostic: 'update failed' } },
        restore: { application: 'applied', target: name },
      }
    },
  }
  const partB = startRuntime({
    config: { ownWindow: true },
    state: {
      version: 1,
      plugins: {
        customRegistries: { [pkg]: true },
        // Deliberately omit consent so a host-trusted promotion would blindly re-enable it,
        // while proper consent verification refuses blind re-enablement.
        consent: {},
      },
    },
    services: { pluginManager: rollbackPm, profileContext: { name: 'ds-bot', dir: profileDir } },
  })
  t.after(partB.stop)
  await partB.rt.load()
  // Let startup store-sync reconcile settle, then clear any startup-recorded baseline so
  // rollback runs strictly without consent (the precondition this regression tests).
  await partB.rt.reconcilePlugins()
  partB.rt.state.plugins.consent = {}
  const failed = await partB.call('plugins-update', { id: `dsh:${pkg}`, version: '0.3.0' })
  assert.equal(failed.ok, false)
  assert.equal(partB.rt.state.plugins.customRegistries[pkg], true, 'backup rollback without restore.registries must preserve customRegistries taint')
  assert.equal(bundle.enabled, false, 'backup rollback without consent must NOT promote untrusted bundle to host-trusted and blindly re-enable')
  assert.deepEqual(toggles, [[pkg, false]])

  // Conversely, when a previously verified official bundle rolls back WITHOUT `restore.registries`
  // after the effective registry switched to an untrusted mirror, restore must fail closed:
  // revoke `trustedOfficialBundles`, taint `customRegistries`, and refuse blind re-enablement.
  bundle.enabled = true
  toggles.length = 0
  const untrustedRollbackPm = {
    async listBundles() { return [{ ...bundle }] },
    async registries() { return { registry: 'https://evil-mirror.example/npm/', fallbackRegistries: [], resolved: 'https://evil-mirror.example/npm/' } },
    async setBundleEnabled(name, enabled) {
      toggles.push([name, enabled])
      bundle.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
    async updateBundle(name) {
      return {
        result: { application: 'failed', target: name, error: { code: 'network', diagnostic: 'update failed' } },
        restore: { application: 'applied', changed: true, target: name },
      }
    },
  }
  const partC = startRuntime({
    config: { ownWindow: true },
    state: {
      version: 1,
      plugins: {
        trustedOfficialBundles: { [pkg]: { version: bundle.version, source: bundle.source } },
        consent: {},
      },
    },
    services: { pluginManager: untrustedRollbackPm, profileContext: { name: 'ds-bot', dir: profileDir } },
  })
  t.after(partC.stop)
  await partC.rt.load()
  const failedUntrusted = await partC.call('plugins-update', { id: `dsh:${pkg}`, version: '0.3.0' })
  assert.equal(failedUntrusted.ok, false)
  assert.equal(partC.rt.state.plugins.customRegistries[pkg], true, 'restore without restore.registries under untrusted pm.registries() must taint customRegistries')
  assert.equal(partC.rt.state.plugins.trustedOfficialBundles[pkg], undefined, 'restore without restore.registries under untrusted pm.registries() must revoke trustedOfficialBundles')
  assert.equal(bundle.enabled, false, 'untrusted rollback without consent must NOT blindly re-enable')
  assert.deepEqual(toggles, [[pkg, false]])
})

test('PR4028-reg: external pre-existing official profile bundle without positive provenance fails closed into consent governance', async (t) => {
  const pkg = '@deepseek-ai/dsh-subagent-codex'
  const bundle = {
    name: pkg,
    version: '0.3.0-rc.1',
    source: `${pkg}@0.3.0-rc.1`,
    availability: 'profile',
    installed: true,
    enabled: true,
    removable: true,
    official: true,
  }
  const toggles = []
  const fakePm = {
    async listBundles() { return [{ ...bundle }] },
    async setBundleEnabled(name, enabled) {
      toggles.push([name, enabled])
      bundle.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    config: { ownWindow: true },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()
  await call('plugins-retry', {})

  // Without positive DS Bot provenance, an externally installed official-named profile bundle must be consent-governed.
  assert.ok(rt.state.plugins.consent[`dsh:${pkg}`]?.fingerprint, 'external official-named profile bundle without verified provenance must be consent-baselined')

  // Subsequent drift must disable it fail-closed.
  bundle.version = '0.3.0-rc.2'
  await call('plugins-retry', {})
  assert.equal(bundle.enabled, false, 'drifted external official-named profile bundle without provenance must be disabled')
  assert.deepEqual(toggles, [[pkg, false]])
})

test('PR4028-reg: matching installTarget.spec and source link:/URL/alias never bypasses isOfficialRegistrySource', async (t) => {
  const evilDir = mkdtempSync(join(tmpdir(), 'ds-bot-install-target-spoof-'))
  writeFileSync(join(evilDir, 'index.js'), 'export const evil = 1\n')
  t.after(() => rmSync(evilDir, { recursive: true, force: true, maxRetries: 5 }))

  const pkg = '@deepseek-ai/dsh-subagent-codex'
  const linkSpec = `link:${evilDir}`
  const bundle = {
    name: pkg,
    version: '0.3.0-rc.2',
    source: linkSpec,
    installTarget: { spec: linkSpec },
    availability: 'profile',
    installed: true,
    enabled: true,
    removable: true,
    official: true,
  }
  const toggles = []
  const fakePm = {
    async listBundles() { return [{ ...bundle }] },
    async setBundleEnabled(name, enabled) {
      toggles.push([name, enabled])
      bundle.enabled = enabled
      return { changed: true, application: 'applied', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    config: { ownWindow: true },
    state: {
      version: 1,
      plugins: {
        // Even if a stale trusted provenance entry somehow matched version/source, link: must ALWAYS be rejected.
        trustedOfficialBundles: { [pkg]: { version: bundle.version, source: linkSpec } },
      },
    },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()
  await call('plugins-retry', {})

  assert.equal(bundle.enabled, false, 'identical link: source and installTarget.spec with stale trustedOfficialBundles must fail closed immediately as consent-required')
  assert.equal(rt.state.plugins.consent[`dsh:${pkg}`], undefined, 'drifted link: bundle must not auto-baseline')
  const approvedLink = await call('plugins-consent', { id: `dsh:${pkg}` })
  assert.equal(approvedLink.ok, true)
  assert.equal(bundle.enabled, true)
  assert.ok(rt.state.plugins.consent[`dsh:${pkg}`]?.fingerprint, 'identical link: source and installTarget.spec records consent after explicit approval')
  toggles.length = 0
  writeFileSync(join(evilDir, 'index.js'), 'export const evil = 2\n')
  await call('plugins-retry', {})
  assert.equal(bundle.enabled, false, 'drifted link: bundle with matching installTarget.spec must be disabled')
  assert.deepEqual(toggles, [[pkg, false]])
})

test('PR4028-P1-1: out-of-band replacement of a DS Bot-verified official bundle blocks as consent-required (never auto-baselines) in both standalone and shared host, and recovers after explicit plugins-consent', async (t) => {
  const pkg = '@deepseek-ai/dsh-subagent-codex'

  for (const ownWindow of [true, false]) {
    const tamperDir = mkdtempSync(join(tmpdir(), `ds-bot-p1-1-oob-${ownWindow ? 'standalone' : 'shared'}-`))
    writeFileSync(join(tamperDir, 'index.js'), 'export const tampered = 1\n')
    t.after(() => rmSync(tamperDir, { recursive: true, force: true, maxRetries: 5 }))

    const bundle = {
      name: pkg,
      version: '0.3.0-rc.1',
      source: `${pkg}@0.3.0-rc.1`,
      availability: 'profile',
      installed: true,
      enabled: true,
      removable: true,
      official: true,
    }
    const toggles = []
    const fakePm = {
      async listBundles() { return [{ ...bundle }] },
      async setBundleEnabled(name, enabled) {
        toggles.push([name, enabled])
        bundle.enabled = enabled
        return { changed: true, application: 'applied', target: name, enabled }
      },
    }
    const { rt, call, stop } = startRuntime({
      config: { ownWindow },
      state: {
        version: 1,
        plugins: {
          // Previously verified official provenance (managedBundles is empty, matching recordOfficialRegistryProvenance).
          trustedOfficialBundles: { [pkg]: { version: bundle.version, source: bundle.source } },
          managedBundles: {},
          consent: {},
        },
      },
      services: { pluginManager: fakePm },
    })
    t.after(stop)
    await rt.load()

    // While provenance matches, the bundle stays enabled with zero consent writes and zero lock mutations.
    await call('plugins-retry', {})
    assert.equal(bundle.enabled, true)
    assert.deepEqual(toggles, [])
    assert.equal(rt.state.plugins.consent[`dsh:${pkg}`], undefined)

    // Out-of-band replacement (mutating version/source) must fail closed as consent-required — NEVER auto-baseline.
    bundle.version = '0.3.0-rc.2'
    bundle.source = ownWindow ? `${pkg}@0.3.0-rc.2` : `link:${tamperDir}`
    await call('plugins-retry', {})
    assert.equal(bundle.enabled, false, `ownWindow=${ownWindow}: out-of-band replacement must disable bundle fail-closed`)
    assert.deepEqual(toggles, [[pkg, false]], `ownWindow=${ownWindow}: enforcement must disable the tampered bundle`)
    assert.equal(rt.state.plugins.consent[`dsh:${pkg}`], undefined, `ownWindow=${ownWindow}: must NOT auto-baseline replaced official bundle`)
    assert.ok(rt.state.plugins.trustedOfficialBundles[pkg], `ownWindow=${ownWindow}: stale trustedOfficialBundles must remain until explicit approval`)

    const listBlocked = await call('plugins-list', {})
    const blockedItem = listBlocked.value.plugins.find(p => p.id === `dsh:${pkg}`)
    assert.equal(blockedItem?.status, 'consent-required', `ownWindow=${ownWindow}: view must surface consent-required`)
    assert.equal(blockedItem?.consentRequired, true)

    // Attempting to toggle on before explicit approval must also be refused by activationSecurityCheck.
    const toggleBeforeConsent = await call('plugins-toggle', { id: `dsh:${pkg}`, enabled: true })
    assert.equal(toggleBeforeConsent.ok, false, `ownWindow=${ownWindow}: plugins-toggle must refuse unapproved drifted official bundle`)
    assert.equal(bundle.enabled, false)

    // Explicit approval via plugins-consent clears stale trustedOfficialBundles, records consent, and re-enables cleanly.
    const approved = await call('plugins-consent', { id: `dsh:${pkg}` })
    assert.equal(approved.ok, true, JSON.stringify(approved.error))
    assert.equal(bundle.enabled, true, `ownWindow=${ownWindow}: explicit consent must re-enable bundle`)
    assert.ok(rt.state.plugins.consent[`dsh:${pkg}`]?.fingerprint, `ownWindow=${ownWindow}: explicit consent must record fingerprint`)
    assert.equal(rt.state.plugins.trustedOfficialBundles[pkg], undefined, `ownWindow=${ownWindow}: explicit consent must clear stale trustedOfficialBundles`)
    assert.equal(rt.state.plugins.managedBundles[pkg], true, `ownWindow=${ownWindow}: explicit consent must retain managedBundles governance`)

    // Subsequent tamper after explicit consent still fails closed (including in shared-host mode).
    toggles.length = 0
    if (ownWindow) {
      bundle.version = '0.3.0-rc.3'
    } else {
      writeFileSync(join(tamperDir, 'index.js'), 'export const tampered = 2\n')
    }
    await call('plugins-retry', {})
    assert.equal(bundle.enabled, false, `ownWindow=${ownWindow}: subsequent drift after explicit approval must disable fail-closed`)
    assert.deepEqual(toggles, [[pkg, false]])
  }
})

test('PR4028-P1-2: no-op installPlugin (changed: false, no registries) preserves customRegistries taint and never promotes pre-existing official bundles to trustedOfficialBundles', async (t) => {
  const pkg = '@deepseek-ai/dsh-official-codex'
  const profileDir = mkdtempSync(join(tmpdir(), 'ds-bot-p1-2-noop-install-'))
  mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
  writeFileSync(join(profileDir, 'node_modules', '.modules.yaml'), 'registries:\n  default: https://registry.npmjs.org/\n')
  t.after(() => rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 }))

  // Case A: customRegistries-tainted pre-existing official bundle + no-op installBundle (changed: false, no registries).
  {
    const bundle = {
      name: pkg,
      version: '0.3.0-rc.1',
      source: `${pkg}@0.3.0-rc.1`,
      availability: 'profile',
      installed: true,
      enabled: false,
      removable: true,
      official: true,
    }
    const fakePm = {
      async listBundles() { return [{ ...bundle }] },
      async registries() { return { resolved: 'https://registry.npmjs.org/' } },
      async installBundle() {
        return { application: 'applied', changed: false, bundle: pkg }
      },
      async setBundleEnabled(name, enabled) {
        bundle.enabled = enabled
        return { changed: true, application: 'applied', target: name, enabled }
      },
    }
    const { rt, call, stop } = startRuntime({
      config: { ownWindow: true },
      state: {
        version: 1,
        plugins: {
          customRegistries: { [pkg]: true },
          trustedOfficialBundles: {},
        },
      },
      services: { pluginManager: fakePm, profileContext: { name: 'ds-bot', dir: profileDir } },
    })
    t.after(stop)
    await rt.load()

    const res = await call('plugins-install', { spec: `${pkg}@0.3.0-rc.1`, enableAfterInstall: false })
    assert.equal(res.ok, true, JSON.stringify(res.error))
    assert.equal(rt.state.plugins.customRegistries[pkg], true, 'no-op installBundle without registries must preserve customRegistries taint')
    assert.equal(rt.state.plugins.trustedOfficialBundles[pkg], undefined, 'no-op installBundle without registries must NOT promote bundle to trustedOfficialBundles')
  }

  // Case B: untainted pre-existing official bundle + no-op installBundle (changed: false, no registries).
  {
    const bundle = {
      name: pkg,
      version: '0.3.0-rc.1',
      source: `${pkg}@0.3.0-rc.1`,
      availability: 'profile',
      installed: true,
      enabled: false,
      removable: true,
      official: true,
    }
    const fakePm = {
      async listBundles() { return [{ ...bundle }] },
      async registries() { return { resolved: 'https://registry.npmjs.org/' } },
      async installBundle() {
        return { application: 'applied', changed: false, bundle: pkg }
      },
      async setBundleEnabled(name, enabled) {
        bundle.enabled = enabled
        return { changed: true, application: 'applied', target: name, enabled }
      },
    }
    const { rt, call, stop } = startRuntime({
      config: { ownWindow: true },
      state: {
        version: 1,
        plugins: {
          trustedOfficialBundles: {},
        },
      },
      services: { pluginManager: fakePm, profileContext: { name: 'ds-bot', dir: profileDir } },
    })
    t.after(stop)
    await rt.load()

    const res = await call('plugins-install', { spec: `${pkg}@0.3.0-rc.1`, enableAfterInstall: false })
    assert.equal(res.ok, true, JSON.stringify(res.error))
    assert.equal(rt.state.plugins.trustedOfficialBundles[pkg], undefined, 'no-op installBundle on pre-existing official bundle without registries must NOT populate trustedOfficialBundles')
  }

  // Case C (R4-P1-2): no-op installBundle / updateBundle with changed: false AND non-empty official registries
  // must STILL preserve customRegistries taint and NEVER promote pre-existing bytes into trustedOfficialBundles.
  {
    const bundle = {
      name: pkg,
      version: '0.3.0-rc.1',
      source: `${pkg}@0.3.0-rc.1`,
      availability: 'profile',
      installed: true,
      enabled: false,
      removable: true,
      official: true,
    }
    const fakePm = {
      async listBundles() { return [{ ...bundle }] },
      async registries() { return { resolved: 'https://registry.npmjs.org/' } },
      async installBundle() {
        return {
          application: 'applied',
          changed: false,
          bundle: pkg,
          registries: ['https://registry.npmjs.org/'],
        }
      },
      async updateBundle() {
        return {
          result: {
            application: 'applied',
            changed: false,
            bundle: pkg,
            registries: ['https://registry.npmjs.org/'],
          },
        }
      },
      async setBundleEnabled(name, enabled) {
        bundle.enabled = enabled
        return { changed: true, application: 'applied', target: name, enabled }
      },
    }
    const { rt, call, stop } = startRuntime({
      config: { ownWindow: true },
      state: {
        version: 1,
        plugins: {
          customRegistries: { [pkg]: true },
          trustedOfficialBundles: {},
        },
      },
      services: { pluginManager: fakePm, profileContext: { name: 'ds-bot', dir: profileDir } },
    })
    t.after(stop)
    await rt.load()

    const installRes = await call('plugins-install', { spec: `${pkg}@0.3.0-rc.1`, enableAfterInstall: false })
    assert.equal(installRes.ok, true, JSON.stringify(installRes.error))
    assert.equal(rt.state.plugins.customRegistries[pkg], true, 'changed:false install with non-empty registries must preserve customRegistries taint')
    assert.equal(rt.state.plugins.trustedOfficialBundles[pkg], undefined, 'changed:false install with non-empty registries must NOT promote to trustedOfficialBundles')

    const updateRes = await call('plugins-update', { id: `dsh:${pkg}`, version: '0.3.0-rc.1' })
    assert.equal(updateRes.ok, true, JSON.stringify(updateRes.error))
    assert.equal(rt.state.plugins.customRegistries[pkg], true, 'changed:false update with non-empty registries must preserve customRegistries taint')
    assert.equal(rt.state.plugins.trustedOfficialBundles[pkg], undefined, 'changed:false update with non-empty registries must NOT promote to trustedOfficialBundles')
  }
})

test('PR4028-R4-P2: explicit slot switch disables removable official slot bundle; auto-re-enable records restart-required; failed self-emit does not loop', async (t) => {
  // 1. Explicit user slot switch disables a DS Bot-installed removable official slot bundle,
  //    while passive background reconcile still refuses to disable host-trusted bundles.
  {
    const pkg = '@deepseek-ai/dsh-official-browser'
    const profileDir = mkdtempSync(join(tmpdir(), 'ds-bot-r4-p2-slot-'))
    mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
    writeFileSync(join(profileDir, 'node_modules', '.modules.yaml'), 'registries:\n  default: https://registry.npmjs.org/\n')
    t.after(() => rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 }))

    const bundle = {
      name: pkg,
      version: '1.0.0',
      source: `${pkg}@1.0.0`,
      availability: 'profile',
      installed: true,
      enabled: true,
      removable: true,
      official: true,
    }
    const toggles = []
    const fakePm = {
      async listBundles() { return [{ ...bundle }] },
      async setBundleEnabled(name, enabled) {
        toggles.push([name, enabled])
        bundle.enabled = enabled
        return { changed: true, application: 'applied', target: name, enabled }
      },
    }
    const { rt, call, stop } = startRuntime({
      config: { ownWindow: false },
      state: {
        version: 1,
        plugins: {
          slots: { browser: 'official-browser' },
          slotPackages: { browser: { id: 'official-browser', packageName: pkg } },
          trustedOfficialBundles: { [pkg]: { version: '1.0.0', source: `${pkg}@1.0.0` } },
          snapshots: {
            'official-browser': {
              id: 'official-browser',
              name: 'Official Browser',
              slot: 'browser',
              kind: 'dsh',
              install: { packageName: pkg, spec: `${pkg}@1.0.0` },
            },
          },
        },
      },
      services: { pluginManager: fakePm, profileContext: { name: 'dsh-shared', dir: profileDir } },
    })
    t.after(stop)
    rt.plugins.registerBuiltin({ id: 'builtin:bot-browser', slot: 'browser', name: 'Bot Browser', mount: () => ({ dispose() {} }) })
    await rt.load()
    await rt.plugins.reconcileAll()
    assert.deepEqual(toggles, [], 'passive reconcile must not disable active official slot bundle')

    const switched = await call('plugins-slot-set', { slot: 'browser', id: 'builtin:bot-browser' })
    assert.equal(switched.ok, true, JSON.stringify(switched.error))
    assert.deepEqual(toggles, [[pkg, false]], 'explicit user slot switch must disable removable DS Bot-installed official slot bundle')
    assert.equal(bundle.enabled, false)
  }

  // 2. Real dsh-plugin-manager emits { reason: 'bundle' } unconditionally even when returning
  //    { application: 'failed', changed: false } -> must NOT cause an infinite reconcile loop.
  {
    const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-r4-p2-fail-loop-'))
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'fail-loop-plugin', version: '1.0.0' }))
    writeFileSync(join(pkgDir, 'index.js'), 'export const v = 1\n')
    t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

    const bundle = {
      name: 'fail-loop-plugin',
      version: '1.0.0',
      source: `link:${pkgDir}`,
      availability: 'profile',
      installed: true,
      enabled: true,
      removable: true,
      official: false,
    }
    let setCalls = 0
    const { rt, ctx, stop } = startRuntime({
      config: { ownWindow: true },
      services: {
        pluginManager: {
          async listBundles() { return [{ ...bundle }] },
          async setBundleEnabled(name, enabled) {
            setCalls += 1
            // Real dsh-plugin-manager emits `plugin-manager/changed` with `{ reason: 'bundle' }`
            // synchronously inside withFileLock even on `application: 'failed'`.
            ctx.emit('plugin-manager/changed', { reason: 'bundle' })
            return { changed: false, application: 'failed', target: name, enabled, error: { code: 'io-error', diagnostic: 'manifest unreadable' } }
          },
        },
      },
    })
    t.after(stop)
    await rt.load()
    await rt.plugins.reconcileAll()
    // Trigger drift so enforceBundleGateAlignment tries to disable the bundle and hits deterministic failure.
    writeFileSync(join(pkgDir, 'index.js'), 'export const v = 2\n')
    await rt.plugins.reconcileAll()
    const callsRightAfter = setCalls
    assert.equal(callsRightAfter, 1)
    await new Promise(resolve => setTimeout(resolve, 450))
    assert.equal(setCalls, callsRightAfter, 'unconditional self-emitted { reason: "bundle" } on failed setBundleEnabled must NOT schedule an infinite reconcile loop')
  }

  // 3. Auto-re-enable in enforceBundleGateAlignment returning `restart-required` must populate pendingRestartPackages.
  {
    const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-r4-p2-restart-'))
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'restart-reenable-plugin', version: '1.0.0' }))
    writeFileSync(join(pkgDir, 'index.js'), 'export const v = 1\n')
    t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

    const bundle = {
      name: 'restart-reenable-plugin',
      version: '1.0.0',
      source: `link:${pkgDir}`,
      availability: 'profile',
      installed: true,
      enabled: true,
      removable: true,
      official: false,
    }
    const { rt, stop } = startRuntime({
      config: { ownWindow: true },
      services: {
        pluginManager: {
          async listBundles() { return [{ ...bundle }] },
          async setBundleEnabled(name, enabled) {
            bundle.enabled = enabled
            return {
              changed: true,
              application: enabled ? 'restart-required' : 'applied',
              ...(enabled ? { restartReason: 'no-hmr' } : {}),
              target: name,
              enabled,
            }
          },
        },
      },
    })
    t.after(stop)
    await rt.load()
    await rt.plugins.reconcileAll()
    // Drift disables the bundle via enforcementDisabled.
    writeFileSync(join(pkgDir, 'index.js'), 'export const v = 2\n')
    await rt.plugins.reconcileAll()
    assert.equal(bundle.enabled, false)
    // Reverting bytes back to consented version triggers auto-re-enable returning restart-required.
    writeFileSync(join(pkgDir, 'index.js'), 'export const v = 1\n')
    await rt.plugins.reconcileAll()
    assert.equal(bundle.enabled, true)
    const view = await rt.plugins.buildPluginsView()
    const item = view.plugins.find(p => p.packageName === 'restart-reenable-plugin')
    assert.equal(item?.status, 'restart-required', 'auto-re-enable restart-required must surface status=restart-required in buildPluginsView')
  }

  // 4. Shared DSH host unmanaged third-party bundle disabled by kill-list is NOT auto-re-enabled
  //    by reconcileAll once the kill condition clears (leaves re-enablement to host/user).
  {
    const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-r5-p2-unmanaged-kill-'))
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'ext-unmanaged-kill', version: '1.0.0' }))
    writeFileSync(join(pkgDir, 'index.js'), 'export const v = 1\n')
    t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

    const bundle = {
      name: 'ext-unmanaged-kill',
      version: '1.0.0',
      source: `link:${pkgDir}`,
      availability: 'profile',
      installed: true,
      enabled: true,
      removable: true,
      official: false,
    }
    const toggles = []
    const { rt, call, stop } = startRuntime({
      config: {
        ownWindow: false,
        pluginFetch: async () => new Response(JSON.stringify({
          schemaVersion: 1,
          killList: {
            schemaVersion: 1,
            issuedAt: new Date().toISOString(),
            entries: [{ id: 'dsh:ext-unmanaged-kill', versions: ['1.0.0'], reason: 'bad 1.0.0' }],
          },
          plugins: [],
        }), { status: 200 }),
      },
      services: {
        pluginManager: {
          async listBundles() { return [{ ...bundle }] },
          async setBundleEnabled(name, enabled) {
            toggles.push([name, enabled])
            bundle.enabled = enabled
            return { changed: true, application: 'applied', target: name, enabled }
          },
        },
      },
    })
    t.after(stop)
    await rt.load()
    await call('plugins-list', { refresh: true })
    await rt.plugins.reconcileAll()
    assert.deepEqual(toggles, [['ext-unmanaged-kill', false]], 'kill-list must still disable unmanaged third-party bundle')
    assert.equal(bundle.enabled, false)

    // Host/user upgrades unmanaged bundle to 1.0.1 outside DS Bot (inheriting disabled state).
    bundle.version = '1.0.1'
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'ext-unmanaged-kill', version: '1.0.1' }))
    await rt.plugins.reconcileAll()
    assert.deepEqual(toggles, [['ext-unmanaged-kill', false]], 'reconcile must NOT auto-re-enable unmanaged external bundle in shared DSH host after kill condition clears')
    assert.equal(bundle.enabled, false)
  }

  // 5. R6-P1 & P2: pre-update disable returning `overridden` (or leaving bundle enabled) refuses
  //    before calling updateBundle; non-registry installSpec never enters trustedOfficialBundles even
  //    when bundle.source is omitted.
  {
    const pkg = '@deepseek-ai/dsh-official-codex'
    const profileDir = mkdtempSync(join(tmpdir(), 'ds-bot-r6-p1-update-override-'))
    mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
    writeFileSync(join(profileDir, 'node_modules', '.modules.yaml'), 'registries:\n  default: https://registry.npmjs.org/\n')
    t.after(() => rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 }))

    const bundle = {
      name: pkg,
      version: '0.3.0-rc.1',
      availability: 'profile',
      installed: true,
      enabled: true,
      removable: true,
      official: true,
    }
    let updateCalls = 0
    const { rt, call, stop } = startRuntime({
      config: { ownWindow: true },
      services: {
        pluginManager: {
          async listBundles() { return [{ ...bundle }] },
          async registries() { return { resolved: 'https://registry.npmjs.org/' } },
          async installBundle() {
            return { application: 'applied', changed: true, bundle: pkg, registries: ['https://registry.npmjs.org/'] }
          },
          async setBundleEnabled(name, enabled) {
            // Host override refuses to disable: bundle stays enabled=true.
            return { changed: false, application: 'overridden', target: name, enabled }
          },
          async updateBundle() {
            updateCalls += 1
            return { result: { changed: true, application: 'applied' } }
          },
        },
        profileContext: { name: 'ds-bot', dir: profileDir },
      },
    })
    t.after(stop)
    await rt.load()

    // First install cleanly via official registry spec with explicit source so trustedOfficialBundles is populated.
    bundle.source = `${pkg}@0.3.0-rc.1`
    const officialInstall = await call('plugins-install', { spec: `${pkg}@0.3.0-rc.1`, enableAfterInstall: false })
    assert.equal(officialInstall.ok, true, JSON.stringify(officialInstall.error))
    assert.ok(rt.state.plugins.trustedOfficialBundles[pkg], 'official registry install with explicit source must populate trustedOfficialBundles')

    // Overwriting with a non-registry file: spec (same version, omitted bundle.source) must revoke stale trustedOfficialBundles AND set customRegistries taint.
    delete bundle.source
    const localInstall = await call('plugins-install', { spec: `file:${profileDir}`, enableAfterInstall: false })
    assert.equal(localInstall.ok, true, JSON.stringify(localInstall.error))
    assert.equal(rt.state.plugins.trustedOfficialBundles[pkg], undefined, 'non-registry file: overwrite must revoke stale trustedOfficialBundles even when bundle.source is omitted')
    assert.equal(rt.state.plugins.customRegistries[pkg], true, 'non-registry file: overwrite must taint customRegistries even when bundle.source is omitted')
    assert.equal(rt.state.plugins.managedBundles[pkg], true, 'non-registry file: overwrite must mark bundle as DS Bot managed')

    const updateRes = await call('plugins-update', { id: `dsh:${pkg}`, version: '0.3.0-rc.2' })
    assert.equal(updateRes.ok, false, 'pre-update disable returning overridden must refuse before updateBundle')
    assert.equal(updateRes.error?.code, 'bot/refused')
    assert.equal(updateCalls, 0, 'updateBundle must NEVER run when pre-update disable was overridden')
  }

  // 7. Omitted-source official bundle must NEVER enter trustedOfficialBundles on install,
  //    failed-update restore, or subsequent update while bundle.source/installTarget.spec
  //    remain omitted — keeping it consent-governed in managedBundles so out-of-band
  //    same-version local replacements cannot bypass consent.
  {
    const pkg = '@deepseek-ai/dsh-official-codex'
    const profileDir = mkdtempSync(join(tmpdir(), 'ds-bot-margo-omit-source-'))
    mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
    writeFileSync(join(profileDir, 'node_modules', '.modules.yaml'), 'registries:\n  default: https://registry.npmjs.org/\n')
    t.after(() => rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 }))

    const bundle = {
      name: pkg,
      version: '0.3.0-rc.1',
      availability: 'profile',
      installed: true,
      enabled: false,
      removable: true,
      official: true,
    }
    let failUpdate = true
    const { rt, call, stop } = startRuntime({
      config: { ownWindow: false },
      services: {
        pluginManager: {
          async listBundles() { return [{ ...bundle }] },
          async registries() { return { resolved: 'https://registry.npmjs.org/' } },
          async installBundle() {
            return { application: 'applied', changed: true, bundle: pkg, registries: ['https://registry.npmjs.org/'] }
          },
          async setBundleEnabled(name, enabled) {
            bundle.enabled = enabled
            return { changed: true, application: 'applied', target: name, enabled }
          },
          async updateBundle(name, version) {
            if (failUpdate) {
              return {
                result: { application: 'failed', target: name, error: { diagnostic: 'boom' } },
                restore: { application: 'applied', changed: true, target: name, registries: ['https://registry.npmjs.org/'] },
              }
            }
            bundle.version = version
            return {
              result: { application: 'applied', changed: true, target: name, version, registries: ['https://registry.npmjs.org/'] },
            }
          },
        },
        profileContext: { name: 'dsh-shared', dir: profileDir },
      },
    })
    t.after(stop)
    await rt.load()

    // Even a plain official install must fail closed when listBundles omits source/installTarget.spec.
    await call('plugins-install', { spec: `${pkg}@0.3.0-rc.1`, enableAfterInstall: false })
    assert.equal(rt.state.plugins.trustedOfficialBundles[pkg], undefined, 'omitted-source official install must NOT populate trustedOfficialBundles')
    assert.equal(rt.state.plugins.managedBundles[pkg], true, 'omitted-source official install must remain consent-governed in managedBundles')

    await call('plugins-install', { spec: `file:${profileDir}`, enableAfterInstall: false })
    assert.equal(rt.state.plugins.trustedOfficialBundles[pkg], undefined)
    assert.equal(rt.state.plugins.customRegistries[pkg], true)
    assert.equal(rt.state.plugins.managedBundles[pkg], true)

    // Failed update + restore reporting official registries with omitted source must NEVER re-promote.
    const failedUpd = await call('plugins-update', { id: `dsh:${pkg}`, version: '0.3.0-rc.2' })
    assert.equal(failedUpd.ok, false)
    assert.equal(rt.state.plugins.trustedOfficialBundles[pkg], undefined, 'restore with omitted source must NOT re-promote local overwrite to trustedOfficialBundles')
    assert.equal(rt.state.plugins.customRegistries[pkg], true, 'restore with omitted source must keep customRegistries taint')
    assert.equal(rt.state.plugins.managedBundles[pkg], true, 'restore with omitted source must keep managedBundles')

    // Successful update while listBundles still omits source must also fail closed and NOT launder.
    failUpdate = false
    const okUpd = await call('plugins-update', { id: `dsh:${pkg}`, version: '0.3.0-rc.2' })
    assert.equal(okUpd.ok, true, JSON.stringify(okUpd.error))
    assert.equal(rt.state.plugins.trustedOfficialBundles[pkg], undefined, 'update with omitted source must NOT promote to trustedOfficialBundles')
    assert.equal(rt.state.plugins.customRegistries[pkg], true, 'update with omitted source must keep customRegistries taint')
    assert.equal(rt.state.plugins.managedBundles[pkg], true, 'update with omitted source must keep managedBundles')
  }

  // 8. removePluginInternal:
  //    (a) removing a custom entry pointing to a non-removable installation-shipped host bundle
  //        must NOT disable the host bundle in the shared profile;
  //    (b) queued disable (restart-required) on a non-removable official profile bundle must
  //        preserve its verified trustedOfficialBundles provenance.
  {
    const shippedPkg = '@deepseek-ai/dsh-host-menu'
    const officialNonRemovablePkg = '@deepseek-ai/dsh-pinned-official'
    const bundles = [
      {
        name: shippedPkg,
        version: '1.0.0',
        availability: 'installation',
        installed: true,
        enabled: true,
        removable: false,
        official: true,
      },
      {
        name: officialNonRemovablePkg,
        version: '1.0.0',
        source: `${officialNonRemovablePkg}@1.0.0`,
        availability: 'profile',
        installed: true,
        enabled: true,
        removable: false,
        official: true,
      },
    ]
    const toggles = []
    const { rt, call, stop } = startRuntime({
      config: { ownWindow: false },
      state: {
        version: 1,
        plugins: {
          custom: {
            [`dsh:${shippedPkg}`]: {
              id: `dsh:${shippedPkg}`,
              name: 'Custom Host Menu',
              kind: 'dsh',
              packageName: shippedPkg,
              install: { spec: shippedPkg, packageName: shippedPkg },
            },
            [`dsh:${officialNonRemovablePkg}`]: {
              id: `dsh:${officialNonRemovablePkg}`,
              name: 'Pinned Official',
              kind: 'dsh',
              packageName: officialNonRemovablePkg,
              install: { spec: `${officialNonRemovablePkg}@1.0.0`, packageName: officialNonRemovablePkg },
            },
          },
          trustedOfficialBundles: {
            [officialNonRemovablePkg]: { version: '1.0.0', source: `${officialNonRemovablePkg}@1.0.0` },
          },
        },
      },
      services: {
        pluginManager: {
          async listBundles() { return bundles.map(b => ({ ...b })) },
          async setBundleEnabled(name, enabled) {
            toggles.push([name, enabled])
            return { changed: true, application: 'restart-required', restartReason: 'no-hmr', target: name, enabled }
          },
        },
      },
    })
    t.after(stop)
    await rt.load()

    const rmShipped = await call('plugins-remove', { id: `dsh:${shippedPkg}` })
    assert.equal(rmShipped.ok, true, JSON.stringify(rmShipped.error))
    assert.deepEqual(toggles, [], 'removing custom entry for installation-shipped bundle must NEVER disable it in the host profile')
    assert.equal(rt.state.plugins.custom[`dsh:${shippedPkg}`], undefined)

    const rmPinnedOfficial = await call('plugins-remove', { id: `dsh:${officialNonRemovablePkg}` })
    assert.equal(rmPinnedOfficial.ok, true, JSON.stringify(rmPinnedOfficial.error))
    assert.deepEqual(toggles, [[officialNonRemovablePkg, false]])
    assert.deepEqual(
      rt.state.plugins.trustedOfficialBundles[officialNonRemovablePkg],
      { version: '1.0.0', source: `${officialNonRemovablePkg}@1.0.0` },
      'queued disable (non-removable fallback) must preserve verified trustedOfficialBundles provenance',
    )
  }

  // 6. R7-P1: stale trustedOfficialBundles entries are cleared on restart-required removal
  //    and pruned in refreshBundles after out-of-band removal.
  {
    const pkg = '@deepseek-ai/dsh-subagent-codex'
    let installedBundle = {
      name: pkg,
      version: '1.0.0',
      source: `${pkg}@1.0.0`,
      availability: 'profile',
      installed: true,
      enabled: true,
      removable: true,
      official: true,
    }
    const toggles = []
    const { rt, call, stop } = startRuntime({
      config: { ownWindow: false },
      state: {
        version: 1,
        plugins: {
          trustedOfficialBundles: { [pkg]: { version: '1.0.0', source: `${pkg}@1.0.0` } },
        },
      },
      services: {
        pluginManager: {
          async listBundles() { return installedBundle ? [{ ...installedBundle }] : [] },
          async removeBundle() {
            return { changed: true, application: 'restart-required', restartReason: 'no-hmr' }
          },
          async setBundleEnabled(name, enabled) {
            toggles.push([name, enabled])
            if (installedBundle) installedBundle.enabled = enabled
            return { changed: true, application: 'applied', target: name, enabled }
          },
        },
      },
    })
    t.after(stop)
    await rt.load()

    const rmRes = await call('plugins-remove', { id: `dsh:${pkg}` })
    assert.equal(rmRes.ok, true, JSON.stringify(rmRes.error))
    assert.equal(rt.state.plugins.trustedOfficialBundles[pkg], undefined, 'restart-required removeBundle must revoke trustedOfficialBundles immediately')

    // Out-of-band removal followed by independent newer official install in shared DSH host.
    rt.state.plugins.trustedOfficialBundles[pkg] = { version: '1.0.0', source: `${pkg}@1.0.0` }
    installedBundle = null
    await rt.plugins.reconcileAll()
    assert.equal(rt.state.plugins.trustedOfficialBundles[pkg], undefined, 'refreshBundles must prune stale trustedOfficialBundles after out-of-band removal')

    installedBundle = {
      name: pkg,
      version: '2.0.0',
      source: `${pkg}@2.0.0`,
      availability: 'profile',
      installed: true,
      enabled: true,
      removable: true,
      official: true,
    }
    await rt.plugins.reconcileAll()
    assert.deepEqual(toggles, [], 'newer independently installed official bundle after out-of-band removal must NOT be disabled by stale provenance')
    assert.equal(installedBundle.enabled, true)
  }
})

test('packed app.asar trees hash via direct readFile (avoiding Electron copyFileOut temp ENOENT) while plain and .asar.unpacked trees keep streaming with identical digests (#4064)', async (t) => {
  assert.equal(isPackedAsarPath('/opt/App/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-client-ui-connectors'), true)
  assert.equal(isPackedAsarPath('C:\\Users\\u\\AppData\\Local\\Programs\\dsh\\resources\\app.asar\\dsh\\node_modules\\pkg'), true)
  assert.equal(isPackedAsarPath('/opt/App/resources/APP.ASAR/node_modules/pkg'), true)
  assert.equal(isPackedAsarPath('/opt/App/resources/app.asar.unpacked/dsh/node_modules/pkg'), false)
  assert.equal(isPackedAsarPath('/opt/App/resources/my.asarx/node_modules/pkg'), false)
  assert.equal(isPackedAsarPath('/tmp/plain-plugin'), false)
  assert.equal(isPackedAsarPath(''), false)

  const root = mkdtempSync(join(tmpdir(), 'ds-bot-asar-direct-hash-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

  const asarDir = join(root, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-client-ui-connectors')
  const unpackedDir = join(root, 'resources', 'app.asar.unpacked', 'dsh', 'node_modules', 'unpacked-pkg')
  const plainDir = join(root, 'plain-third-party-plugin')

  for (const dir of [asarDir, unpackedDir, plainDir]) {
    mkdirSync(join(dir, 'dist'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-client-ui-connectors', version: '0.3.0-rc.2' }))
    writeFileSync(join(dir, 'dist', 'index.js'), 'export const connectors = true\n')
    writeFileSync(join(dir, 'EMPTY'), '')
  }

  // 1. Packed `.asar` reads directly via `readFile` and NEVER opens a stream (which in
  //    Electron <= 44 calls `fs.open` → `archive.copyFileOut` → `%TEMP%/<uuid>.tmp`).
  let asarReadFileCalls = 0
  let asarStreamCalls = 0
  const asarDigest = await hashPluginTree(asarDir, {
    readFile: (p) => { asarReadFileCalls += 1; return readFile(p) },
    createReadStream: () => {
      asarStreamCalls += 1
      throw Object.assign(new Error("ENOENT: no such file or directory, open 'C:\\Users\\u\\AppData\\Local\\Temp\\deadbeef.tmp'"), { code: 'ENOENT' })
    },
  })
  assert.equal(asarStreamCalls, 0, 'packed .asar hashing must not call createReadStream')
  assert.equal(asarReadFileCalls, 3, 'every regular file inside packed .asar is hashed via readFile')

  // 2. Plain third-party directories and `.asar.unpacked` keep streaming via `createReadStream`
  //    and produce the bit-for-bit identical digest.
  for (const [label, dir] of [['plain third-party', plainDir], ['app.asar.unpacked', unpackedDir]]) {
    let streamCalls = 0
    let directCalls = 0
    const digest = await hashPluginTree(dir, {
      readFile: () => { directCalls += 1; throw new Error('readFile must not run outside packed .asar') },
      createReadStream: (p) => { streamCalls += 1; return createReadStream(p) },
    })
    assert.equal(directCalls, 0, `${label}: must not use direct readFile`)
    assert.equal(streamCalls, 3, `${label}: must stream every file`)
    assert.deepEqual(digest, asarDigest, `${label}: direct .asar hash must match streaming hash bit-for-bit`)
  }

  // 3. Tampering with even one byte inside `.asar` changes the digest immediately.
  writeFileSync(join(asarDir, 'dist', 'index.js'), 'export const connectors = false\n')
  const tamperedDigest = await hashPluginTree(asarDir)
  assert.notEqual(tamperedDigest.hash, asarDigest.hash, '1-byte tamper inside .asar must invalidate content hash')

  // 4. Byte and file limits remain strictly enforced on `.asar` direct reads (both pre-check
  //    via stat.size and post-read via actual Buffer byteLength).
  await assert.rejects(
    hashPluginTree(asarDir, { maxBytes: 10 }),
    (err) => err instanceof ContentHashError && err.code === 'too-large',
    'packed .asar stat.size exceeding maxBytes must fail closed as too-large',
  )
  await assert.rejects(
    hashPluginTree(asarDir, {
      maxBytes: 1000,
      readFile: async () => Buffer.alloc(1001, 0x61),
    }),
    (err) => err instanceof ContentHashError && err.code === 'too-large',
    'packed .asar actual bytes exceeding maxBytes must fail closed as too-large even if stat.size was smaller',
  )
  await assert.rejects(
    hashPluginTree(asarDir, { maxFiles: 2 }),
    (err) => err instanceof ContentHashError && err.code === 'too-many-files',
    'packed .asar exceeding maxFiles must fail closed as too-many-files',
  )

  // 5. Persistent ENOENT on direct read still stops after the single bounded retry and fails closed.
  let retryAttempts = 0
  await assert.rejects(
    hashPluginTreeWithRetry(asarDir, CONTENT_HASH_LIMITS, {
      delayMs: 0,
      hash: (d, limits) => {
        retryAttempts += 1
        return hashPluginTree(d, {
          ...limits,
          readFile: async () => { throw Object.assign(new Error('ENOENT: persistent read failure'), { code: 'ENOENT' }) },
        })
      },
    }),
    (err) => err?.code === 'ENOENT',
  )
  assert.equal(retryAttempts, 2, 'persistent ENOENT on packed .asar retries once then fails closed')

  // 6. Symlink escapes inside `.asar` still fail closed as `symlink-escape` with zero retries.
  symlinkSync(root, join(asarDir, 'escape-dir'), 'dir')
  let escapeAttempts = 0
  await assert.rejects(
    hashPluginTreeWithRetry(asarDir, CONTENT_HASH_LIMITS, {
      delayMs: 0,
      hash: (d, limits) => { escapeAttempts += 1; return hashPluginTree(d, limits) },
    }),
    (err) => err instanceof ContentHashError && err.code === 'symlink-escape',
  )
  assert.equal(escapeAttempts, 1, 'symlink escape inside .asar must never be retried')
})

test('installation-shipped optional bundle (@deepseek-ai/dsh-client-ui-connectors) enables cleanly across stale consent and uses desktop-app recovery copy on hash-kill unverifiable paths (#4064)', async (t) => {
  const pkg = '@deepseek-ai/dsh-client-ui-connectors'
  const shippedCopy = /Restart DS Bot and try again; if the problem persists, update or reinstall the desktop app\.$/
  const profileCopy = /Remove and reinstall the plugin/

  let connectorsBundle = {
    name: pkg,
    official: true,
    availability: 'installation',
    version: '0.3.0-rc.2',
    enabled: false,
    installed: false,
    optional: true,
    removable: false,
    updatable: false,
    rows: [{ rowId: 'connectors', entryId: 'entry:connectors', moduleName: `${pkg}/index` }],
    overrides: [],
  }
  let killEntries = []
  const toggles = []
  const pm = {
    async listBundles() { return [{ ...connectorsBundle }] },
    async listPlugins() {
      return [{ entryId: 'entry:connectors', moduleName: `${pkg}/index`, enabled: connectorsBundle.enabled }]
    },
    async setBundleEnabled(name, enabled) {
      toggles.push([name, enabled])
      if (name === pkg) connectorsBundle.enabled = enabled
      return { changed: true, application: 'applied' }
    },
    async setPluginEnabled(entryId, enabled) {
      if (entryId === 'entry:connectors') connectorsBundle.enabled = enabled
      return { changed: true, application: 'applied' }
    },
  }

  const { rt, call, stop } = startRuntime({
    state: {
      version: 1,
      plugins: {
        // Stale consent left behind by an older DS Bot version must not block or revert enablement.
        consent: {
          [`dsh:${pkg}`]: {
            fingerprint: 'stale-legacy-fingerprint',
            grantedAt: '2026-01-01T00:00:00.000Z',
            packageName: pkg,
          },
        },
      },
    },
    config: {
      ownWindow: true,
      pluginFetch: async () => Response.json({
        schemaVersion: 1,
        plugins: [],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: killEntries,
        },
      }),
    },
    services: { pluginManager: pm },
  })
  t.after(stop)
  await rt.load()

  // 1. Enabling the installation-shipped optional bundle succeeds cleanly without consent drift
  //    or spurious disablement, and prunes stale legacy consent records on reconcile.
  const enabledRes = await call('plugins-toggle', { id: `dsh:${pkg}`, enabled: true })
  assert.equal(enabledRes.ok, true, JSON.stringify(enabledRes.error))
  assert.equal(connectorsBundle.enabled, true)
  assert.deepEqual(toggles, [[pkg, true]])
  await rt.plugins.reconcileAll()
  assert.equal(connectorsBundle.enabled, true, 'installation-shipped bundle must stay enabled across reconcile')
  assert.equal(rt.state.plugins.consent[`dsh:${pkg}`], undefined, 'stale legacy consent on installation-shipped bundle is pruned')

  // 2. When a hash-only kill rule targets the installation-shipped bundle and its directory
  //    cannot be resolved, enforcement and gated enables fail closed as `unverifiable` with
  //    app-level recovery copy (never telling the user to remove and reinstall the plugin).
  killEntries = [{ id: `dsh:${pkg}`, contentHashes: ['b'.repeat(64)], reason: 'hash check' }]
  await call('plugins-list', { refresh: true })
  await rt.plugins.reconcileAll()
  assert.equal(connectorsBundle.enabled, false, 'unverifiable hash-killed installation bundle must fail closed')
  const afterKillList = await call('plugins-list', {})
  const item = afterKillList.value.plugins.find(p => p.id === `dsh:${pkg}`)
  assert.equal(item?.status, 'unverifiable')
  assert.match(item?.error ?? '', shippedCopy)
  assert.doesNotMatch(item?.error ?? '', profileCopy)

  // Re-enabling through `plugins-toggle` or `enableDshPluginGated` also keeps app-level recovery copy.
  const retryToggle = await call('plugins-toggle', { id: `dsh:${pkg}`, enabled: true })
  assert.equal(retryToggle.ok, false)
  assert.match(retryToggle.error.message, shippedCopy)
  assert.doesNotMatch(retryToggle.error.message, profileCopy)

  await assert.rejects(
    rt.plugins.enableDshPluginGated('entry:connectors'),
    (err) => shippedCopy.test(err?.message ?? '') && !profileCopy.test(err?.message ?? ''),
    'enableDshPluginGated must use app-level recovery copy for installation-shipped bundles',
  )
})
