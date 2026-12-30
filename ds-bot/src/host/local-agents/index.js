// Local agents: ordinary Bots whose model route is a local agent CLI (Devin
// CLI, Claude Code, Codex, ACP agents). install() scans for the CLIs, registers
// one DSH LLM adapter for the routes it found, keeps the custom agents and the
// Session→CLI-session map in state, and serves the Settings page.
import { mkdtempSync, realpathSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { satisfies } from 'semver'
import { serviceOf } from '../services.js'
import { splitRef } from '../text.js'
import { executionRoomId } from '../threads.js'
import { activeWorker, waitingWorker } from '../worker-journal.js'
import { output, toolSchemasByName, toolSchemasOf } from '../tools.js'
import { LocalAgentAdapter } from './adapter.js'
import { AcpEngine } from './acp.js'
import { CodexEngine } from './codex.js'
import { ClaudeEngine } from './claude.js'
import { ACCOUNT_ADAPTERS, AccountManager, accountIdOf } from './accounts.js'
import {
  ENGINES,
  customRoute,
  defaultProfileDir,
  engineOf as engineSpecOf,
  cliStartFolder,
  ensureProfileDir,
  globalProfileDirsFor,
  grokSocketIsolationAvailable,
  isLocalAgentRoute,
  isValidProfileId,
  MIN_GROK_SOCKET_VERSION,
  MODES,
  profileRoute,
  signInFor,
  signedInFor,
  splitProfileRoute,
  supportsProfiles,
  supportsSecretEnv,
  validateCustom,
  validateProfile,
  validateProfileDirUnique,
} from './engines.js'
import { findEngineExecutable, findExecutable, probeEnv, probeSignIn, probeVersion, refreshSearchDirs } from './discover.js'
import { QuotaFailoverPool, baseRouteOf, formatCooldownRemaining } from './failover.js'
import {
  QuotaProbes,
  isCustomProviderRoute as isCustomProviderSpec,
  needsCodexVersionForProjectConfig,
  parseClaudeRateLimitEvent,
  parseCodexRateLimits,
  sweepOrphanStagedAntigravityHomes,
  unsupportedQuota,
} from './quota.js'

const SIGNED_IN_TTL_MS = 60_000
const SIGNED_IN_RETRY_MS = 20_000
const VERSION_FAIL_TTL_MS = 30_000
// Bridged DSH tools still execute in the calling Session under its normal guards.
const BRIDGED_SCHEDULE_TOOLS = ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit']
const BRIDGED_HARNESS_TOOLS = [...BRIDGED_SCHEDULE_TOOLS, 'plugin_manager', 'present']
const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })

const ACCOUNT_CHANNEL_ROUTES = Object.freeze({
  'local-agent-accounts': { readOnly: true },
  'local-agent-login-status': { readOnly: true },
  'local-agent-login-begin': {},
  'local-agent-login-submit': {},
  'local-agent-login-cancel': {},
  'local-agent-logout': {},
})

export function localAgentAccountRoutes(rt) {
  return Object.fromEntries(Object.entries(ACCOUNT_CHANNEL_ROUTES).map(([endpoint, options]) => [endpoint, {
    ...options,
    handler: async ({ body }) => {
      await rt.load()
      return await rt.localAgentsEndpoint(endpoint, body)
    },
  }]))
}
const FORBIDDEN_WINDOW_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const safeWindowKey = value => typeof value === 'string' && value !== '' && !FORBIDDEN_WINDOW_KEYS.has(value)
const supportsQuota = (quota, version) => quota !== undefined
  && (quota.minVersion === undefined
    || satisfies(/\d+\.\d+\.\d+(?:-[\w.-]+)?/.exec(version ?? '')?.[0] ?? '', `>=${quota.minVersion}`))

export function parseCliSemver(raw) {
  if (typeof raw !== 'string') return undefined
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(raw)
  if (match === null) return undefined
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3] ?? 0) }
}

// Capability detection for native CLI session fork based on probed CLI version:
// - Codex app-server v2 supports `thread/fork` (>= 0.80.0)
// - Claude Code supports `--resume <id> --fork-session` (>= 2.0.0)
// - ACP has no standard session fork RPC
export function versionSupportsFork(kind, version) {
  const semver = parseCliSemver(version)
  if (semver === undefined) return false
  if (kind === 'codex') return semver.major > 0 || semver.minor >= 80
  if (kind === 'claude') return semver.major >= 2
  return false
}

// The preset a Session runs on: its group's, else its Bot's, else DSH's default — the one
// a Bot without a preset of its own is shown with (permissions.js keeps it applied to the
// Session). A hard-coded workspace-write made a local agent open in a stricter mode than
// the setting the user saw, so its tool calls went through the CLI's permission prompt
// instead of the mode they asked for (#1539).
export function presetOf(rt, sessionId) {
  const bot = rt.botOf(rt.selfOf(sessionId))
  const room = rt.roomOf(executionRoomId(rt, sessionId))
  // Approval review is DS Bot's own policy, not a sandbox preset: the Session
  // runs on workspace-write while the review policy does the asking.
  const permission = room?.permission ?? bot?.permission
    // A Session with no Bot whose preset cannot be read runs read-only: the
    // profile default may grant more than the Session's own settings allow.
    ?? (bot === undefined && room === undefined ? ownPresetOf(rt, sessionId) ?? 'read-only' : undefined)
    ?? rt.permissionCatalog?.()?.defaultPreset ?? 'workspace-write'
  return permission === 'review' ? 'workspace-write' : permission
}

// A Session with no Bot that runs read-only, by its own preset or that fallback,
// holds it only if the CLI takes the mode, so its turns need the mode.
function requiredPresetOf(rt, sessionId) {
  const bot = rt.botOf(rt.selfOf(sessionId))
  const room = rt.roomOf(executionRoomId(rt, sessionId))
  return bot === undefined && room === undefined && presetOf(rt, sessionId) === 'read-only' ? 'read-only' : undefined
}

// A Session with no Bot keeps the preset the user picked on it in DSH, read as
// the sandbox it writes through. Full access that still asks (Auto review)
// runs on the workspace sandbox, so the CLI's prompts reach DSH's approval.
function ownPresetOf(rt, sessionId) {
  const service = rt.ctx?.get?.('permissionPresets')
  const session = rt.ctx?.get?.('agents')?.get?.(sessionId)?.session
  if (service === undefined || session === undefined) return undefined
  let spec
  try {
    spec = service.resolve(service.current(session))
  } catch {
    // A custom knob mix resolves to no preset: presetOf then runs read-only.
    return undefined
  }
  if (MODES[spec?.sandbox] === undefined) return undefined
  return spec.sandbox === 'danger-full-access' && spec.approval !== 'never' ? 'workspace-write' : spec.sandbox
}

const spawnEngineWithHooks = (kind, route, spec, hooks) => (kind === 'acp' ? new AcpEngine(route, spec, { findExecutable })
  : kind === 'codex' ? new CodexEngine(route, spec, { findExecutable, ...hooks })
    : new ClaudeEngine(route, spec, { findExecutable, ...hooks }))

function executableFingerprint(filePath) {
  if (typeof filePath !== 'string' || filePath === '') return null
  try {
    const real = realpathSync(filePath)
    const st = statSync(real)
    return `${real}\u0000${st.size}\u0000${st.mtimeMs}\u0000${st.ctimeMs}\u0000${st.ino ? `${st.dev}:${st.ino}` : 'no-ino'}`
  } catch {
    return null
  }
}

export function install(rt, {
  probeSignIn: checkSignIn = probeSignIn,
  probeVersion: checkVersion = probeVersion,
  findExecutable: locateExecutable = findExecutable,
  refreshSearchDirs: refreshDirs = refreshSearchDirs,
  now = Date.now,
  platform = process.platform,
} = {}) {
  const { ctx, state } = rt
  const ownOf = (object, key) => (typeof rt.own === 'function'
    ? rt.own(object, key)
    : (object != null && Object.hasOwn(object, key) ? object[key] : undefined))
  // state.localAgents is replaced by the state load after install; read it
  // each time instead of holding the pre-load object.
  const store = () => {
    const live = state.localAgents ??= { custom: [], profiles: [], retiredProfiles: [], sessions: {}, windows: {} }
    live.custom ??= []
    live.profiles ??= []
    live.retiredProfiles ??= []
    live.sessions ??= {}
    if (!live.windows || typeof live.windows !== 'object' || Array.isArray(live.windows)) live.windows = {}
    return live
  }
  const dropPersistedWindows = (route) => {
    if (!safeWindowKey(route)) return
    const windows = store().windows
    if (Object.hasOwn(windows, route)) delete windows[route]
  }

  const customAgents = () => store().custom
  const profiles = () => store().profiles
  const customRouteId = () => store().custom.map(agent => customRoute(agent.id))
  const profileRouteId = () => store().profiles
    .filter(profile => ENGINES[profile?.baseRoute] !== undefined && supportsProfiles(profile.baseRoute) && isValidProfileId(profile?.id))
    .map(profile => profileRoute(profile.baseRoute, profile.id))
  const allRoutes = () => [...Object.keys(ENGINES), ...profileRouteId(), ...customRouteId()]

  // Only CLIs found on this machine get a route; the scan result feeds the page.
  const found = new Map()
  const quotaProbes = new QuotaProbes(now)
  const quotaFailover = new QuotaFailoverPool({ now })
  // Routes whose global config is custom while a project-level override reverted a
  // session to the official backend and armed an official cooldown/live meter reading;
  // custom-cwd turns on the same route must not clear that official cooldown.
  const projectOfficialCooldownRoutes = new Set()
  // Isolated probe state per profile route (`route -> { signedIn, signedInAt, signInProbe, signInEpoch, signInAbort }`).
  const profileProbes = new Map()
  let nextProbeEpoch = 0
  let disposed = false
  const clearProfileProbe = (route) => {
    const pState = profileProbes.get(route)
    pState?.signInAbort?.abort()
    profileProbes.delete(route)
    quotaProbes.invalidate(route)
    quotaFailover.clear(route)
    projectOfficialCooldownRoutes.delete(route)
  }
  const clearEngineProfileProbes = (baseRoute) => {
    for (const route of profileProbes.keys()) {
      if (splitProfileRoute(route)?.baseRoute === baseRoute) clearProfileProbe(route)
    }
  }
  const invalidateRouteAndProfileQuotas = (baseRoute) => {
    quotaProbes.invalidate(baseRoute)
    for (const profile of store().profiles) {
      if (profile?.baseRoute === baseRoute && isValidProfileId(profile?.id)) {
        quotaProbes.invalidate(profileRoute(baseRoute, profile.id))
      }
    }
  }
  const cachedVersionOf = (entry) => {
    if (entry === undefined) return undefined
    const needsVersionCheck = entry.version !== undefined && entry.versionFingerprint !== undefined
    const needsFailedCheck = entry.versionFailedAt !== undefined && entry.versionFailedFingerprint !== undefined
    if (needsVersionCheck || needsFailedCheck) {
      const currentFp = executableFingerprint(entry.path)
      if (needsFailedCheck && currentFp !== entry.versionFailedFingerprint) {
        delete entry.versionFailedAt
        delete entry.versionFailedFingerprint
      }
      if (needsVersionCheck && currentFp !== entry.versionFingerprint) {
        const spec = ENGINES[entry.route]
        const prevCheckFp = entry.signedInCheckFingerprint
          ?? signInCheckFingerprint(signedInFor(spec, entry.path, { platform, version: entry.version }))
        entry.version = undefined
        delete entry.versionFingerprint
        delete entry.supportsFork
        delete entry.versionFailedAt
        delete entry.versionFailedFingerprint
        delete entry.versionProbeOutcome
        invalidateRouteAndProfileQuotas(entry.route)
        const nextCheck = signedInFor(spec, entry.path, { platform, version: undefined })
        if (signInCheckFingerprint(nextCheck) !== prevCheckFp) {
          delete entry.signedIn
          delete entry.signedInAt
          delete entry.signedInCheckFingerprint
          for (const [route, profileProbe] of profileProbes) {
            if (splitProfileRoute(route)?.baseRoute !== entry.route) continue
            delete profileProbe.signedIn
            delete profileProbe.signedInAt
          }
        }
        entry.signIn = signInFor(spec, entry.path, { platform, version: undefined })
      }
    }
    return entry.version
  }
  const primeAntigravityVersion = (baseRoute) => {
    if (baseRoute !== 'local-antigravity' || disposed) return
    const entry = found.get(baseRoute)
    if (entry === undefined) {
      // A session can be opened before the startup scan has published its inventory;
      // prime once that scan lands so the sign-in hint is version-aware too.
      void initialScan.then(() => {
        const scanned = found.get(baseRoute)
        if (!disposed && cachedVersionOf(scanned) === undefined) void probeEntryVersion(scanned).catch(() => {})
      }).catch(() => {})
      return
    }
    if (cachedVersionOf(entry) === undefined) void probeEntryVersion(entry).catch(() => {})
  }

  async function scan(options) {
    await refreshDirs(options)
    if (disposed) return []
    for (const route of Object.keys(ENGINES)) {
      const spec = ENGINES[route]
      const path = findEngineExecutable(spec, locateExecutable)
      const prev = found.get(route)
      if (prev?.path === path) {
        if (prev !== undefined) cachedVersionOf(prev)
        continue
      }
      quotaProbes.invalidate(route)
      prev?.versionAbort?.abort()
      prev?.signInAbort?.abort()
      if (path === undefined) {
        found.delete(route)
        clearEngineProfileProbes(route)
      } else {
        found.set(route, { route, name: spec.name, path, version: undefined, signIn: signInFor(spec, path, { platform }) })
      }
    }
    applyRoutes()
    return [...found.values()]
  }
  // Antigravity is the first engine whose credential chain itself depends on
  // the probed CLI version. Keep that dependency explicit so the sign-in probe
  // can wait for exactly the inputs it consumes while every other engine stays parallel.
  const signInProbeNeedsVersion = spec => spec?.id === 'antigravity'
  // `signedInFor` rebuilds legacy Antigravity fallback chains, so object identity
  // cannot compare probe inputs. The chains are static data; their JSON shape is
  // the credential-mode fingerprint a cached/in-flight answer belongs to.
  const signInCheckFingerprint = check => JSON.stringify(check ?? null)

  async function probeEntryVersion(entry, { force = false, fresh = false, probeRound } = {}) {
    if (entry === undefined) return undefined
    const spec = ENGINES[entry.route]
    const cached = cachedVersionOf(entry)
    // A failed probe keeps the last confirmed version usable for ordinary
    // consumers when the executable on disk is unchanged. Retry it after the
    // failure TTL instead of hiding the cached version while the next probe is in flight.
    if (!force && !fresh && cached !== undefined && entry.versionFailedAt === undefined) return cached
    if (!force && !fresh && entry.versionFailedAt !== undefined && now() - entry.versionFailedAt < VERSION_FAIL_TTL_MS) return cached
    const currentCheckFingerprint = entry.signedInCheckFingerprint
      ?? signInCheckFingerprint(signedInFor(spec, entry.path, { platform, version: cached }))
    const alreadyInRound = probeRound !== undefined && entry.versionProbeRound === probeRound && entry.versionProbe !== undefined
    if ((force || fresh || entry.versionProbe === undefined) && !alreadyInRound) {
      if (entry.signInFingerprintBeforeVersionProbe === undefined) entry.signInFingerprintBeforeVersionProbe = currentCheckFingerprint
      const checkFingerprintBeforeProbe = entry.signInFingerprintBeforeVersionProbe
      const epoch = ++nextProbeEpoch
      entry.versionEpoch = epoch
      entry.versionAbort?.abort()
      const controller = new AbortController()
      entry.versionAbort = controller
      const startFp = executableFingerprint(entry.path)
      const probe = Promise.resolve()
        .then(() => checkVersion(entry.path, spec.version ?? ['--version'], probeEnv(spec.env ?? {}), { signal: controller.signal }))
        .catch(() => undefined)
        .then((result) => {
          if (entry.versionEpoch !== epoch || entry.versionProbe !== probe || found.get(entry.route) !== entry) return undefined
          const endFp = executableFingerprint(entry.path)
          let confirmed
          if (result?.version !== undefined && endFp === startFp) {
            entry.version = result.version
            entry.versionFingerprint = endFp
            entry.supportsFork = versionSupportsFork(spec.kind, result.version)
            delete entry.versionFailedAt
            delete entry.versionFailedFingerprint
            confirmed = true
          } else {
            // A transient failure must not erase the last confirmed version for the
            // same executable on disk: callers needing a live answer use this probe's
            // outcome, while ordinary callers keep the verified cache until retry.
            // If the executable changed on disk, invalidate the stale version immediately
            // and do not arm the failure backoff when the swap happened mid-probe.
            const binarySwappedMidProbe = endFp !== startFp
            if (binarySwappedMidProbe || (entry.versionFingerprint !== undefined && endFp !== entry.versionFingerprint)) {
              entry.version = undefined
              delete entry.versionFingerprint
              delete entry.supportsFork
              invalidateRouteAndProfileQuotas(entry.route)
            }
            if (binarySwappedMidProbe) {
              delete entry.versionFailedAt
              delete entry.versionFailedFingerprint
            } else {
              entry.versionFailedAt = now()
              entry.versionFailedFingerprint = endFp
            }
            confirmed = false
          }
          entry.versionProbeOutcome = { epoch, confirmed, version: entry.version }
          const check = signedInFor(spec, entry.path, { platform, version: entry.version })
          const baselineFingerprint = entry.signedInCheckFingerprint ?? checkFingerprintBeforeProbe
          delete entry.signInFingerprintBeforeVersionProbe
          if (signInCheckFingerprint(check) !== baselineFingerprint) {
            delete entry.signedIn
            delete entry.signedInAt
            delete entry.signedInCheckFingerprint
            for (const [route, profileProbe] of profileProbes) {
              if (splitProfileRoute(route)?.baseRoute !== entry.route) continue
              delete profileProbe.signedIn
              delete profileProbe.signedInAt
            }
          }
          entry.signIn = signInFor(spec, entry.path, { platform, version: entry.version })
          return confirmed
        })
        .finally(() => {
          if (entry.versionProbe === probe) {
            delete entry.versionProbe
            delete entry.versionAbort
            delete entry.versionProbeRound
          }
        })
      entry.versionProbe = probe
      entry.versionProbeRound = probeRound
    }
    while (entry.versionProbe !== undefined) {
      await entry.versionProbe
    }
    const outcome = entry.versionProbeOutcome
    return outcome?.epoch === entry.versionEpoch && outcome.confirmed ? outcome.version : undefined
  }
  async function probeVersions({ force = false, probeRound } = {}) {
    await Promise.all([...found.values()].map(entry => probeEntryVersion(entry, { force, probeRound })))
  }

  // A rare explicit consumer (guided login) asks for a version probe against the
  // executable as it is now. If a concurrent scan replaces the inventory entry,
  // the stale probe is discarded by probeEntryVersion's object guard and the
  // replacement is probed instead.
  async function ensureVersionForBase(baseRoute, { fresh = false } = {}) {
    await initialScan.catch(() => {})
    for (;;) {
      const entry = found.get(baseRoute)
      if (entry === undefined) return undefined
      const cached = cachedVersionOf(entry)
      const failPendingRetry = entry.versionFailedAt !== undefined && now() - entry.versionFailedAt >= VERSION_FAIL_TTL_MS
      if (!fresh && cached !== undefined && !failPendingRetry) return cached
      const confirmed = await probeEntryVersion(entry, { fresh }).catch(() => undefined)
      if (found.get(baseRoute) !== entry) continue
      // `fresh` is a live confirmation, not a promise that some older cache
      // entry exists. Ordinary callers retain the last confirmed cache on a
      // transient probe failure.
      return fresh ? confirmed : cachedVersionOf(entry)
    }
  }
  async function probeProfileSignIn(profile, { force = false, forceVersion = false, probeRound } = {}) {
    if (ENGINES[profile?.baseRoute] === undefined || !isValidProfileId(profile?.id)) return
    const route = profileRoute(profile.baseRoute, profile.id)
    const baseFound = found.get(profile.baseRoute)
    if (baseFound === undefined || !supportsProfiles(profile.baseRoute)) {
      clearProfileProbe(route)
      return
    }
    if (signInProbeNeedsVersion(ENGINES[profile.baseRoute])) {
      await probeEntryVersion(baseFound, { force: forceVersion, probeRound }).catch(() => {})
      if (found.get(profile.baseRoute) !== baseFound) return
    }
    const spec = engineSpecOf(route, [], store().profiles, { home: rt.home })
    let entry = profileProbes.get(route)
    if (entry === undefined) {
      entry = {}
      profileProbes.set(route, entry)
    }
    const check = signedInFor(spec, baseFound.path, { platform, version: cachedVersionOf(baseFound) })
    if (check === undefined) {
      entry.signedIn = null
      return
    }
    if (!force) {
      const ttl = entry.signedIn === null ? SIGNED_IN_RETRY_MS : SIGNED_IN_TTL_MS
      if (entry.signedIn !== undefined && now() - entry.signedInAt < ttl) return
    }
    if (force || entry.signInProbe === undefined) {
      const epoch = ++nextProbeEpoch
      entry.signInEpoch = epoch
      entry.signInAbort?.abort()
      const controller = new AbortController()
      entry.signInAbort = controller
      const checkFingerprint = signInCheckFingerprint(check)
      const probe = Promise.resolve()
        .then(() => checkSignIn(baseFound.path, check, { extraEnv: spec.env, isolated: true, platform, signal: controller.signal }))
        .catch(() => null)
        .then((result) => {
          if (entry.signInEpoch !== epoch || entry.signInProbe !== probe || profileProbes.get(route) !== entry) return
          const currentCheck = signedInFor(spec, baseFound.path, { platform, version: cachedVersionOf(baseFound) })
          if (signInCheckFingerprint(currentCheck) !== checkFingerprint) return
          entry.signedIn = result
          entry.signedInAt = now()
        })
        .finally(() => {
          if (entry.signInProbe === probe) {
            delete entry.signInProbe
            delete entry.signInAbort
          }
        })
      entry.signInProbe = probe
    }
    while (entry.signInProbe !== undefined) {
      await entry.signInProbe
    }
  }

  // Asked only when the list of CLIs is about to show, never at start or for a menu.
  async function probeSignIns({ force = false, forceVersion = false, probeRound } = {}) {
    await Promise.all([
      ...[...found.values()].map(async (entry) => {
        const spec = ENGINES[entry.route]
        let versionForCheck = cachedVersionOf(entry)
        if (signInProbeNeedsVersion(spec)) {
          const probedVersion = await probeEntryVersion(entry, { force: forceVersion, probeRound }).catch(() => undefined)
          if (found.get(entry.route) !== entry) return
          versionForCheck = forceVersion ? probedVersion : cachedVersionOf(entry)
        }
        const versionEpochAtCheck = entry.versionEpoch
        const check = signedInFor(spec, entry.path, { platform, version: versionForCheck })
        if (check === undefined) {
          entry.signedIn = null
          delete entry.signedInCheckFingerprint
          return
        }
        const checkFingerprint = signInCheckFingerprint(check)
        if (!force && entry.signInProbe !== undefined && entry.signInProbeFingerprint !== checkFingerprint) {
          while (entry.signInProbe !== undefined && entry.signInProbeFingerprint !== checkFingerprint) {
            await entry.signInProbe
          }
          if (found.get(entry.route) !== entry) return
        }
        if (!force) {
          const ttl = entry.signedIn === null ? SIGNED_IN_RETRY_MS : SIGNED_IN_TTL_MS
          if (entry.signedIn !== undefined
            && entry.signedInCheckFingerprint === checkFingerprint
            && now() - entry.signedInAt < ttl) return
        }
        if (force || entry.signInProbe === undefined) {
          const epoch = ++nextProbeEpoch
          entry.signInEpoch = epoch
          entry.signInAbort?.abort()
          const controller = new AbortController()
          entry.signInAbort = controller
          entry.signInProbeFingerprint = checkFingerprint
          const probe = Promise.resolve()
            .then(() => checkSignIn(entry.path, check, { platform, signal: controller.signal }))
            .catch(() => null)
            .then((result) => {
              if (entry.signInEpoch !== epoch || entry.signInProbe !== probe || found.get(entry.route) !== entry) return
              if (entry.versionEpoch !== versionEpochAtCheck || (!forceVersion && cachedVersionOf(entry) !== versionForCheck)) {
                const currentCheck = signedInFor(spec, entry.path, { platform, version: cachedVersionOf(entry) })
                if (signInCheckFingerprint(currentCheck) !== checkFingerprint) return
              }
              entry.signedIn = result
              entry.signedInAt = now()
              entry.signedInCheckFingerprint = checkFingerprint
            })
            .finally(() => {
              if (entry.signInProbe === probe) {
                delete entry.signInProbe
                delete entry.signInAbort
                delete entry.signInProbeFingerprint
              }
            })
          entry.signInProbe = probe
        }
        while (entry.signInProbe !== undefined) {
          await entry.signInProbe
        }
      }),
      ...store().profiles.map(profile => probeProfileSignIn(profile, { force, forceVersion, probeRound })),
    ])
  }

  async function probeInventory({ forceSignIn = false, forceVersion = forceSignIn } = {}) {
    // Version and sign-in probes still run concurrently; the round token only
    // keeps the two lanes from spawning duplicate copies of the same refresh probe.
    const probeRound = {}
    await Promise.all([
      probeVersions({ force: forceVersion, probeRound }),
      probeSignIns({ force: forceSignIn, forceVersion, probeRound }),
    ])
  }

  // A signed-out CLI or a slow one never holds back the list for long: each check is bounded.
  async function freshList({ forceSignIn = false, forceVersion = forceSignIn } = {}) {
    await probeInventory({ forceSignIn, forceVersion })
    return { available: supported(), detected: detected(), profiles: profilesView(), custom: customView() }
  }

  const sameEngineCandidates = (requestedRoute) => {
    const baseRoute = baseRouteOf(requestedRoute)
    if (baseRoute === null) return [requestedRoute]
    const baseEntry = found.get(baseRoute)
    if (baseEntry === undefined) return [requestedRoute]
    const pool = []
    if (registeredRoutes.has(baseRoute)) pool.push(baseRoute)
    const grokIsolated = baseRoute !== 'local-grok-cli' || grokSocketIsolationAvailable(cachedVersionOf(baseEntry))
    if (grokIsolated) {
      for (const profile of store().profiles) {
        if (profile?.baseRoute !== baseRoute || !isValidProfileId(profile?.id)) continue
        if (!supportsProfiles(baseRoute)) continue
        const route = profileRoute(baseRoute, profile.id)
        if (registeredRoutes.has(route)) pool.push(route)
      }
    }
    const at = pool.indexOf(requestedRoute)
    if (at > 0) {
      pool.splice(at, 1)
      pool.unshift(requestedRoute)
    }
    return pool.length > 0 ? pool : [requestedRoute]
  }
  const signInStateOf = (route) => {
    const split = splitProfileRoute(route)
    if (split !== null) return profileProbes.get(route)?.signedIn ?? null
    return found.get(route)?.signedIn ?? null
  }
  const isCustomRoute = (routeOrSpec, options) => {
    if (routeOrSpec === undefined || routeOrSpec === null || routeOrSpec === '') return false
    try {
      const spec = typeof routeOrSpec === 'string' ? adapter.specOf(routeOrSpec) : routeOrSpec
      if (spec === undefined) return false
      const routeHint = typeof routeOrSpec === 'string'
        ? routeOrSpec
        : (typeof options?.route === 'string'
            ? options.route
            : (spec.baseRoute ?? (typeof spec.id === 'string' ? `local-${spec.id}` : undefined)))
      const baseRoute = routeHint === undefined ? undefined : (baseRouteOf(routeHint) ?? routeHint)
      const version = options?.version ?? (baseRoute ? cachedVersionOf(found.get(baseRoute)) : undefined)
      return isCustomProviderSpec(spec, {
        platform,
        ...options,
        ...(version === undefined ? {} : { version }),
      })
    } catch {
      return false
    }
  }
  const peekQuotaFor = (route, options) => (isCustomRoute(route, options) ? null : quotaProbes.peek(route))
  // Callers that already resolved `customProxy` or `quota` pass them in so a listing
  // or route selection checks the provider config at most once per route.
  const cooldownStatusFor = (route, { customProxy, quota } = {}) => {
    if (customProxy ?? isCustomRoute(route)) return null
    return quotaFailover.statusOf(route, { quotaView: quota === undefined ? quotaProbes.peek(route) : quota })
  }
  const blockedBotCwd = (bot, blocked) => {
    try {
      const sessionId = typeof blocked?.sessionId === 'string' && blocked.sessionId !== '' ? blocked.sessionId : undefined
      if (sessionId !== undefined) {
        const live = adapter.live.get(sessionId)
        if (live !== undefined && !live.dead && typeof live.cwd === 'string' && live.cwd !== '') return live.cwd
      }
      const fromSession = sessionId !== undefined && typeof rt.sessionFolder === 'function'
        ? rt.sessionFolder({ id: sessionId })
        : undefined
      const fromWorkDir = typeof rt.workDirOf === 'function'
        ? rt.workDirOf({ botId: bot?.id, roomId: blocked?.roomId })
        : (typeof blocked?.roomId === 'string' ? rt.roomOf?.(blocked.roomId)?.workDir : undefined) ?? bot?.workDir
      const team = rt.teamFolder?.()
      if (typeof fromSession === 'string' && fromSession !== '') {
        if (typeof fromWorkDir !== 'string' || fromWorkDir === '' || fromSession !== team || blocked?.roomId !== undefined) {
          return fromSession
        }
      }
      if (typeof fromWorkDir === 'string' && fromWorkDir !== '') return fromWorkDir
      return typeof team === 'string' && team !== '' ? team : undefined
    } catch {
      return undefined
    }
  }
  const unblockSameEngineBots = (route, { includeSignIn = false, exactRoute = false, customOnly = false } = {}) => {
    if (disposed || rt.readOnly?.() !== undefined) return
    const baseRoute = baseRouteOf(route)
    if (baseRoute === null) return
    // Custom-provider routes must only lift blocks bound to their exact route so a
    // proxy profile never clears the official subscription route's (or a sibling's) block.
    const exact = exactRoute || isCustomRoute(route)
    const lifted = Object.values(state.bots ?? {}).filter((bot) => {
      const blocked = bot?.blocked
      if (blocked == null) return false
      if (blocked.code === 'LOCAL_AGENT_QUOTA') {
        const matchesRoute = exact ? blocked.provider === route : baseRouteOf(blocked.provider) === baseRoute
        if (matchesRoute) {
          if (!customOnly) return true
          const cwd = blockedBotCwd(bot, blocked)
          return cwd !== undefined && isCustomRoute(blocked.provider, { cwd })
        }
      }
      if (includeSignIn && blocked.code === 'LOCAL_AGENT_SIGNIN' && blocked.provider === route) return true
      return false
    })
    if (lifted.length === 0) return
    for (const bot of lifted) delete bot.blocked
    void rt.save?.().catch(() => {})
    for (const bot of lifted) {
      void rt.releaseKickoff?.(bot)?.catch?.(error => rt.warn?.('ds-bot: greeting of %s not sent again: %s', bot.name, error))
    }
  }
  const hasActiveCooldownNonMutating = (route, quotaView = quotaProbes.peek(route)) =>
    quotaFailover.isCoolingDown(route, { quotaView, prune: false })
  const pruneProjectOfficialCooldown = (route, quotaView = quotaProbes.peek(route)) => {
    if (projectOfficialCooldownRoutes.has(route) && !hasActiveCooldownNonMutating(route, quotaView)) {
      projectOfficialCooldownRoutes.delete(route)
    }
  }
  const releaseCustomRouteCooldown = (route) => {
    if (!isCustomRoute(route)) return false
    if (projectOfficialCooldownRoutes.has(route)) {
      if (hasActiveCooldownNonMutating(route)) {
        // Official cooldown is still active for project-override turns on this route:
        // only unblock bots whose effective workspace resolves to the custom provider,
        // keeping official-override (and unresolved) bots blocked.
        unblockSameEngineBots(route, { exactRoute: true, customOnly: true })
        return true
      }
      projectOfficialCooldownRoutes.delete(route)
    }
    quotaFailover.clear(route)
    quotaProbes.invalidate(route, { dropLastGood: true })
    unblockSameEngineBots(route, { exactRoute: true })
    return true
  }

  const onQuotaUpdate = (route, payload, { customProvider, cwd } = {}) => {
    if (disposed || typeof route !== 'string' || route === '') return
    const cwdOpts = typeof cwd === 'string' && cwd !== '' ? { cwd } : undefined
    const routeLevelCustom = isCustomRoute(route)
    const customNow = cwdOpts === undefined ? routeLevelCustom : isCustomRoute(route, cwdOpts)
    if (customNow) {
      if (routeLevelCustom) releaseCustomRouteCooldown(route)
      return
    }
    // Telemetry from a process started while pointing at a custom endpoint must not
    // enter (nor clear) the official subscription pool after a mid-turn config edit.
    if (customProvider === true) return
    const baseRoute = splitProfileRoute(route)?.baseRoute ?? route
    const kind = ENGINES[baseRoute]?.kind
    let view = null
    if (kind === 'codex') {
      const parsed = parseCodexRateLimits(payload, { source: 'live', ignoreNonMain: true })
      if (parsed?.status === 'ok' && parsed.groups[0]?.windows?.length > 0) {
        view = quotaProbes.ingestLive(route, parsed.groups[0].windows, { planType: parsed.planType ?? null })
      }
    } else if (kind === 'claude') {
      const windows = parseClaudeRateLimitEvent(payload)
      if (windows !== null && windows.length > 0) {
        view = quotaProbes.ingestLive(route, windows)
      }
    }
    if (view !== null) {
      if (quotaFailover.observeQuota(route, view)) {
        pruneProjectOfficialCooldown(route, view)
        unblockSameEngineBots(route)
      } else if (routeLevelCustom && hasActiveCooldownNonMutating(route, view)) {
        projectOfficialCooldownRoutes.add(route)
      } else {
        pruneProjectOfficialCooldown(route, view)
      }
    }
  }
  const spawnEngine = (kind, route, spec) => {
    const engineCustomProvider = isCustomRoute(spec)
    return spawnEngineWithHooks(kind, route, spec, {
      onQuotaUpdate: (r, payload, meta) => onQuotaUpdate(r, payload, {
        customProvider: meta?.customProvider ?? engineCustomProvider,
        ...(meta?.cwd === undefined ? {} : { cwd: meta.cwd }),
      }),
    })
  }

  const adapter = new LocalAgentAdapter({
    rt,
    home: rt.home,
    customAgents,
    profiles,
    findExecutable,
    spawnEngine,
    versionForBase: baseRoute => cachedVersionOf(found.get(baseRoute)),
    ensureVersionForBase,
    primeVersionForBase: primeAntigravityVersion,
    needsCodexVersionForCwd: (route, spec, opts) => {
      if (spec !== undefined && needsCodexVersionForProjectConfig(spec, { platform, ...opts })) return true
      const candidates = typeof route === 'string' ? sameEngineCandidates(route) : []
      return candidates.some(candidate => needsCodexVersionForProjectConfig(adapter.specOf(candidate), { platform, ...opts }))
    },
    isCustomProviderRoute: (route, spec, options) => isCustomRoute(spec ?? route, {
      ...options,
      ...(typeof route === 'string' ? { route } : {}),
    }),
    resolveQuotaRoute: (requestedRoute, opts = {}) => {
      // Custom/third-party API routes serve their own limits and never enter the
      // official subscription failover pool (nor fail over out into official accounts).
      // Evaluate the effective backend for `opts.cwd` when present so both directions
      // work: global official + project custom bypasses official gates without clearing
      // another session's real cooldown, while global custom + project official retains
      // full official cooldown and failover protection.
      const hasCwd = typeof opts.cwd === 'string' && opts.cwd !== ''
      const cwdOpts = hasCwd ? { cwd: opts.cwd } : undefined
      const routeLevelCustom = isCustomRoute(requestedRoute)
      const effectiveCustom = hasCwd ? isCustomRoute(requestedRoute, cwdOpts) : routeLevelCustom
      if (effectiveCustom) {
        if (routeLevelCustom) releaseCustomRouteCooldown(requestedRoute)
        const excluded = opts.exclude instanceof Set ? opts.exclude : new Set(opts.exclude ?? [])
        return {
          route: excluded.has(requestedRoute) ? null : requestedRoute,
          switched: false,
          sticky: true,
          allExhausted: false,
          poolSize: 1,
          earliestResetAt: null,
          fromCooldown: null,
        }
      }
      // Official subscription failover must never silently route into custom-API profiles.
      const candidates = sameEngineCandidates(requestedRoute).filter(candidate => !isCustomRoute(candidate, cwdOpts))
      return quotaFailover.selectRoute(requestedRoute, {
        ...opts,
        candidates,
        hasRouteGate: candidate => adapter.hasRouteGate(candidate),
        signInState: signInStateOf,
        peekQuota: candidate => peekQuotaFor(candidate, cwdOpts),
      })
    },
    onQuotaExhausted: (route, { model, error, customProvider, cwd } = {}) => {
      if (disposed || typeof route !== 'string' || route === '') return
      const cwdOpts = typeof cwd === 'string' && cwd !== '' ? { cwd } : undefined
      const routeLevelCustom = isCustomRoute(route)
      const customNow = cwdOpts === undefined ? routeLevelCustom : isCustomRoute(route, cwdOpts)
      if (customNow) {
        if (routeLevelCustom) releaseCustomRouteCooldown(route)
        return
      }
      // A 429 from a turn that started while pointing at a custom endpoint must not
      // poison the official subscription pool after a mid-turn config edit.
      if (customProvider === true) return
      quotaFailover.markExhausted(route, { model, error, quotaView: peekQuotaFor(route, cwdOpts) })
      if (routeLevelCustom) {
        projectOfficialCooldownRoutes.add(route)
        return
      }
      quotaProbes.invalidate(route, { dropLastGood: false })
      void readRouteQuota(route, { refresh: true }).catch(() => {})
    },
    onQuotaHealthy: (route, { model, generation, customProvider, cwd } = {}) => {
      if (disposed || typeof route !== 'string' || route === '') return
      const cwdOpts = typeof cwd === 'string' && cwd !== '' ? { cwd } : undefined
      if (customProvider === true || isCustomRoute(route, cwdOpts)) {
        if (isCustomRoute(route)) releaseCustomRouteCooldown(route)
        return
      }
      quotaFailover.markHealthy(route, { model, generation })
      pruneProjectOfficialCooldown(route)
    },
    quotaEpochOf: (route, opts) => quotaFailover.generationOf(route, opts),
    onQuotaFailover: ({ sessionId, requestedRoute, model, fromRoute, toRoute, fromCooldown, armedForNextTurn }) => {
      if (disposed) return
      const fromName = adapter.providerInfo(fromRoute)?.name ?? fromRoute
      const toName = adapter.providerInfo(toRoute)?.name ?? toRoute
      if (!armedForNextTurn) {
        quotaFailover.recordSessionFailover(sessionId, {
          requestedRoute,
          activeRoute: toRoute,
          fromRoute,
          model,
          cooldownUntil: fromCooldown?.cooldownUntil ?? null,
        })
      }
      const cooldownMs = fromCooldown?.cooldownUntil !== undefined && fromCooldown.cooldownUntil !== null
        ? Math.max(0, fromCooldown.cooldownUntil - now())
        : 0
      const cooldownNote = cooldownMs > 0 ? `, cooldown ${formatCooldownRemaining(cooldownMs)}` : ''
      const statusText = armedForNextTurn
        ? `${fromName} reached quota; next turn will automatically switch to ${toName}`
        : `Switched to ${toName} (${fromName} reached quota${cooldownNote})`
      rt.warn?.('ds-bot: local-agent failover on %s: %s', sessionId, statusText)
      rt.noteLocalAgentEvent?.(sessionId, { type: 'status', text: statusText })
    },
    formatQuotaExhausted: (requestedRoute, { model, triedRoutes, error, cwd } = {}) => {
      const baseRoute = baseRouteOf(requestedRoute)
      const cwdOpts = typeof cwd === 'string' && cwd !== '' ? { cwd } : undefined
      let earliestResetAt = null
      if (!isCustomRoute(requestedRoute, cwdOpts)) {
        const candidates = sameEngineCandidates(requestedRoute).filter(candidate => !isCustomRoute(candidate, cwdOpts))
        for (const candidate of candidates) {
          const active = quotaFailover.cooldownOf(candidate, { model, quotaView: peekQuotaFor(candidate, cwdOpts) })
          if (active?.cooldownUntil !== undefined && active.cooldownUntil !== null) {
            if (earliestResetAt === null || active.cooldownUntil < earliestResetAt) earliestResetAt = active.cooldownUntil
          }
        }
      }
      const triedNames = [...(triedRoutes ?? [])].map(route => adapter.providerInfo(route)?.name ?? route)
      return quotaFailover.formatAllExhaustedMessage({
        engineName: ENGINES[baseRoute]?.name ?? baseRoute ?? requestedRoute,
        triedNames,
        earliestResetAt,
        lastMessage: error?.message ?? '',
      })
    },
    prepareSecretEnvForSession: (sessionId, signal) => rt.prepareSecretEnvForSession?.(sessionId, signal),
    secretEnvForSession: sessionId => rt.secretEnvForSession?.(sessionId),
    isGroupSession: sessionId => rt.isGroupSession?.(sessionId) === true,
    usedModels: route => usedRefs().map(ref => splitRef(ref)).filter(used => used?.provider === route).map(used => used.model),
    record: sessionId => store().sessions[sessionId],
    saveRecord: (sessionId, record) => {
      store().sessions[sessionId] = record
      void rt.save().catch(() => {})
    },
    recordUsage: entry => rt.recordUsage?.(entry),
    savedWindow: (route, model) => {
      if (!safeWindowKey(route) || !safeWindowKey(model)) return undefined
      const byRoute = ownOf(store().windows, route)
      if (!byRoute || typeof byRoute !== 'object' || Array.isArray(byRoute)) return undefined
      return ownOf(byRoute, model)
    },
    saveWindow: (route, model, size) => {
      if (!safeWindowKey(route) || !safeWindowKey(model)) return
      const windows = store().windows
      let byRoute = ownOf(windows, route)
      if (!byRoute || typeof byRoute !== 'object' || Array.isArray(byRoute)) {
        byRoute = Object.create(null)
        windows[route] = byRoute
      }
      if (ownOf(byRoute, model) === size) return
      byRoute[model] = size
      rt.contextRuntime?.clearWindowCache?.()
      void rt.save().catch(() => {})
    },
    // A change that rides along with the next save: the CLI reports its context on
    // every model call.
    patchRecord: (sessionId, patch) => {
      const record = store().sessions[sessionId]
      if (record !== undefined) Object.assign(record, patch)
    },
    presetFor: sessionId => presetOf(rt, sessionId),
    requiredPresetFor: sessionId => requiredPresetOf(rt, sessionId),
    freshMemoryView: sessionId => rt.freshMemoryView?.(sessionId),
    onCompaction: (sessionId, info) => {
      rt.contextRuntime?.bumpEpoch(sessionId, info?.reason ?? 'cli-compaction')
      if (info?.reason === 'resume-dropped' && Number.isInteger(info?.compactions)) {
        rt.contextRuntime?.setCliCompactions(sessionId, info.compactions)
      }
      rt.renewMemory?.(sessionId)
    },
    switchOnResumeLost: sessionId => rt.isBotSession?.(sessionId) === true && !rt.workerOwners?.has(sessionId) && rt.readOnly?.() === undefined,
    cwdFor: async (sessionId, session) => {
      const dir = rt.workerOwners?.get(sessionId)?.workDir
      if (dir) {
        if (!await rt.isFolder(dir)) throw new Error('Worker folder is unavailable')
        return dir
      }
      // A configured folder can be gone (deleted, or a drive that is not mounted); the CLI then
      // cannot start there, so fall back to where this Session really is, then to the team folder.
      try {
        const found = await cliStartFolder({
          sessionId,
          session,
          resolveSession: async id => (await rt.resolveAgent(id)).session,
          readSessionHeader: rt.readSessionHeader,
          sessionFolder: rt.sessionFolder,
          isFolder: rt.isFolder,
          fallbacks: [rt.teamFolder?.(), tmpdir()],
        })
        return found ?? rt.teamFolder?.() ?? tmpdir()
      } catch {
        return rt.teamFolder?.() ?? tmpdir()
      }
    },
    extraDirsFor: sessionId => rt.extraDirsOfSession?.(sessionId) ?? [],
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    ptcRuntime: () => serviceOf(ctx, 'ptcRuntime') ?? ctx.get?.('ptcRuntime'),
    toolsFor: (options, sessionId = options?.sessionId) => {
      // Close the coalesced tools/change mask window before reading live schemas
      // so a tools/list during a burst cannot leak connector-off tools (#3000).
      rt.flushPendingToolMasks?.()
      // DS Bot's own team tools cross the bridge; the CLI keeps its own. DSH's
      // schedule tools ride along too: they are not team tools (they belong to the
      // harness preset), but without them the CLI finds no scheduling tool in the
      // MCP catalog at all and falls back on its own native scheduler — invisible
      // to the user's team — exactly what the bridge instructions forbid.
      // Read live scoped schemas from the active Agent when available so
      // `notifications/tools/list_changed` immediately serves fresh tools/list
      // without waiting for the next adapter.stream() turn.
      const hidden = rt.hiddenSessionTools?.(sessionId)
      const extras = rt.workerOwners?.has(sessionId) ? [] : BRIDGED_HARNESS_TOOLS
      const names = new Set([...rt.teamTools.map(def => def.name), 'approve_agent_action', ...extras]
        .filter(name => !hidden?.has(name) && rt.workerToolAllowed?.(sessionId, name) !== false))
      const liveAgent = sessionId === undefined ? undefined : ctx.get?.('agents')?.get?.(sessionId)
      const live = liveAgent === undefined ? undefined : toolSchemasOf(ctx, liveAgent)
      if (live !== undefined) return live.filter(tool => names.has(tool.name))
      // Under a PTC root whose bulk enumeration returns only `run_code` (or throws),
      // probe the registry per bridged tool name so Agent-scoped registrations and
      // restrictions remain authoritative (#2553).
      if (liveAgent !== undefined) {
        const probed = toolSchemasByName(ctx, liveAgent, names)
        if (probed !== undefined && probed.length > 0) return probed
      }
      const fromOptions = (options?.tools ?? []).filter(tool => names.has(tool.name))
      if (fromOptions.length > 0) return fromOptions
      // Last resort under a PTC-only stream (`options.tools === [run_code]`) when
      // the host cannot enumerate or look up bound tools by name: project the Bot's
      // currently scoped team/local-agent tools directly.
      const ptcOnly = Array.isArray(options?.tools) && options.tools.some(tool => tool?.name === 'run_code')
      if (ptcOnly && sessionId !== undefined && typeof rt.scopedToolsOf === 'function') {
        return rt.scopedToolsOf(sessionId).filter(tool => names.has(tool.name))
      }
      return []
    },
  })

  let registration
  let registeredRoutes = new Set()
  const llm = () => serviceOf(ctx, 'llm')
  const supported = () => typeof llm()?.registerAdapter === 'function'
  const usedRefs = () => [...new Set([
    ...Object.values(state.bots ?? {}).flatMap(bot => [bot.model, bot.appliedModel, bot.workerModel]),
    state.prefs?.workerConfig?.defaultModel,
    ...(state.prefs?.workerConfig?.profiles ?? []).map(profile => profile.model),
    ...Array.from(rt.workerOwners?.values() ?? [], w => activeWorker(w) || waitingWorker(w) ? w.model : undefined),
  ].filter(Boolean))]
  // A route a Bot runs on stays registered when its CLI goes away: the turn then fails
  // with the repair card, and nothing moves the Bot to another run mode by itself.
  const activeProfileRoutes = () => profileRouteId().filter(route => found.has(splitProfileRoute(route).baseRoute))
  const servedRoutes = () => [...new Set([...found.keys(), ...activeProfileRoutes(), ...customRouteId(), ...usedRefs().map(ref => splitRef(ref)?.provider).filter(isLocalAgentRoute)])]
  const disposeRegistration = () => {
    const handle = registration
    registration = undefined
    registeredRoutes = new Set()
    if (typeof handle === 'function') return handle()
    return handle?.dispose?.()
  }
  function applyRoutes() {
    if (!supported()) return
    const candidates = servedRoutes()
    if (registration === undefined && candidates.length === 0) return
    const taken = new Set(llm().listProviders().map(provider => provider.id).filter(route => !registeredRoutes.has(route)))
    const routes = candidates.filter(route => {
      if (!taken.has(route)) return true
      rt.warn?.('ds-bot: skipping local agent route "%s": another adapter is registered', route)
      return false
    })
    // The initial registration needs at least one provider; an empty replace
    // is legal and keeps the adapter registered with zero routes.
    if (registration === undefined) {
      if (routes.length === 0) return
      registration = llm().registerAdapter(routes, adapter)
    } else registration.replace(routes)
    registeredRoutes = new Set(routes)
  }
  // Custom agents hold a route whether or not their command resolves yet; a
  // missing one fails at prompt time with a typed error.
  try { applyRoutes() } catch (error) { rt.warn?.('ds-bot: initial local agent registration failed: %s', error) }
  try { sweepOrphanStagedAntigravityHomes() } catch {}
  const initialScan = scan().catch(error => rt.warn?.('ds-bot: initial local agent scan failed: %s', error))
  // Custom agents arrive with the state load; their routes register then too.
  void rt.load?.().then(() => { if (!disposed) applyRoutes() }).catch(() => {})
  const offSecretsChanged = rt.onSecretsChanged?.(() => {
    if (!disposed) void adapter.secretsChanged?.().catch(() => {})
  })
  const offAdopted = rt.onAdopted?.(() => {
    adapter.dropWindows()
    rt.contextRuntime?.clearWindowCache?.()
  })
  let disposePromise
  const stopLocalAgents = () => {
    if (disposePromise !== undefined) return disposePromise
    disposed = true
    offSecretsChanged?.()
    offAdopted?.()
    for (const entry of found.values()) {
      entry.versionAbort?.abort()
      entry.signInAbort?.abort()
    }
    for (const entry of profileProbes.values()) {
      entry.signInAbort?.abort()
    }
    profileProbes.clear()
    quotaFailover.clearAll()
    let registrationDisposal
    try {
      registrationDisposal = Promise.resolve(disposeRegistration())
    } catch (error) {
      registrationDisposal = Promise.reject(error)
    }
    // The manager's verdict decides whether shutdown was clean: a login child
    // or a close-started cleanup that could not be proven finished is a
    // shutdown failure, not a detail. The other teardowns still run to
    // completion first — the failure is reported after everything settleable
    // has settled (Hiro round-3 P1).
    disposePromise = (async () => {
      const [scanResult, managerResult, quotaResult, adapterResult, registrationResult] = await Promise.allSettled([initialScan, manager.dispose(), quotaProbes.dispose(), adapter.dispose(), registrationDisposal])
      for (const result of [scanResult, quotaResult, adapterResult, registrationResult]) {
        if (result.status === 'rejected') rt.warn?.('ds-bot: local agents teardown failed: %s', result.reason)
      }
      if (managerResult.status === 'rejected') {
        rt.warn?.('ds-bot: account manager teardown failed: %s', managerResult.reason)
        throw managerResult.reason
      }
      if (managerResult.value?.settled === false) {
        const count = managerResult.value.remaining
        rt.warn?.('ds-bot: %d login child process(es) or cleanup(s) could not be proven finished during shutdown', count)
        throw new Error(`ds-bot: local agents shutdown incomplete: ${count} login child process(es) or cleanup(s) unproven`)
      }
    })()
    return disposePromise
  }
  const offShutdownDrain = rt.registerShutdownDrain?.(() => stopLocalAgents())
  // The callback returns the disposer: running adapter.dispose() inside the
  // setup would leave the adapter disposed from the moment it installs.
  ctx.effect(() => () => {
    const pending = stopLocalAgents()
    pending.then(() => offShutdownDrain?.(), () => offShutdownDrain?.())
    return pending
  }, 'ds-bot: local agents')

  // ---------------------------------------------------------------------------
  // Helpers the rest of the host asks.

  const isLocalAgentRef = ref => isLocalAgentRoute(splitRef(ref)?.provider ?? '')
  // What a ref runs on: the local agent's route, or 'model' for DS Bot's own models.
  // Two refs with the same answer share a conversation; two with different ones never do.
  const engineOf = (ref) => {
    if (!ref) return undefined
    return isLocalAgentRef(ref) ? splitRef(ref).provider : 'model'
  }
  // The model the Bot asked for decides, not the one last applied, which lags behind it.
  const engineOfBot = bot => engineOf(bot?.model ?? bot?.appliedModel)
  const localAgentOf = (bot) => {
    const ref = bot?.model ?? bot?.appliedModel
    return ref !== undefined && isLocalAgentRef(ref) ? ref : undefined
  }
  const isLocalAgentSession = (sessionId) => {
    const worker = rt.workerOwners?.get(sessionId)
    if (worker) return isLocalAgentRef(worker.model)
    const bot = rt.botOf(rt.selfOf(sessionId))
    return bot !== undefined && localAgentOf(bot) !== undefined
  }

  // Honest execution boundaries for the coordination scheduler (`dsh-adapter.js`):
  // local CLIs own their internal tool loop, cannot be mid-turn forked to background,
  // and serialize per CLI session — without locking the shared workspace folder so
  // multiple local CLI Bots can work concurrently in the same team folder.
  const localAgentCapability = (botOrId) => {
    const bot = typeof botOrId === 'string'
      ? (rt.botOf?.(botOrId) ?? rt.botOf?.(rt.selfOf?.(botOrId)))
      : botOrId
    const worker = typeof botOrId === 'string' ? rt.workerOwners?.get(botOrId) : undefined
    const ref = localAgentOf(worker ?? bot)
    if (ref === undefined) {
      return {
        isLocalAgent: false,
        route: null,
        engineKind: null,
        executionKind: 'dsh',
        supportsD1D4: true,
        supportsSteer: true,
        serialPerSession: false,
        allowForkHandoff: true,
        exclusiveWorkspace: false,
        cwdPerProcess: false,
        supportsSecretEnv: true,
      }
    }
    const route = splitRef(ref)?.provider ?? null
    const baseRoute = route ? (splitProfileRoute(route)?.baseRoute ?? route) : null
    const spec = baseRoute ? engineSpecOf(baseRoute, customAgents()) : undefined
    const engineKind = spec?.kind ?? null
    // Codex (`turn/steer`) and Claude Code (`stream-json` stdin) accept mid-turn steer;
    // ACP engines process one prompt at a time and queue follow-ups as the next turn.
    const supportsSteer = engineKind === 'codex' || engineKind === 'claude'
    return {
      isLocalAgent: true,
      route,
      engineKind,
      executionKind: 'local_cli',
      supportsD1D4: false,
      supportsSteer,
      serialPerSession: true,
      allowForkHandoff: false,
      // Kept false intentionally so multiple local CLI Bots can work concurrently in a shared folder.
      exclusiveWorkspace: false,
      cwdPerProcess: spec?.cwdPerProcess === true,
      supportsSecretEnv: supportsSecretEnv(spec),
    }
  }

  // ---------------------------------------------------------------------------
  // approve_agent_action: the CLI's permission prompts arrive through it as an
  // ordinary approval card. It stays off rt.teamTools (the catalog every Bot
  // gets): it joins a local-agent Bot's scope, and is global below for every
  // other Session on a local route.

  rt.localAgentTools = [defineTool({
    name: 'approve_agent_action',
    description: 'Ask the user to approve an action you want to take: running a command, changing files, or reaching the network. The agent runtime asks this on your behalf when its own permission system wants a decision.',
    parameters: {
      action: { type: 'string', required: true, description: 'What the action does, in one line' },
      detail: { type: 'string', description: 'The exact command, paths, or arguments, when it helps the decision' },
    },
    output,
    localAgentOnly: true,
    async execute(args, exec) {
      if (exec.signal?.aborted) {
        adapter.recordApprovalDecision(exec.agent?.session?.id, exec.rootCallId ?? exec.callId, 'deny')
        return JSON.stringify({ decision: 'deny' })
      }
      if (rt.isFullAccessSession?.(exec.agent)) {
        adapter.recordApprovalDecision(exec.agent?.session?.id, exec.rootCallId ?? exec.callId, 'allow')
        return JSON.stringify({ decision: 'allow' })
      }
      const approval = ctx.get?.('approval')
      if (approval === undefined || exec.agent?.session === undefined) return 'denied: approvals are not available here'
      const text = `${args.action}${args.detail ? `\n${args.detail}` : ''}`
      const request = {
        agent: exec.agent,
        toolName: exec.name,
        ...(exec.callId !== undefined ? { callId: exec.callId } : {}),
        reason: text.slice(0, 500),
        displayReason: { en: text.slice(0, 500) },
        ...(exec.signal ? { signal: exec.signal } : {}),
      }
      const evidence = adapter.approvalEvidence(exec.agent.session.id, exec.callId)
        ?? (exec.rootCallId !== undefined ? adapter.approvalEvidence(exec.agent.session.id, exec.rootCallId) : undefined)
      const outcome = await (rt.requestActionApproval
        ? rt.requestActionApproval(request, evidence, { allowFullAccess: true })
        : approval.request(request))
      // The adapter decides the CLI's option from this structured result;
      // only an explicit {"decision":"allow"} counts. Report it in-process too:
      // under PTC the text DSH hands back is run_code's rendered output, not
      // this value, so parsing display text would turn an allow into a denial.
      const decision = outcome === 'allowed-once' ? 'allow' : 'deny'
      adapter.recordApprovalDecision(exec.agent?.session?.id, exec.rootCallId ?? exec.callId, decision)
      return JSON.stringify({ decision })
    },
  })]

  // Any Session can pick a local route, but a Bot's scope is the only one
  // tools.js gives approve_agent_action. Every other Session gets it globally
  // on the steps that run on a local route, so its CLI's prompts are asked.
  // DSH 0.3.0 removed `tools.register(def, { when })`; use a scoped `tools.include`
  // source when available so `approve_agent_action` never leaks into non-local sessions.
  const tools = ctx.get?.('tools')
  const approveTool = rt.localAgentTools[0]
  if (typeof tools?.include === 'function') {
    const isLocalNonBot = (scope) => {
      const agent = scope?.session !== undefined ? scope : undefined
      if (agent === undefined || rt.isBotSession?.(agent.session?.id) === true) return false
      const provider = agent.session?.requestHeader?.()?.config?.provider ?? agent.options?.provider
      return isLocalAgentRoute(provider)
    }
    ctx.effect(() => tools.include({
      get: (name, scope) => (name === approveTool.name && isLocalNonBot(scope) ? approveTool : undefined),
      getAll: scope => (isLocalNonBot(scope) ? [approveTool] : []),
    }), 'ds-bot: local agent approvals')
  } else if (typeof tools?.register === 'function') {
    ctx.effect(() => tools.register(approveTool, {
      when: ({ agent, modelSelection }) => isLocalAgentRoute(modelSelection?.provider) && rt.isBotSession?.(agent?.session?.id) !== true,
    }), 'ds-bot: local agent approvals')
  }

  // ---------------------------------------------------------------------------
  // The Settings page's endpoints.

  const detected = () => [...found.values()].filter(entry => registeredRoutes.has(entry.route)).map(entry => {
    const version = cachedVersionOf(entry)
    const customProxy = isCustomRoute(entry.route)
    const quota = customProxy ? null : quotaProbes.peek(entry.route)
    return {
      route: entry.route, name: entry.name, path: entry.path, version: version ?? null, signIn: entry.signIn,
      signedIn: entry.signedIn ?? null, supportsProfiles: supportsProfiles(entry.route),
      // Whether this CLI has a sign-in check at all. Without one, `signedIn` stays null
      // and the page says "Sign-in unknown" instead of reading null as "not signed in" (#2648).
      signInCheckable: signedInFor(ENGINES[entry.route], entry.path, { platform }) !== undefined,
      supportsQuota: !customProxy && supportsQuota(ENGINES[entry.route]?.quota, version),
      quota,
      cooldown: cooldownStatusFor(entry.route, { customProxy, quota }),
    }
  })
  const profileViewOf = (profile) => {
    const route = profileRoute(profile.baseRoute, profile.id)
    const baseFound = found.get(profile.baseRoute)
    const baseVersion = cachedVersionOf(baseFound)
    const spec = engineSpecOf(route, [], store().profiles, { home: rt.home })
    const pState = profileProbes.get(route)
    const available = Boolean(baseFound && registeredRoutes.has(route))
    const customProxy = isCustomRoute(spec)
    const quota = customProxy ? null : quotaProbes.peek(route)
    return {
      id: profile.id,
      baseRoute: profile.baseRoute,
      route,
      name: profile.name,
      displayName: spec?.name ?? `${ENGINES[profile.baseRoute]?.name ?? profile.baseRoute} (${profile.name})`,
      configDir: spec?.profileDir ?? profile.configDir ?? null,
      customConfigDir: profile.configDir ?? null,
      env: profile.env ?? {},
      available,
      path: baseFound?.path ?? null,
      version: baseVersion ?? null,
      signIn: signInFor(spec, baseFound?.path, { platform, version: baseVersion }),
      signedIn: baseFound ? (pState?.signedIn ?? null) : null,
      supportsQuota: available && !customProxy && supportsQuota(spec?.quota, baseVersion),
      quota,
      cooldown: cooldownStatusFor(route, { customProxy, quota }),
    }
  }
  const profilesView = () => store().profiles
    .filter(profile => ENGINES[profile?.baseRoute] !== undefined && isValidProfileId(profile?.id))
    .map(profileViewOf)
  const customView = () => store().custom.map(agent => ({ ...agent, route: customRoute(agent.id), available: registeredRoutes.has(customRoute(agent.id)) }))

  const findProfile = (body) => {
    if (typeof body?.route === 'string' && body.route.trim() !== '') {
      const split = splitProfileRoute(body.route.trim())
      if (split === null) return { index: -1, entry: undefined }
      const index = store().profiles.findIndex(profile => profile?.baseRoute === split.baseRoute && profile?.id === split.profileId)
      return { index, entry: index === -1 ? undefined : store().profiles[index] }
    }
    const baseRoute = typeof body?.baseRoute === 'string' ? body.baseRoute.trim() : ''
    const id = typeof body?.id === 'string' ? body.id.trim() : ''
    if (baseRoute === '' || id === '') return { index: -1, entry: undefined }
    const index = store().profiles.findIndex(profile => profile?.baseRoute === baseRoute && profile?.id === id)
    return { index, entry: index === -1 ? undefined : store().profiles[index] }
  }

  const clearRouteSessions = (route) => {
    const sessions = store().sessions
    for (const [sessionId, record] of Object.entries(sessions)) {
      if (record?.route === route) delete sessions[sessionId]
    }
  }

  // Collects active, retired, and Bot-referenced profile IDs for a base CLI route
  // so removing and recreating a profile never silently rebinds an existing Bot.
  const reservedProfileIds = (baseRoute) => {
    const activeIds = new Set(
      store().profiles
        .filter(profile => profile?.baseRoute === baseRoute && typeof profile.id === 'string')
        .map(profile => profile.id),
    )
    const retiredOrReferencedIds = new Set()
    for (const route of store().retiredProfiles) {
      const split = splitProfileRoute(route)
      if (split?.baseRoute === baseRoute) retiredOrReferencedIds.add(split.profileId)
    }
    for (const ref of usedRefs()) {
      const split = splitProfileRoute(splitRef(ref)?.provider)
      if (split?.baseRoute === baseRoute) retiredOrReferencedIds.add(split.profileId)
    }
    const allIds = new Set([...activeIds, ...retiredOrReferencedIds])
    return { activeIds, retiredOrReferencedIds, allIds }
  }

  // One CLI's models: the first look starts that CLI, later ones read what it said.
  const localAgentModels = route => (registeredRoutes.has(route) ? adapter.probeModels(route) : Promise.resolve([]))
  const localAgentWorkspaceModels = (route, model, cwd, options) => {
    if (!registeredRoutes.has(route) || !adapter.specOf(route)?.modelScopedThoughtLevels) return undefined
    return adapter.modelsInWorkspace(route, model, cwd ?? rt.teamFolder?.() ?? tmpdir(), options)
  }

  const resolveQuotaTarget = (route) => {
    if (typeof route !== 'string' || route === '') return null
    if (Object.hasOwn(ENGINES, route)) {
      const spec = ENGINES[route]
      return spec?.quota === undefined ? null : { route, baseRoute: route, spec, isProfile: false }
    }
    const split = splitProfileRoute(route)
    if (split === null) return null
    const spec = engineSpecOf(route, [], store().profiles, { home: rt.home })
    if (spec?.quota === undefined) return null
    return { route, baseRoute: split.baseRoute, spec, isProfile: true }
  }

  async function readRouteQuota(route, { refresh = false } = {}) {
    const target = resolveQuotaTarget(route)
    if (target === null) return unsupportedQuota('engine')
    if (isCustomRoute(target.spec)) {
      releaseCustomRouteCooldown(route)
      if (!projectOfficialCooldownRoutes.has(route)) quotaProbes.invalidate(route, { dropLastGood: true })
      return unsupportedQuota('custom-provider')
    }
    pruneProjectOfficialCooldown(route)
    await initialScan
    const entry = found.get(target.baseRoute)
    if (disposed || entry === undefined || !registeredRoutes.has(route)) return unsupportedQuota('unavailable')
    const signedIn = target.isProfile ? profileProbes.get(route)?.signedIn : entry.signedIn
    if (signedIn === false) {
      quotaProbes.invalidate(route, { dropLastGood: true })
      return unsupportedQuota('not-signed-in')
    }
    const quota = target.spec.quota
    const view = await quotaProbes.read(route, {
      refresh,
      async probe(signal) {
        signal.throwIfAborted()
        let detectedVersion = cachedVersionOf(entry)
        if (quota.minVersion !== undefined) {
          // An older CLI may treat an unknown slash command as a model prompt.
          const version = await checkVersion(entry.path, target.spec.version ?? ['--version'], probeEnv(target.spec.env ?? {}), { signal })
          signal.throwIfAborted()
          if (!version?.ok || !supportsQuota(quota, version.version)) {
            return { status: 'unsupported', unsupportedReason: 'version' }
          }
          detectedVersion = version.version
        }
        if (target.spec.profile === true && target.spec.id === 'antigravity'
          && (typeof target.spec.profileDir !== 'string' || target.spec.profileDir.trim() === '')) {
          return { status: 'unsupported', unsupportedReason: 'not-signed-in' }
        }
        return quota.probe(entry.path, {
          signal,
          env: target.spec.env ?? {},
          version: detectedVersion,
          // A named account's probe must never see the global credential store:
          // engines.js keeps profileDir on the profile spec, and the probe stages
          // exactly that account's token into a throwaway HOME (Antigravity) or
          // binds the isolated socket dir (Grok). Always pass profileDir for
          // named profiles so an empty/missing path fails closed instead of
          // falling back to the global account.
          ...(target.spec.profile === true ? { profileDir: typeof target.spec.profileDir === 'string' ? target.spec.profileDir : '' } : {}),
          ...(target.spec.socketDir ? { socketDir: target.spec.socketDir } : {}),
          readLive: target.spec.kind === 'codex'
            ? (sig) => adapter.readLiveQuota(route, { signal: sig })
            : undefined,
        })
      },
    })
    // Re-check after awaiting the probe in case the route hot-flipped to custom mid-probe.
    if (isCustomRoute(target.spec)) {
      releaseCustomRouteCooldown(route)
      if (!projectOfficialCooldownRoutes.has(route)) quotaProbes.invalidate(route, { dropLastGood: true })
      return unsupportedQuota('custom-provider')
    }
    if (quotaFailover.observeQuota(route, view)) {
      pruneProjectOfficialCooldown(route, view)
      unblockSameEngineBots(route)
    }
    return view
  }

  const quotaEligibleRoutes = () => {
    const routes = []
    for (const entry of found.values()) {
      if (!registeredRoutes.has(entry.route)) continue
      if (isCustomRoute(entry.route)) continue
      if (supportsQuota(ENGINES[entry.route]?.quota, cachedVersionOf(entry))) routes.push(entry.route)
    }
    for (const profile of store().profiles) {
      if (ENGINES[profile?.baseRoute] === undefined || !isValidProfileId(profile?.id)) continue
      const route = profileRoute(profile.baseRoute, profile.id)
      const baseFound = found.get(profile.baseRoute)
      const spec = engineSpecOf(route, [], store().profiles, { home: rt.home })
      if (baseFound === undefined || !registeredRoutes.has(route)) continue
      if (isCustomRoute(spec)) continue
      if (supportsQuota(spec?.quota, cachedVersionOf(baseFound))) routes.push(route)
    }
    return routes
  }

  async function localAgentsEndpoint(endpoint, body) {
    switch (endpoint) {
      case 'local-agents': {
        await scan()
        return freshList()
      }
      case 'local-agent-refresh': {
        adapter.dropModelCache()
        manager.clearIdentityCache()
        await scan({ force: true })
        await rt.catalog?.({ fresh: true })
        const list = await freshList({ forceSignIn: true, forceVersion: true })
        const refreshEntry = (entry) => {
          if (isCustomRoute(entry.route)) {
            if (entry.signedIn === true && projectOfficialCooldownRoutes.has(entry.route)) {
              projectOfficialCooldownRoutes.delete(entry.route)
              quotaFailover.clear(entry.route)
              quotaProbes.invalidate(entry.route, { dropLastGood: true })
              unblockSameEngineBots(entry.route, { exactRoute: true })
              return
            }
            releaseCustomRouteCooldown(entry.route)
            return
          }
          quotaProbes.invalidate(entry.route, { dropLastGood: entry.signedIn === false })
          if (entry.signedIn === true) {
            quotaFailover.clear(entry.route)
            projectOfficialCooldownRoutes.delete(entry.route)
          } else {
            pruneProjectOfficialCooldown(entry.route)
          }
          entry.quota = quotaProbes.peek(entry.route)
          entry.cooldown = cooldownStatusFor(entry.route, { customProxy: false, quota: entry.quota })
        }
        for (const agent of list.detected) refreshEntry(agent)
        for (const profile of list.profiles) refreshEntry(profile)
        return list
      }
      case 'local-agent-models': {
        const models = await localAgentModels(String(body.route ?? ''))
        await rt.catalog?.({ fresh: true })
        return models
      }
      case 'local-agent-quota': {
        const route = typeof body?.route === 'string' ? body.route : ''
        return readRouteQuota(route, { refresh: body?.refresh === true })
      }
      case 'local-agent-quotas': {
        if (body?.cachedOnly === true) {
          await initialScan
          const routes = Array.isArray(body?.routes)
            ? [...new Set(body.routes.filter(route => typeof route === 'string' && route !== ''))]
            : quotaEligibleRoutes()
          return { quotas: Object.fromEntries(routes.map(route => [route, peekQuotaFor(route)])) }
        }
        await scan()
        await probeInventory()
        const routes = Array.isArray(body?.routes)
          ? [...new Set(body.routes.filter(route => typeof route === 'string' && route !== ''))]
          : quotaEligibleRoutes()
        const entries = await Promise.all(routes.map(async route => [
          route,
          await readRouteQuota(route, { refresh: body?.refresh === true }),
        ]))
        return { quotas: Object.fromEntries(entries) }
      }
      case 'local-agent-add': {
        const clean = validateCustom(body)
        await refreshSearchDirs()
        if (findExecutable(clean.command) === undefined && !clean.command.includes('/') && !clean.command.includes('\\')) {
          throw new Error(`No program named ${clean.command} was found`)
        }
        const entry = { id: `agent-${Date.now().toString(36)}`, ...clean }
        store().custom.push(entry)
        applyRoutes()
        await rt.save()
        return { ...entry, route: customRoute(entry.id) }
      }
      case 'local-agent-update': {
        const entry = store().custom.find(agent => agent.id === body.id)
        if (entry === undefined) throw new Error('Unknown agent')
        const prevSupportsSecretEnv = entry.supportsSecretEnv === true
        const clean = validateCustom({
          name: body.name ?? entry.name,
          command: body.command ?? entry.command,
          args: body.args ?? entry.args,
          supportsSecretEnv: body.supportsSecretEnv,
        })
        const route = customRoute(entry.id)
        const launchChanged = clean.command !== entry.command || JSON.stringify(clean.args) !== JSON.stringify(entry.args ?? [])
        // Changing how a custom ACP agent launches invalidates any prior
        // secret-env opt-in unless the caller explicitly passes `supportsSecretEnv: true`.
        if (!launchChanged && body.supportsSecretEnv === undefined && prevSupportsSecretEnv) {
          clean.supportsSecretEnv = true
        }
        const secretEnvChanged = prevSupportsSecretEnv !== (clean.supportsSecretEnv === true)
        Object.assign(entry, clean)
        if (clean.supportsSecretEnv !== true) delete entry.supportsSecretEnv
        adapter.dropModelCache(route)
        if (launchChanged) {
          dropPersistedWindows(route)
          adapter.dropWindows(route)
          rt.contextRuntime?.clearWindowCache?.()
        }
        if (launchChanged || secretEnvChanged) {
          await adapter.closeRoute(
            route,
            secretEnvChanged ? 'the local agent secret environment setting changed' : 'the local agent launch configuration changed',
            { preservePendingCalls: true },
          )
        }
        await rt.save()
        return { ...entry, route }
      }
      case 'local-agent-remove': {
        const at = store().custom.findIndex(agent => agent.id === body.id)
        if (at === -1) throw new Error('Unknown agent')
        const [removed] = store().custom.splice(at, 1)
        const route = customRoute(removed.id)
        dropPersistedWindows(route)
        adapter.dropModelCache(route)
        adapter.dropWindows(route)
        rt.contextRuntime?.clearWindowCache?.()
        applyRoutes()
        await adapter.closeRoute(route, 'the local agent was removed', { code: 'LOCAL_AGENT_MISSING' })
        await rt.save()
        return customView()
      }
      case 'local-agent-profile-add': {
        const baseRoute = String(body?.baseRoute ?? '').trim()
        const { activeIds, retiredOrReferencedIds, allIds } = reservedProfileIds(baseRoute)
        const clean = validateProfile(body ?? {}, { existingIds: allIds })
        if (activeIds.has(clean.id)) throw invalid(`A profile with ID "${clean.id}" already exists for ${ENGINES[clean.baseRoute].name}`)
        if (retiredOrReferencedIds.has(clean.id)) {
          throw invalid(`Profile ID "${clean.id}" for ${ENGINES[clean.baseRoute].name} was previously removed or is still referenced by a Bot; choose a different ID`)
        }
        // A named Grok account is only as isolated as the `--leader-socket`
        // flag behind it; creating one on a CLI without the evidence would
        // build an account whose sessions silently share the global leader.
        if (clean.baseRoute === 'local-grok-cli') {
          await scan()
          const version = await probeEntryVersion(found.get(clean.baseRoute), { fresh: true }).catch(() => undefined)
          if (!grokSocketIsolationAvailable(version)) {
            throw invalid(`A named Grok account needs Grok ${MIN_GROK_SOCKET_VERSION} or newer; this installation cannot isolate the leader socket a profile depends on`)
          }
        }
        const managed = clean.configDir === undefined
        const dir = clean.configDir ?? defaultProfileDir(rt.home, clean.baseRoute, clean.id)
        validateProfileDirUnique(clean.baseRoute, dir, store().profiles, { home: rt.home })
        ensureProfileDir(dir, { managed })
        store().profiles.push(clean)
        if (!found.has(clean.baseRoute)) await scan()
        applyRoutes()
        await Promise.all([probeVersions(), probeProfileSignIn(clean, { force: true })])
        const addedRoute = profileRoute(clean.baseRoute, clean.id)
        if (profileProbes.get(addedRoute)?.signedIn !== false) unblockSameEngineBots(addedRoute)
        await rt.catalog?.({ fresh: true })
        await rt.save()
        return profileViewOf(clean)
      }
      case 'local-agent-profile-update': {
        const { entry } = findProfile(body)
        if (entry === undefined) throw new Error('Unknown profile')
        const route = profileRoute(entry.baseRoute, entry.id)
        const prevDir = entry.configDir ?? defaultProfileDir(rt.home, entry.baseRoute, entry.id)
        const prevEnv = JSON.stringify(entry.env ?? {})
        const nextConfigDir = body?.configDir === undefined ? entry.configDir : body.configDir
        const nextEnv = body?.env === undefined ? entry.env : body.env
        const clean = validateProfile({
          id: entry.id,
          baseRoute: entry.baseRoute,
          name: body?.name ?? entry.name,
          configDir: nextConfigDir,
          env: nextEnv,
        })
        const managed = clean.configDir === undefined
        const newDir = clean.configDir ?? defaultProfileDir(rt.home, clean.baseRoute, clean.id)
        validateProfileDirUnique(clean.baseRoute, newDir, store().profiles, { home: rt.home, ignoreId: entry.id })
        const dirChanged = newDir !== prevDir
        const configChanged = dirChanged || JSON.stringify(clean.env ?? {}) !== prevEnv
        // An active login of this route writes into the configuration being
        // replaced — and even a name-only edit rewrites the live entry object
        // the login's completion re-reads. Before anything mutates, the route
        // is gated (no new model session crosses) and the login is cancelled
        // with proof its child process is down. A cancel that cannot prove that
        // stops the whole update — the profile stays unchanged and the cancel
        // is retryable (Hiro round-2 P1-1).
        const release = adapter.gateRoute(route)
        // The mutation is all-or-nothing against ONE persistence point: the
        // heal of any parked cleanup runs FIRST and persists on its own; the
        // profile mutation itself is saved exactly once afterwards. A heal
        // that fails aborts the update before anything is touched — the route
        // keeps its old profile and its parked gate, and the update is the
        // retry. Once the heal persisted, the rollback baseline moves with
        // it: a failed mutation save restores the profile fields, but never
        // resurrects the sessions the healed cleanup legitimately removed
        // (they are gone from disk already — restoring them in memory would
        // fork memory from disk again, Hiro round-5 H4).
        const snapshot = {
          name: entry.name,
          configDir: entry.configDir,
          hadConfigDir: Object.hasOwn(entry, 'configDir'),
          env: entry.env,
          hadEnv: Object.hasOwn(entry, 'env'),
          sessions: Object.fromEntries(Object.entries(store().sessions).filter(([, record]) => record?.route === route)),
        }
        let healed = false
        try {
          await manager.cancelLogin(route)
          try {
            healed = (await manager.healRoute(route)) === 'healed'
          } catch (error) {
            throw Object.assign(
              new Error(`the profile update cannot start until the earlier session cleanup is saved; retry the update`),
              { code: 'bot/invalid', cause: error },
            )
          }
          ensureProfileDir(newDir, { managed })
          entry.name = clean.name
          if (clean.configDir !== undefined) entry.configDir = clean.configDir
          else delete entry.configDir
          if (clean.env !== undefined && Object.keys(clean.env).length > 0) entry.env = clean.env
          else delete entry.env
          if (configChanged) {
            dropPersistedWindows(route)
            adapter.dropWindows(route)
            rt.contextRuntime?.clearWindowCache?.()
            await adapter.closeRoute(route, 'the local agent configuration changed', { code: 'LOCAL_AGENT_EXIT' })
            if (dirChanged) clearRouteSessions(route)
            clearProfileProbe(route)
            manager.clearIdentityCache(route)
            await probeProfileSignIn(entry, { force: true })
          }
          await rt.catalog?.({ fresh: true })
          await rt.save()
        } catch (error) {
          entry.name = snapshot.name
          if (snapshot.hadConfigDir) entry.configDir = snapshot.configDir
          else delete entry.configDir
          if (snapshot.hadEnv) entry.env = snapshot.env
          else delete entry.env
          if (!healed) {
            const sessions = store().sessions
            for (const sessionId of Object.keys(sessions)) {
              if (sessions[sessionId]?.route === route) delete sessions[sessionId]
            }
            Object.assign(sessions, snapshot.sessions)
          }
          throw error
        } finally {
          if (typeof release === 'function') release()
        }
        if (configChanged) releaseCustomRouteCooldown(route)
        return profileViewOf(entry)
      }
      case 'local-agent-profile-remove': {
        const { index, entry } = findProfile(body)
        if (index === -1 || entry === undefined) throw new Error('Unknown profile')
        const route = profileRoute(entry.baseRoute, entry.id)
        // An active login of the dying route must never write credentials into
        // a profile that no longer exists. The route is gated first, the login
        // is cancelled with proof its child process is down, and only then does
        // the profile leave the store — a cancel that cannot prove the child
        // dead keeps the profile in place and retryable (Hiro round-2 P1-1). Late
        // completions are generation-blocked by run.cancelled, and cleanup of
        // a removed route never goes through spec-dependent resolution.
        const release = adapter.gateRoute(route)
        // All-or-nothing exactly like the update: the heal of a parked cleanup
        // runs FIRST and persists on its own — a removal is the only healing
        // entry a dying route has left. If the heal fails, nothing is removed
        // and the retry is the same removal. The mutation itself is then
        // saved exactly once; a failed save reinserts the profile, drops the
        // retired marker this operation added and replays the routes. The
        // sessions are restored only when no heal persisted — once the heal
        // saved, their teardown is the committed disk state and must not be
        // resurrected in memory (Hiro round-5 H4).
        const retiredWasPresent = store().retiredProfiles.includes(route)
        const snapshot = {
          sessions: Object.fromEntries(Object.entries(store().sessions).filter(([, record]) => record?.route === route)),
        }
        let healed = false
        try {
          await manager.cancelLogin(route)
          try {
            healed = (await manager.healRoute(route)) === 'healed'
          } catch (error) {
            throw Object.assign(
              new Error(`the profile cannot be removed until the earlier session cleanup is saved; retry the removal`),
              { code: 'bot/invalid', cause: error },
            )
          }
          store().profiles.splice(index, 1)
          const retired = store().retiredProfiles
          if (!retired.includes(route)) retired.push(route)
          dropPersistedWindows(route)
          adapter.dropWindows(route)
          rt.contextRuntime?.clearWindowCache?.()
          clearProfileProbe(route)
          manager.clearIdentityCache(route)
          await adapter.closeRoute(route, 'the local agent profile was removed', { code: 'LOCAL_AGENT_MISSING' })
          clearRouteSessions(route)
          applyRoutes()
          await rt.catalog?.({ fresh: true })
          await rt.save()
        } catch (error) {
          if (!store().profiles.includes(entry)) store().profiles.splice(Math.min(index, store().profiles.length), 0, entry)
          if (!retiredWasPresent) {
            const retired = store().retiredProfiles
            const at = retired.indexOf(route)
            if (at !== -1) retired.splice(at, 1)
          }
          if (!healed) {
            const sessions = store().sessions
            for (const sessionId of Object.keys(sessions)) {
              if (sessions[sessionId]?.route === route) delete sessions[sessionId]
            }
            Object.assign(sessions, snapshot.sessions)
          }
          applyRoutes()
          throw error
        } finally {
          release()
        }
        return profilesView()
      }
      case 'local-agent-accounts': {
        await scan()
        await probeInventory()
        return await accountsView()
      }
      case 'local-agent-login-begin':
        return manager.beginLogin(String(body?.route ?? ''))
      case 'local-agent-login-status':
        return manager.loginStatus(String(body?.route ?? ''))
      case 'local-agent-login-submit':
        return manager.submitLoginCode(String(body?.route ?? ''), body?.code)
      case 'local-agent-login-cancel':
        return manager.cancelLogin(String(body?.route ?? ''))
      case 'local-agent-logout':
        return manager.logout(String(body?.route ?? ''))
      default:
        throw new Error(`Unknown endpoint ${endpoint}`)
    }
  }

  // ---------------------------------------------------------------------------
  // The account center. Login/logout run through the per-account mutex; the
  // identity behind a route changing closes the route and drops every persisted
  // CLI session of it, so the new account never continues the old one's threads.

  // The identity behind this route changed (fresh login completed, or logout):
  // close live processes with an explicit error and clear the route's persisted
  // sessions — private, group, task, Classic and restorable archived alike.
  // `outcome.signedIn` seeds the probe answer with what the login/logout itself
  // already established, so the view flips immediately instead of waiting on a
  // probe TTL or re-asking a probe that cannot tell.
  async function invalidateRouteIdentity(route, outcome) {
    // Order matters: closing first lets an in-flight turn's rollback rewrite
    // its persisted record, and the session clear afterwards removes the final
    // version of it. Clearing first would leave that rollback-written record —
    // carrying the old account's cliSessionId — behind (Hiro P1-3).
    await adapter.closeRoute(route, 'the account on this route changed', { code: 'LOCAL_AGENT_EXIT' })
    clearRouteSessions(route)
    manager.clearIdentityCache(route)
    quotaProbes.invalidate(route, { dropLastGood: true })
    quotaFailover.clear(route)
    projectOfficialCooldownRoutes.delete(route)
    const split = splitProfileRoute(route)
    if (split !== null) {
      clearProfileProbe(route)
      if (typeof outcome?.signedIn === 'boolean') {
        profileProbes.set(route, { signedIn: outcome.signedIn, signedInAt: now() })
      } else {
        const entry = store().profiles.find(profile => profile?.baseRoute === split.baseRoute && profile?.id === split.profileId)
        if (entry !== undefined) await probeProfileSignIn(entry, { force: true }).catch(() => {})
      }
    } else {
      // Base routes hold no probe entry beyond the inventory TTL; dropping the
      // cached answer makes the next view re-probe.
      const entry = found.get(route)
      if (entry !== undefined) {
        delete entry.signedIn
        delete entry.signedInAt
        delete entry.signedInCheckFingerprint
        if (typeof outcome?.signedIn === 'boolean') {
          const seedVersion = Object.hasOwn(outcome, 'version') ? outcome.version : cachedVersionOf(entry)
          const seedCheck = signedInFor(ENGINES[route], entry.path, { platform, version: seedVersion })
          entry.signedIn = outcome.signedIn
          entry.signedInAt = now()
          if (seedCheck !== undefined) entry.signedInCheckFingerprint = signInCheckFingerprint(seedCheck)
        }
      }
    }
    await rt.catalog?.({ fresh: true }).catch(() => {})
    // The invalidation is not done until the dropped sessions are on disk. The
    // save's failure propagates to the login/logout that raised it: it must
    // never publish `complete` or release the route gate while the in-memory
    // teardown could still be rolled back by a crash (Hiro round-2 P1-2).
    if (rt.readOnly?.() === undefined) await rt.save()
    if (outcome?.signedIn === true) unblockSameEngineBots(route, { includeSignIn: true })
  }

  const manager = new AccountManager({
    findExecutable,
    scan,
    specForRoute: route => adapter.specOf(route),
    executableForBase: baseRoute => found.get(baseRoute)?.path,
    invalidateRoute: (route, outcome) => invalidateRouteIdentity(route, outcome),
    // The adapter's identity-change gate: held from the moment a login exits
    // successfully (or a logout starts) until the invalidation has persisted,
    // so no model session ever crosses into the old account's threads.
    holdRoute: route => adapter.gateRoute(route),
    versionForBase: baseRoute => cachedVersionOf(found.get(baseRoute)),
    ensureVersionForBase,
    warn: (...args) => rt.warn?.(...args),
    probeSignIn: checkSignIn,
    platform,
  })

  // Every reference a route has: the Bots bound to it (each counts once, however
  // many private/group/task sessions it owns), the rooms those Bots are in, the
  // Classic sessions, and the restorable archived sessions that still hold a CLI
  // thread of it. Counts feed the delete confirmation; they never block removal.
  function accountRefsOf(route) {
    const botIds = new Set()
    for (const bot of Object.values(state.bots ?? {})) {
      for (const ref of [bot?.model, bot?.appliedModel]) {
        if (splitRef(ref)?.provider === route) botIds.add(bot.id)
      }
    }
    let rooms = 0
    for (const room of Object.values(state.rooms ?? {})) {
      if ((room?.members ?? []).some(id => botIds.has(id))) rooms += 1
    }
    const isTeamSession = id => (typeof rt.isTeamSession === 'function'
      ? rt.isTeamSession(id)
      : rt.selfOf?.(id) !== undefined
        || rt.roomOf?.(id) !== undefined
        || rt.pastOwners?.has?.(id) === true)
    const privateArchiveIds = new Set()
    for (const archive of state.privateArchives ?? []) {
      if (typeof archive?.id === 'string') privateArchiveIds.add(archive.id)
      for (const sid of archive?.sessionIds ?? []) {
        if (typeof sid === 'string') privateArchiveIds.add(sid)
      }
    }
    const archivedRaw = serviceOf(ctx, 'workspaceRegistry')?.archivedSessionIds
    const restorableArchived = new Set()
    if (Array.isArray(archivedRaw) || archivedRaw instanceof Set) {
      for (const sid of archivedRaw) {
        if (typeof sid === 'string' && sid !== '' && !isTeamSession(sid) && !privateArchiveIds.has(sid)) {
          restorableArchived.add(sid)
        }
      }
    }
    const classicIds = new Set()
    for (const agent of Object.values(state.agents ?? {})) {
      for (const sid of agent?.sessions ?? []) {
        if (typeof sid === 'string' && sid !== '') classicIds.add(sid)
      }
    }
    let classic = 0
    let archived = 0
    for (const [sid, record] of Object.entries(store().sessions)) {
      if (record?.route !== route) continue
      if (classicIds.has(sid)) classic += 1
      else if (restorableArchived.has(sid)) archived += 1
    }
    const bots = botIds.size
    // `total` covers every reference class: the delete confirmation reads it as
    // the size of what removal touches, rooms included even though they derive
    // from the same bots.
    return { bots, rooms, classic, archived, total: bots + rooms + classic + archived }
  }

  function accountLoginStateOf(route) {
    // A live login run is what the user is watching right now: the row shows
    // pending until the terminal state settles the probe answer.
    const run = manager.runs.get(route)
    if (run !== undefined && !run.done) return 'pending'
    const split = splitProfileRoute(route)
    if (split !== null) {
      if (!found.has(split.baseRoute)) return 'unknown'
      const probe = profileProbes.get(route)
      return probe?.signedIn === true ? 'signed-in' : probe?.signedIn === false ? 'signed-out' : 'unknown'
    }
    const entry = found.get(route)
    return entry?.signedIn === true ? 'signed-in' : entry?.signedIn === false ? 'signed-out' : 'unknown'
  }

  function accountViewOf(route, identity = null) {
    const spec = engineSpecOf(route, customAgents(), store().profiles, { home: rt.home })
    if (spec === undefined) return undefined
    const split = splitProfileRoute(route)
    const isGlobal = split === null
    const baseRoute = split?.baseRoute ?? route
    const baseFound = found.get(baseRoute)
    const baseVersion = cachedVersionOf(baseFound)
    const adapterDef = ACCOUNT_ADAPTERS[spec.id]
    const capabilities = adapterDef !== undefined
      ? adapterDef.capabilities({ version: baseVersion, isGlobal })
      : {
          globalLogin: typeof spec.signIn === 'string',
          namedAccounts: supportsProfiles(baseRoute),
          loginFlows: [],
          logout: false,
          quota: false,
          notes: [],
        }
    const executable = baseFound?.path
    let configDir = null
    if (spec.profile === true) configDir = spec.profileDir ?? null
    else if (executable !== undefined || spec.defaultConfigDir !== undefined) {
      configDir = globalProfileDirsFor(baseRoute, {})[0] ?? null
    }
    const profile = split === null
      ? undefined
      : store().profiles.find(entry => entry?.baseRoute === split.baseRoute && entry?.id === split.profileId)
    const run = manager.runs.get(route)
    const loginState = accountLoginStateOf(route)
    return {
      id: accountIdOf(route),
      route,
      baseRoute,
      cli: ENGINES[baseRoute]?.name ?? spec.name,
      cliId: spec.id ?? null,
      profileId: split?.profileId ?? null,
      label: isGlobal ? 'Global' : profile?.name ?? split?.profileId ?? null,
      displayName: spec.name,
      isGlobal,
      configDir,
      refs: accountRefsOf(route),
      loginState,
      accountLabel: loginState === 'signed-in' ? (identity?.accountLabel ?? null) : null,
      plan: loginState === 'signed-in' ? (identity?.plan ?? null) : null,
      capabilities,
      version: baseVersion ?? null,
      available: Boolean(baseFound && registeredRoutes.has(route)),
      signIn: signInFor(spec, executable, { platform, version: baseVersion }),
      cooldown: cooldownStatusFor(route),
      ...(run !== undefined ? { login: manager.snapshotOf(run) } : {}),
    }
  }

  async function accountsView() {
    // Every account the user configured is listed, including the named accounts
    // of a CLI that is currently missing: the row reads unavailable instead of
    // pretending the account never existed.
    const routes = []
    for (const route of Object.keys(ENGINES)) {
      if (found.has(route)) routes.push(route)
      for (const profile of store().profiles) {
        if (profile?.baseRoute !== route || !isValidProfileId(profile?.id)) continue
        if (!supportsProfiles(route)) continue
        routes.push(profileRoute(route, profile.id))
      }
    }
    const accounts = (await Promise.all(routes.map(async (route) => {
      const loginState = accountLoginStateOf(route)
      const identity = loginState === 'signed-in'
        ? await manager.readAccountIdentity(route).catch(() => null)
        : null
      return accountViewOf(route, identity)
    }))).filter(Boolean)
    return {
      accounts,
      generatedAt: now(),
    }
  }

  // Cleans up a forgotten or archived session's live CLI handle and persisted record.
  function forgetLocalAgentSession(sessionId, { persist = true } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    quotaFailover.clearSessionFailover(sessionId)
    void adapter.closeSession(sessionId, 'session forgotten').catch(() => {})
    const sessions = store().sessions
    if (!Object.hasOwn(sessions, sessionId)) return false
    delete sessions[sessionId]
    if (persist && rt.readOnly?.() === undefined) void rt.save().catch(() => {})
    return true
  }

  // Holds restorable sessions across the brief window between leaving `state.bots`/`state.rooms`
  // and landing in `workspaceRegistry.archivedSessionIds` while `archiveBotMemory`/`archiveRoomMemory`
  // triggers `pruneSnapshots()`.
  const retainedDuringArchive = new Map()
  function retainLocalAgentSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return () => {}
    retainedDuringArchive.set(sessionId, (retainedDuringArchive.get(sessionId) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const next = (retainedDuringArchive.get(sessionId) ?? 1) - 1
      if (next <= 0) retainedDuringArchive.delete(sessionId)
      else retainedDuringArchive.set(sessionId, next)
    }
  }

  // Prunes orphaned `state.localAgents.sessions` entries whose DS Bot sessions are no
  // longer live and cannot be restored from Archived Sessions (retired Bot parts, settled
  // tasks, private deleted Bots, or physically deleted sessions). Active Classic chats and
  // restorable archived sessions keep their CLI thread bindings so restore keeps continuity.
  function pruneLocalAgentSessions(liveIds) {
    if (!(liveIds instanceof Set)) return 0
    const sessions = store().sessions
    const isTeamSession = id => (typeof rt.isTeamSession === 'function'
      ? rt.isTeamSession(id)
      : rt.selfOf?.(id) !== undefined
        || rt.botOf?.(id) !== undefined
        || rt.roomOf?.(id) !== undefined
        || rt.pastOwners?.has?.(id) === true)
    const privateArchiveIds = new Set()
    for (const archive of state.privateArchives ?? []) {
      if (typeof archive?.id === 'string') privateArchiveIds.add(archive.id)
      for (const sid of archive?.sessionIds ?? []) {
        if (typeof sid === 'string') privateArchiveIds.add(sid)
      }
    }
    const archivedRaw = serviceOf(ctx, 'workspaceRegistry')?.archivedSessionIds
    const restorableArchived = new Set()
    if (Array.isArray(archivedRaw) || archivedRaw instanceof Set) {
      for (const sid of archivedRaw) {
        if (typeof sid === 'string' && sid !== '' && !isTeamSession(sid) && !privateArchiveIds.has(sid)) {
          restorableArchived.add(sid)
        }
      }
    }
    const classicAgentIds = new Set()
    for (const agent of Object.values(state.agents ?? {})) {
      for (const sid of agent?.sessions ?? []) {
        if (typeof sid === 'string' && sid !== '') classicAgentIds.add(sid)
      }
    }
    let removed = 0
    for (const sid of Object.keys(sessions)) {
      if (
        liveIds.has(sid)
        || classicAgentIds.has(sid)
        || rt.agentOf?.(sid) !== undefined
        || restorableArchived.has(sid)
        || (retainedDuringArchive.get(sid) ?? 0) > 0
      ) {
        continue
      }
      void adapter.closeSession(sid, 'session pruned').catch(() => {})
      delete sessions[sid]
      removed += 1
    }
    if (removed > 0 && rt.readOnly?.() === undefined) void rt.save().catch(() => {})
    return removed
  }

  const localAgentSupportsFork = (route) => {
    if (typeof route !== 'string' || route === '') return false
    if (adapter.isForkUnsupported(route)) return false
    const baseRoute = splitProfileRoute(route)?.baseRoute ?? route
    const entry = found.get(baseRoute)
    cachedVersionOf(entry)
    return entry?.supportsFork === true
  }

  // On-demand version probe for one route when starting a fork-eligible task,
  // reusing the cached/in-flight probe so native forks work immediately after restart
  // without waiting for Settings -> Local agents to be opened.
  async function ensureLocalAgentForkCapability(route) {
    if (typeof route !== 'string' || route === '' || adapter.isForkUnsupported(route)) return false
    await initialScan.catch(() => {})
    const baseRoute = splitProfileRoute(route)?.baseRoute ?? route
    const entry = found.get(baseRoute)
    if (entry === undefined) return false
    cachedVersionOf(entry)
    if (entry.supportsFork !== undefined) return entry.supportsFork === true
    await probeEntryVersion(entry).catch(() => {})
    return !adapter.isForkUnsupported(route) && entry.supportsFork === true
  }

  Object.assign(rt, {
    isLocalAgentRoute, isLocalAgentRef, engineOf, engineOfBot, localAgentOf, isLocalAgentSession,
    localAgentCapability,
    localAgentRoutes: allRoutes, localAgentsEndpoint, localAgentModels, localAgentWorkspaceModels,
    localAgentSessionCwd: (sessionId, route) => adapter.sessionCwd(sessionId, route),
    withLocalAgentWorkspaceModels: (...args) => adapter.withWorkspaceModels(...args),
    isLocalAgentAvailable: route => registeredRoutes.has(route),
    syncLocalAgentRoutes: applyRoutes,
    isLocalAgentInstalled(route) {
      const spec = registeredRoutes.has(route) ? adapter.specOf(route) : undefined
      return spec !== undefined && findEngineExecutable(spec, locateExecutable) !== undefined
    },
    localAgentSupportsFork,
    ensureLocalAgentForkCapability,
    forkLocalAgentSession: (fromSessionId, toSessionId, options) => adapter.forkSession(fromSessionId, toSessionId, options),
    forgetLocalAgentSession,
    clearSessionQuotaFailover: sessionId => quotaFailover.clearSessionFailover(sessionId),
    pruneLocalAgentSessions,
    retainLocalAgentSession,
    engineNameOf: ref => (isLocalAgentRef(ref) ? adapter.providerInfo(splitRef(ref).provider).name : `the model ${ref}`),
    closeLocalAgentSession: (sessionId, reason) => adapter.closeSession(sessionId, reason),
    hasWarmLocalAgentSession: sessionId => adapter.hasWarmSession(sessionId),
    localAgentLaunchPreset: sessionId => adapter.live.get(String(sessionId))?.preset,
    // The parts module's view of a CLI session's context, and the requests it makes of
    // the CLI when the conversation grows long: condense, write the handoff note, and
    // answer the context steward when the team has no model of its own.
    localAgentContext: sessionId => adapter.contextOf(String(sessionId)),
    localAgentCompact: (sessionId, signal) => adapter.compact(String(sessionId), signal),
    localAgentNote: (sessionId, text, signal, options) => adapter.note(String(sessionId), text, signal, options),
    localAgentAsk: (sessionId, request) => adapter.ask(String(sessionId), request),
    notifyLocalAgentToolsChanged: sessionId => adapter.notifyToolsChanged(sessionId),
    localAgentBadge: (ref) => {
      const provider = splitRef(ref)?.provider
      return provider !== undefined && isLocalAgentRoute(provider) ? provider : undefined
    },
  })
}
