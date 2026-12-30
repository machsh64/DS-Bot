import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parseTomlDocument } from '../src/host/local-agents/discover.js'
import {
  isClaudeCustomProvider,
  isCodexCustomProvider,
  isCustomProviderRoute,
} from '../src/host/local-agents/quota.js'

let mtimeTick = 0
function writeFresh(file, content) {
  writeFileSync(file, content)
  // Advance mtime explicitly so back-to-back edits of identical byte length invalidate caches even on coarse filesystems.
  mtimeTick += 2
  const stamp = new Date(Date.now() + mtimeTick * 1000)
  utimesSync(file, stamp, stamp)
}

function makeSandbox(t, prefix = 'dsb-4081-detect-') {
  const root = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const codexHome = join(home, '.codex')
  const claudeHome = join(home, '.claude')
  mkdirSync(codexHome, { recursive: true })
  mkdirSync(claudeHome, { recursive: true })
  return { root, home, codexHome, claudeHome }
}

const codexSpec = (extra = {}) => ({ kind: 'codex', ...extra })
const claudeSpec = (extra = {}) => ({ kind: 'claude', ...extra })

test('Codex custom provider with base_url and requires_openai_auth=false bypasses official meter (#4081)', (t) => {
  const { home, codexHome } = makeSandbox(t)
  writeFresh(join(codexHome, 'config.toml'), `model_provider = "custom"

[model_providers.custom]
name = "ThirdParty"
base_url = "https://api.tokenplus.cn/v1"
requires_openai_auth = false
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)
  assert.equal(isCustomProviderRoute(codexSpec(), { home, env: {} }), true)
})

test('Codex custom provider pointing at a local OpenAI-compatible proxy bypasses official meter (#3926)', (t) => {
  const { home, codexHome } = makeSandbox(t)
  writeFresh(join(codexHome, 'config.toml'), `model_provider = "magpie"

[model_providers.magpie]
name = "Magpie"
base_url = "http://127.0.0.1:3425/v1"
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)
})

test('Codex [model_providers.openai] with requires_openai_auth=false bypasses official meter even without custom base_url', (t) => {
  const { home, codexHome } = makeSandbox(t)
  writeFresh(join(codexHome, 'config.toml'), `[model_providers.openai]
requires_openai_auth = false
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)
})

test('Codex custom provider table semantics match discover.js (#4080) and official endpoint rules', (t) => {
  const { home, codexHome } = makeSandbox(t)
  const file = join(codexHome, 'config.toml')

  // Custom provider table omitting requires_openai_auth does not use ChatGPT OAuth even on api.openai.com.
  writeFresh(file, `model_provider = "my-openai"

[model_providers.my-openai]
base_url = "https://api.openai.com/v1"
env_key = "MY_OPENAI_KEY"
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)

  // Renamed provider requiring OpenAI auth on official endpoint keeps ChatGPT quota protection.
  writeFresh(file, `model_provider = "my-openai"

[model_providers.my-openai]
base_url = "https://api.openai.com/v1"
requires_openai_auth = true
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), false)

  // Renamed provider requiring OpenAI auth on a third-party gateway still bypasses ChatGPT meter.
  writeFresh(file, `model_provider = "my-openai"

[model_providers.my-openai]
base_url = "https://api.tokenplus.cn/v1"
requires_openai_auth = true
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)

  // Renamed provider requiring OpenAI auth without base_url honors OPENAI_BASE_URL override.
  writeFresh(file, `model_provider = "my-openai"

[model_providers.my-openai]
requires_openai_auth = true
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), false)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: { OPENAI_BASE_URL: 'http://127.0.0.1:8080/v1' } }), true)

  // Built-in non-OpenAI providers bypass ChatGPT meter; undefined table fails closed.
  for (const builtin of ['oss', 'ollama', 'lmstudio', 'amazon-bedrock', 'amazon-bedrock-runtime', 'gcp']) {
    writeFresh(file, `model_provider = "${builtin}"\n`)
    assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true, builtin)
  }
  // Built-in cloud providers with override tables also bypass ChatGPT meter.
  writeFresh(file, `model_provider = "amazon-bedrock"
[model_providers.amazon-bedrock]
aws = { profile = "work", region = "us-west-2" }
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)
  writeFresh(file, `model_provider = "gcp"
[model_providers.gcp]
project_id = "my-gcp-project"
location = "us-central1"
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)
  // Unused built-in cloud override table without selecting it keeps default openai official.
  writeFresh(file, `[model_providers.amazon-bedrock]
aws = { region = "us-east-1" }
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), false)

  writeFresh(file, 'model_provider = "nonexistent"\n')
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), false)
})

test('Codex TOML supports quoted dotted profiles, inline tables, case-sensitive provider IDs, BOM, and resists multiline spoofing', (t) => {
  const { home, codexHome } = makeSandbox(t)
  const file = join(codexHome, 'config.toml')

  writeFresh(file, `\uFEFFprofile = "codex.proxy"

[profiles."codex.proxy"]
openai_base_url = "http://127.0.0.1:9000/v1"
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)

  writeFresh(file, `profile = "local"
profiles.local = { model_provider = "local-proxy" }
[model_providers.local-proxy]
base_url = "http://127.0.0.1:8080/v1"
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)

  // Provider IDs are case-sensitive in TOML/Rust HashMap: an unused capitalized
  // `model_providers.OpenAI` table must NOT hijack default lowercase `openai`.
  writeFresh(file, `model_providers.OpenAI = { name = "Upper", base_url = "http://127.0.0.1:8081/v1" }\n`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), false)

  // Exact lowercase `model_providers.openai` override still applies for older Codex builds.
  writeFresh(file, `model_providers.openai = { base_url = "http://127.0.0.1:8081/v1" }\n`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)

  // Explicitly selecting `model_provider = "OpenAI"` matches its own custom table (not built-in `openai`).
  writeFresh(file, `model_provider = "OpenAI"
model_providers.OpenAI = { name = "Upper", base_url = "https://api.openai.com/v1", env_key = "MY_KEY" }
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)

  // Case mismatches fail closed instead of matching another casing.
  writeFresh(file, `model_provider = "OpenAI"\n`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), false)
  writeFresh(file, `model_provider = "custom"\n[model_providers.Custom]\nbase_url = "http://127.0.0.1:8081/v1"\n`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), false)
  writeFresh(file, `model_provider = "Amazon-Bedrock"\n`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), false)

  // Selected profile returning to official openai overrides top-level custom provider.
  writeFresh(file, `model_provider = "custom"
profile = "official"
[profiles.official]
model_provider = "openai"
[model_providers.custom]
base_url = "http://127.0.0.1:8080/v1"
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), false)

  // Multiline string cannot spoof a custom provider on an official config.
  writeFresh(file, `notes = """
model_provider = "custom"
[model_providers.custom]
base_url = "http://127.0.0.1:8080/v1"
"""
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), false)

  // Inline table with valid TOML RFC 3339 date/datetime must not fail closed as malformed.
  writeFresh(file, `model_provider = "custom"
meta = { updated = 2026-01-01T00:00:00Z, day = 2026-01-02, time = 12:34:56 }
[model_providers.custom]
base_url = "http://127.0.0.1:8080/v1"
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)

  // Malformed TOML fails closed to official protection, even with third-party OPENAI_BASE_URL.
  writeFresh(file, 'model_provider = "custom"\nmodel_providers.custom = { base_url = \n')
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), false)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: { OPENAI_BASE_URL: 'http://127.0.0.1:7777/v1' } }), false)
  assert.equal(isCodexCustomProvider(codexSpec({ env: { OPENAI_BASE_URL: 'http://127.0.0.1:7777/v1' } }), { home, env: {} }), false)
})

test('Codex OPENAI_BASE_URL precedence, platform case rules, host checks, and hot-edit cache invalidation', (t) => {
  const { home, codexHome } = makeSandbox(t)
  const file = join(codexHome, 'config.toml')

  // Missing config.toml still evaluates OPENAI_BASE_URL.
  const emptyHome = join(home, 'empty-home')
  mkdirSync(emptyHome, { recursive: true })
  assert.equal(isCodexCustomProvider(codexSpec(), { home: emptyHome, env: {} }), false)
  assert.equal(isCodexCustomProvider(codexSpec(), { home: emptyHome, env: { OPENAI_BASE_URL: 'http://127.0.0.1:7777/v1' } }), true)
  assert.equal(isCodexCustomProvider(codexSpec(), { home: emptyHome, env: { OPENAI_BASE_URL: 'https://api.openai.com/v1' } }), false)
  assert.equal(isCodexCustomProvider(codexSpec(), { home: emptyHome, env: { OPENAI_BASE_URL: 'https://api.openai.com./v1' } }), false)
  assert.equal(isCodexCustomProvider(codexSpec(), { home: emptyHome, env: { OPENAI_BASE_URL: 'https://evil-openai.com/v1' } }), true)
  assert.equal(isCodexCustomProvider(codexSpec(), { home: emptyHome, env: { OPENAI_BASE_URL: 'not-a-valid-url' } }), true)
  assert.equal(isCodexCustomProvider(codexSpec(), { home: emptyHome, env: { OPENAI_BASE_URL: 'ftp://api.openai.com/v1' } }), true)

  // Explicit empty spec.env key clears host OPENAI_BASE_URL.
  assert.equal(
    isCodexCustomProvider(codexSpec({ env: { OPENAI_BASE_URL: '' } }), { home: emptyHome, env: { OPENAI_BASE_URL: 'http://127.0.0.1:7777/v1' } }),
    false,
  )

  // Explicit official spec.env URL overrides proxy openai_base_url in config.toml.
  writeFresh(file, 'openai_base_url = "http://127.0.0.1:8080/v1"\n')
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)
  assert.equal(isCodexCustomProvider(codexSpec({ env: { OPENAI_BASE_URL: 'https://api.openai.com/v1' } }), { home, env: {} }), false)

  // POSIX is case-sensitive so empty lowercase openai_base_url does not mask OPENAI_BASE_URL.
  assert.equal(
    isCodexCustomProvider(codexSpec(), { home: emptyHome, platform: 'linux', env: { openai_base_url: '', OPENAI_BASE_URL: 'http://127.0.0.1:7777/v1' } }),
    true,
  )
  // win32 is case-insensitive.
  assert.equal(
    isCodexCustomProvider(codexSpec(), { home: emptyHome, platform: 'win32', env: { openai_base_url: 'http://127.0.0.1:7777/v1' } }),
    true,
  )

  // Relative CODEX_HOME fails closed even with third-party OPENAI_BASE_URL (cannot inspect $CODEX_HOME/.env or config.toml).
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: { CODEX_HOME: 'relative-codex' } }), false)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: { CODEX_HOME: 'relative-codex', OPENAI_BASE_URL: 'http://127.0.0.1:7777/v1' } }), false)
  assert.equal(isCodexCustomProvider(codexSpec({ env: { OPENAI_BASE_URL: 'http://127.0.0.1:7777/v1' } }), { home, env: { CODEX_HOME: 'relative-codex' } }), false)

  // Hot-edit toggles cache cleanly between custom and official.
  writeFresh(file, 'model_provider = "openai"\n')
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), false)
  writeFresh(file, 'model_provider = "custom"\n[model_providers.custom]\nbase_url = "http://127.0.0.1:4000/v1"\n')
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)
  writeFresh(file, 'model_provider = "openai"\n')
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), false)
})

test('Codex oversized or non-file config.toml fails closed and isolated profile never reads global home', (t) => {
  const { root, home, codexHome } = makeSandbox(t)
  writeFresh(join(codexHome, 'config.toml'), 'model_provider = "custom"\n[model_providers.custom]\nbase_url = "http://127.0.0.1:5000/v1"\n')

  // Isolated profile without profileDir or CODEX_HOME never reads global ~/.codex.
  assert.equal(isCodexCustomProvider(codexSpec({ profile: true }), { home, env: {} }), false)

  // Oversized config.toml fails closed even when third-party OPENAI_BASE_URL is set in env or .env.
  const bigDir = join(root, 'big-codex')
  mkdirSync(bigDir, { recursive: true })
  writeFresh(join(bigDir, 'config.toml'), `model_provider = "custom"\n[model_providers.custom]\nbase_url = "http://127.0.0.1:5000/v1"\n# ${'a'.repeat(256 * 1024)}\n`)
  writeFresh(join(bigDir, '.env'), 'OPENAI_BASE_URL=http://127.0.0.1:5001/v1\n')
  assert.equal(isCodexCustomProvider(codexSpec({ profile: true, profileDir: bigDir }), { home, env: {} }), false)
  assert.equal(isCodexCustomProvider(codexSpec({ profile: true, profileDir: bigDir }), { home, env: { OPENAI_BASE_URL: 'http://127.0.0.1:5002/v1' } }), false)
  assert.equal(isCodexCustomProvider(codexSpec({ profile: true, profileDir: bigDir, env: { OPENAI_BASE_URL: 'http://127.0.0.1:5003/v1' } }), { home, env: {} }), false)

  // Directory named config.toml fails closed even when third-party OPENAI_BASE_URL is set in env or .env.
  const dirConfig = join(root, 'dir-codex')
  mkdirSync(join(dirConfig, 'config.toml'), { recursive: true })
  writeFresh(join(dirConfig, '.env'), 'OPENAI_BASE_URL=http://127.0.0.1:5004/v1\n')
  assert.equal(isCodexCustomProvider(codexSpec({ profile: true, profileDir: dirConfig }), { home, env: {} }), false)
  assert.equal(isCodexCustomProvider(codexSpec({ profile: true, profileDir: dirConfig }), { home, env: { OPENAI_BASE_URL: 'http://127.0.0.1:5005/v1' } }), false)
  assert.equal(isCodexCustomProvider(codexSpec({ profile: true, profileDir: dirConfig, env: { OPENAI_BASE_URL: 'http://127.0.0.1:5006/v1' } }), { home, env: {} }), false)
})

test('Claude custom provider detection inspects spec.env and settings.json while ignoring stripped host ANTHROPIC_* env', (t) => {
  const { root, home, claudeHome } = makeSandbox(t)
  const settingsFile = join(claudeHome, 'settings.json')

  // Host process.env ANTHROPIC_* are stripped by cleanEnv() before spawning Claude Code.
  assert.equal(
    isClaudeCustomProvider(claudeSpec(), {
      home,
      env: {
        ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
        ANTHROPIC_AUTH_TOKEN: 'sk-ignored-from-host',
        ANTHROPIC_API_KEY: 'sk-ignored-from-host',
      },
    }),
    false,
  )

  // Explicit spec.env overrides reach the CLI directly.
  assert.equal(isClaudeCustomProvider(claudeSpec({ env: { ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic' } }), { home, env: {} }), true)
  assert.equal(isClaudeCustomProvider(claudeSpec({ env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' } }), { home, env: {} }), false)
  assert.equal(isClaudeCustomProvider(claudeSpec({ env: { ANTHROPIC_AUTH_TOKEN: 'tok' } }), { home, env: {} }), true)
  assert.equal(isClaudeCustomProvider(claudeSpec({ env: { ANTHROPIC_API_KEY: 'key' } }), { home, env: {} }), true)

  // $CLAUDE_CONFIG_DIR/settings.json reaches Claude Code even when host env is stripped.
  writeFresh(settingsFile, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic' } }))
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: {} }), true)
  assert.equal(isCustomProviderRoute(claudeSpec(), { home, env: {} }), true)

  writeFresh(settingsFile, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' } }))
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: {} }), false)

  writeFresh(settingsFile, JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'third-party-token' } }))
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: {} }), true)

  writeFresh(settingsFile, JSON.stringify({ env: { ANTHROPIC_API_KEY: 'sk-api-key' } }))
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: {} }), true)

  writeFresh(settingsFile, JSON.stringify({ apiKeyHelper: 'node /opt/get-key.js' }))
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: {} }), true)

  // Malformed or non-object JSON fails closed.
  writeFresh(settingsFile, '{bad json')
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: {} }), false)
  writeFresh(settingsFile, '["not-an-object"]')
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: {} }), false)

  // Isolated profile reads only its own CLAUDE_CONFIG_DIR and never falls back to global ~/.claude.
  writeFresh(settingsFile, JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'global-token' } }))
  assert.equal(isClaudeCustomProvider(claudeSpec({ profile: true }), { home, env: {} }), false)
  const profileDir = join(root, 'claude-profile')
  mkdirSync(profileDir, { recursive: true })
  writeFresh(join(profileDir, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://proxy.example/anthropic' } }))
  assert.equal(isClaudeCustomProvider(claudeSpec({ profile: true, profileDir }), { home, env: {} }), true)

  // Relative CLAUDE_CONFIG_DIR fails closed.
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: { CLAUDE_CONFIG_DIR: 'rel-claude' } }), false)

  // Non-Codex/non-Claude ACP routes are not flagged.
  assert.equal(isCustomProviderRoute({ kind: 'acp', id: 'antigravity' }, { home, env: {} }), false)
  assert.equal(isCustomProviderRoute({ kind: 'acp', id: 'grok-cli' }, { home, env: {} }), false)
})

test('Codex $CODEX_HOME/.env OPENAI_BASE_URL overrides config and inherited env with platform case rules and profile isolation', (t) => {
  const { root, home, codexHome } = makeSandbox(t, 'dsb-4081-dotenv-')
  const configFile = join(codexHome, 'config.toml')
  const envFile = join(codexHome, '.env')

  // Missing config.toml + custom .env.
  writeFresh(envFile, 'OPENAI_BASE_URL=http://127.0.0.1:4000/v1 # local proxy\n')
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)

  // Official config.toml + custom .env with export and quotes.
  writeFresh(configFile, 'model_provider = "openai"\n')
  writeFresh(envFile, 'export OPENAI_BASE_URL="https://api.tokenplus.cn/v1"\n')
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)

  // Empty .env value clears host proxy OPENAI_BASE_URL.
  writeFresh(envFile, 'OPENAI_BASE_URL=\n')
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: { OPENAI_BASE_URL: 'http://127.0.0.1:4000/v1' } }), false)

  // Official .env value overrides host proxy OPENAI_BASE_URL.
  writeFresh(envFile, 'OPENAI_BASE_URL=\'https://api.openai.com/v1\'\n')
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: { OPENAI_BASE_URL: 'http://127.0.0.1:4000/v1' } }), false)

  // Custom provider requiring OpenAI auth without base_url honors .env override.
  writeFresh(configFile, 'model_provider = "my-openai"\n[model_providers.my-openai]\nrequires_openai_auth = true\n')
  writeFresh(envFile, 'OPENAI_BASE_URL=http://127.0.0.1:4100/v1\n')
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)

  // Case rules: POSIX ignores lowercase openai_base_url; win32 matches case-insensitively.
  writeFresh(configFile, 'model_provider = "openai"\n')
  writeFresh(envFile, 'openai_base_url=http://127.0.0.1:4200/v1\n')
  assert.equal(isCodexCustomProvider(codexSpec(), { home, platform: 'linux', env: {} }), false)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, platform: 'win32', env: {} }), true)

  // Isolated profile reads only its own CODEX_HOME/.env and never leaks global ~/.codex/.env.
  writeFresh(envFile, 'OPENAI_BASE_URL=http://127.0.0.1:4300/v1\n')
  const profileDir = join(root, 'codex-profile')
  mkdirSync(profileDir, { recursive: true })
  assert.equal(isCodexCustomProvider(codexSpec({ profile: true, profileDir }), { home, env: {} }), false)
  writeFresh(join(profileDir, '.env'), 'OPENAI_BASE_URL=http://127.0.0.1:4400/v1\n')
  assert.equal(isCodexCustomProvider(codexSpec({ profile: true, profileDir }), { home, env: {} }), true)
})

test('Claude project-level .claude/settings.json and settings.local.json override user settings within the git repo boundary', (t) => {
  const { root, home, claudeHome } = makeSandbox(t, 'dsb-4081-claude-proj-')
  const userSettings = join(claudeHome, 'settings.json')
  writeFresh(userSettings, JSON.stringify({ env: {} }))

  const outerDir = join(root, 'outer')
  const repoDir = join(outerDir, 'repo')
  const subDir = join(repoDir, 'packages', 'app')
  mkdirSync(join(outerDir, '.claude'), { recursive: true })
  mkdirSync(join(repoDir, '.git'), { recursive: true })
  mkdirSync(join(repoDir, '.claude'), { recursive: true })
  mkdirSync(join(subDir, '.claude'), { recursive: true })

  // Ancestor outside .git must not leak into the repo.
  writeFresh(join(outerDir, '.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://outer-proxy.example/v1' } }))
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: {}, cwd: subDir }), false)

  // Repo-root .claude/settings.json applies to subdirectories.
  writeFresh(join(repoDir, '.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://repo-proxy.example/v1' } }))
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: {}, cwd: subDir }), true)

  // Subdir .claude/settings.local.json can override back to official endpoint.
  writeFresh(join(subDir, '.claude', 'settings.local.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' } }))
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: {}, cwd: subDir }), false)

  // Project-level ANTHROPIC_AUTH_TOKEN and apiKeyHelper also mark custom.
  writeFresh(join(subDir, '.claude', 'settings.local.json'), JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'proj-token' } }))
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: {}, cwd: subDir }), true)
  writeFresh(join(subDir, '.claude', 'settings.local.json'), JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_BASE_URL: '' }, apiKeyHelper: 'node helper.js' }))
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: {}, cwd: subDir }), true)

  // User custom setting can be cleared back to official by project settings.local.json.
  writeFresh(userSettings, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://user-proxy.example/v1' } }))
  writeFresh(join(repoDir, '.claude', 'settings.json'), JSON.stringify({ env: {} }))
  writeFresh(join(subDir, '.claude', 'settings.local.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: '' } }))
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: {}, cwd: subDir }), false)
})

test('Codex project-scoped .codex/config.toml respects trust, precedence, inverse overrides, worktrees, and >=0.129.0 denylist', (t) => {
  const { root, home, codexHome } = makeSandbox(t, 'dsb-4081-codex-proj-')
  const userConfig = join(codexHome, 'config.toml')

  const outerDir = join(root, 'outer')
  const repoDir = join(outerDir, 'repo')
  const subDir = join(repoDir, 'packages', 'app')
  const untrustedSub = join(repoDir, 'packages', 'untrusted')
  mkdirSync(join(outerDir, '.codex'), { recursive: true })
  mkdirSync(join(repoDir, '.git'), { recursive: true })
  mkdirSync(join(repoDir, '.codex'), { recursive: true })
  mkdirSync(join(subDir, '.codex'), { recursive: true })
  mkdirSync(join(untrustedSub, '.codex'), { recursive: true })

  // Project config is ignored unless trusted in user config.toml.
  writeFresh(userConfig, 'model_provider = "openai"\n')
  writeFresh(join(repoDir, '.codex', 'config.toml'), `model_provider = "proj-proxy"
[model_providers.proj-proxy]
base_url = "http://127.0.0.1:4100/v1"
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {}, cwd: subDir, version: 'codex-cli 0.128.0' }), false)

  // Explicit untrusted entry still ignores project config.
  writeFresh(userConfig, `model_provider = "openai"
[projects.${JSON.stringify(repoDir)}]
trust_level = "untrusted"
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {}, cwd: subDir, version: 'codex-cli 0.128.0' }), false)

  // Trusted project root applies .codex/config.toml to root and subdirectories (pre-0.129.0 & omitted version).
  writeFresh(userConfig, `model_provider = "openai"
[projects.${JSON.stringify(repoDir)}]
trust_level = "trusted"
[projects.${JSON.stringify(untrustedSub)}]
trust_level = "untrusted"
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {}, cwd: repoDir, version: 'codex-cli 0.128.0' }), true)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {}, cwd: subDir, version: 'codex-cli 0.128.0' }), true)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {}, cwd: subDir }), true)

  // Ancestor outside .git root does not leak even if trusted.
  writeFresh(join(outerDir, '.codex', 'config.toml'), 'model_provider = "ollama"\n')
  writeFresh(join(repoDir, '.codex', 'config.toml'), '')
  writeFresh(userConfig, `model_provider = "openai"
[projects.${JSON.stringify(outerDir)}]
trust_level = "trusted"
[projects.${JSON.stringify(repoDir)}]
trust_level = "trusted"
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {}, cwd: subDir, version: 'codex-cli 0.128.0' }), false)

  // Subdirectory .codex/config.toml overrides repo-root .codex/config.toml; untrusted subdir is skipped.
  writeFresh(join(repoDir, '.codex', 'config.toml'), 'model_provider = "ollama"\n')
  writeFresh(join(subDir, '.codex', 'config.toml'), 'model_provider = "openai"\n')
  writeFresh(join(untrustedSub, '.codex', 'config.toml'), 'model_provider = "openai"\n')
  writeFresh(userConfig, `model_provider = "openai"
[projects.${JSON.stringify(repoDir)}]
trust_level = "trusted"
[projects.${JSON.stringify(untrustedSub)}]
trust_level = "untrusted"
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {}, cwd: subDir, version: 'codex-cli 0.128.0' }), false)
  // For untrustedSub, repoDir layer is trusted (ollama) while untrustedSub's own .codex/config.toml is skipped.
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {}, cwd: untrustedSub, version: 'codex-cli 0.128.0' }), true)

  // Inverse case: global custom user config + trusted project switching back to official openai.
  writeFresh(userConfig, `model_provider = "custom"
[model_providers.custom]
base_url = "http://127.0.0.1:4200/v1"
[projects.${JSON.stringify(repoDir)}]
trust_level = "trusted"
`)
  writeFresh(join(repoDir, '.codex', 'config.toml'), 'model_provider = "openai"\n')
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {}, cwd: repoDir, version: 'codex-cli 0.128.0' }), false)
  // Without cwd (route-level), global config remains custom.
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {}, version: 'codex-cli 0.128.0' }), true)

  // Project config can select a provider table defined in user config.toml.
  writeFresh(userConfig, `model_provider = "openai"
[model_providers.shared-gw]
base_url = "http://127.0.0.1:4300/v1"
[projects.${JSON.stringify(repoDir)}]
trust_level = "trusted"
`)
  writeFresh(join(repoDir, '.codex', 'config.toml'), 'model_provider = "shared-gw"\n')
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {}, cwd: repoDir, version: 'codex-cli 0.128.0' }), true)

  // Upstream Codex >= 0.129.0 (PR #20098 PROJECT_LOCAL_CONFIG_DENYLIST) strips provider/profile
  // keys from project layers even when trusted, so both forward and inverse stay on user config.
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {}, cwd: repoDir, version: 'codex-cli 0.129.0' }), false)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {}, cwd: repoDir, version: 'codex-cli 0.179.0' }), false)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {}, cwd: repoDir, version: '0.181.0-alpha.22' }), false)
  writeFresh(userConfig, `model_provider = "custom"
[model_providers.custom]
base_url = "http://127.0.0.1:4200/v1"
[projects.${JSON.stringify(repoDir)}]
trust_level = "trusted"
`)
  writeFresh(join(repoDir, '.codex', 'config.toml'), 'model_provider = "openai"\n')
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {}, cwd: repoDir, version: 'codex-cli 0.179.0' }), true)

  // Custom project_root_markers and empty project_root_markers = [] disable parent traversal.
  writeFresh(userConfig, `model_provider = "openai"
project_root_markers = []
[projects.${JSON.stringify(repoDir)}]
trust_level = "trusted"
`)
  writeFresh(join(repoDir, '.codex', 'config.toml'), 'model_provider = "ollama"\n')
  writeFresh(join(subDir, '.codex', 'config.toml'), '')
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {}, cwd: subDir, version: 'codex-cli 0.128.0' }), false)

  // Malformed trusted project config fails closed; malformed untrusted project config is ignored.
  writeFresh(userConfig, `model_provider = "custom"
[model_providers.custom]
base_url = "http://127.0.0.1:4200/v1"
[projects.${JSON.stringify(repoDir)}]
trust_level = "trusted"
`)
  writeFresh(join(repoDir, '.codex', 'config.toml'), 'model_provider = "broken\n')
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {}, cwd: repoDir, version: 'codex-cli 0.128.0' }), false)
  writeFresh(userConfig, `model_provider = "custom"
[model_providers.custom]
base_url = "http://127.0.0.1:4200/v1"
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {}, cwd: repoDir, version: 'codex-cli 0.128.0' }), true)

  // Linked git worktree inherits trust from its main repository checkout root.
  const mainRepo = join(root, 'main-repo')
  const wtGitDir = join(mainRepo, '.git', 'worktrees', 'wt1')
  const wtDir = join(root, 'wt1')
  mkdirSync(wtGitDir, { recursive: true })
  mkdirSync(join(wtDir, '.codex'), { recursive: true })
  writeFresh(join(wtGitDir, 'commondir'), '../..\n')
  writeFresh(join(wtDir, '.git'), `gitdir: ${wtGitDir}\n`)
  writeFresh(join(wtDir, '.codex', 'config.toml'), 'model_provider = "amazon-bedrock"\n')
  writeFresh(userConfig, `model_provider = "openai"
[projects.${JSON.stringify(mainRepo)}]
trust_level = "trusted"
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {}, cwd: wtDir, version: 'codex-cli 0.128.0' }), true)

  // Windows trust keys match case-insensitively (including \\?\ verbatim prefixes) while POSIX stays exact.
  const realRepoDir = realpathSync(repoDir)
  writeFresh(join(repoDir, '.codex', 'config.toml'), 'model_provider = "ollama"\n')
  writeFresh(userConfig, `model_provider = "openai"
[projects.${JSON.stringify(repoDir.toUpperCase())}]
trust_level = "trusted"
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, platform: 'linux', env: {}, cwd: repoDir, version: 'codex-cli 0.128.0' }), false)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, platform: 'win32', env: {}, cwd: repoDir, version: 'codex-cli 0.128.0' }), true)

  for (const verbatimKey of [`\\\\?\\${realRepoDir}`, `\\\\?\\${realRepoDir.toUpperCase()}`]) {
    writeFresh(userConfig, `model_provider = "openai"
[projects.${JSON.stringify(verbatimKey)}]
trust_level = "trusted"
`)
    assert.equal(isCodexCustomProvider(codexSpec(), { home, platform: 'linux', env: {}, cwd: repoDir, version: 'codex-cli 0.128.0' }), false, verbatimKey)
    assert.equal(isCodexCustomProvider(codexSpec(), { home, platform: 'win32', env: {}, cwd: repoDir, version: 'codex-cli 0.128.0' }), true, verbatimKey)
  }
})

test('Codex TOML inline tables parse arrays, nested structures, depth limits, and fail closed on malformed arrays', (t) => {
  const { home, codexHome } = makeSandbox(t, 'dsb-4081-toml-inline-arr-')
  const file = join(codexHome, 'config.toml')

  // Real Codex config.toml shapes: MCP server args and sandbox writable_roots in inline tables.
  const mcpInline = `model_provider = "openrouter"
mcp_servers.fs = { command = "npx", args = ["-y", "srv"] }
sandbox_workspace_write = { writable_roots = ["/work", "/tmp/out"], network_access = false }

[model_providers.openrouter]
base_url = "https://openrouter.ai/api/v1"
`
  writeFresh(file, mcpInline)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)
  const parsedMcp = parseTomlDocument(mcpInline)
  assert.ok(Array.isArray(parsedMcp))
  assert.deepEqual(
    parsedMcp.find(e => e.path?.join('.') === 'mcp_servers.fs.args')?.value,
    ['-y', 'srv'],
  )
  assert.deepEqual(
    parsedMcp.find(e => e.path?.join('.') === 'sandbox_workspace_write.writable_roots')?.value,
    ['/work', '/tmp/out'],
  )

  // Multiline arrays with comments, trailing commas, nested arrays, and inline tables inside arrays.
  writeFresh(file, `model_provider = "openrouter"
mcp_servers.fs = { command = "npx", args = [
  "-y", # auto confirm
  "server",
] }
complex = { matrix = [[1, 2], [3, 4]], items = [{ name = "a", tags = ["x", "y"] }, { name = "b", tags = [] }] }
[model_providers.openrouter]
base_url = "https://openrouter.ai/api/v1"
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)

  // Malformed arrays inside inline tables must fail closed as malformed (not silently accepted).
  const malformedCases = [
    'model_provider = "openrouter"\nmcp_servers.fs = { command = "npx", args = [1 2] }\n[model_providers.openrouter]\nbase_url = "https://openrouter.ai/api/v1"\n',
    'model_provider = "openrouter"\nmcp_servers.fs = { command = "npx", args = [not_valid] }\n[model_providers.openrouter]\nbase_url = "https://openrouter.ai/api/v1"\n',
    'model_provider = "openrouter"\nmcp_servers.fs = { command = "npx", args = [{ bad = }] }\n[model_providers.openrouter]\nbase_url = "https://openrouter.ai/api/v1"\n',
    'model_provider = "openrouter"\nmcp_servers.fs = { command = "npx", args = [1, , 2] }\n[model_providers.openrouter]\nbase_url = "https://openrouter.ai/api/v1"\n',
    'model_provider = "openrouter"\nmcp_servers.fs = { command = "npx", args = ["unterminated }\n[model_providers.openrouter]\nbase_url = "https://openrouter.ai/api/v1"\n',
  ]
  for (const bad of malformedCases) {
    assert.equal(parseTomlDocument(bad), undefined, bad)
    writeFresh(file, bad)
    assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), false, bad)
  }

  // Valid leap-year dates, timezone offsets, and HH:MM times parse cleanly;
  // impossible calendar dates and out-of-range times fail closed as malformed.
  writeFresh(file, `model_provider = "openrouter"
meta = { leap = 2024-02-29, tz = 2026-01-01T12:00:00+08:30, short = 12:34 }
[model_providers.openrouter]
base_url = "https://openrouter.ai/api/v1"
`)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), true)

  const invalidDates = [
    '2026-13-01',
    '2026-00-10',
    '2026-02-30',
    '2025-02-29',
    '2026-04-31',
    '2026-01-01T24:00:00Z',
    '2026-01-01T12:60:00Z',
    '2026-01-01T12:00:00+24:00',
    '25:00:00',
    '12:99:00',
  ]
  for (const badDate of invalidDates) {
    const badToml = `model_provider = "openrouter"\nmeta = { at = ${badDate} }\n[model_providers.openrouter]\nbase_url = "https://openrouter.ai/api/v1"\n`
    assert.equal(parseTomlDocument(badToml), undefined, badDate)
    writeFresh(file, badToml)
    assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), false, badDate)
  }

  // Excessive nesting depth fails closed cleanly without overflowing the call stack.
  const deepArrays = `model_provider = "openrouter"\na = ${'['.repeat(70)}${']'.repeat(70)}\n[model_providers.openrouter]\nbase_url = "https://openrouter.ai/api/v1"\n`
  const deepTables = `model_provider = "openrouter"\na = ${'{ b = '.repeat(70)}1${' }'.repeat(70)}\n[model_providers.openrouter]\nbase_url = "https://openrouter.ai/api/v1"\n`
  assert.equal(parseTomlDocument(deepArrays), undefined)
  assert.equal(parseTomlDocument(deepTables), undefined)
  writeFresh(file, deepArrays)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), false)
  writeFresh(file, deepTables)
  assert.equal(isCodexCustomProvider(codexSpec(), { home, env: {} }), false)
})

test('Claude custom provider detects Bedrock/Vertex/Foundry flags and home-cwd settings.local.json', (t) => {
  const { root, home, claudeHome } = makeSandbox(t, 'dsb-4081-claude-cloud-')
  const userSettings = join(claudeHome, 'settings.json')
  const homeLocalSettings = join(claudeHome, 'settings.local.json')
  writeFresh(userSettings, JSON.stringify({ env: {} }))

  // Truthy cloud backend env flags (which survive cleanEnv()) classify as custom; falsy values stay official.
  for (const key of ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) {
    for (const truthy of ['1', 'true', 'TRUE', 'True', 'yes', 'on']) {
      assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: { [key]: truthy } }), true, `${key}=${truthy}`)
      assert.equal(isClaudeCustomProvider(claudeSpec({ env: { [key]: truthy } }), { home, env: {} }), true, `spec ${key}=${truthy}`)
    }
    for (const falsy of ['0', 'false', 'FALSE', 'no', 'off', '', '  ', '2']) {
      assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: { [key]: falsy } }), false, `${key}=${falsy}`)
      assert.equal(isClaudeCustomProvider(claudeSpec({ env: { [key]: falsy } }), { home, env: {} }), false, `spec ${key}=${falsy}`)
    }
  }

  // Precedence: spec.env overrides host env, settings.json overrides env, project settings.local.json overrides settings.json.
  assert.equal(
    isClaudeCustomProvider(claudeSpec({ env: { CLAUDE_CODE_USE_BEDROCK: '0' } }), { home, env: { CLAUDE_CODE_USE_BEDROCK: '1' } }),
    false,
  )
  assert.equal(
    isClaudeCustomProvider(claudeSpec({ env: { CLAUDE_CODE_USE_BEDROCK: '' } }), { home, env: { CLAUDE_CODE_USE_BEDROCK: '1' } }),
    false,
  )
  assert.equal(
    isClaudeCustomProvider(claudeSpec({ env: { CLAUDE_CODE_USE_VERTEX: 'true' } }), { home, env: { CLAUDE_CODE_USE_VERTEX: '0' } }),
    true,
  )
  writeFresh(userSettings, JSON.stringify({ env: { CLAUDE_CODE_USE_FOUNDRY: 'false' } }))
  assert.equal(
    isClaudeCustomProvider(claudeSpec(), { home, env: { CLAUDE_CODE_USE_FOUNDRY: '1' } }),
    false,
  )
  writeFresh(userSettings, JSON.stringify({ env: { CLAUDE_CODE_USE_VERTEX: '1' } }))
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: {} }), true)

  // Platform case rules for cloud flags.
  writeFresh(userSettings, JSON.stringify({ env: {} }))
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, platform: 'linux', env: { claude_code_use_bedrock: '1' } }), false)
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, platform: 'win32', env: { claude_code_use_bedrock: '1' } }), true)

  // cwd === homedir(): reads ~/.claude/settings.local.json with precedence over ~/.claude/settings.json
  // without walking above home or affecting subdirectories under home.
  mkdirSync(join(root, '.claude'), { recursive: true })
  writeFresh(join(root, '.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://above-home.example/v1' } }))
  writeFresh(userSettings, JSON.stringify({ env: {} }))
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: {}, cwd: home }), false, 'must not walk above home')

  writeFresh(homeLocalSettings, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://home-local.example/v1' } }))
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: {}, cwd: home }), true)
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: {} }), false, 'route-level check without cwd must not read settings.local.json')
  const nonGitSub = join(home, 'scratch')
  mkdirSync(nonGitSub, { recursive: true })
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: {}, cwd: nonGitSub }), false, 'subdir under home must not inherit ~/.claude/settings.local.json')

  // ~/.claude/settings.local.json overrides ~/.claude/settings.json back to official when cwd === home.
  writeFresh(userSettings, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://user-proxy.example/v1', CLAUDE_CODE_USE_BEDROCK: '1' } }))
  writeFresh(homeLocalSettings, JSON.stringify({ env: { ANTHROPIC_BASE_URL: '', CLAUDE_CODE_USE_BEDROCK: '0' } }))
  assert.equal(isClaudeCustomProvider(claudeSpec(), { home, env: {}, cwd: home }), false)
})
