// Shows what the desktop window loads at start: `npm run first-load`.
// It lists the largest source files, and per file the code that start code never calls. A
// module goes into a chunk whole, so one export the first screen uses brings the rest along.
// To find that part, it builds a second time without the on-demand pages: what then goes
// away was only there for them.
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const configFile = fileURLToPath(new URL('../vite.config.js', import.meta.url))
const DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const shortName = source => source.replace(/^.*node_modules\//, 'node_modules/').replace(/^.*?((?:ds-bot|app)\/(?:src|ui)\/)/, '$1')

// Each mapping of a minified line as [column, source index or undefined].
function segments(line) {
  let column = 0
  return line.split(',').filter(Boolean).map((segment) => {
    const values = []
    let shift = 0
    let value = 0
    for (const char of segment) {
      const digit = DIGITS.indexOf(char)
      value |= (digit & 31) << shift
      if (digit & 32) shift += 5
      else {
        values.push(value & 1 ? -(value >> 1) : value >> 1)
        shift = 0
        value = 0
      }
    }
    column += values[0]
    return [column, values[1]]
  })
}

async function startBundle(withPages) {
  const outDir = mkdtempSync(join(tmpdir(), 'ds-bot-first-load-'))
  try {
    await build({
      configFile,
      logLevel: 'silent',
      build: { outDir, sourcemap: 'hidden' },
      plugins: withPages ? [] : [{
        name: 'without-on-demand-pages',
        enforce: 'pre',
        resolveDynamicImport: () => ({ id: 'on-demand:page', external: true }),
      }],
    })
    const queue = [...readFileSync(join(outDir, 'index.html'), 'utf8').matchAll(/assets\/([\w.-]+\.js)/g)].map(match => match[1])
    const files = new Set(queue)
    const bySource = new Map()
    let total = 0
    for (const file of files) {
      const code = readFileSync(join(outDir, 'assets', file), 'utf8')
      total += Buffer.byteLength(code)
      for (const match of code.matchAll(/(?:from|import)\s*["'`]\.\/([\w.-]+\.js)["'`]/g)) files.add(posix.basename(match[1]))
      // The bundler's own runtime has no map.
      const mapPath = join(outDir, 'assets', `${file}.map`)
      if (!existsSync(mapPath)) continue
      const map = JSON.parse(readFileSync(mapPath, 'utf8'))
      // The export list at the end belongs to the chunk, not to its last file.
      const lines = code.replace(/export\s*\{[^{}]*\};?\s*(?:\/\/# .*)?\s*$/, '').split('\n')
      let source = 0
      map.mappings.split(';').forEach((line, index) => {
        const list = segments(line)
        list.forEach(([column, step], at) => {
          if (step === undefined) return
          source += step
          const end = Math.min(list[at + 1]?.[0] ?? Infinity, lines[index]?.length ?? 0)
          const name = shortName(map.sources[source])
          if (end > column) bySource.set(name, (bySource.get(name) ?? 0) + end - column)
        })
      })
    }
    return { total, bySource }
  } finally {
    rmSync(outDir, { recursive: true, force: true })
  }
}

const [full, startOnly] = await Promise.all([startBundle(true), startBundle(false)])
const table = (rows, count) => rows.sort((a, b) => b[0] - a[0]).slice(0, count)
  .map(([size, ...rest]) => `${String(size).padStart(8)}  ${rest.join('  ')}`).join('\n')
const unused = [...full.bySource].map(([name, size]) => [size - (startOnly.bySource.get(name) ?? 0), name]).filter(([size]) => size >= 300)

console.log(`First load: ${(full.total / 1024).toFixed(1)} KiB\n`)
console.log(`Largest files (bytes)\n${table([...full.bySource].map(([name, size]) => [size, name]), 25)}\n`)
console.log(`Only used by pages that load on demand (bytes)\n${table(unused, 25)}`)
