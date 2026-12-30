// Full-workspace file search with `.gitignore` support, batched/incremental streaming
// (no artificial match-count cap), cancellation, and explicit incomplete-result reporting.
import { randomUUID } from 'node:crypto'
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { extname, join, relative, sep } from 'node:path'

const MAX_SEARCH_SESSIONS = 8
const SEARCH_SESSION_TTL_MS = 30_000
const DEFAULT_BATCH_MS = 120
const MAX_BATCH_MS = 2_000
const DEFAULT_MAX_DEPTH = 64
const MAX_GITIGNORE_BYTES = 256 * 1024
const ALWAYS_IGNORED_DIRS = new Set(['.git'])

const toPosixRel = (root, target) => {
  const rel = relative(root, target)
  if (!rel || rel === '.') return ''
  return sep === '/' ? rel : rel.split(sep).join('/')
}

const OP_CHAR = 1
const OP_QMARK = 2
const OP_CLASS = 3
const OP_STAR = 4
const OP_GLOBSTAR = 5
const OP_ANY_DIRS_ENTER = 6
const OP_ANY_DIRS_LOOP = 7
const OP_ACCEPT = 8

function parseCharClass(glob, start) {
  let j = start + 1
  if (j >= glob.length) return null
  let negated = false
  if (glob[j] === '!' || glob[j] === '^') {
    negated = true
    j += 1
  }
  const singles = new Set()
  const ranges = []
  let first = true
  while (j < glob.length) {
    if (glob[j] === ']' && !first) {
      return { token: { negated, singles, ranges }, nextIndex: j + 1 }
    }
    first = false
    let ch = glob[j]
    if (ch === '\\' && j + 1 < glob.length) {
      ch = glob[j + 1]
      j += 2
    } else {
      j += 1
    }
    if (j + 1 < glob.length && glob[j] === '-' && glob[j + 1] !== ']') {
      j += 1
      let endCh = glob[j]
      if (endCh === '\\' && j + 1 < glob.length) {
        endCh = glob[j + 1]
        j += 2
      } else {
        j += 1
      }
      const lo = ch.charCodeAt(0)
      const hi = endCh.charCodeAt(0)
      // Match git wildmatch.c: reversed ranges like `[z-a]` still match the leading char `z`
      // while treating the range itself as empty.
      if (lo <= hi) ranges.push([lo, hi])
      else singles.add(ch)
    } else {
      singles.add(ch)
    }
  }
  return null
}

function matchCharClass(cls, ch) {
  let matched = cls.singles.has(ch)
  if (!matched && cls.ranges.length > 0) {
    const code = ch.charCodeAt(0)
    for (let i = 0; i < cls.ranges.length; i += 1) {
      const [lo, hi] = cls.ranges[i]
      if (code >= lo && code <= hi) {
        matched = true
        break
      }
    }
  }
  return cls.negated ? !matched : matched
}

// Compiles a `.gitignore` glob into a linear-time Thompson NFA so adversarial patterns
// (e.g. `a*a*a*...b`) evaluate in O(states * pathLength) with zero regex backtracking.
function compileGlobNfa(glob) {
  const ops = []
  const chars = []
  const classes = []
  const pushState = (op, ch = '', cls = null) => {
    ops.push(op)
    chars.push(ch)
    classes.push(cls)
  }
  let i = 0
  while (i < glob.length) {
    const ch = glob[i]
    if (ch === '\\' && i + 1 < glob.length) {
      pushState(OP_CHAR, glob[i + 1])
      i += 2
      continue
    }
    if (ch === '*') {
      let stars = 1
      while (i + stars < glob.length && glob[i + stars] === '*') stars += 1
      i += stars
      if (stars >= 2) {
        if (glob[i] === '/') {
          i += 1
          // Collapse redundant consecutive `**/` or `**/**/` segments.
          while (glob.startsWith('**/', i)) i += 3
          if (ops.at(-1) !== OP_GLOBSTAR && ops.at(-1) !== OP_ANY_DIRS_LOOP) {
            pushState(OP_ANY_DIRS_ENTER)
            pushState(OP_ANY_DIRS_LOOP)
          }
        } else if (ops.at(-1) !== OP_GLOBSTAR) {
          pushState(OP_GLOBSTAR)
        }
      } else if (ops.at(-1) !== OP_STAR && ops.at(-1) !== OP_GLOBSTAR) {
        pushState(OP_STAR)
      }
      continue
    }
    if (ch === '?') {
      pushState(OP_QMARK)
      i += 1
      continue
    }
    if (ch === '[') {
      const parsed = parseCharClass(glob, i)
      if (parsed) {
        pushState(OP_CLASS, '', parsed.token)
        i = parsed.nextIndex
        continue
      }
    }
    pushState(OP_CHAR, ch)
    i += 1
  }
  pushState(OP_ACCEPT)
  return { ops, chars, classes, acceptState: ops.length - 1 }
}

let nfaScratchA = new Uint8Array(64)
let nfaScratchB = new Uint8Array(64)
const nameCollator = new Intl.Collator(undefined, { sensitivity: 'base' })

function matchGlobNfa(nfa, str, anchored) {
  const { ops, chars, classes, acceptState } = nfa
  const stateCount = acceptState + 1
  if (nfaScratchA.length < stateCount) {
    nfaScratchA = new Uint8Array(stateCount)
    nfaScratchB = new Uint8Array(stateCount)
  }
  let cur = nfaScratchA
  let next = nfaScratchB
  cur.fill(0, 0, stateCount)
  cur[0] = 1

  const expandEpsilon = (arr) => {
    for (let s = 0; s < acceptState; s += 1) {
      if (!arr[s]) continue
      const op = ops[s]
      if (op === OP_STAR || op === OP_GLOBSTAR) {
        arr[s + 1] = 1
      } else if (op === OP_ANY_DIRS_ENTER) {
        arr[s + 1] = 1
        arr[s + 2] = 1
      }
    }
  }

  for (let i = 0; i < str.length; i += 1) {
    expandEpsilon(cur)
    const ch = str[i]
    next.fill(0, 0, stateCount)
    let anyNext = false
    for (let s = 0; s < acceptState; s += 1) {
      if (!cur[s]) continue
      const op = ops[s]
      if (op === OP_CHAR) {
        if (ch === chars[s]) { next[s + 1] = 1; anyNext = true }
      } else if (op === OP_QMARK) {
        if (ch !== '/') { next[s + 1] = 1; anyNext = true }
      } else if (op === OP_CLASS) {
        if (ch !== '/' && matchCharClass(classes[s], ch)) { next[s + 1] = 1; anyNext = true }
      } else if (op === OP_STAR) {
        if (ch !== '/') { next[s] = 1; anyNext = true }
      } else if (op === OP_GLOBSTAR) {
        next[s] = 1
        anyNext = true
      } else if (op === OP_ANY_DIRS_LOOP) {
        next[s] = 1
        anyNext = true
        if (ch === '/') next[s + 1] = 1
      }
    }
    if (!anchored && ch === '/') {
      next[0] = 1
      anyNext = true
    }
    if (!anyNext) {
      if (anchored) return false
      const nextSlash = str.indexOf('/', i + 1)
      if (nextSlash < 0) return false
      i = nextSlash
      cur.fill(0, 0, stateCount)
      cur[0] = 1
      continue
    }
    const tmp = cur
    cur = next
    next = tmp
  }

  expandEpsilon(cur)
  return cur[acceptState] === 1
}

function stripUnescapedTrailingSpaces(line) {
  let end = line.length
  while (end > 0 && line[end - 1] === ' ') {
    let backslashes = 0
    for (let k = end - 2; k >= 0 && line[k] === '\\'; k -= 1) backslashes += 1
    if (backslashes % 2 === 1) break
    end -= 1
  }
  return line.slice(0, end)
}

/**
 * Parses `.gitignore` file contents into ordered matcher rules scoped to `baseRel` ('' for root).
 */
export function parseGitignore(text, baseRel = '') {
  if (typeof text !== 'string' || text === '') return []
  const rules = []
  const prefix = baseRel ? `${baseRel.replace(/^\/+|\/+$/g, '')}/` : ''
  for (const rawLine of text.split(/\r?\n/)) {
    const cleaned = stripUnescapedTrailingSpaces(rawLine)
    if (cleaned === '' || cleaned.startsWith('#')) continue
    let pattern = cleaned
    let negated = false
    if (pattern.startsWith('!')) {
      negated = true
      pattern = pattern.slice(1)
    } else if (pattern.startsWith('\\#') || pattern.startsWith('\\!')) {
      pattern = pattern.slice(1)
    }
    if (pattern === '') continue
    let dirOnly = false
    if (pattern.endsWith('/')) {
      dirOnly = true
      pattern = pattern.replace(/\/+$/, '')
    }
    if (pattern === '') continue
    const leadingSlash = pattern.startsWith('/')
    if (leadingSlash) pattern = pattern.slice(1)
    const anchored = leadingSlash || pattern.includes('/')
    const hasMeta = /[*?[\\]/.test(pattern)
    let fastKind = 0
    let fastText = ''
    if (!anchored && !hasMeta) {
      // Plain basename literal (e.g. `dist`, `node_modules`, `Thumbs.db`).
      fastKind = 1
      fastText = pattern
    } else if (!anchored && pattern.startsWith('*') && !pattern.startsWith('**') && !/[*?[\\]/.test(pattern.slice(1))) {
      // Unanchored basename suffix (e.g. `*.log`, `*.map`).
      fastKind = 2
      fastText = pattern.slice(1)
    } else if (anchored && !hasMeta) {
      // Anchored exact relative path (e.g. `/build/out`).
      fastKind = 3
      fastText = pattern
    }
    const nfa = fastKind === 0 ? compileGlobNfa(pattern) : null
    rules.push({
      prefix,
      negated,
      dirOnly,
      anchored,
      fastKind,
      fastText,
      nfa,
    })
  }
  return rules
}

function matchRule(rule, scoped, baseName) {
  if (rule.fastKind === 1) {
    return baseName === rule.fastText
  }
  if (rule.fastKind === 2) {
    return baseName.length >= rule.fastText.length && baseName.endsWith(rule.fastText)
  }
  if (rule.fastKind === 3) {
    return scoped === rule.fastText
  }
  return matchGlobNfa(rule.nfa, scoped, rule.anchored)
}

function isDirectlyGitignored(rules, relPath, isDir, baseName) {
  let base = baseName
  if (base === undefined) {
    const slash = relPath.lastIndexOf('/')
    base = slash === -1 ? relPath : relPath.slice(slash + 1)
  }
  // Last matching rule wins, so scanning backwards lets us return on the first hit.
  for (let i = rules.length - 1; i >= 0; i -= 1) {
    const rule = rules[i]
    if (rule.dirOnly && !isDir) continue
    let scoped = relPath
    if (rule.prefix !== '') {
      if (!relPath.startsWith(rule.prefix)) continue
      scoped = relPath.slice(rule.prefix.length)
      if (scoped === '') continue
    }
    if (matchRule(rule, scoped, base)) {
      return !rule.negated
    }
  }
  return false
}

/**
 * Evaluates layered `.gitignore` rules against a workspace-relative POSIX path,
 * matching Git semantics: if any parent directory is ignored, descendants cannot
 * be re-included, and a negated directory rule permits traversing that directory
 * without overriding ignore rules on descendant files.
 */
export function isGitignored(rules, relPath, isDir) {
  if (!Array.isArray(rules) || rules.length === 0 || !relPath) return false
  let slash = relPath.indexOf('/')
  while (slash !== -1) {
    if (isDirectlyGitignored(rules, relPath.slice(0, slash), true)) return true
    slash = relPath.indexOf('/', slash + 1)
  }
  return isDirectlyGitignored(rules, relPath, isDir)
}

async function readIgnoreFile(filePath, realRoot, withinRoot, isProtectedData) {
  try {
    const realFile = await realpath(filePath)
    if (!withinRoot(realFile, realRoot)) return ''
    if (typeof isProtectedData === 'function' && await isProtectedData(realFile)) return ''
    const info = await stat(realFile)
    if (!info.isFile() || info.size > MAX_GITIGNORE_BYTES) return ''
    return await readFile(realFile, 'utf8')
  } catch {
    return ''
  }
}

// Callers must guarantee `session.tokens.length > 0`; empty `pendingPlainTokens` +
// empty `slashTokens` then means every query token already matched `lowerRelDir`.
function matchesEntryQuery(name, lowerRelDir, pendingPlainTokens, slashTokens) {
  if (pendingPlainTokens.length === 0 && slashTokens.length === 0) return true
  const lowerName = name.toLowerCase()
  for (let i = 0; i < pendingPlainTokens.length; i += 1) {
    if (!lowerName.includes(pendingPlainTokens[i])) return false
  }
  if (slashTokens.length === 0) return true
  const lowerPath = lowerRelDir === '' ? lowerName : `${lowerRelDir}/${lowerName}`
  for (let i = 0; i < slashTokens.length; i += 1) {
    if (!lowerPath.includes(slashTokens[i])) return false
  }
  return true
}

/**
 * Creates a bounded manager of stateful, cancellable, batched workspace searches.
 */
export function createWorkspaceSearcher({ withinRoot, isProtectedData }) {
  const sessions = new Map()
  let disposed = false

  const sweep = (now = Date.now()) => {
    for (const [id, session] of sessions) {
      if (now - session.lastActiveAt > SEARCH_SESSION_TTL_MS || session.done || session.cancelled) {
        sessions.delete(id)
      }
    }
  }

  const cancel = (searchId) => {
    if (typeof searchId !== 'string' || searchId === '') return { ok: true, cancelled: false }
    const session = sessions.get(searchId)
    if (!session) return { ok: true, cancelled: false }
    session.cancelled = true
    sessions.delete(searchId)
    return { ok: true, cancelled: true }
  }

  const dispose = () => {
    disposed = true
    for (const session of sessions.values()) session.cancelled = true
    sessions.clear()
  }

  const search = async ({
    realRoot,
    query = '',
    includeHidden = false,
    respectGitignore = true,
    searchId = '',
    batchMs = DEFAULT_BATCH_MS,
    maxDepth = DEFAULT_MAX_DEPTH,
    signal = null,
  }) => {
    if (disposed) throw Object.assign(new Error('Host is shutting down'), { code: 'bot/refused' })
    sweep()

    const sliceMs = Number.isFinite(Number(batchMs))
      ? Math.max(10, Math.min(MAX_BATCH_MS, Math.round(Number(batchMs))))
      : DEFAULT_BATCH_MS
    const depthCap = Number.isInteger(maxDepth) && maxDepth > 0 ? maxDepth : DEFAULT_MAX_DEPTH

    let session
    if (typeof searchId === 'string' && searchId !== '') {
      session = sessions.get(searchId)
      if (!session || session.root !== realRoot) {
        throw Object.assign(new Error('Search session expired'), { code: 'bot/stale' })
      }
    } else {
      const normalized = String(query ?? '').trim().toLowerCase()
      const tokens = normalized.split(/\s+/).filter(Boolean)
      if (tokens.length === 0) {
        return {
          root: realRoot,
          searchId: null,
          entries: [],
          done: true,
          scannedDirs: 0,
          scannedFiles: 0,
          incomplete: false,
          incompleteReasons: [],
          truncated: false,
        }
      }
      while (sessions.size >= MAX_SEARCH_SESSIONS) {
        const oldestKey = sessions.keys().next().value
        if (oldestKey === undefined) break
        const oldest = sessions.get(oldestKey)
        if (oldest) oldest.cancelled = true
        sessions.delete(oldestKey)
      }
      const rootRules = []
      if (respectGitignore) {
        const excludeText = await readIgnoreFile(join(realRoot, '.git', 'info', 'exclude'), realRoot, withinRoot, isProtectedData)
        if (excludeText) rootRules.push(...parseGitignore(excludeText, ''))
      }
      const plainTokens = []
      const slashTokens = []
      for (const token of tokens) {
        if (token.includes('/')) slashTokens.push(token)
        else plainTokens.push(token)
      }
      const id = `search-${randomUUID().slice(0, 8)}`
      session = {
        id,
        root: realRoot,
        tokens,
        plainTokens,
        slashTokens,
        includeHidden: includeHidden === true,
        respectGitignore: respectGitignore !== false,
        maxDepth: depthCap,
        // Queue items: { dirAbs, relDir, depth, rules }
        queue: [{ dirAbs: realRoot, relDir: '', depth: 0, rules: rootRules }],
        queueHead: 0,
        // In-progress directory cursor so wide directories obey `batchMs` slicing without duplicates.
        activeDir: null,
        scannedDirs: 0,
        scannedFiles: 0,
        incompleteReasons: new Set(),
        done: false,
        cancelled: false,
        lastActiveAt: Date.now(),
      }
      sessions.set(id, session)
    }

    session.lastActiveAt = Date.now()
    const batch = []
    const deadline = Date.now() + sliceMs
    let processed = 0

    while (session.activeDir !== null || session.queueHead < session.queue.length) {
      if (disposed || session.cancelled || signal?.aborted) {
        session.cancelled = true
        session.incompleteReasons.add('cancelled')
        sessions.delete(session.id)
        return {
          root: realRoot,
          searchId: session.id,
          entries: batch,
          done: true,
          cancelled: true,
          scannedDirs: session.scannedDirs,
          scannedFiles: session.scannedFiles,
          incomplete: true,
          incompleteReasons: [...session.incompleteReasons],
          truncated: true,
        }
      }
      if (processed > 0 && Date.now() >= deadline) break

      if (session.activeDir === null) {
        const current = session.queue[session.queueHead]
        session.queue[session.queueHead] = undefined
        session.queueHead += 1
        if (session.queueHead >= 256 && session.queueHead * 2 >= session.queue.length) {
          session.queue = session.queue.slice(session.queueHead)
          session.queueHead = 0
        }
        session.scannedDirs += 1
        processed += 1

        let rawEntries
        try {
          rawEntries = await readdir(current.dirAbs, { withFileTypes: true })
        } catch (err) {
          // On Node 24+, `readdir({ withFileTypes: true })` internally calls `lstat` on
          // `DT_UNKNOWN` entries (NFS/FUSE/overlayfs/etc.). If a single child entry vanishes
          // (`ENOENT`) or denies access (`EACCES`/`EPERM`) mid-scan, the whole `readdir`
          // rejects even though the directory itself is readable. Fall back to plain
          // `readdir(dir)` (entry names only) and let per-entry `lstat` below skip only the
          // affected entry without dropping healthy siblings.
          try {
            const names = await readdir(current.dirAbs)
            rawEntries = names.map(name => ({ name, unknownType: true }))
          } catch (fallbackErr) {
            const code = fallbackErr?.code ?? err?.code
            if (code === 'EACCES' || code === 'EPERM') session.incompleteReasons.add('permission')
            else session.incompleteReasons.add('unreadable')
            continue
          }
        }

        // Only probe `.gitignore` when `readdir` shows a case-insensitive non-directory candidate
        // so case-insensitive filesystems with `.GitIgnore` still resolve literal `.gitignore`,
        // while directories with no ignore file avoid a wasted `realpath` syscall.
        let rules = current.rules
        if (session.respectGitignore) {
          const hasIgnoreCandidate = rawEntries.some(
            entry => entry.name.toLowerCase() === '.gitignore' && (entry.unknownType === true || !entry.isDirectory()),
          )
          if (hasIgnoreCandidate) {
            const localIgnore = await readIgnoreFile(join(current.dirAbs, '.gitignore'), realRoot, withinRoot, isProtectedData)
            if (localIgnore) {
              const parsed = parseGitignore(localIgnore, current.relDir)
              if (parsed.length > 0) rules = [...rules, ...parsed]
            }
          }
        }

        rawEntries.sort((a, b) => nameCollator.compare(a.name, b.name))
        const lowerRelDir = current.relDir.toLowerCase()
        const pendingPlainTokens = lowerRelDir === ''
          ? session.plainTokens
          : session.plainTokens.filter(token => !lowerRelDir.includes(token))
        session.activeDir = {
          dirAbs: current.dirAbs,
          relDir: current.relDir,
          lowerRelDir,
          pendingPlainTokens,
          depth: current.depth,
          rules,
          entries: rawEntries,
          index: 0,
        }
      }

      const active = session.activeDir
      while (active.index < active.entries.length) {
        if (disposed || session.cancelled || signal?.aborted) break
        if (processed > 0 && Date.now() >= deadline) break
        const entry = active.entries[active.index]
        active.index += 1
        processed += 1

        const name = entry.name
        if (ALWAYS_IGNORED_DIRS.has(name)) continue
        if (!session.includeHidden && name.startsWith('.')) continue

        const full = join(active.dirAbs, name)
        const relPath = active.relDir ? `${active.relDir}/${name}` : name

        // Filesystems without `d_type` (NFS, SMB, FUSE, overlayfs, older XFS, some
        // container mounts) report every dirent as DT_UNKNOWN: `isSymbolicLink()`,
        // `isDirectory()` and `isFile()` are all false. Trusting that would skip the
        // `.gitignore` check entirely and, worse, miss symlinked directories, so a
        // symlink cycle would be descended until `maxDepth`. Resolve the real kind
        // once via `lstat` (not `stat`: symlinks must stay symlinks); filesystems
        // with known types never pay for this extra call.
        let isSymlink = entry.unknownType === true ? false : entry.isSymbolicLink()
        let direntIsDir = entry.unknownType === true ? false : entry.isDirectory()
        let direntIsFile = entry.unknownType === true ? false : entry.isFile()
        if (!isSymlink && !direntIsDir && !direntIsFile) {
          let lst
          try {
            lst = await lstat(full)
          } catch (err) {
            if (err?.code === 'EACCES' || err?.code === 'EPERM') session.incompleteReasons.add('permission')
            continue
          }
          isSymlink = lst.isSymbolicLink()
          direntIsDir = lst.isDirectory()
          direntIsFile = lst.isFile()
        }
        // BFS only descends into non-ignored directories, so ancestors of `relPath` are
        // already known not to be ignored; evaluating `isDirectlyGitignored` avoids
        // re-testing every ancestor prefix on every child entry.
        if (!isSymlink && session.respectGitignore && (direntIsDir || direntIsFile)) {
          if (active.rules.length > 0 && isDirectlyGitignored(active.rules, relPath, direntIsDir, name)) continue
        }

        const matched = matchesEntryQuery(name, active.lowerRelDir, active.pendingPlainTokens, session.slashTokens)
        // Non-symlink regular files that do not match the query never enter the result set
        // or the BFS queue. `isProtectedData` is directory-prefix based (every entered
        // directory is verified via `realpath` + `withinRoot` + `isProtectedData`), so
        // skipping per-file `realpath` + `stat` here preserves the security fence for every
        // matched file, directory, and symlink. Note: `scannedFiles` may count unreadable
        // unmatched files that previously failed `stat`.
        if (!isSymlink && direntIsFile && !matched) {
          session.scannedFiles += 1
          continue
        }

        let realEntry
        try {
          realEntry = await realpath(full)
        } catch {
          continue
        }
        if (!withinRoot(realEntry, realRoot) || await isProtectedData(realEntry)) continue

        let info
        try {
          info = await stat(realEntry)
        } catch {
          continue
        }
        const kind = info.isDirectory() ? 'dir' : info.isFile() ? 'file' : null
        if (kind === null) continue
        if (isSymlink && kind === 'dir') continue

        const isDir = kind === 'dir'
        if (isSymlink && session.respectGitignore && active.rules.length > 0 && isDirectlyGitignored(active.rules, relPath, isDir, name)) continue

        if (!isDir) session.scannedFiles += 1

        if (matched) {
          batch.push({
            name,
            path: toPosixRel(realRoot, full),
            kind,
            size: isDir ? 0 : info.size,
            mtimeMs: Math.round(info.mtimeMs),
            ext: isDir ? '' : extname(name).toLowerCase(),
          })
        }

        if (isDir) {
          if (active.depth + 1 >= session.maxDepth) {
            session.incompleteReasons.add('depth')
          } else {
            session.queue.push({
              dirAbs: full,
              relDir: relPath,
              depth: active.depth + 1,
              rules: active.rules,
            })
          }
        }
      }

      if (active.index >= active.entries.length) {
        session.activeDir = null
      } else {
        break
      }
    }

    if (disposed || session.cancelled || signal?.aborted) {
      session.cancelled = true
      session.incompleteReasons.add('cancelled')
      sessions.delete(session.id)
      return {
        root: realRoot,
        searchId: session.id,
        entries: batch,
        done: true,
        cancelled: true,
        scannedDirs: session.scannedDirs,
        scannedFiles: session.scannedFiles,
        incomplete: true,
        incompleteReasons: [...session.incompleteReasons],
        truncated: true,
      }
    }

    const done = session.activeDir === null && session.queueHead >= session.queue.length
    if (done) {
      session.done = true
      sessions.delete(session.id)
    } else {
      session.lastActiveAt = Date.now()
    }

    const incompleteReasons = [...session.incompleteReasons]
    const incomplete = incompleteReasons.length > 0
    return {
      root: realRoot,
      searchId: done ? null : session.id,
      entries: batch,
      done,
      scannedDirs: session.scannedDirs,
      scannedFiles: session.scannedFiles,
      incomplete,
      incompleteReasons,
      truncated: incomplete,
    }
  }

  return { search, cancel, dispose }
}
