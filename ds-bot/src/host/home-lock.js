// One writer per plugin home. dsh Web and dsh Desktop share ~/.dsh, and each host keeps
// the team in memory and writes state.json whole, so two hosts at once would undo each
// other's changes. The first host to load takes `state.lock`; a second one only reads.
//
// The lock is a small JSON file (pid, host, a random token) whose mtime the holder bumps
// on a timer. A live holder on the same host needs both: a process that still runs under
// that pid and a heartbeat fresher than `staleMs` — or, when the heartbeat is older than
// that, proof that the pid is still the very process that wrote the lock. The heartbeat
// alone cannot tell a holder whose event loop is stalled (heavy load, a laptop waking
// from sleep before the first beat lands) from a crashed one, and taking the lock from a
// stalled-but-alive holder gives two writers at once — the worst outcome. So the holder
// records the kernel identity of its process in the lock (`pidStart`): the starttime field
// of /proc on Linux, `ps lstart` read at a fixed timezone on macOS, the kernel UTC start
// time from PowerShell on Windows. A pid reused by a later process cannot keep that
// identity. And where the identity cannot be read at all while the pid is alive — an
// overloaded machine that times the probe out, restricted permissions — the probe stays
// conservative and leaves the lock alone: a truly dead holder fails the pid check itself,
// so the lock is still freed at once and this never deadlocks. Only a lock with no
// identity in it at all (written before this existed) falls back to the heartbeat alone.
// The token, not the pid, decides ownership: a holder that finds another token has lost
// the lock.
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fstatSync, ftruncateSync, linkSync, openSync, readdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeSync } from 'node:fs'
import { hostname } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { pidAlive, processStartDefault } from './process-identity.js'

export { createWinProcessTimeProbe, pidAlive, processStartDefault, procStatStart, psLstart, WIN_NATIVE_UNAVAILABLE } from './process-identity.js'

// A quit that ends the process without running the plugin's cleanup (a shutdown
// timeout, a signal handler that exits) still lets go of the lock: an exit listener
// deletes the file this process wrote, and only while its token is still in it, so a
// host that lost the lock never erases the new holder's.
const held = new Set()
process.once('exit', () => {
  for (const release of held) {
    try { release() } catch {}
  }
})

const safeTokenKey = (tokenValue) => {
  if (typeof tokenValue === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(tokenValue)) {
    return tokenValue
  }
  return createHash('sha256').update(String(tokenValue ?? '')).digest('hex').slice(0, 24)
}

const reclaimGuardKey = (holder, targetStat) => {
  if (holder !== null && typeof holder === 'object' && typeof holder.token === 'string' && holder.token !== '') {
    return `t-${safeTokenKey(holder.token)}`
  }
  if (holder === null) {
    const id = targetStat ? `${targetStat.size}:${Math.trunc(targetStat.mtimeMs)}` : 'raw'
    return `corrupt-${createHash('sha256').update(id).digest('hex').slice(0, 16)}`
  }
  return `legacy-${createHash('sha256').update(JSON.stringify(holder)).digest('hex').slice(0, 16)}`
}

export function homeLock(path, {
  staleMs = 60_000,
  beatMs = 15_000,
  host = hostname(),
  pid = process.pid,
  isAlive = pidAlive,
  now = Date.now,
  platform = process.platform,
  processStart = processStartDefault,
  onWarn = (...args) => console.warn(...args),
} = {}) {
  let token = randomUUID()
  let tombstoned = false
  let timer
  let ownStart
  let startKnown = false

  // A lock held on another host — a replaced container is the common case — cannot be
  // checked by pid, so before this file existed only the heartbeat's age decided, and a
  // dead holder blocked every new instance for the whole `staleMs` window (#1273). The
  // heartbeat itself is the liveness proof instead: a live holder bumps the file's mtime
  // every `beatMs`, so a foreign lock stays live only while its mtime actually advances.
  // Each path is observed once, and a heartbeat that has not moved one beat window later
  // (`beatMs` plus a margin for the worst-case phase and filesystem timestamp jitter) can
  // only belong to a dead holder: takeover is never possible from a live one, because a
  // live one's beat always moves the mtime inside the window. A replaced lock (a new
  // token or host at the same path) starts a fresh observation, so the probe can never
  // complete against a successor that took over mid-probe.
  const foreignProbeMs = beatMs + 1100
  const foreignObservations = new Map() // filePath -> { key, mtimeMs, since, dead }
  const foreignAliveAt = (filePath, holder) => {
    if (ageAt(filePath) >= staleMs) return false
    const stat = statAt(filePath)
    if (stat === undefined) return false
    const key = `${holder?.token ?? ''}:${holder?.host ?? ''}`
    const seen = foreignObservations.get(filePath)
    if (seen !== undefined && seen.key === key) {
      if (stat.mtimeMs > seen.mtimeMs) {
        // Proof of life: the beat moved inside the window. The clock restarts —
        // a holder that stalled once is alive, and only a new frozen window counts.
        foreignObservations.set(filePath, { key, mtimeMs: stat.mtimeMs, since: now(), dead: false })
        return true
      }
      // The death verdict is sticky for as long as the file still names the same
      // holder: the reclaim path re-reads the lock inside its critical section, and a
      // probe that re-opened on every read would never finish. Only a moved heartbeat
      // or a different holder can lift it, never the mere passage of time.
      if (seen.dead === true) return false
      if (now() - seen.since < foreignProbeMs) return true
      foreignObservations.set(filePath, { ...seen, dead: true })
      return false
    }
    // First sighting or a new holder at the same path: the clock starts now.
    foreignObservations.set(filePath, { key, mtimeMs: stat.mtimeMs, since: now(), dead: false })
    return true
  }
  let cachedReadSig
  let cachedReadValue

  const statSig = (filePath) => {
    try {
      const st = statSync(filePath, { bigint: true })
      // Filesystems without stable inodes (e.g. FAT32/exFAT/SMB/WinFsp report ino === 0)
      // also have coarse timestamp granularity; skip stat caching and read the small lock directly.
      if (!st.ino) return undefined
      // Guard against same-tick in-place overwrites on coarse-granularity filesystems
      // (e.g. Windows 15.6ms ticks, Linux jiffies, or 1s-resolution mounts): only trust
      // the stat fingerprint once the file's latest metadata/content timestamp is at least
      // 2 seconds old.
      const latestMs = Math.max(Number(st.ctimeNs / 1_000_000n), Number(st.mtimeNs / 1_000_000n))
      if (now() - latestMs < 2_000) return undefined
      return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
    } catch {
      return undefined
    }
  }

  // undefined: no lock file; null: a file that does not parse (being written right now).
  const readAt = (filePath) => {
    try {
      return JSON.parse(readFileSync(filePath, 'utf8'))
    } catch (error) {
      return error?.code === 'ENOENT' ? undefined : null
    }
  }
  const read = () => readAt(path)
  const readCached = () => {
    const sig = statSig(path)
    if (sig !== undefined && sig === cachedReadSig) return cachedReadValue
    const value = readAt(path)
    if (sig !== undefined && value !== null && value !== undefined) {
      cachedReadSig = sig
      cachedReadValue = value
    } else {
      cachedReadSig = undefined
      cachedReadValue = undefined
    }
    return value
  }
  const statAt = (filePath) => {
    try { return statSync(filePath) } catch { return undefined }
  }
  const ageAt = (filePath) => {
    const st = statAt(filePath)
    return st === undefined ? Infinity : now() - st.mtimeMs
  }
  const startOf = (target) => {
    try {
      const start = processStart === processStartDefault
        ? processStart(platform, target, { isAlive })
        : processStart(platform, target)
      if (start === null) return null
      return typeof start === 'string' && start !== '' ? start : undefined
    } catch {
      return undefined
    }
  }
  // This process's identity, asked once per held lock: on macOS and Windows it costs a
  // fork, and the answer never changes for the life of the process. Only a successful
  // read is cached — one that failed may succeed at the next claim. And only a real own
  // pid (or a caller that injects its own processStart) pays the fork at all: a made-up
  // pid, as in tests, never spawns ps or PowerShell.
  const ownProcessStart = () => {
    if (!startKnown && (pid === process.pid || processStart !== processStartDefault)) {
      const start = startOf(pid)
      if (typeof start === 'string') {
        ownStart = start
        startKnown = true
      }
    }
    return ownStart
  }

  const liveAt = (filePath, holder, { isGuard = false } = {}) => {
    if (holder === undefined) return false
    if (holder === null || typeof holder !== 'object') return ageAt(filePath) < staleMs
    if (holder.released === true) return false
    if (holder.host !== host) return foreignAliveAt(filePath, holder)
    if (holder.pid === pid) return false
    if (!isAlive(holder.pid)) return false
    if (ageAt(filePath) < staleMs) return true
    // The pid is alive but the heartbeat stopped: either the holder is stalled (heavy
    // load, a machine just woken), it is dead and an unrelated process now owns the pid,
    // or it exited and sits unreaped as a zombie (where kill(pid, 0) still succeeds).
    // Only the process identity can tell them apart, and when the lock records one the
    // probe decides fully: null means confirmed exited (zombie, ESRCH on recheck, Windows
    // elevated-service reuse, or missing `/proc/<pid>/stat` inside an Android/proot sandbox
    // with matching `/proc/self/stat`), a match means the very process is still running, a
    // mismatch a reused pid. An identity that cannot be read at all (undefined — a machine
    // so loaded that ps or PowerShell times out, or Linux `hidepid`/LSM/non-dumpable hiding
    // a live PID) is no evidence of death either, so the probe stays conservative and never
    // takes the lock from a live pid: a truly dead holder fails the pid check above, freeing
    // the lock at once without deadlock.
    if (typeof holder.pidStart === 'string' && holder.pidStart !== '') {
      const start = startOf(holder.pid)
      if (start === null) return false
      if (start === undefined) return isAlive(holder.pid)
      return start === holder.pidStart
    }
    // Reclaim guards are always short-lived files written by current code: if the
    // creator's pidStart probe timed out under load, never declare a live same-host
    // reclaimer dead while its PID is still alive (only confirmed exit frees it).
    if (isGuard) {
      const start = startOf(holder.pid)
      if (start === null) return false
      return isAlive(holder.pid)
    }
    // A lock from before process identities: the heartbeat alone decides, as it always did.
    return false
  }
  const live = holder => liveAt(path, holder)
  const owns = () => {
    const current = readCached()
    return current?.token === token && current?.released !== true
  }

  const beat = () => {
    if (!owns()) {
      stop()
      return
    }
    const time = new Date(now())
    try { utimesSync(path, time, time) } catch {}
    cachedReadSig = undefined
  }
  const stop = () => {
    if (timer !== undefined) clearInterval(timer)
    timer = undefined
  }

  const makeRecord = () => {
    // The process identity is read at most once per process — the one fork on macOS
    // and Windows — when the lock is written, never per heartbeat.
    const record = { pid, host, token, since: now() }
    const start = ownProcessStart()
    if (start !== undefined) record.pidStart = start
    return record
  }

  const activateHeld = () => {
    stop()
    timer = setInterval(beat, beatMs)
    timer.unref?.()
    held.add(release)
  }

  // Publish a complete JSON payload at `filePath` exclusively (never exposing an
  // empty half-written file that another process could classify as a dead null lock
  // after `staleMs`). Uses kernel-atomic `linkSync(tmp, filePath)` (EEXIST on race)
  // on POSIX/NTFS, falling back to `openSync(filePath, 'wx')` only on filesystems
  // that reject hard links (`ENOSYS`/`EPERM`/`EXDEV`/`ENOTSUP`).
  const createExclusiveFile = (filePath, payload) => {
    const serialized = JSON.stringify(payload)
    const tmpPath = `${filePath}.tmp.${pid}.${randomUUID()}`
    let tmpCreated = false
    try {
      let fd
      try {
        fd = openSync(tmpPath, 'wx')
        tmpCreated = true
        writeSync(fd, serialized, undefined, 'utf8')
      } finally {
        if (fd !== undefined) {
          try { closeSync(fd) } catch {}
        }
      }
      try {
        linkSync(tmpPath, filePath)
        return true
      } catch (linkError) {
        if (linkError?.code === 'EEXIST') return false
        if (linkError?.code !== 'ENOSYS' && linkError?.code !== 'EPERM' && linkError?.code !== 'EXDEV' && linkError?.code !== 'ENOTSUP') {
          throw linkError
        }
      }
    } finally {
      if (tmpCreated) {
        try { unlinkSync(tmpPath) } catch {}
      }
    }
    // Fallback for filesystems without hard-link support: write exclusively and
    // verify our own token + file identity remain at `filePath` before succeeding.
    // Never unlink `filePath` on write error (stat+unlink is not atomic; an
    // incomplete file is safely reclaimed by the stale-lock path).
    const expectedBytes = Buffer.byteLength(serialized, 'utf8')
    let fd
    let createdStat
    try {
      fd = openSync(filePath, 'wx')
      createdStat = fstatSync(fd)
    } catch (error) {
      if (fd !== undefined) {
        try { closeSync(fd) } catch {}
      }
      if (error?.code === 'EEXIST') return false
      throw error
    }
    const sameCreatedFile = () => {
      const cur = statAt(filePath)
      if (!cur || !createdStat) return false
      if (typeof createdStat.isFile === 'function' && !createdStat.isFile()) return false
      if (typeof cur.isFile === 'function' && !cur.isFile()) return false
      if (cur.size !== expectedBytes) return false
      const createdHasIno = Boolean(createdStat.ino)
      const curHasIno = Boolean(cur.ino)
      if (createdHasIno && curHasIno) {
        return cur.dev === createdStat.dev && cur.ino === createdStat.ino
      }
      if (createdHasIno !== curHasIno) return false
      // Volumes without stable inodes (Windows FAT32/exFAT/SMB/WinFsp report ino === 0)
      // cannot identify files by (dev, ino); verify device when present and rely on exact
      // size + unique token verification below (matching `sameLockTarget`).
      if (createdStat.dev && cur.dev && cur.dev !== createdStat.dev) return false
      return true
    }
    try {
      writeSync(fd, serialized, undefined, 'utf8')
    } finally {
      try { closeSync(fd) } catch {}
    }
    return sameCreatedFile()
      && typeof payload?.token === 'string'
      && payload.token !== ''
      && readAt(filePath)?.token === payload.token
  }

  const tryCreateLock = () => {
    if (tombstoned) {
      token = randomUUID()
      tombstoned = false
    }
    if (!createExclusiveFile(path, makeRecord())) return false
    cachedReadSig = undefined
    cachedReadValue = undefined
    activateHeld()
    return true
  }

  const sameLockTarget = (expected, current, expectedStat, currentStat) => {
    if (current === undefined) return false
    if (expected === null) {
      if (current !== null) return false
      if (expectedStat && currentStat) {
        if (expectedStat.ino && currentStat.ino && (expectedStat.dev !== currentStat.dev || expectedStat.ino !== currentStat.ino)) {
          return false
        }
        if (expectedStat.mtimeMs !== currentStat.mtimeMs || expectedStat.size !== currentStat.size) {
          return false
        }
      }
      return true
    }
    if (current === null) return false
    if (typeof expected?.token === 'string' && expected.token !== '') {
      return current?.token === expected.token
    }
    return JSON.stringify(current) === JSON.stringify(expected)
  }

  const markReleasedAt = (filePath, expectedToken) => {
    let fd
    try {
      fd = openSync(filePath, 'r+')
    } catch (error) {
      if (error?.code === 'ENOENT') return 'gone'
      throw error
    }
    try {
      const parsed = JSON.parse(readFileSync(fd, 'utf8'))
      if (parsed?.token !== expectedToken) return 'replaced'
      if (parsed.released === true) return 'marked'
      const payload = Buffer.from(JSON.stringify({ ...parsed, released: true, releasedAt: now() }), 'utf8')
      ftruncateSync(fd, 0)
      writeSync(fd, payload, 0, payload.length, 0)
      return 'marked'
    } finally {
      try { closeSync(fd) } catch {}
    }
  }

  const cleanupGuardFile = (guardPath, expectedToken) => {
    if (readAt(guardPath)?.token !== expectedToken) return
    try {
      unlinkSync(guardPath)
    } catch (error) {
      if (error?.code === 'ENOENT') return
      try { markReleasedAt(guardPath, expectedToken) } catch {}
    }
  }

  const guardDir = dirname(path)
  const lockBase = basename(path)
  const guardPathOf = (guardKey, gen) => join(guardDir, gen === 0 ? `${lockBase}.reclaim.${guardKey}` : `${lockBase}.reclaim.${guardKey}.${gen}`)

  // List every existing reclaim guard file for `guardKey` (ignoring `.tmp.` staging
  // files), sorted by generation (`gen = 0` for `.reclaim.<key>`, `gen = N` for
  // `.reclaim.<key>.<N>`). Scanning the directory eliminates any fixed generation cap
  // so recovery succeeds in one pass even after arbitrarily many crashed reclaimers.
  const listGuardsFor = (guardKey) => {
    const exact = `${lockBase}.reclaim.${guardKey}`
    const numberedPrefix = `${exact}.`
    let names
    try {
      names = readdirSync(guardDir)
    } catch {
      return []
    }
    const found = []
    for (const name of names) {
      if (name === exact) {
        found.push({ gen: 0, path: join(guardDir, name) })
        continue
      }
      if (!name.startsWith(numberedPrefix)) continue
      const suffix = name.slice(numberedPrefix.length)
      if (!/^[1-9]\d*$/.test(suffix)) continue
      const gen = Number(suffix)
      if (Number.isSafeInteger(gen)) found.push({ gen, path: join(guardDir, name) })
    }
    found.sort((a, b) => a.gen - b.gen)
    return found
  }

  // Atomically reclaim a dead/stale/released lock file behind a per-target,
  // generation-stamped exclusive guard published atomically via `linkSync`.
  // Contenders never unlink dead guards before acquiring `maxExistingGen + 1`; after
  // publishing their own guard, they re-scan every guard for `guardKey` to confirm
  // no new/live contender exists at any generation and every prior dead guard still
  // matches its exact dead snapshot. Cleanup ALWAYS unlinks prior dead guards BEFORE
  // unlinking own guard, guaranteeing at most one live reclaimer in the critical section.
  const tryReclaimStale = (holder, holderStat) => {
    const guardKey = reclaimGuardKey(holder, holderStat)
    const reclaimToken = randomUUID()
    const guardRecord = {
      pid,
      host,
      token: reclaimToken,
      targetToken: holder?.token ?? null,
      at: now(),
      ...(ownProcessStart() !== undefined ? { pidStart: ownProcessStart() } : {}),
    }

    const existing = listGuardsFor(guardKey)
    const deadPriorGuards = []
    for (const entry of existing) {
      const guardHolder = readAt(entry.path)
      if (guardHolder === undefined) return 'retry'
      if (liveAt(entry.path, guardHolder, { isGuard: true })) return guardHolder
      deadPriorGuards.push({ gen: entry.gen, path: entry.path, holder: guardHolder, stat: statAt(entry.path) })
    }
    const nextGen = existing.length === 0 ? 0 : existing[existing.length - 1].gen + 1
    const ownGuardPath = guardPathOf(guardKey, nextGen)
    if (!createExclusiveFile(ownGuardPath, guardRecord)) return 'retry'

    let enteredCritical = false
    try {
      // Confirm our own guard is intact and that the full set of guards for `guardKey`
      // still consists solely of our own guard plus the exact dead snapshots observed
      // before we acquired `nextGen` (no concurrent contender at any lower or higher gen).
      if (readAt(ownGuardPath)?.token !== reclaimToken) return 'retry'
      const afterGuards = listGuardsFor(guardKey)
      const priorByPath = new Map(deadPriorGuards.map(g => [g.path, g]))
      let seenOwn = false
      let matchedPriors = 0
      for (const entry of afterGuards) {
        if (entry.path === ownGuardPath) {
          seenOwn = true
          continue
        }
        const prior = priorByPath.get(entry.path)
        if (prior === undefined) return 'retry'
        const currentPrior = readAt(prior.path)
        const currentPriorStat = statAt(prior.path)
        if (currentPrior === undefined
          || liveAt(prior.path, currentPrior, { isGuard: true })
          || !sameLockTarget(prior.holder, currentPrior, prior.stat, currentPriorStat)) {
          return 'retry'
        }
        matchedPriors += 1
      }
      if (!seenOwn || matchedPriors !== deadPriorGuards.length) return 'retry'

      enteredCritical = true
      const current = read()
      if (current === undefined) {
        return tryCreateLock() ? 'claimed' : 'retry'
      }
      const currentStat = holder === null ? statAt(path) : undefined
      if (!live(current) && sameLockTarget(holder, current, holderStat, currentStat)) {
        try {
          unlinkSync(path)
        } catch (error) {
          if (error?.code !== 'ENOENT') return current ?? {}
        }
        return tryCreateLock() ? 'claimed' : 'retry'
      }
      return 'retry'
    } finally {
      if (enteredCritical) {
        for (const prior of deadPriorGuards) {
          const currentPrior = readAt(prior.path)
          const currentPriorStat = statAt(prior.path)
          if (currentPrior !== undefined
            && !liveAt(prior.path, currentPrior, { isGuard: true })
            && sameLockTarget(prior.holder, currentPrior, prior.stat, currentPriorStat)) {
            try { unlinkSync(prior.path) } catch {}
          }
        }
      }
      cleanupGuardFile(ownGuardPath, reclaimToken)
    }
  }

  // Take the lock if it is free or its holder is gone. Returns undefined when this
  // process holds it, else what the lock file says about the holder.
  function claim() {
    if (owns()) return undefined
    for (let attempt = 0; attempt < 4; attempt++) {
      if (tryCreateLock()) return undefined
      const holder = read()
      if (holder === undefined) continue
      if (live(holder)) return holder ?? {}
      const holderStat = holder === null ? statAt(path) : undefined
      const reclaimed = tryReclaimStale(holder, holderStat)
      if (reclaimed === 'claimed') return undefined
      if (reclaimed === 'retry') continue
      const latest = read()
      return latest !== undefined && latest !== null && live(latest) ? latest : (reclaimed ?? latest ?? {})
    }
    return read() ?? {}
  }

  function release() {
    cachedReadSig = undefined
    cachedReadValue = undefined
    stop()
    if (tombstoned) {
      held.delete(release)
      return true
    }
    const current = read()
    if (current?.token !== token || current?.released === true) {
      if (current?.token === token && current?.released === true) tombstoned = true
      held.delete(release)
      return true
    }
    let unlinkError
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        unlinkSync(path)
        held.delete(release)
        return true
      } catch (error) {
        if (error?.code === 'ENOENT') {
          held.delete(release)
          return true
        }
        unlinkError = error
        const latest = read()
        if (latest?.token !== token || latest?.released === true) {
          if (latest?.token === token && latest?.released === true) tombstoned = true
          held.delete(release)
          return true
        }
      }
    }
    // Unlink failed transiently (e.g. Windows AV holding a handle with EPERM/EBUSY).
    // Mark our lock file as released in place so other processes can reclaim it
    // immediately even while this process's PID stays alive, and end this holder's
    // cleanup responsibility so a subsequent release/exit call can never unlink a
    // successor's newly acquired lock.
    try {
      const status = markReleasedAt(path, token)
      if (status === 'gone' || status === 'replaced') {
        held.delete(release)
        return true
      }
      tombstoned = true
      held.delete(release)
      onWarn?.(
        'ds-bot: failed to remove lock %s (%s); marked lock released so other processes are not blocked',
        path,
        unlinkError?.message ?? unlinkError,
      )
    } catch (markError) {
      onWarn?.(
        'ds-bot: failed to remove lock %s (%s) and failed to mark it released (%s)',
        path,
        unlinkError?.message ?? unlinkError,
        markError?.message ?? markError,
      )
    }
    return false
  }

  return { claim, owns, release, read }
}
