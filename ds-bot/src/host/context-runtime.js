// ContextRuntime: the single host boundary for context capabilities, window
// resolution, working-vs-log token measurement, and persisted per-part context
// generation state (epoch, partBase, cliCompactions, group boilerplate metadata).
//
// Both model-backed (DSH LLM) parts and local CLI (ACP / Codex / Claude) parts
// are read and managed through this module so parts.js, memory.js, groups.js,
// channel.js, tools.js, and local-agents/ share one source of truth.
import { isContextWindowExceededError } from '@deepseek-ai/dsh-llm'
import {
  COMBINED_IO_TOKENS_TERM,
  MIN_LEARNED_WINDOW,
  RATE_OR_QUOTA_LIMIT,
  httpStatusOfError,
  isCombinedOverflowMessage,
  isContextOverflowMessage,
  isOutputConfigLimitMessage,
  parseCombinedOutputReserve,
  parseContextWindowLimit,
} from './overload.js'
import { DEFAULT_WINDOW, linesFor } from './steward.js'
import { splitRef } from './text.js'
import { engineOf, isLocalAgentRoute } from './local-agents/engines.js'

export { COMBINED_IO_TOKENS_TERM, parseCombinedOutputReserve, parseContextWindowLimit }

const PREFIX_WARN_RATIO = 0.4
const DEFAULT_CACHE_MS = 0
const CATALOG_CACHE_TTL_MS = 5 * 60_000
const DSH_SYNTHETIC_PI_AI_WINDOW = 1_000_000
const DSH_SYNTHETIC_PI_AI_MAX_TOKENS = 128_000

const PROMPT_TOKEN_OVERFLOW = /\b(?:prompt|input)\s+(?:is\s+)?too\s+long\b|\btoo\s+many\s+(?:input|prompt|context)\s+tokens\b|\b(?:context|prompt|input)\s+token\s+limit\s+exceeded\b/i
const BYTE_PAYLOAD_OVERFLOW = /(?:^|\b)(?:413(?:\s|:|$|\))|http\s*413\b|status(?:\s+code)?\s*413\b)|(?<![a-z0-9_])request_too_large(?![a-z0-9_])|\b(?:payload|request\s+entity|entity|request\s+body|body|content|upload)\s+(?:is\s+)?too\s+large\b|\bfailed\s+to\s+buffer\s+the\s+request\s+body\b|\b(?:body|payload|request|content)\s+size\b[^.\n;]{0,40}\b(?:exceed(?:s|ed)?|limit|too\s+large)\b|\b\d+(?:[.,]\d+)?\s*(?:bytes?|octets?|kib|mib|gib|kb|mb|gb|tb)\b/i

function collectErrorMessages(errorOrFailure, fallbackMessage) {
  const messages = []
  if (typeof fallbackMessage === 'string' && fallbackMessage !== '') messages.push(fallbackMessage)
  if (errorOrFailure === undefined || errorOrFailure === null) return messages
  if (typeof errorOrFailure === 'string') {
    if (errorOrFailure !== '' && errorOrFailure !== fallbackMessage) messages.push(errorOrFailure)
    return messages
  }
  const seen = new Set()
  let current = errorOrFailure
  for (let depth = 0; current !== undefined && current !== null && depth < 8; depth += 1) {
    if (typeof current === 'object') {
      if (seen.has(current)) break
      seen.add(current)
    }
    const msg = typeof current === 'string'
      ? current
      : (typeof current?.message === 'string' ? current.message : (typeof current?.failure?.message === 'string' ? current.failure.message : ''))
    if (msg !== '' && !messages.includes(msg)) messages.push(msg)
    current = typeof current === 'object' ? (current.cause ?? current.failure?.cause) : undefined
  }
  return messages
}

function hasRateOrOutputConfigRejection(errorOrFailure, fallbackMessage) {
  const messages = collectErrorMessages(errorOrFailure, fallbackMessage)
  if (httpStatusOfError(errorOrFailure, fallbackMessage) === 429) return true
  if (errorOrFailure && typeof errorOrFailure === 'object') {
    const seen = new Set()
    let current = errorOrFailure
    for (let depth = 0; current !== undefined && current !== null && depth < 8; depth += 1) {
      if (typeof current === 'object') {
        if (seen.has(current)) break
        seen.add(current)
      }
      const code = current?.code ?? current?.failure?.code
      if (code === 'RATE_LIMIT' || code === 'QUOTA') return true
      const status = current?.status ?? current?.statusCode ?? current?.failure?.status ?? current?.failure?.statusCode
      if (status === 429) return true
      const msg = typeof current === 'string'
        ? current
        : String(current?.message ?? current?.failure?.message ?? '')
      if (httpStatusOfError(current, msg) === 429) return true
      current = typeof current === 'object' ? (current.cause ?? current.failure?.cause) : undefined
    }
  }
  return messages.some(msg => RATE_OR_QUOTA_LIMIT.test(msg) || isOutputConfigLimitMessage(msg))
}

// Distinguishes genuine token/context-window overflow evidence from HTTP
// byte-size payload rejections (including HTTP 413 / payload-too-large errors
// that DSH's pi-ai adapter maps to `CONTEXT_WINDOW_EXCEEDED`) and unrelated
// rate-limit, periodic-quota, or standalone/unrecoverable output-token errors.
export function isTokenContextOverflow(errorOrFailure) {
  if (errorOrFailure === undefined || errorOrFailure === null) return false
  let sawContextCode = false
  let sawByteOr413 = false
  let sawNonContext = false
  let sawParsedLimit = false
  let sawClassifierMatch = false
  let sawPromptOverflow = false
  let sawTokenPromptOverflow = false
  const inspectMessage = (msg) => {
    if (msg === '') return
    if (BYTE_PAYLOAD_OVERFLOW.test(msg)) sawByteOr413 = true
    if (RATE_OR_QUOTA_LIMIT.test(msg) || isOutputConfigLimitMessage(msg)) {
      sawNonContext = true
      return
    }
    if (parseContextWindowLimit(msg) !== undefined) {
      sawParsedLimit = true
    } else if (isContextOverflowMessage(msg) || isContextWindowExceededError(msg)) {
      sawClassifierMatch = true
      if (/\btokens?\b/i.test(msg)) sawTokenPromptOverflow = true
    } else if (PROMPT_TOKEN_OVERFLOW.test(msg)) {
      sawPromptOverflow = true
      if (/\btokens?\b/i.test(msg)) sawTokenPromptOverflow = true
    }
  }
  if (typeof errorOrFailure === 'string') {
    if (httpStatusOfError(undefined, errorOrFailure) === 429) return false
    inspectMessage(errorOrFailure)
  } else {
    const seen = new Set()
    let current = errorOrFailure
    for (let depth = 0; current !== undefined && current !== null && depth < 8; depth += 1) {
      if (typeof current === 'object') {
        if (seen.has(current)) break
        seen.add(current)
      }
      const code = current?.code ?? current?.failure?.code
      if (code === 'RATE_LIMIT' || code === 'QUOTA') sawNonContext = true
      if (code === 'CONTEXT_WINDOW_EXCEEDED') sawContextCode = true
      const status = current?.status ?? current?.statusCode ?? current?.failure?.status ?? current?.failure?.statusCode
      if (status === 429) sawNonContext = true
      if (status === 413) sawByteOr413 = true
      const message = typeof current === 'string'
        ? current
        : String(current?.message ?? current?.failure?.message ?? '')
      if (httpStatusOfError(current, message) === 429) sawNonContext = true
      inspectMessage(message)
      current = typeof current === 'object' ? (current.cause ?? current.failure?.cause) : undefined
    }
  }
  if (sawNonContext) return false
  if (sawParsedLimit) return true
  if (sawByteOr413) return sawTokenPromptOverflow
  if (sawClassifierMatch || sawPromptOverflow) return true
  return sawContextCode
}

function parseContextWindowLimitFromError(errorOrFailure, fallbackMessage) {
  for (const msg of collectErrorMessages(errorOrFailure, fallbackMessage)) {
    const parsed = parseContextWindowLimit(msg)
    if (parsed !== undefined) return parsed
  }
  return undefined
}

function parseCombinedOutputReserveFromError(errorOrFailure, fallbackMessage) {
  for (const msg of collectErrorMessages(errorOrFailure, fallbackMessage)) {
    const parsed = parseCombinedOutputReserve(msg)
    if (parsed !== undefined) return parsed
  }
  return undefined
}

function isCombinedOverflowError(errorOrFailure, fallbackMessage) {
  return collectErrorMessages(errorOrFailure, fallbackMessage).some(isCombinedOverflowMessage)
}

export function capabilitiesForKind(kind) {
  const normalized = kind === 'codex' || kind === 'claude' || kind === 'acp' ? kind : 'model'
  const isLocal = normalized !== 'model'
  return {
    kind: normalized,
    isLocal,
    midTurnHook: !isLocal,
    compactionMode: !isLocal ? 'checkpoint' : normalized === 'acp' ? 'self' : 'command',
    selfCompacts: isLocal,
    canFork: !isLocal,
    canMoveToBackground: true,
    instructionChannel: normalized === 'codex' ? 'developer' : normalized === 'acp' ? 'prompt' : 'system',
    prunesToolResults: !isLocal,
    sessionCanBeLost: isLocal,
  }
}

export function install(rt) {
  if (rt.contextRuntime !== undefined) return rt.contextRuntime
  const { ctx, config = {}, state } = rt

  const fallbackStore = {}
  const store = () => {
    if (state === undefined) return fallbackStore
    if (state.contextParts === null || typeof state.contextParts !== 'object' || Array.isArray(state.contextParts)) {
      state.contextParts = {}
    }
    return state.contextParts
  }

  const readOnly = () => rt.readOnly?.() !== undefined
  const saveSoon = () => {
    if (readOnly()) return
    void rt.save?.().catch(() => {})
  }

  const windowCache = new Map()
  const catalogWindowCache = new Map()
  const learnedCeilings = new Map()
  const lastDeclared = new Map()
  const lastDeclaredMaxTokens = new Map()
  const prefixWarned = new Set()
  const reserveWarned = new Set()
  let nextRouteGeneration = 1
  let globalRouteGeneration = 0
  let nonSettingsRouteGeneration = 0
  const providerRouteGeneration = new Map()
  const modelRouteGeneration = new Map()
  const providerSnapshots = new Map()
  const knownSettingsProviders = new Set()
  let deepseekSnapshot

  const modelRouteKey = (provider, model) => (
    typeof provider === 'string' && provider !== '' && typeof model === 'string' && model !== ''
      ? `${provider}/${model}`
      : undefined
  )

  const routeGenerationOf = (provider, model) => {
    const key = modelRouteKey(provider, model)
    const nonSettingsGen = typeof provider === 'string' && provider !== '' && knownSettingsProviders.has(provider)
      ? 0
      : nonSettingsRouteGeneration
    return Math.max(
      globalRouteGeneration,
      nonSettingsGen,
      typeof provider === 'string' && provider !== '' ? (providerRouteGeneration.get(provider) ?? 0) : 0,
      key !== undefined ? (modelRouteGeneration.get(key) ?? 0) : 0,
    )
  }

  const describeSettingsSections = () => {
    if (typeof ctx?.get !== 'function') return undefined
    try {
      const settings = ctx.get('settings')
      const described = typeof settings?.describe === 'function' ? settings.describe({ redactSecrets: true }) : undefined
      return Array.isArray(described) ? described : undefined
    } catch {
      return undefined
    }
  }

  const piAiSectionOf = (described = describeSettingsSections()) => (
    Array.isArray(described) ? described.find(section => section?.ns === 'llm-pi-ai') : undefined
  )

  const rawPiAiInheritedOf = () => {
    if (typeof ctx?.get !== 'function') return undefined
    try {
      const editor = ctx.get('configEditor')
      const rows = typeof editor?.configuration === 'function' ? editor.configuration() : undefined
      const row = Array.isArray(rows) ? rows.find(item => item?.entry?.options?.id === 'llm-pi-ai') : undefined
      return row?.inherited && typeof row.inherited === 'object' ? row.inherited : undefined
    } catch {
      return undefined
    }
  }

  const allowExplicitBaseDefaultWindow = (provider, baseProfile, rawInherited = rawPiAiInheritedOf()) => {
    if (!baseProfile || typeof baseProfile !== 'object') return false
    if (rawInherited !== undefined) {
      const rawBaseProfile = rawInherited.providers?.[provider]
      return rawBaseProfile !== null && typeof rawBaseProfile === 'object' && rawBaseProfile.defaultContextWindow !== undefined
    }
    return baseProfile.defaultContextWindow !== DSH_SYNTHETIC_PI_AI_WINDOW
  }

  const allowExplicitBaseDefaultMaxTokens = (provider, baseProfile, rawInherited = rawPiAiInheritedOf()) => {
    if (!baseProfile || typeof baseProfile !== 'object') return false
    if (rawInherited !== undefined) {
      const rawBaseProfile = rawInherited.providers?.[provider]
      return rawBaseProfile !== null && typeof rawBaseProfile === 'object' && rawBaseProfile.defaultMaxTokens !== undefined
    }
    return baseProfile.defaultMaxTokens !== DSH_SYNTHETIC_PI_AI_MAX_TOKENS
  }

  const hasExplicitModelWindow = (profile, model, { allowDefaultWindow = true } = {}) => {
    if (!profile || typeof profile !== 'object') return false
    if (allowDefaultWindow && Number.isInteger(profile.defaultContextWindow) && profile.defaultContextWindow > 0) return true
    const override = profile.modelOverrides && typeof profile.modelOverrides === 'object' ? profile.modelOverrides[model] : undefined
    if (Number.isInteger(override?.contextWindow) && override.contextWindow > 0) return true
    if (Array.isArray(profile.models)) {
      const entry = profile.models.find(m => (typeof m === 'string' ? m : m?.id) === model)
      if (entry && typeof entry === 'object' && Number.isInteger(entry.contextWindow) && entry.contextWindow > 0) return true
    }
    return false
  }

  const hasExplicitModelMaxTokens = (profile, model, { allowDefaultMaxTokens = true } = {}) => {
    if (!profile || typeof profile !== 'object') return false
    if (allowDefaultMaxTokens && Number.isInteger(profile.defaultMaxTokens) && profile.defaultMaxTokens > 0) return true
    const override = profile.modelOverrides && typeof profile.modelOverrides === 'object' ? profile.modelOverrides[model] : undefined
    if (Number.isInteger(override?.maxTokens) && override.maxTokens > 0) return true
    if (Array.isArray(profile.models)) {
      const entry = profile.models.find(m => (typeof m === 'string' ? m : m?.id) === model)
      if (entry && typeof entry === 'object' && Number.isInteger(entry.maxTokens) && entry.maxTokens > 0) return true
    }
    return false
  }

  // Shared check for whether `(provider, model)` on `llm-pi-ai` is either a
  // custom declared route or an uncataloged model added onto a built-in
  // provider (e.g. openrouter/openai/google) where DSH schema fills synthetic
  // `defaultContextWindow: 1_000_000` and `defaultMaxTokens: 128_000`.
  async function isCustomOrUncatalogedPiAiRoute(provider, model, userProfile, baseProfile) {
    let cfgEntry
    try {
      cfgEntry = ctx?.llm?.listConfigurableProviders?.()?.find(entry => entry?.provider === provider)
    } catch {}
    const isCustomRoute = cfgEntry?.declared === true
      || (cfgEntry === undefined && typeof (userProfile ?? baseProfile)?.api === 'string')
    if (isCustomRoute) return true
    if (cfgEntry?.declared === false && typeof ctx?.llm?.discoverModels === 'function') {
      const now = Date.now()
      let cached = catalogWindowCache.get(provider)
      if (cached !== undefined && now - cached.at >= CATALOG_CACHE_TTL_MS) {
        catalogWindowCache.delete(provider)
        cached = undefined
      }
      if (cached === undefined) {
        const byModel = new Map()
        try {
          const catalogModels = await ctx.llm.discoverModels('llm-pi-ai', { provider })
          if (Array.isArray(catalogModels)) {
            for (const entry of catalogModels) {
              if (typeof entry?.id === 'string' && Number.isInteger(entry?.contextWindow) && entry.contextWindow > 0) {
                byModel.set(entry.id, entry.contextWindow)
              }
            }
          }
        } catch {
          return false
        }
        if (byModel.size === 0) return false
        cached = { byModel, at: Date.now() }
        catalogWindowCache.set(provider, cached)
      }
      return !hasCatalogModel(cached.byModel, provider, model)
    }
    return false
  }

  // Symmetric guard for DSH's schema-filled `defaultMaxTokens: 128_000` on
  // custom or uncataloged `llm-pi-ai` models so an undeclared 131,072-window
  // model is never stripped of >95% of its usable budget by a synthetic 128k reserve.
  async function isSyntheticPiAiDefaultMaxTokens(provider, model, declaredMaxTokens) {
    if (declaredMaxTokens !== DSH_SYNTHETIC_PI_AI_MAX_TOKENS) return false
    const section = piAiSectionOf()
    if (!section || (section.user === undefined && section.base === undefined)) return false
    const userProfile = section.user?.providers?.[provider]
    const baseProfile = section.base?.providers?.[provider]
    const valueProfile = section.value?.providers?.[provider]
    if (userProfile === undefined && baseProfile === undefined && valueProfile === undefined) return false
    if (hasExplicitModelMaxTokens(userProfile, model)) return false
    const rawInherited = rawPiAiInheritedOf()
    const allowBaseDefault = allowExplicitBaseDefaultMaxTokens(provider, baseProfile, rawInherited)
    if (hasExplicitModelMaxTokens(baseProfile, model, { allowDefaultMaxTokens: allowBaseDefault })) return false
    const rawBaseProfile = rawInherited?.providers?.[provider]
    if (hasExplicitModelMaxTokens(rawBaseProfile, model)) return false
    return isCustomOrUncatalogedPiAiRoute(provider, model, userProfile, baseProfile)
  }

  const stripProviderPrefix = (provider, id) => {
    if (typeof provider !== 'string' || provider === '' || typeof id !== 'string') return id
    const prefix = `${provider}/`
    return id.toLowerCase().startsWith(prefix.toLowerCase()) ? id.slice(prefix.length) : id
  }

  const hasCatalogModel = (byModel, provider, model) => {
    if (typeof model !== 'string' || model === '') return false
    if (byModel.has(model)) return true
    const stripped = stripProviderPrefix(provider, model)
    if (stripped !== model && byModel.has(stripped)) return true
    const targetLower = model.toLowerCase()
    const strippedLower = stripped.toLowerCase()
    for (const id of byModel.keys()) {
      const idLower = id.toLowerCase()
      if (idLower === targetLower || idLower === strippedLower) return true
      const idStrippedLower = stripProviderPrefix(provider, id).toLowerCase()
      if (idStrippedLower === targetLower || idStrippedLower === strippedLower) return true
    }
    return false
  }

  // DSH's `dsh-llm-pi-ai` fills `defaultContextWindow: 1_000_000` into every
  // profile and returns `{ context: { contextWindow: 1_000_000 } }` for custom
  // models that declare no capacity of their own. Detect that synthetic 1M so
  // undeclared custom models fall back to conservative `DEFAULT_WINDOW` (128k).
  // `settings.describe().base` is schema-validated by DSH (so it also carries
  // synthetic `defaultContextWindow: 1_000_000`); inspect `configEditor` raw
  // inherited config when available and otherwise ignore synthetic 1M on `base`.
  async function isSyntheticPiAiDefaultWindow(provider, model, declaredWindow) {
    if (declaredWindow !== DSH_SYNTHETIC_PI_AI_WINDOW) return false
    const section = piAiSectionOf()
    if (!section || (section.user === undefined && section.base === undefined)) return false
    const userProfile = section.user?.providers?.[provider]
    const baseProfile = section.base?.providers?.[provider]
    const valueProfile = section.value?.providers?.[provider]
    if (userProfile === undefined && baseProfile === undefined && valueProfile === undefined) return false
    if (hasExplicitModelWindow(userProfile, model)) return false
    const rawInherited = rawPiAiInheritedOf()
    const allowBaseDefault = allowExplicitBaseDefaultWindow(provider, baseProfile, rawInherited)
    if (hasExplicitModelWindow(baseProfile, model, { allowDefaultWindow: allowBaseDefault })) return false
    const rawBaseProfile = rawInherited?.providers?.[provider]
    if (hasExplicitModelWindow(rawBaseProfile, model)) return false
    return isCustomOrUncatalogedPiAiRoute(provider, model, userProfile, baseProfile)
  }

  const snapshotSettingsProviders = (described = describeSettingsSections(), rawInherited = rawPiAiInheritedOf()) => {
    if (!Array.isArray(described)) return { hasSettings: false, piAi: new Map(), deepseek: undefined }
    const piAi = new Map()
    const piAiSection = piAiSectionOf(described)
    if (piAiSection && typeof piAiSection === 'object') {
      const names = new Set([
        ...Object.keys(piAiSection.value?.providers ?? {}),
        ...Object.keys(piAiSection.user?.providers ?? {}),
        ...Object.keys(piAiSection.base?.providers ?? {}),
      ])
      for (const name of names) {
        piAi.set(name, JSON.stringify({
          value: piAiSection.value?.providers?.[name] ?? null,
          user: piAiSection.user?.providers?.[name] ?? null,
          base: piAiSection.base?.providers?.[name] ?? null,
          rawBaseDefaultWindow: rawInherited?.providers?.[name]?.defaultContextWindow ?? null,
          rawBaseDefaultMaxTokens: rawInherited?.providers?.[name]?.defaultMaxTokens ?? null,
        }))
      }
    }
    const dsSection = described.find(section => section?.ns === 'llm-deepseek')
    const deepseek = dsSection && typeof dsSection === 'object'
      ? JSON.stringify({
          value: dsSection.value ?? null,
          user: dsSection.user ?? null,
          base: dsSection.base ?? null,
        })
      : undefined
    return { hasSettings: true, piAi, deepseek }
  }

  const rememberSettingsSnapshot = (provider, described, rawInherited) => {
    if (typeof provider !== 'string' || provider === '') return
    const snap = snapshotSettingsProviders(described, rawInherited)
    if (!snap.hasSettings) return
    if (snap.piAi.has(provider)) {
      if (!providerSnapshots.has(provider)) providerSnapshots.set(provider, snap.piAi.get(provider))
      knownSettingsProviders.add(provider)
    } else if ((provider === 'deepseek' || provider === 'deepseek-official') && snap.deepseek !== undefined) {
      if (deepseekSnapshot === undefined) deepseekSnapshot = snap.deepseek
      knownSettingsProviders.add('deepseek')
      knownSettingsProviders.add('deepseek-official')
    }
  }

  const providerFingerprint = (provider, model, route, described = describeSettingsSections(), rawInherited = undefined) => {
    const parts = []
    if (typeof route?.baseURL === 'string' && route.baseURL !== '') parts.push(`route:${route.baseURL}`)
    if (Array.isArray(described)) {
      const piAiSection = piAiSectionOf(described)
      const piAi = piAiSection?.value?.providers?.[provider]
      const piAiUser = piAiSection?.user?.providers?.[provider]
      const piAiBase = piAiSection?.base?.providers?.[provider]
      if (piAi && typeof piAi === 'object') {
        const inherited = rawInherited !== undefined ? rawInherited : rawPiAiInheritedOf()
        const explicitBaseDefaultWindow = allowExplicitBaseDefaultWindow(provider, piAiBase, inherited)
          ? (piAiBase?.defaultContextWindow ?? null)
          : null
        const explicitBaseDefaultMaxTokens = allowExplicitBaseDefaultMaxTokens(provider, piAiBase, inherited)
          ? (piAiBase?.defaultMaxTokens ?? null)
          : null
        const entry = Array.isArray(piAi.models) ? piAi.models.find(m => (typeof m === 'string' ? m : m?.id) === model) : undefined
        const override = piAi.modelOverrides && typeof piAi.modelOverrides === 'object' ? piAi.modelOverrides[model] : undefined
        const userEntry = Array.isArray(piAiUser?.models) ? piAiUser.models.find(m => (typeof m === 'string' ? m : m?.id) === model) : undefined
        parts.push(`pi-ai:${JSON.stringify({
          baseURL: piAi.baseURL ?? null,
          api: piAi.api ?? null,
          defaultContextWindow: piAi.defaultContextWindow ?? null,
          userDefaultContextWindow: piAiUser?.defaultContextWindow ?? explicitBaseDefaultWindow ?? null,
          defaultMaxTokens: piAi.defaultMaxTokens ?? null,
          userDefaultMaxTokens: piAiUser?.defaultMaxTokens ?? explicitBaseDefaultMaxTokens ?? null,
          entry: entry ?? null,
          userEntry: userEntry ?? null,
          override: override ?? null,
        })}`)
      }
      if (provider === 'deepseek' || provider === 'deepseek-official') {
        const ds = described.find(section => section?.ns === 'llm-deepseek')?.value
        if (ds && typeof ds === 'object') {
          const entry = Array.isArray(ds.models) ? ds.models.find(m => (typeof m === 'string' ? m : m?.id) === model) : undefined
          parts.push(`deepseek:${JSON.stringify({
            baseURL: ds.baseURL ?? null,
            defaultContextWindow: ds.defaultContextWindow ?? null,
            maxTokens: ds.maxTokens ?? null,
            entry: entry ?? null,
          })}`)
        }
      }
    }
    return parts.join('|')
  }

  function routeGeneration(route) {
    return routeGenerationOf(route?.provider, route?.model)
  }

  function captureRouteEpoch(route) {
    if (!route?.provider || !route?.model) return undefined
    const described = describeSettingsSections()
    const rawInherited = rawPiAiInheritedOf()
    rememberSettingsSnapshot(route.provider, described, rawInherited)
    return {
      generation: routeGenerationOf(route.provider, route.model),
      fingerprint: providerFingerprint(route.provider, route.model, route, described, rawInherited),
    }
  }

  function learnedEntryOf(provider, model, { route, declared, declaredMaxTokens } = {}) {
    const key = modelRouteKey(provider, model)
    if (key === undefined) return undefined
    const entry = learnedCeilings.get(key)
    if (entry === undefined) return undefined
    const fingerprint = providerFingerprint(provider, model, route)
    if (entry.fingerprint !== fingerprint) {
      learnedCeilings.delete(key)
      return undefined
    }
    if (declared !== undefined) {
      if (entry.declared === undefined) {
        entry.declared = declared
      } else if (entry.declared !== declared) {
        learnedCeilings.delete(key)
        return undefined
      }
    }
    if (declaredMaxTokens !== undefined) {
      if (entry.declaredMaxTokens === undefined) {
        entry.declaredMaxTokens = declaredMaxTokens
      } else if (entry.declaredMaxTokens !== declaredMaxTokens) {
        learnedCeilings.delete(key)
        return undefined
      }
    }
    return entry
  }

  function learnedCeilingOf(provider, model, options = {}) {
    return learnedEntryOf(provider, model, options)?.window
  }

  // Learns or tightens a per-`provider/model` runtime ceiling after genuine
  // token/context-window overflow: prefers an explicit context limit parsed
  // from the error message (even on HTTP 413), learns gateway default output
  // reservations (strictly scoped away from sessions with an explicit
  // `route.maxTokens`) or conservative input ceilings on combined input+output
  // overflows, and only falls back to 90% of `lastInputTokens` when genuine
  // token-context overflow evidence is present on a non-local route.
  function learnWindowCeiling(route, { error, code, status, message, lastInputTokens, currentHard, currentWindowSource, routeEpoch, expectedGeneration, expectedFingerprint } = {}) {
    const key = modelRouteKey(route?.provider, route?.model)
    if (key === undefined) return undefined
    rememberSettingsSnapshot(route.provider)
    const currentGeneration = routeGenerationOf(route.provider, route.model)
    const fingerprint = providerFingerprint(route.provider, route.model, route)
    const wantGeneration = expectedGeneration ?? routeEpoch?.generation
    if (wantGeneration !== undefined && wantGeneration !== currentGeneration) return undefined
    const wantFingerprint = expectedFingerprint ?? routeEpoch?.fingerprint
    if (wantFingerprint !== undefined && wantFingerprint !== fingerprint) return undefined
    const failureSignal = error !== undefined && error !== null
      ? { code, status, message, cause: error }
      : { code, status, message }
    if (hasRateOrOutputConfigRejection(failureSignal, message)) return undefined
    const parsed = parseContextWindowLimitFromError(error, message)
    const parsedReserve = parseCombinedOutputReserveFromError(error, message)
    if (parsed !== undefined && parsedReserve !== undefined && (parsedReserve >= parsed || parsed - parsedReserve < MIN_LEARNED_WINDOW)) {
      return undefined
    }
    const genuineOverflow = parsed !== undefined || isTokenContextOverflow(failureSignal)
    if (!genuineOverflow) return undefined
    const localRoute = isLocalProvider(route.provider)
    const knownHardEnforced = currentWindowSource !== 'default' && Number.isFinite(currentHard) && currentHard > 0
    const belowKnownHard = !knownHardEnforced || lastInputTokens < currentHard
    const estimated = parsed === undefined && !localRoute && Number.isFinite(lastInputTokens) && lastInputTokens > 0 && belowKnownHard
      ? Math.max(MIN_LEARNED_WINDOW, Math.floor(lastInputTokens * 0.9))
      : undefined
    const candidate = parsed ?? estimated
    if (candidate === undefined) return undefined
    const declared = lastDeclared.get(key)
    const declaredMaxTokens = lastDeclaredMaxTokens.get(key)
    const existing = learnedCeilings.get(key)
    const sameFp = existing !== undefined && existing.fingerprint === fingerprint ? existing : undefined
    const explicitRouteMaxTokens = Number.isInteger(route?.maxTokens) && route.maxTokens > 0 ? route.maxTokens : undefined
    const combinedSignal = parsedReserve !== undefined || isCombinedOverflowError(failureSignal, message)

    // Keep parsed total-window limits (`limitWindow`), unparsed non-combined
    // input estimates (`inputEstimate`), and `route.maxTokens`-scoped combined
    // input ceilings (`defaultInputCeiling` / `explicitInputCeilings`) orthogonal
    // so merging overflows in any order never drops a tighter combined cliff,
    // subtracts a reserve against a mismatched window, or leaks across sessions
    // with different `route.maxTokens`. `window` stays the monotonic minimum for
    // `learnedCeilingOf()`.
    const nextLimitWindow = parsed !== undefined
      ? (sameFp?.limitWindow !== undefined ? Math.min(sameFp.limitWindow, parsed) : parsed)
      : sameFp?.limitWindow
    const nextInputEstimate = !combinedSignal && estimated !== undefined
      ? (sameFp?.inputEstimate !== undefined ? Math.min(sameFp.inputEstimate, estimated) : estimated)
      : sameFp?.inputEstimate
    const next = sameFp !== undefined ? Math.min(sameFp.window, candidate) : candidate

    // Store the proven default-route combined input ceiling (`parsed - parsedReserve`)
    // directly on `defaultInputCeiling` (monotonic min), plus the paired reserve when
    // it applies to the exact same `parsed` window so `resolveWindow().reserve` is
    // accurate without ever subtracting against a different window.
    let nextDefaultInputCeiling = sameFp?.defaultInputCeiling
    let nextDefaultReserve = sameFp?.defaultReserve
    let nextDefaultReserveWindow = sameFp?.defaultReserveWindow
    if (explicitRouteMaxTokens === undefined && parsed !== undefined && parsedReserve !== undefined
      && parsedReserve < parsed && parsed - parsedReserve >= MIN_LEARNED_WINDOW) {
      const provenCeiling = Math.max(MIN_LEARNED_WINDOW, parsed - parsedReserve)
      nextDefaultInputCeiling = nextDefaultInputCeiling !== undefined
        ? Math.min(nextDefaultInputCeiling, provenCeiling)
        : provenCeiling
      if (nextDefaultReserveWindow === undefined || provenCeiling <= (nextDefaultReserveWindow - nextDefaultReserve)) {
        nextDefaultReserve = parsedReserve
        nextDefaultReserveWindow = parsed
      }
    }

    // When a combined input+output overflow lacks an explicit output-reserve number
    // (whether or not a numeric total ceiling was reported) and occurred prematurely
    // below `currentHard`, infer a conservative effective input ceiling scoped to
    // the session's `route.maxTokens` (default vs explicit).
    let nextExplicitInputCeilings = sameFp?.explicitInputCeilings instanceof Map
      ? new Map(sameFp.explicitInputCeilings)
      : undefined
    const inferredCombinedCeiling = combinedSignal && parsedReserve === undefined && !localRoute
      && belowKnownHard && Number.isFinite(lastInputTokens) && lastInputTokens > 0
      && (parsed === undefined || lastInputTokens < parsed)
      ? Math.max(MIN_LEARNED_WINDOW, Math.floor(lastInputTokens * 0.9))
      : undefined
    if (inferredCombinedCeiling !== undefined) {
      if (explicitRouteMaxTokens === undefined) {
        nextDefaultInputCeiling = nextDefaultInputCeiling !== undefined
          ? Math.min(nextDefaultInputCeiling, inferredCombinedCeiling)
          : inferredCombinedCeiling
      } else {
        if (nextExplicitInputCeilings === undefined) nextExplicitInputCeilings = new Map()
        const prevExplicit = nextExplicitInputCeilings.get(explicitRouteMaxTokens)
        nextExplicitInputCeilings.set(
          explicitRouteMaxTokens,
          prevExplicit !== undefined ? Math.min(prevExplicit, inferredCombinedCeiling) : inferredCombinedCeiling,
        )
      }
    } else if (explicitRouteMaxTokens !== undefined && parsed !== undefined && parsedReserve !== undefined
      && (parsedReserve > explicitRouteMaxTokens || parsed - explicitRouteMaxTokens < MIN_LEARNED_WINDOW)
      && parsed - parsedReserve >= MIN_LEARNED_WINDOW) {
      // Gateway enforced/added a larger output reservation than the session's
      // explicit route.maxTokens: record the proven input ceiling scoped strictly
      // to that explicit maxTokens setting without polluting default sessions.
      const enforcedCeiling = Math.max(MIN_LEARNED_WINDOW, parsed - parsedReserve)
      if (nextExplicitInputCeilings === undefined) nextExplicitInputCeilings = new Map()
      const prevExplicit = nextExplicitInputCeilings.get(explicitRouteMaxTokens)
      nextExplicitInputCeilings.set(explicitRouteMaxTokens, prevExplicit !== undefined ? Math.min(prevExplicit, enforcedCeiling) : enforcedCeiling)
    }

    learnedCeilings.set(key, {
      window: next,
      ...(nextLimitWindow !== undefined ? { limitWindow: nextLimitWindow } : {}),
      ...(nextInputEstimate !== undefined ? { inputEstimate: nextInputEstimate } : {}),
      ...(nextDefaultReserve !== undefined ? { defaultReserve: nextDefaultReserve, defaultReserveWindow: nextDefaultReserveWindow } : {}),
      ...(nextDefaultInputCeiling !== undefined ? { defaultInputCeiling: nextDefaultInputCeiling } : {}),
      ...(nextExplicitInputCeilings !== undefined && nextExplicitInputCeilings.size > 0 ? { explicitInputCeilings: nextExplicitInputCeilings } : {}),
      combinedLimit: Boolean(sameFp?.combinedLimit || combinedSignal),
      source: nextLimitWindow !== undefined && (nextInputEstimate === undefined || nextLimitWindow <= nextInputEstimate)
        ? 'learned-limit'
        : 'learned-overflow',
      at: Date.now(),
      fingerprint,
      declared,
      declaredMaxTokens,
    })
    return next
  }

  function clearLearnedCeiling(provider, model) {
    const gen = nextRouteGeneration
    nextRouteGeneration += 1
    if (provider === undefined && model === undefined) {
      globalRouteGeneration = gen
      learnedCeilings.clear()
      lastDeclared.clear()
      lastDeclaredMaxTokens.clear()
      providerSnapshots.clear()
      deepseekSnapshot = undefined
      return
    }
    if (typeof provider === 'string' && provider !== '' && model === undefined) {
      providerRouteGeneration.set(provider, gen)
      providerSnapshots.delete(provider)
      if (provider === 'deepseek' || provider === 'deepseek-official') deepseekSnapshot = undefined
      const prefix = `${provider}/`
      for (const key of learnedCeilings.keys()) {
        if (key.startsWith(prefix)) learnedCeilings.delete(key)
      }
      for (const key of lastDeclared.keys()) {
        if (key.startsWith(prefix)) lastDeclared.delete(key)
      }
      for (const key of lastDeclaredMaxTokens.keys()) {
        if (key.startsWith(prefix)) lastDeclaredMaxTokens.delete(key)
      }
      return
    }
    const key = modelRouteKey(provider, model)
    if (key !== undefined) {
      modelRouteGeneration.set(key, gen)
      learnedCeilings.delete(key)
      lastDeclared.delete(key)
      lastDeclaredMaxTokens.delete(key)
    }
  }

  // Selective invalidation on shared namespace (`llm-pi-ai`, `llm-deepseek`) and
  // adapter-topology updates: preserves learned ceilings for unchanged providers
  // while clearing and bumping route generations for modified/removed providers
  // and any non-settings adapters.
  function reconcileLearnedCeilings({ namespace, adaptersUpdated = false } = {}) {
    const snap = snapshotSettingsProviders()
    if (!snap.hasSettings) {
      clearLearnedCeiling()
      return
    }
    if (namespace === undefined || namespace === 'llm-pi-ai' || adaptersUpdated) {
      const piAiNames = new Set([...providerSnapshots.keys(), ...snap.piAi.keys()])
      for (const provider of piAiNames) {
        const prev = providerSnapshots.get(provider)
        const curr = snap.piAi.get(provider)
        if (curr === undefined) {
          if (prev !== undefined) {
            clearLearnedCeiling(provider)
            providerSnapshots.delete(provider)
            knownSettingsProviders.delete(provider)
          }
        } else {
          if (prev !== undefined && prev !== curr) clearLearnedCeiling(provider)
          providerSnapshots.set(provider, curr)
          knownSettingsProviders.add(provider)
        }
      }
    }
    if (namespace === undefined || namespace === 'llm-deepseek' || adaptersUpdated) {
      const currDs = snap.deepseek
      if (deepseekSnapshot !== undefined && deepseekSnapshot !== currDs) {
        clearLearnedCeiling('deepseek')
        clearLearnedCeiling('deepseek-official')
      }
      deepseekSnapshot = currDs
      if (currDs !== undefined) {
        knownSettingsProviders.add('deepseek')
        knownSettingsProviders.add('deepseek-official')
      } else {
        knownSettingsProviders.delete('deepseek')
        knownSettingsProviders.delete('deepseek-official')
      }
    }
    let activeProviders
    if (adaptersUpdated && typeof ctx?.llm?.listProviders === 'function') {
      try {
        const listed = ctx.llm.listProviders()
        if (Array.isArray(listed) && listed.length > 0) {
          activeProviders = new Set(listed.map(item => item?.id).filter(Boolean))
        }
      } catch {}
    }
    for (const [key, entry] of learnedCeilings.entries()) {
      const slash = key.indexOf('/')
      if (slash <= 0) continue
      const provider = key.slice(0, slash)
      const model = key.slice(slash + 1)
      if (activeProviders !== undefined && !activeProviders.has(provider)) {
        clearLearnedCeiling(provider)
        continue
      }
      const fp = providerFingerprint(provider, model)
      if (entry.fingerprint !== fp) {
        clearLearnedCeiling(provider, model)
        continue
      }
      if (entry.fingerprint === '' && (adaptersUpdated || (namespace !== 'llm-pi-ai' && namespace !== 'llm-deepseek'))) {
        clearLearnedCeiling(provider, model)
      }
    }
    if (adaptersUpdated || namespace === undefined || (namespace !== 'llm-pi-ai' && namespace !== 'llm-deepseek')) {
      nonSettingsRouteGeneration = nextRouteGeneration
      nextRouteGeneration += 1
    }
  }

  const sessionIdOf = (target) => {
    if (typeof target === 'string') return target || undefined
    if (target === null || target === undefined) return undefined
    if (typeof target.sessionId === 'string' && target.sessionId !== '') return target.sessionId
    if (typeof target.session?.id === 'string' && target.session.id !== '') return target.session.id
    if (typeof target.id === 'string' && target.id !== '') return target.id
    return undefined
  }

  const routeFromSession = (session) => {
    const cfg = session?.requestHeader?.()?.config
    return cfg?.provider ? cfg : undefined
  }

  const providerOf = (target, explicitRoute) => {
    if (explicitRoute?.provider) return explicitRoute.provider
    if (target !== null && typeof target === 'object') {
      if (typeof target.provider === 'string' && target.provider !== '') return target.provider
      const fromHeader = target.session?.requestHeader?.()?.config?.provider ?? target.requestHeader?.()?.config?.provider
      if (typeof fromHeader === 'string' && fromHeader !== '') return fromHeader
      if (target.route?.provider) return target.route.provider
      if (target.bot !== undefined) {
        const ref = target.bot.model ?? target.bot.appliedModel
        const parsed = splitRef(ref)
        if (parsed?.provider) return parsed.provider
      }
    }
    const sid = sessionIdOf(target)
    if (sid !== undefined) {
      const bot = rt.botOf?.(rt.selfOf?.(sid))
      const ref = rt.workerOwners?.get(sid)?.model ?? bot?.model ?? bot?.appliedModel
      const parsed = splitRef(ref)
      if (parsed?.provider) return parsed.provider
    }
    return undefined
  }

  const isLocalProvider = (provider) => {
    if (typeof provider !== 'string' || provider === '') return false
    return rt.isLocalAgentRoute?.(provider) === true || isLocalAgentRoute(provider)
  }

  function capabilitiesFor(target, route) {
    const provider = providerOf(target, route)
    if (provider !== undefined && isLocalProvider(provider)) {
      const spec = engineOf(provider, state?.localAgents?.custom)
      const base = capabilitiesForKind(spec?.kind ?? 'acp')
      return { ...base, canFork: rt.localAgentSupportsFork?.(provider) === true }
    }
    if (provider === undefined) {
      const sid = sessionIdOf(target)
      if (sid !== undefined && rt.isLocalAgentSession?.(sid) === true) {
        const bot = rt.botOf?.(rt.selfOf?.(sid))
        const ref = rt.workerOwners?.get(sid)?.model ?? rt.localAgentOf?.(bot) ?? bot?.model ?? bot?.appliedModel
        const parsed = splitRef(ref)
        const spec = parsed?.provider ? engineOf(parsed.provider, state?.localAgents?.custom) : undefined
        const base = capabilitiesForKind(spec?.kind ?? 'acp')
        return { ...base, canFork: parsed?.provider ? rt.localAgentSupportsFork?.(parsed.provider) === true : false }
      }
    }
    return capabilitiesForKind('model')
  }

  const isLocal = (target, route) => capabilitiesFor(target, route).isLocal

  async function resolveRoute(target, explicitRoute) {
    if (explicitRoute?.provider && explicitRoute?.model) return explicitRoute
    const worker = rt.workerOwners?.get(sessionIdOf(target))
    if (worker) return splitRef(worker.model)
    if (target !== null && typeof target === 'object') {
      const fromSession = routeFromSession(target.session ?? target)
      if (fromSession?.provider && fromSession?.model) return fromSession
      if (target.route?.provider && target.route?.model) return target.route
      if (target.bot !== undefined) {
        const desired = await rt.desiredModel?.(target.bot).catch(() => undefined)
        const parsed = splitRef(desired ?? target.bot.model ?? target.bot.appliedModel)
        if (parsed?.provider && parsed?.model) return parsed
      }
    }
    const sid = sessionIdOf(target)
    if (sid !== undefined) {
      const bot = rt.botOf?.(rt.selfOf?.(sid))
      if (bot !== undefined) {
        const desired = await rt.desiredModel?.(bot).catch(() => undefined)
        const parsed = splitRef(desired ?? bot.model ?? bot.appliedModel)
        if (parsed?.provider && parsed?.model) return parsed
      }
    }
    return undefined
  }

  async function resolveModelInfoCached(provider, model, { cacheMs = DEFAULT_CACHE_MS } = {}) {
    if (typeof ctx?.llm?.resolveModelInfo !== 'function') return undefined
    const key = `${provider}/${model}`
    if (cacheMs > 0) {
      const hit = windowCache.get(key)
      if (hit !== undefined && Date.now() - hit.at < cacheMs) return hit.info
    }
    const info = await ctx.llm.resolveModelInfo(provider, model).catch(() => undefined)
    if (cacheMs > 0) windowCache.set(key, { at: Date.now(), info })
    return info
  }

  // Canonical window resolution across parts.js, memory.js, and channel.js.
  // Explicitly distinguishes CLI-reported windows, model-declared windows,
  // learned overflow ceilings, explicit config overrides, and unknown windows
  // (source: 'default'), without ever letting a stale local CLI context
  // override a served API model route.
  async function resolveWindow(target, { route: explicitRoute, info: explicitInfo, cacheMs = DEFAULT_CACHE_MS, maxOutputTokens } = {}) {
    const sid = sessionIdOf(target)
    const route = await resolveRoute(target, explicitRoute)
    if (!route?.provider || !route?.model) return undefined
    const key = modelRouteKey(route.provider, route.model)
    const local = isLocalProvider(route.provider)
    const outputCap = Number.isInteger(maxOutputTokens) && maxOutputTokens > 0 ? maxOutputTokens : undefined
    const explicitRouteMaxTokens = Number.isInteger(route?.maxTokens) && route.maxTokens > 0 ? route.maxTokens : undefined
    const applyLearned = (resolved, observedDeclared, observedDeclaredMaxTokens, effectiveMaxTokens = explicitRouteMaxTokens, fallbackExplicitMaxTokens = undefined) => {
      if (key !== undefined && observedDeclared !== undefined) lastDeclared.set(key, observedDeclared)
      if (key !== undefined && observedDeclaredMaxTokens !== undefined) lastDeclaredMaxTokens.set(key, observedDeclaredMaxTokens)
      const entry = learnedEntryOf(route.provider, route.model, {
        route,
        declared: observedDeclared,
        declaredMaxTokens: observedDeclaredMaxTokens,
      })
      if (entry === undefined) return resolved

      const currentWindow = resolved.window
      const currentReserve = resolved.reserve ?? 0

      // 1) Parsed total-window limits tighten `window` directly; an unparsed
      //    input-only estimate (`inputEstimate`) tightens `window` only when no
      //    parsed limit is tighter and it is strictly tighter than `currentUsable`,
      //    without subtracting `reserve` a second time.
      const limitWindow = entry.limitWindow
      const inputEstimate = entry.inputEstimate
      const tightenByLimit = limitWindow !== undefined && (currentWindow === undefined || limitWindow < currentWindow)
      const windowAfterLimit = tightenByLimit ? limitWindow : currentWindow
      const effectiveBaseReserve = !local && tightenByLimit && outputCap !== undefined && currentReserve === 0
        ? outputCap
        : currentReserve
      const reserveAfterLimit = tightenByLimit && windowAfterLimit - effectiveBaseReserve < MIN_LEARNED_WINDOW
        ? Math.ceil(windowAfterLimit / 2)
        : effectiveBaseReserve
      const usableAfterLimit = windowAfterLimit - reserveAfterLimit >= MIN_LEARNED_WINDOW
        ? windowAfterLimit - reserveAfterLimit
        : Math.floor(windowAfterLimit / 2)

      const useInputEstimateAsWindow = inputEstimate !== undefined
        && !tightenByLimit
        && inputEstimate < usableAfterLimit
      const tightenWindow = tightenByLimit || useInputEstimateAsWindow
      const nextWindow = useInputEstimateAsWindow ? inputEstimate : windowAfterLimit

      // 2) Only apply a paired gateway-default reserve directly to `nextReserve`
      //    when its exact paired `defaultReserveWindow === nextWindow` (preventing
      //    double-subtraction against a smaller window); otherwise `defaultInputCeiling`
      //    below enforces the exact combined input cliff cleanly.
      const tightenReserve = effectiveMaxTokens === undefined
        && !useInputEstimateAsWindow
        && entry.defaultReserve !== undefined
        && entry.defaultReserveWindow === nextWindow
        && entry.defaultReserve > reserveAfterLimit
        && entry.defaultReserve < nextWindow
        && nextWindow - entry.defaultReserve >= MIN_LEARNED_WINDOW

      const nextReserve = useInputEstimateAsWindow
        ? 0
        : (tightenReserve ? entry.defaultReserve : reserveAfterLimit)

      // 3) Combine all applicable input-only ceilings (`inputEstimate` when not
      //    already used as `nextWindow`, plus `defaultInputCeiling` /
      //    `explicitInputCeilings`) monotonically against `baseUsable`.
      const baseUsable = nextWindow - nextReserve >= MIN_LEARNED_WINDOW
        ? nextWindow - nextReserve
        : Math.floor(nextWindow / 2)
      // Only drop `defaultInputCeiling` when reducing `outputCap` below
      // `observedDeclaredMaxTokens` genuinely explains the ceiling on a known
      // `limitWindow`; preserve it whenever `limitWindow` is unknown or the
      // gateway enforced a reserve/cliff tighter than `limitWindow - declaredMaxTokens`.
      const explainedByDeclaredReserve = entry.limitWindow !== undefined
        && entry.defaultInputCeiling !== undefined
        && observedDeclaredMaxTokens !== undefined
        && observedDeclaredMaxTokens !== null
        && entry.limitWindow > observedDeclaredMaxTokens
        && (entry.defaultReserve !== undefined
          ? entry.defaultReserve <= observedDeclaredMaxTokens
            && entry.defaultInputCeiling >= entry.limitWindow - observedDeclaredMaxTokens
          : entry.defaultInputCeiling >= Math.floor((entry.limitWindow - observedDeclaredMaxTokens) * 0.9))
      const defaultScoped = effectiveMaxTokens === undefined
        || (explicitRouteMaxTokens === undefined
            && outputCap !== undefined
            && observedDeclaredMaxTokens !== undefined
            && observedDeclaredMaxTokens !== null
            && effectiveMaxTokens < observedDeclaredMaxTokens
            && !explainedByDeclaredReserve)
        ? entry.defaultInputCeiling
        : undefined
      const explicitKey = effectiveMaxTokens ?? fallbackExplicitMaxTokens
      const explicitScoped = explicitKey !== undefined ? entry.explicitInputCeilings?.get(explicitKey) : undefined
      const scopedCeiling = defaultScoped !== undefined && explicitScoped !== undefined
        ? Math.min(defaultScoped, explicitScoped)
        : (defaultScoped ?? explicitScoped)
      const estimateCeiling = !useInputEstimateAsWindow ? inputEstimate : undefined
      const candidateCeiling = scopedCeiling !== undefined && estimateCeiling !== undefined
        ? Math.min(scopedCeiling, estimateCeiling)
        : (scopedCeiling ?? estimateCeiling)
      const effectiveInputCeiling = candidateCeiling !== undefined
        && candidateCeiling >= MIN_LEARNED_WINDOW
        && candidateCeiling < baseUsable
        ? candidateCeiling
        : undefined
      const tightenCeiling = effectiveInputCeiling !== undefined

      if (!tightenWindow && !tightenReserve && !tightenCeiling) return resolved
      return {
        ...resolved,
        window: nextWindow,
        reserve: nextReserve,
        source: 'learned',
        ...(effectiveInputCeiling !== undefined ? { inputCeiling: effectiveInputCeiling } : {}),
      }
    }
    const configuredWindow = Number.isInteger(config.contextWindow) && config.contextWindow > 0 ? config.contextWindow : undefined
    if (local) {
      const localContext = sid === undefined ? undefined : rt.localAgentContext?.(sid)
      const reported = Number.isFinite(localContext?.size) && localContext.size > 0 ? localContext.size : undefined
      if (reported !== undefined) {
        return { window: reported, reserve: 0, source: 'cli-reported', reported: true, localContext }
      }
      const info = explicitInfo ?? await resolveModelInfoCached(route.provider, route.model, { cacheMs })
      const declared = info?.context?.contextWindow
      const validDeclared = Number.isInteger(declared) && declared > 0 ? declared : null
      if (validDeclared !== null) {
        return applyLearned({ window: validDeclared, reserve: 0, source: 'model-declared', reported: false, localContext }, validDeclared, null)
      }
      if (configuredWindow !== undefined) {
        return applyLearned({ window: configuredWindow, reserve: 0, source: 'config', reported: false, localContext }, validDeclared, null)
      }
      return applyLearned({ window: DEFAULT_WINDOW, reserve: 0, source: 'default', reported: false, localContext }, validDeclared, null)
    }
    const info = explicitInfo ?? await resolveModelInfoCached(route.provider, route.model, { cacheMs })
    const declared = info?.context?.contextWindow
    const rawDeclared = Number.isInteger(declared) && declared > 0 ? declared : null
    const validDeclared = rawDeclared !== null && await isSyntheticPiAiDefaultWindow(route.provider, route.model, rawDeclared)
      ? null
      : rawDeclared
    const rawDeclaredMaxTokens = Number.isInteger(info?.defaultMaxTokens) && info.defaultMaxTokens > 0 ? info.defaultMaxTokens : null
    const declaredMaxTokens = rawDeclaredMaxTokens !== null && await isSyntheticPiAiDefaultMaxTokens(route.provider, route.model, rawDeclaredMaxTokens)
      ? null
      : rawDeclaredMaxTokens
    const uncappedReserve = route.maxTokens ?? declaredMaxTokens
    const knownWindow = validDeclared ?? configuredWindow ?? null
    const reserve = outputCap !== undefined
      ? (Number.isInteger(uncappedReserve) && uncappedReserve > 0
          ? Math.min(uncappedReserve, outputCap)
          : (knownWindow !== null ? outputCap : 0))
      : uncappedReserve
    const validReserve = Number.isInteger(reserve) && reserve > 0 ? reserve : 0
    const baseResolved = validDeclared !== null
      ? { window: validDeclared, reserve: validReserve, source: 'model-declared', reported: false }
      : configuredWindow !== undefined
        ? { window: configuredWindow, reserve: validReserve, source: 'config', reported: false }
        : { window: DEFAULT_WINDOW, reserve: validReserve, source: 'default', reported: false }
    if (outputCap === undefined && baseResolved.source !== 'default' && validReserve > 0 && baseResolved.window - validReserve < MIN_LEARNED_WINDOW) {
      const warnKey = `${route.provider}/${route.model}:${baseResolved.window}:${validReserve}`
      if (!reserveWarned.has(warnKey)) {
        reserveWarned.add(warnKey)
        rt.warn?.(
          'ds-bot: configured maxTokens (%d) for %s/%s leaves insufficient input room in contextWindow (%d)',
          validReserve,
          route.provider,
          route.model,
          baseResolved.window,
        )
      }
    }
    // When `outputCap` does not prove a reduction below a known larger default output
    // budget (i.e. `declaredMaxTokens` is undeclared/synthetic or already <= `outputCap`),
    // keep `effectiveMaxTokens` undefined so learned default-route gateway ceilings still
    // apply, while ALSO checking `explicitInputCeilings` for the exact budget `oneShot`
    // sends (`sentCappedMaxTokens`) and taking the tighter bound when both exist.
    const sentCappedMaxTokens = outputCap !== undefined
      ? (validReserve > 0 ? validReserve : outputCap)
      : undefined
    const effectiveMaxTokens = outputCap !== undefined
      ? (explicitRouteMaxTokens !== undefined
          ? Math.min(explicitRouteMaxTokens, outputCap)
          : (declaredMaxTokens === null || declaredMaxTokens <= outputCap ? undefined : outputCap))
      : explicitRouteMaxTokens
    const fallbackExplicitMaxTokens = effectiveMaxTokens === undefined ? sentCappedMaxTokens : undefined
    return applyLearned(baseResolved, validDeclared, declaredMaxTokens, effectiveMaxTokens, fallbackExplicitMaxTokens)
  }

  async function linesForSession(session, { route, info, checkRatio = config.checkRatio, checkTokens = config.checkTokens, cacheMs = DEFAULT_CACHE_MS } = {}) {
    const resolved = await resolveWindow(session, { route, info, cacheMs })
    if (resolved === undefined) return undefined
    const lines = linesFor({
      window: resolved.window,
      reserve: resolved.reserve,
      checkRatio,
      checkTokens,
      inputCeiling: resolved.inputCeiling,
    })
    return { ...lines, source: resolved.source, reported: resolved.reported, localContext: resolved.localContext }
  }

  // Separates working-context tokens (what the active model/CLI actually holds)
  // from DSH persistent log tokens (what read_own_chat archives).
  function measure(session, { logTokens, route } = {}) {
    const sid = sessionIdOf(session)
    const caps = capabilitiesFor(session, route)
    const log = logTokens !== undefined ? logTokens : (session && typeof session === 'object' ? rt.sessionTokens?.(session) : undefined)
    if (caps.isLocal) {
      const localContext = sid === undefined ? undefined : rt.localAgentContext?.(sid)
      return {
        kind: caps.kind,
        isLocal: true,
        workingTokens: localContext?.used,
        logTokens: log,
        stale: localContext?.stale === true,
        reportedWindow: localContext?.size,
        compactions: localContext?.compactions ?? 0,
        epoch: epochOf(sid),
      }
    }
    return {
      kind: 'model',
      isLocal: false,
      workingTokens: log,
      logTokens: log,
      stale: false,
      reportedWindow: undefined,
      compactions: undefined,
      epoch: epochOf(sid),
    }
  }

  function checkPrefixShare(sessionId, { prefixTokens, usable } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    if (!Number.isFinite(prefixTokens) || prefixTokens <= 0 || !Number.isFinite(usable) || usable <= 0) return undefined
    const share = prefixTokens / usable
    if (share >= PREFIX_WARN_RATIO && !prefixWarned.has(sessionId)) {
      prefixWarned.add(sessionId)
      rt.warn?.(
        'ds-bot: fixed prefix for %s uses %d%% of the usable context window (%d / %d tokens)',
        sessionId,
        Math.round(share * 100),
        Math.round(prefixTokens),
        Math.round(usable),
      )
    }
    return share
  }

  // ---------------------------------------------------------------------------
  // Persisted per-part context generation state (`state.contextParts`).

  const entryOf = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    const table = store()
    return Object.hasOwn(table, sessionId) ? table[sessionId] : undefined
  }

  const ensureEntry = (sessionId) => {
    const table = store()
    if (!Object.hasOwn(table, sessionId) || table[sessionId] === null || typeof table[sessionId] !== 'object') {
      table[sessionId] = { epoch: 0 }
    }
    return table[sessionId]
  }

  const epochOf = (sessionId) => {
    const raw = entryOf(sessionId)?.epoch
    return Number.isInteger(raw) && raw >= 0 ? raw : 0
  }

  function bumpEpoch(sessionId, reason) {
    if (typeof sessionId !== 'string' || sessionId === '') return 0
    const entry = ensureEntry(sessionId)
    const next = (Number.isInteger(entry.epoch) && entry.epoch >= 0 ? entry.epoch : 0) + 1
    entry.epoch = next
    if (typeof reason === 'string' && reason !== '') entry.lastBumpReason = reason
    delete entry.groupMeta
    saveSoon()
    return next
  }

  const partBaseOf = (sessionId) => {
    const raw = entryOf(sessionId)?.partBase
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined
  }

  function setPartBase(sessionId, value) {
    if (typeof sessionId !== 'string' || sessionId === '' || !Number.isFinite(value)) return
    const entry = ensureEntry(sessionId)
    if (entry.partBase === value) return
    entry.partBase = value
    saveSoon()
  }

  function lowerPartBase(sessionId, tokens) {
    if (!Number.isFinite(tokens)) return
    const current = partBaseOf(sessionId)
    if (current !== undefined && tokens < current) setPartBase(sessionId, tokens)
  }

  const cliCompactionsOf = (sessionId) => {
    const raw = entryOf(sessionId)?.cliCompactions
    return Number.isInteger(raw) && raw >= 0 ? raw : 0
  }

  function setCliCompactions(sessionId, count) {
    if (typeof sessionId !== 'string' || sessionId === '' || !Number.isInteger(count) || count < 0) return
    if (cliCompactionsOf(sessionId) === count) return
    const entry = ensureEntry(sessionId)
    entry.cliCompactions = count
    saveSoon()
  }

  const featurePacksEpochOf = (sessionId) => {
    const raw = entryOf(sessionId)?.featurePacksEpoch
    return Number.isInteger(raw) && raw >= 0 ? raw : undefined
  }

  function setFeaturePacksEpoch(sessionId, epoch) {
    if (typeof sessionId !== 'string' || sessionId === '' || !Number.isInteger(epoch) || epoch < 0) return
    if (featurePacksEpochOf(sessionId) === epoch) return
    const entry = ensureEntry(sessionId)
    entry.featurePacksEpoch = epoch
    saveSoon()
  }

  const groupMetaOf = (sessionId) => {
    const meta = entryOf(sessionId)?.groupMeta
    return meta && typeof meta === 'object' ? meta : undefined
  }

  function setGroupMeta(sessionId, meta, { persist = true } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '' || !meta || typeof meta !== 'object') return
    const entry = ensureEntry(sessionId)
    entry.groupMeta = meta
    if (persist) saveSoon()
  }

  const deferredPruneOf = (sessionId) => entryOf(sessionId)?.deferredPrune === true

  function setDeferredPrune(sessionId, flag) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    const next = flag === true
    if (deferredPruneOf(sessionId) === next) return
    if (next) {
      ensureEntry(sessionId).deferredPrune = true
    } else {
      const entry = entryOf(sessionId)
      if (entry !== undefined) delete entry.deferredPrune
    }
    saveSoon()
  }

  function forget(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    prefixWarned.delete(sessionId)
    const table = store()
    if (Object.hasOwn(table, sessionId)) {
      delete table[sessionId]
      saveSoon()
    }
  }

  function prune(liveIds) {
    if (!(liveIds instanceof Set)) return 0
    const table = store()
    let removed = 0
    for (const sid of Object.keys(table)) {
      if (!liveIds.has(sid)) {
        delete table[sid]
        prefixWarned.delete(sid)
        removed += 1
      }
    }
    if (removed > 0) saveSoon()
    return removed
  }

  function clearWindowCache() {
    windowCache.clear()
    catalogWindowCache.clear()
  }

  const contextRuntime = {
    capabilitiesFor,
    capabilitiesForKind,
    isLocal,
    resolveWindow,
    linesForSession,
    routeGeneration,
    captureRouteEpoch,
    learnedCeilingOf,
    learnWindowCeiling,
    clearLearnedCeiling,
    reconcileLearnedCeilings,
    measure,
    checkPrefixShare,
    epochOf,
    bumpEpoch,
    partBaseOf,
    setPartBase,
    lowerPartBase,
    cliCompactionsOf,
    setCliCompactions,
    featurePacksEpochOf,
    setFeaturePacksEpoch,
    groupMetaOf,
    setGroupMeta,
    deferredPruneOf,
    setDeferredPrune,
    forget,
    prune,
    clearWindowCache,
  }

  rt.contextRuntime = contextRuntime
  return contextRuntime
}
