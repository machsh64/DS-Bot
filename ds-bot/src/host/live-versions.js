// Per-domain version counters for host live state subviews.
// Each domain starts at version 1 and increments only when its underlying runtime
// state changes, allowing `state` polls to skip unchanged subview rebuilds and
// send field-level deltas prefixed with a per-run UUID (`liveRun`).
import { randomUUID } from 'node:crypto'

export const LIVE_DOMAINS = Object.freeze([
  'secretStore',
  'secrets',
  'activity',
  'work',
  'memoryNews',
  'memoryReviews',
  'learning',
  'learningSettled',
  'connectors',
  'capabilityStatuses',
  'phone',
  'cloudAuth',
  'api',
  'imStatus',
  'imVia',
  'apiVia',
  'readOnly',
  'computerLive',
  'browserHolds',
  'inbox',
  'plugins',
  'speech',
  'userQuestions',
  'sessionQueues',
  'botTails',
  'telemetryPrompt',
  'releaseNotes',
  'announcements',
  'sideAppOpens',
  'corruptSessions',
  'resolvedViewsRev',
])

export const LIVE_DOMAIN_SET = new Set(LIVE_DOMAINS)

// Computer-local live domains excluded from remote/relay/phone state payloads.
export const REMOTE_EXCLUDED_LIVE_DOMAINS = new Set([
  'api',
  'cloudAuth',
  'telemetryPrompt',
  'releaseNotes',
  'announcements',
  'userQuestions',
  'sessionQueues',
  'sideAppOpens',
  'corruptSessions',
  'resolvedViewsRev',
])

// Explicit cross-domain dependency DAG: bumping an upstream domain automatically
// bumps all transitive downstream dependents so derived views (`inbox`, `api`,
// `phone`, `work`, `activity`) can never drift out of sync.
export const LIVE_DOMAIN_DEPENDENTS = Object.freeze({
  readOnly: Object.freeze(['work', 'activity', 'api', 'phone', 'inbox']),
  secretStore: Object.freeze(['secrets', 'work', 'memoryNews']),
  secrets: Object.freeze(['work', 'memoryNews']),
  work: Object.freeze(['inbox']),
  computerLive: Object.freeze(['inbox']),
  browserHolds: Object.freeze(['inbox']),
  learning: Object.freeze(['inbox']),
})

const TRANSITIVE_DEPENDENTS = Object.create(null)
for (const domain of LIVE_DOMAINS) {
  const visited = new Set([domain])
  const stack = [domain]
  while (stack.length > 0) {
    const current = stack.pop()
    const deps = LIVE_DOMAIN_DEPENDENTS[current]
    if (!deps) continue
    for (const dep of deps) {
      if (LIVE_DOMAIN_SET.has(dep) && !visited.has(dep)) {
        visited.add(dep)
        stack.push(dep)
      }
    }
  }
  TRANSITIVE_DEPENDENTS[domain] = Object.freeze([...visited])
}

/**
 * A Map subclass that invokes `onMutate()` whenever its entries change via
 * `set`, `delete` (when the key existed), or `clear` (when non-empty).
 * Lets each host module own its live invalidation at the data structure level
 * instead of scattering manual `bumpLive` calls across every write site.
 */
export function createTrackedMap(onMutate) {
  return new class TrackedMap extends Map {
    set(key, value) {
      super.set(key, value)
      onMutate()
      return this
    }
    delete(key) {
      const removed = super.delete(key)
      if (removed) onMutate()
      return removed
    }
    clear() {
      if (this.size === 0) return
      super.clear()
      onMutate()
    }
  }()
}

/**
 * Wraps a plain object in a Proxy that invokes `onMutate()` whenever any
 * tracked property changes value or is deleted.
 */
export function createTrackedObject(target, trackedKeys, onMutate) {
  const keySet = new Set(trackedKeys)
  return new Proxy(target, {
    set(obj, prop, value, receiver) {
      const had = Object.hasOwn(obj, prop)
      const prev = obj[prop]
      const ok = Reflect.set(obj, prop, value, receiver)
      if (ok && keySet.has(prop) && (!had || prev !== value)) onMutate()
      return ok
    },
    deleteProperty(obj, prop) {
      const had = Object.hasOwn(obj, prop)
      const ok = Reflect.deleteProperty(obj, prop)
      if (ok && had && keySet.has(prop)) onMutate()
      return ok
    },
  })
}

export function install(rt) {
  const run = randomUUID()
  /** @type {Record<string, number>} */
  const versions = Object.create(null)
  for (const domain of LIVE_DOMAINS) versions[domain] = 1
  let globalSeq = 1
  let remoteSeq = 1

  const bumpLive = (...domains) => {
    let changed = false
    let remoteChanged = false
    if (domains.length === 0) {
      for (const domain of LIVE_DOMAINS) versions[domain] += 1
      changed = true
      remoteChanged = true
    } else {
      const toBump = new Set()
      for (const domain of domains) {
        const expanded = TRANSITIVE_DEPENDENTS[domain]
        if (!expanded) continue
        for (const target of expanded) toBump.add(target)
      }
      for (const target of toBump) {
        versions[target] += 1
        changed = true
        if (!REMOTE_EXCLUDED_LIVE_DOMAINS.has(target)) remoteChanged = true
      }
    }
    if (changed) globalSeq += 1
    if (remoteChanged) remoteSeq += 1
    return globalSeq
  }

  const versionOf = domain => versions[domain] ?? 0
  const tokenOf = domain => `${run}:${versions[domain] ?? 0}`
  const seq = ({ remote = false } = {}) => (remote ? remoteSeq : globalSeq)
  const key = ({ remote = false } = {}) => `${run}:${remote ? remoteSeq : globalSeq}`

  rt.bumpLive = bumpLive
  rt.liveVersions = { run, versionOf, tokenOf, seq, key }
}
