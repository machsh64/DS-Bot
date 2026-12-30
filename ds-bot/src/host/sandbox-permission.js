// Shared Node `--permission` read-allowlist and capability probe for QuickJS WASM
// sandbox children (`browser/script-runner.js` and `code-mode/sandbox-host.js`).
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SELF_PATH = fileURLToPath(import.meta.url)
const DS_BOT_ROOT = resolve(import.meta.dirname, '..', '..')
export const QUICKJS_PACKAGES = [
  'quickjs-emscripten-core',
  '@jitl/quickjs-ng-wasmfile-release-sync',
  '@jitl/quickjs-ffi-types',
]
const MAX_RESOLVED_PACKAGES = 32

function toUnpackedAsarCandidate(filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0) return null
  // Replace the innermost `/app.asar/` or `\app.asar\` segment symmetrically so both
  // POSIX and Windows paths preserve their separator style (including cross-platform tests).
  let lastMatch = null
  for (const match of filePath.matchAll(/([\\/])app\.asar(?=[\\/])/g)) {
    lastMatch = match
  }
  if (!lastMatch) return null
  const index = lastMatch.index
  const prefixSep = lastMatch[1]
  return `${filePath.slice(0, index)}${prefixSep}app.asar.unpacked${filePath.slice(index + prefixSep.length + 'app.asar'.length)}`
}

export function unpackedAsarPath(filePath, { exists = existsSync } = {}) {
  const candidate = toUnpackedAsarCandidate(filePath)
  if (!candidate) return filePath
  try {
    return exists(candidate) ? candidate : filePath
  } catch {
    return filePath
  }
}

function enclosingNodeModules(filePath) {
  let cur = dirname(filePath)
  while (true) {
    if (basename(cur) === 'node_modules') return cur
    const parent = dirname(cur)
    if (parent === cur) return dirname(filePath)
    cur = parent
  }
}

function addReadableDir(dirs, dir) {
  if (!dir) return
  dirs.add(dir)
  // Packaged Electron builds unpack QuickJS WASM and worker modules beside app.asar.
  const unpacked = toUnpackedAsarCandidate(dir)
  if (unpacked) {
    dirs.add(unpacked)
    try {
      const realUnpacked = realpathSync(unpacked)
      if (realUnpacked) dirs.add(realUnpacked)
    } catch {}
  }
}

function isPackageManifest(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
  if (typeof parsed.name === 'string' && parsed.name.trim() !== '') return true
  const hasDeps = field => field !== null && typeof field === 'object' && !Array.isArray(field) && Object.keys(field).length > 0
  return hasDeps(parsed.dependencies) || hasDeps(parsed.optionalDependencies)
}

export function findEnclosingPackageJson(filePath, { stopDirs } = {}) {
  let cur = dirname(filePath)
  let fallback
  while (true) {
    if (basename(cur) === 'node_modules') return fallback
    const candidate = join(cur, 'package.json')
    if (existsSync(candidate)) {
      try {
        const parsed = JSON.parse(readFileSync(candidate, 'utf8'))
        if (isPackageManifest(parsed)) return candidate
        if (fallback === undefined) fallback = candidate
      } catch {
        // Ignore malformed/unreadable stub package.json and continue walking upward.
      }
    }
    if (stopDirs?.has(cur)) return fallback
    const parent = dirname(cur)
    if (parent === cur) return fallback
    cur = parent
  }
}

function readPackageRuntimeDeps(pkgJsonPath) {
  if (!pkgJsonPath) return []
  try {
    const parsed = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
    const deps = new Set([
      ...Object.keys(parsed?.dependencies ?? {}),
      ...Object.keys(parsed?.optionalDependencies ?? {}),
    ])
    return [...deps].sort()
  } catch {
    return []
  }
}

function resolveDependencyFrom(specifier, fromFile) {
  try {
    return createRequire(fromFile).resolve(specifier)
  } catch {}
  // Fallback for ESM-only packages whose `exports` only define `"import"` (so CJS
  // `createRequire.resolve` throws ERR_PACKAGE_PATH_NOT_EXPORTED): walk ancestor
  // `node_modules/<specifier>/package.json` cleanly across POSIX and Windows.
  const segments = specifier.split('/')
  let cur = dirname(fromFile)
  while (true) {
    const candidate = join(cur, 'node_modules', ...segments, 'package.json')
    if (existsSync(candidate)) return candidate
    const parent = dirname(cur)
    if (parent === cur) return undefined
    cur = parent
  }
}

export function workerReadAllowArgs({ rootDir = DS_BOT_ROOT, packages = QUICKJS_PACKAGES } = {}) {
  const dirs = new Set()
  const resolvedRoot = resolve(rootDir)
  const rootStopDirs = new Set([resolvedRoot])
  addReadableDir(dirs, resolvedRoot)
  try {
    const realRoot = realpathSync(resolvedRoot)
    rootStopDirs.add(realRoot)
    addReadableDir(dirs, realRoot)
  } catch {}

  const useImportMetaResolve = resolvedRoot === DS_BOT_ROOT
  const rootAnchor = join(resolvedRoot, 'package.json')
  const visited = new Set()
  const queue = []

  const enqueueResolved = (resolvedPath) => {
    if (!resolvedPath || visited.size >= MAX_RESOLVED_PACKAGES) return
    addReadableDir(dirs, enclosingNodeModules(resolvedPath))
    let realPath = resolvedPath
    try {
      realPath = realpathSync(resolvedPath)
      addReadableDir(dirs, enclosingNodeModules(realPath))
    } catch {}
    if (visited.has(realPath) || visited.size >= MAX_RESOLVED_PACKAGES) return
    visited.add(realPath)
    queue.push({ resolvedPath, realPath })
  }

  for (const specifier of packages) {
    let resolved
    if (useImportMetaResolve) {
      try {
        resolved = fileURLToPath(import.meta.resolve(specifier))
      } catch {}
    }
    if (resolved === undefined) {
      resolved = resolveDependencyFrom(specifier, rootAnchor)
    }
    if (resolved !== undefined) enqueueResolved(resolved)
  }

  // Walk runtime dependencies of QuickJS packages from their resolved locations so
  // strict pnpm symlinked store layouts (where transitive deps like @jitl/quickjs-ffi-types
  // are NOT hoisted into ds-bot/node_modules) still grant read access to their realpath stores.
  while (queue.length > 0 && visited.size < MAX_RESOLVED_PACKAGES) {
    const { resolvedPath, realPath } = queue.shift()
    const realPkg = findEnclosingPackageJson(realPath, { stopDirs: rootStopDirs })
    const realDeps = readPackageRuntimeDeps(realPkg)
    const deps = realDeps.length > 0 || realPath === resolvedPath
      ? realDeps
      : readPackageRuntimeDeps(findEnclosingPackageJson(resolvedPath, { stopDirs: rootStopDirs }))
    for (const dep of deps) {
      if (visited.size >= MAX_RESOLVED_PACKAGES) break
      const depPath = resolveDependencyFrom(dep, realPath) ?? resolveDependencyFrom(dep, resolvedPath)
      if (depPath !== undefined) enqueueResolved(depPath)
    }
  }

  return [...dirs].map(dir => `--allow-fs-read=${dir}`)
}

const permissionSupportCache = new Map()

function defaultProbeFiles() {
  const candidates = [
    unpackedAsarPath(join(DS_BOT_ROOT, 'package.json')),
    unpackedAsarPath(SELF_PATH),
  ]
  const rootAnchor = join(DS_BOT_ROOT, 'package.json')
  for (const specifier of QUICKJS_PACKAGES) {
    let resolved
    try {
      resolved = fileURLToPath(import.meta.resolve(specifier))
    } catch {
      resolved = resolveDependencyFrom(specifier, rootAnchor)
    }
    if (resolved) candidates.push(unpackedAsarPath(resolved))
  }
  return [...new Set(candidates.filter(file => {
    try {
      return existsSync(file)
    } catch {
      return false
    }
  }))]
}

function summarizeProbeFailure(res) {
  if (res?.error?.message) return res.error.message
  const stderr = String(res?.stderr ?? '').trim()
  if (stderr) {
    const lines = stderr.split('\n').map(line => line.trim()).filter(Boolean)
    const errLine = lines.find(line => /(?:Error\b|ERR_[A-Z_]+)/.test(line))
    if (errLine) return errLine.slice(0, 240)
    return lines.slice(0, 3).join(' | ').slice(0, 240)
  }
  return `exit ${res?.status}`
}

export function probePermissionFlag(env = {}, options) {
  const useCache = options === undefined
  const cacheKey = String(Boolean(env?.ELECTRON_RUN_AS_NODE))
  if (useCache && permissionSupportCache.has(cacheKey)) {
    return permissionSupportCache.get(cacheKey)
  }

  const allowArgs = options?.allowArgs ?? workerReadAllowArgs()
  const probeFiles = options?.probeFiles ?? defaultProbeFiles()
  const spawn = options?.spawn ?? spawnSync
  const warn = options?.warn ?? console.warn

  const record = result => {
    if (useCache) permissionSupportCache.set(cacheKey, result)
    return result
  }

  // Probe real file reads under `--permission` using the exact allowlist args
  // we will pass to child workers (each path in its own `--allow-fs-read=`
  // flag, which Node 20.7+ / Electron 44 treats literally even when paths
  // contain commas like `C:\Projects\Smith, John\...`). Any runtime where a path
  // is unreadable (e.g., older Node splitting on `,` or broken package layout)
  // fails the probe and falls back cleanly with a warning.
  const probeCode = probeFiles.length > 0
    ? `const fs = require('node:fs'); for (const p of ${JSON.stringify(probeFiles)}) fs.readFileSync(p)`
    : ''

  let supported = false
  try {
    const res = spawn(
      process.execPath,
      ['--permission', ...allowArgs, '-e', probeCode],
      {
        env,
        stdio: ['ignore', 'ignore', 'pipe'],
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
      },
    )
    supported = res.status === 0 && !res.error
    if (!supported) {
      const reason = summarizeProbeFailure(res)
      warn(`[sandbox-permission] Disabling Node --permission: allowlist read probe failed (${reason}); running QuickJS WASM sandbox without --permission.`)
    }
  } catch (err) {
    warn(`[sandbox-permission] Disabling Node --permission: allowlist read probe threw (${err?.message ?? err}); running QuickJS WASM sandbox without --permission.`)
    supported = false
  }
  return record(supported)
}
