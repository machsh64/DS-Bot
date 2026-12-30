// The npm package ships a fixed `files` list, so a module the runtime reaches that the list
// drops fails at import time only in an installed profile (issue #4019: ERR_MODULE_NOT_FOUND
// for a host module the tarball omitted). This guard walks every literal file reference in the
// shipped JavaScript and asserts npm packs all of them, so a release cannot ship half a module
// graph.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { test } from 'node:test'
import * as acorn from 'acorn'

const PLUGIN = resolve(import.meta.dirname, '..')
const pkg = JSON.parse(readFileSync(join(PLUGIN, 'package.json'), 'utf8'))

// esbuild outputs inline their local imports, so walking them adds nothing
const GENERATED_BUNDLES = new Set(['client.js', 'link.js', 'office.js', 'assets/deep-view-rich.js'])
const JS_FILE_RE = /\.(?:js|mjs|jsx)$/

const toPosix = (p) => p.split(sep).join('/')
const inPackage = (abs) => {
  const rel = relative(PLUGIN, abs)
  if (rel.startsWith('..') || isAbsolute(rel)) return null
  return toPosix(rel)
}
const toPackPath = (target) => inPackage(join(PLUGIN, target))

const packedFiles = () => {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const out = execFileSync(npm, ['pack', '--dry-run', '--json'], {
    cwd: PLUGIN,
    encoding: 'utf8',
    shell: process.platform === 'win32', // npm.cmd needs a shell on Windows
  })
  return JSON.parse(out)[0].files.map((f) => f.path)
}

const entryTargets = () => {
  const targets = []
  const addExports = (value) => {
    if (typeof value === 'string') targets.push(value)
    else if (value && typeof value === 'object') for (const nested of Object.values(value)) addExports(nested)
  }
  if (pkg.main) targets.push(pkg.main)
  addExports(pkg.exports)
  for (const target of Object.values(pkg.bin ?? {})) targets.push(target)
  return targets.filter((target) => JS_FILE_RE.test(target)).map(toPackPath)
}

const literalSpecifiers = (relPath, source) => {
  const specs = new Set()
  if (!relPath.endsWith('.jsx')) {
    try {
      const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true })
      const visit = (node) => {
        if ((node.type === 'ImportDeclaration' || node.type === 'ExportAllDeclaration' || node.type === 'ExportNamedDeclaration') && node.source) {
          specs.add(node.source.value)
        } else if (node.type === 'ImportExpression' && node.source?.type === 'Literal') {
          specs.add(node.source.value)
        } else if (node.type === 'NewExpression' && node.callee.type === 'Identifier' && node.callee.name === 'URL'
          && node.arguments[0]?.type === 'Literal' && node.arguments[1]?.type === 'MemberExpression'
          && node.arguments[1].object.type === 'MetaProperty') {
          const value = node.arguments[0].value
          if (typeof value === 'string' && value.startsWith('.')) specs.add(value)
        } else if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require'
          && node.arguments[0]?.type === 'Literal') {
          specs.add(node.arguments[0].value)
        }
        for (const value of Object.values(node)) {
          if (Array.isArray(value)) {
            for (const item of value) if (item && typeof item === 'object' && typeof item.type === 'string') visit(item)
          } else if (value && typeof value === 'object' && typeof value.type === 'string') {
            visit(value)
          }
        }
      }
      visit(ast)
      return [...specs]
    } catch {
      // jsx and other acorn-unsupported syntax fall through to the textual scan below
    }
  }
  const patterns = [/\bfrom\s*['"]([^'"]+)['"]/g, /\bimport\s+['"]([^'"]+)['"]/g, /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g, /\bnew\s+URL\s*\(\s*['"](\.[^'"]+)['"]/g]
  for (const pattern of patterns) for (const match of source.matchAll(pattern)) specs.add(match[1])
  return [...specs]
}

const resolveSpecifier = (fromRel, spec) => {
  if (typeof spec !== 'string' || !spec.startsWith('.')) return null
  const rel = inPackage(resolve(dirname(join(PLUGIN, fromRel)), spec))
  if (rel === null) return { escape: spec }
  if (rel === '') return null
  const candidates = [rel, `${rel}.js`, `${rel}.mjs`, `${rel}.jsx`, `${rel}.cjs`, `${rel}.json`, toPosix(join(rel, 'index.js')), toPosix(join(rel, 'index.mjs'))]
  for (const candidate of candidates) {
    const abs = join(PLUGIN, candidate)
    if (existsSync(abs) && statSync(abs).isFile()) return { path: candidate }
  }
  return null
}

test('npm pack ships every file the package graph references', () => {
  const packed = packedFiles()
  const packedSet = new Set(packed)
  for (const entry of entryTargets()) {
    assert.ok(packedSet.has(entry), `entry ${entry} is not in the npm pack list`)
  }
  const missing = new Set()
  const escapes = []
  const seen = new Set()
  const queue = packed.filter((file) => JS_FILE_RE.test(file) && !file.endsWith('.d.ts'))
  while (queue.length) {
    const rel = queue.pop()
    if (seen.has(rel)) continue
    seen.add(rel)
    if (GENERATED_BUNDLES.has(rel) || rel.endsWith('.json') || rel.endsWith('.d.ts')) continue
    for (const spec of literalSpecifiers(rel, readFileSync(join(PLUGIN, rel), 'utf8'))) {
      const resolved = resolveSpecifier(rel, spec)
      if (!resolved) continue
      if (resolved.escape) {
        escapes.push(`${rel} -> ${resolved.escape}`)
        continue
      }
      if (!packedSet.has(resolved.path)) missing.add(resolved.path)
      queue.push(resolved.path)
    }
  }
  assert.ok(escapes.length === 0, `shipped files import outside the package root:\n  ${escapes.join('\n  ')}`)
  assert.ok(missing.size === 0, `npm pack would omit referenced file(s):\n  ${[...missing].sort().join('\n  ')}`)
})
