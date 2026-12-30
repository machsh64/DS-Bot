// Lint with the oxlint that `npm run harness` installs in dev/harness, or that a
// deepseek-harness checkout installs, so ds-bot needs no copy of its own. The places are
// DSH_HARNESS, else dev/harness, else a checkout beside this checkout, else beside the main
// worktree (a git worktree has no deepseek-harness of its own).
// Usage: npm run lint [-- <oxlint options>]
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const plugin = resolve(import.meta.dirname, '..')
const candidates = [process.env.DSH_HARNESS, join(plugin, 'dev', 'harness'), join(plugin, '..', 'deepseek-harness')]
try {
  const common = execFileSync('git', ['-C', plugin, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim()
  candidates.push(join(dirname(common), 'deepseek-harness'))
} catch {}
// Node runs oxlint's own script: on Windows it cannot spawn the .cmd shim in node_modules/.bin
// without a shell.
const bin = candidates.filter(Boolean).map(dir => join(dir, 'node_modules', 'oxlint', 'bin', 'oxlint')).find(existsSync)
if (!bin) {
  console.error('lint: no oxlint found; run npm run harness, or set DSH_HARNESS to a deepseek-harness checkout')
  process.exit(2)
}
const rawArgs = process.argv.slice(2)
const appOnly = rawArgs.includes('--app-only')
const mobileOnly = rawArgs.includes('--mobile-only')
const extraArgs = rawArgs.filter(arg => arg !== '--app-only' && arg !== '--mobile-only')

const VALUE_FLAGS = new Set([
  '-c', '--config', '-f', '--format', '--max-warnings', '--tsconfig',
  '--ignore-path', '--ignore-pattern', '--threads',
  '-A', '--allow', '-W', '--warn', '-D', '--deny',
])
const PATH_VALUE_FLAGS = new Set(['--ignore-path', '--tsconfig'])
const positionalTargets = []
const appForwardArgs = []
for (let i = 0; i < extraArgs.length; i += 1) {
  const arg = extraArgs[i]
  if (arg === '--') {
    for (let j = i + 1; j < extraArgs.length; j += 1) {
      positionalTargets.push(resolve(extraArgs[j]))
    }
    break
  }
  if (arg.startsWith('-')) {
    const eq = arg.indexOf('=')
    const flagName = eq === -1 ? arg : arg.slice(0, eq)
    const takesValue = eq === -1 && VALUE_FLAGS.has(flagName)
    const isConfigFlag = flagName === '-c' || flagName === '--config'
    const isPathFlag = PATH_VALUE_FLAGS.has(flagName)
    if (!isConfigFlag) {
      if (isPathFlag && eq !== -1) {
        const rawVal = arg.slice(eq + 1)
        appForwardArgs.push(rawVal ? `${flagName}=${resolve(rawVal)}` : arg)
      } else {
        appForwardArgs.push(arg)
        if (takesValue && i + 1 < extraArgs.length) {
          const rawVal = extraArgs[i + 1]
          appForwardArgs.push(isPathFlag ? resolve(rawVal) : rawVal)
        }
      }
    }
    if (takesValue) i += 1
  } else {
    positionalTargets.push(resolve(arg))
  }
}
const hasPositionalTarget = positionalTargets.length > 0

if (!appOnly && !mobileOnly) {
  const result = spawnSync(
    process.execPath,
    [bin, '-c', '.oxlintrc.json', ...extraArgs, 'plugin.js', 'index.js', 'web-search.js', 'web-fetch.js', 'code-mode.js', 'bin', 'src', 'dev', 'scripts', 'test'],
    { cwd: plugin, stdio: 'inherit' },
  )
  if (result.error) console.error(`lint: ${result.error.message}`)
  if ((result.status ?? 1) !== 0) process.exit(result.status ?? 1)
}

// Enforce react/rules-of-hooks on desktop React components (`app/ui/src/`) as well as `ds-bot/src/client/`.
const appUiSrc = join(plugin, '..', 'app', 'ui', 'src')
if (existsSync(appUiSrc) && (appOnly || (!mobileOnly && !hasPositionalTarget))) {
  const appTargets = hasPositionalTarget ? positionalTargets : [appUiSrc]
  const appHooks = spawnSync(
    process.execPath,
    [bin, '-A', 'all', '--react-plugin', '-D', 'react/rules-of-hooks', ...appForwardArgs, ...appTargets],
    { cwd: plugin, stdio: 'inherit' },
  )
  if (appHooks.error) console.error(`lint(app/ui): ${appHooks.error.message}`)
  if ((appHooks.status ?? 1) !== 0) process.exit(appHooks.status ?? 1)
}

// Enforce react/rules-of-hooks on mobile React components (`mobile/src/` and `mobile/App.tsx`).
const mobileRoot = join(plugin, '..', 'mobile')
const mobileSrc = join(mobileRoot, 'src')
const mobileApp = join(mobileRoot, 'App.tsx')
if (existsSync(mobileSrc) && (mobileOnly || (!appOnly && !hasPositionalTarget))) {
  const mobileTargets = hasPositionalTarget
    ? positionalTargets
    : (existsSync(mobileApp) ? [mobileSrc, mobileApp] : [mobileSrc])
  const mobileHooks = spawnSync(
    process.execPath,
    [
      bin, '-A', 'all', '--react-plugin', '-D', 'react/rules-of-hooks',
      '--ignore-pattern', '**/*.test.ts', '--ignore-pattern', '**/*.test.tsx',
      ...appForwardArgs,
      ...mobileTargets,
    ],
    { cwd: plugin, stdio: 'inherit' },
  )
  if (mobileHooks.error) console.error(`lint(mobile): ${mobileHooks.error.message}`)
  if ((mobileHooks.status ?? 1) !== 0) process.exit(mobileHooks.status ?? 1)
}
process.exit(0)
