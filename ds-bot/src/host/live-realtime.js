// Host-side Live voice & audio services bridge:
// 1) Prefix-cache-safe per-turn Live voice & workspace context formatting.
// 2) Same-origin AudioWorklet script route (`/api/bot/live-pcm-worklet.js`) so
//    desktop Electron stays on a dedicated audio thread under `script-src 'self'`.
// 3) Authenticated same-origin WebSocket relay (`/api/bot/live-realtime-ws`) that
//    tunnels Gemini Live and OpenAI Realtime through the host's system proxy while
//    keeping permanent API keys strictly on the host.
// 4) Official-origin-isolated OpenAI Realtime (GA + beta fallback), Gemini Live,
//    OpenAI TTS (`/v1/audio/speech`), and OpenAI ASR (`/v1/audio/transcriptions`),
//    plus unified `voice-status` / `voice-config` / `voice-synthesize` / `voice-transcribe`.
import { createHash, randomBytes } from 'node:crypto'
import { WebSocketServer } from 'ws'
import { loadWs, terminateSocket } from './im/platforms/socket.js'
import { serviceOf } from './services.js'
import { own } from './store.js'
import {
  ASR_ENGINES,
  DEEPSEEK_TTS_VOICES,
  GEMINI_REALTIME_VOICES,
  LIVE_ENGINES,
  LIVE_INPUT_MODES,
  LIVE_TRANSPORTS,
  OPENAI_REALTIME_VOICES,
  OPENAI_TTS_VOICES,
  TTS_ENGINES,
  TTS_RATE_MAX,
  TTS_RATE_MIN,
  clampTtsRate,
  normalizeVoicePrefs,
  resolveVoicePrefs,
} from '../shared/voice-prefs.js'

const OPENAI_ORIGIN = 'https://api.openai.com'
const GEMINI_ORIGIN = 'https://generativelanguage.googleapis.com'
const DEFAULT_OPENAI_MODEL = 'gpt-realtime'
const DEFAULT_OPENAI_TTS_MODEL = 'gpt-4o-mini-tts'
const DEFAULT_OPENAI_ASR_MODEL = 'gpt-4o-mini-transcribe'
const FALLBACK_OPENAI_ASR_MODEL = 'whisper-1'
const DEFAULT_GEMINI_MODEL = 'models/gemini-2.5-flash-native-audio-preview-12-2025'
const GEMINI_LIVE_WS_CONSTRAINED = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained'
const GEMINI_LIVE_WS_DIRECT = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContent'
const OPENAI_REALTIME_WS = 'wss://api.openai.com/v1/realtime'
const TOKEN_TIMEOUT_MS = 20_000
const AUDIO_TIMEOUT_MS = 90_000

export const LIVE_PCM_WORKLET_ROUTE = '/api/bot/live-pcm-worklet.js'
export const LIVE_REALTIME_WS_ROUTE = '/api/bot/live-realtime-ws'

export const LIVE_PCM_WORKLET_SOURCE = `// Dedicated AudioWorklet processor for DS Bot Live voice PCM capture.
class DsBotLivePcmProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0]
    if (ch && ch.length > 0) {
      const copy = new Float32Array(ch.length)
      copy.set(ch)
      this.port.postMessage(copy, [copy.buffer])
    }
    return true
  }
}
registerProcessor('ds-bot-live-pcm', DsBotLivePcmProcessor)
`

const WORKLET_ETAG = `"${createHash('sha256').update(LIVE_PCM_WORKLET_SOURCE).digest('base64url').slice(0, 16)}"`

export function createLivePcmWorkletRoute() {
  return {
    path: LIVE_PCM_WORKLET_ROUTE,
    methods: ['GET', 'HEAD'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const headers = {
        'content-type': 'application/javascript; charset=utf-8',
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-cache',
        etag: WORKLET_ETAG,
      }
      if (request?.headers?.get('if-none-match') === WORKLET_ETAG) {
        return new Response(null, { status: 304, headers })
      }
      if (request?.method === 'HEAD') {
        return new Response(null, { status: 200, headers })
      }
      return new Response(LIVE_PCM_WORKLET_SOURCE, { status: 200, headers })
    },
  }
}

const MAX_FIELD = 240
const MAX_SELECTION = 400
const MAX_TTS_TEXT_CHARS = 4_096
const MAX_TTS_AUDIO_BYTES = 20 * 1024 * 1024
const MAX_ASR_AUDIO_BYTES = 8 * 1024 * 1024
const MAX_RESPONSE_BYTES = 256 * 1024
const RELAY_TICKET_TTL_MS = 30_000
const RELAY_MAX_TICKETS = 32
const RELAY_MAX_ACTIVE = 4
const RELAY_MAX_PAYLOAD_BYTES = 4 * 1024 * 1024
const RELAY_MAX_QUEUED_FRAMES = 64
const RELAY_CONNECT_TIMEOUT_MS = 20_000

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const unavailable = message => Object.assign(new Error(message), { code: 'bot/unavailable' })
const refused = (message, details = undefined) => Object.assign(
  new Error(message),
  { code: 'bot/refused', ...(details ? { details } : {}) },
)
const isFatalOpenAiAuthStatus = status => status === 401 || status === 403 || status === 429

const isRef = value => typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value)
const toStringList = value => (Array.isArray(value) ? value : (typeof value === 'string' ? [value] : []))
  .filter(item => typeof item === 'string' && item !== '')
const isLegacyPreviewModel = model => /-preview(?:$|-)/i.test(String(model ?? ''))
const truncateUtf8Bytes = (value, maxBytes = 123) => {
  const raw = String(value ?? '')
  if (Buffer.byteLength(raw, 'utf8') <= maxBytes) return raw
  let out = ''
  let bytes = 0
  for (const ch of raw) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (bytes + chBytes > maxBytes) break
    out += ch
    bytes += chBytes
  }
  return out
}
const clipLine = (value, max = MAX_FIELD) => {
  const s = typeof value === 'string' ? value.replace(/[\r\n]+/g, ' ').trim() : ''
  if (!s) return ''
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

// Formats a single-line per-turn Live voice header prepended to the user turn.
// Kept out of the static system prompt so prefix caching remains byte-stable.
export function formatLiveContextHeader(liveContext) {
  if (!liveContext || typeof liveContext !== 'object' || liveContext.active !== true) return ''
  const parts = [
    'Live voice mode: reply conversationally, lead with the conclusion in short spoken sentences, and never read code blocks, stack traces, or long file paths aloud (write details in chat or the workspace and refer to them briefly).',
  ]
  const ws = liveContext.workspace
  if (ws && typeof ws === 'object') {
    const wsBits = []
    const filePath = clipLine(ws.filePath)
    if (filePath) {
      const loc = Number.isInteger(ws.line) && ws.line > 0
        ? (Number.isInteger(ws.endLine) && ws.endLine >= ws.line ? `${filePath}:${ws.line}-${ws.endLine}` : `${filePath}:${ws.line}`)
        : filePath
      wsBits.push(`file=${loc}`)
    }
    const browserTitle = clipLine(ws.browserTitle, 120)
    const browserUrl = clipLine(ws.browserUrl, 200)
    if (browserTitle || browserUrl) {
      wsBits.push(`browser=${browserTitle ? `${browserTitle} (${browserUrl})` : browserUrl}`)
    }
    const tab = clipLine(ws.tab, 40)
    if (tab && wsBits.length === 0) wsBits.push(`panel=${tab}`)
    const selection = clipLine(ws.selection, MAX_SELECTION)
    if (selection) wsBits.push(`selection="${selection}"`)
    if (wsBits.length > 0) parts.push(`Visible workspace: ${wsBits.join('; ')}`)
  }
  return `[Live voice · ${parts.join(' ')}]\n`
}

function originOf(url) {
  if (typeof url !== 'string' || url.trim() === '') return undefined
  try { return new URL(url.trim()).origin } catch { return 'unparseable' }
}

function launchEnvironmentOf(ctx) {
  return ctx.get?.('launchEnvironment') ?? {
    get: name => (process.env[name] === undefined ? undefined : { value: process.env[name], source: 'process' }),
    getFrom: (name, sources) => (sources?.includes?.('process') === true && process.env[name] !== undefined
      ? { value: process.env[name], source: 'process' }
      : undefined),
  }
}

// Resolve an official provider API key with gateway isolation (matching
// deepseek-services.js): inspect profile.baseURL, entry.baseURLEnv, baseUrlEnvs,
// and entry.defaultBaseURL across every matching provider entry; block any
// credential ref bound to a non-official origin so proxy keys never leave for
// official OpenAI/Google endpoints.
function resolveProviderKeySpec(ctx, { providerIds, defaultRefs, officialOrigin, baseUrlEnvs }) {
  const envUrlList = toStringList(baseUrlEnvs)
  const entries = ctx.llm?.listConfigurableProviders?.() ?? []
  const settings = ctx.get?.('settings')
  const sections = settings?.describe
    ? new Map(settings.describe({ redactSecrets: true }).map(section => [section.ns, section]))
    : null
  // Mirror deepseek-services.js / launchEnvironmentOf(ctx): when the host does not seed
  // the launchEnvironment slot, resolve against process.env as the inherited process layer;
  // an injected launchEnvironment remains authoritative and is never bypassed.
  const launchEnvironment = launchEnvironmentOf(ctx)
  const envGet = key => launchEnvironment?.get?.(key)?.value
  const ENV_URL_LAYERS = ['process', 'project-env', 'user-env']
  const envGetLayers = (key) => {
    if (typeof launchEnvironment?.getFrom === 'function') {
      const values = []
      for (const layer of ENV_URL_LAYERS) {
        const value = launchEnvironment.getFrom(key, [layer])?.value
        if (typeof value === 'string' && value.trim() !== '') values.push(value)
      }
      return values
    }
    const value = envGet(key)
    return typeof value === 'string' && value.trim() !== '' ? [value] : []
  }

  const matched = entries.filter(item => item && providerIds.includes(item.provider))
  const blockedRefs = new Set()
  const explicitOfficialRefs = []
  const explicitEnvBaseRefs = []
  let sawExplicitOfficialDefaultBase = false
  let blockReason = ''

  for (const entry of matched) {
    const profile = sections && Array.isArray(entry.settingsPath)
      ? entry.settingsPath.reduce((val, k) => val?.[k], sections.get(entry.settingsNs)?.value)
      : undefined
    const profileObj = profile !== undefined && profile !== null && typeof profile === 'object' ? profile : undefined
    const explicitKeyRef = isRef(profileObj?.apiKeyEnv) ? profileObj.apiKeyEnv : null

    const envUrlNames = [...new Set([...toStringList(entry.baseURLEnv), ...envUrlList])]
    const envBase = envUrlNames
      .map(name => envGet(name))
      .find(val => typeof val === 'string' && val.trim() !== '')
    const profileBase = typeof profileObj?.baseURL === 'string' && profileObj.baseURL.trim() !== ''
      ? profileObj.baseURL.trim()
      : (typeof profileObj?.baseUrl === 'string' && profileObj.baseUrl.trim() !== '' ? profileObj.baseUrl.trim() : undefined)
    const entryDefaultBase = typeof entry.defaultBaseURL === 'string' && entry.defaultBaseURL.trim() !== ''
      ? entry.defaultBaseURL.trim()
      : (typeof entry.defaultBaseUrl === 'string' && entry.defaultBaseUrl.trim() !== '' ? entry.defaultBaseUrl.trim() : undefined)
    const effectiveBase = profileBase ?? (envBase !== undefined ? envBase.trim() : entryDefaultBase)
    const configuredOrigin = originOf(effectiveBase)

    if (configuredOrigin !== undefined && configuredOrigin !== officialOrigin) {
      if (explicitKeyRef) {
        blockedRefs.add(explicitKeyRef)
      } else {
        for (const ref of defaultRefs) blockedRefs.add(ref)
      }
      if (!blockReason) {
        blockReason = `The configured ${entry.provider} endpoint points to a custom gateway; official voice services require an official API key.`
      }
      continue
    }
    if (profileObj?.enabled === false) continue
    if (explicitKeyRef) {
      if (!explicitOfficialRefs.includes(explicitKeyRef)) explicitOfficialRefs.push(explicitKeyRef)
      if (profileBase === undefined && !explicitEnvBaseRefs.includes(explicitKeyRef)) {
        explicitEnvBaseRefs.push(explicitKeyRef)
      }
    } else if (profileBase !== undefined && configuredOrigin === officialOrigin) {
      // Require an explicit official profile endpoint (not a bare `{}` or schema-default
      // placeholder) before treating the profile as claiming default official credentials.
      sawExplicitOfficialDefaultBase = true
    }
  }

  const blockedEnvRefs = new Set()
  const explicitUsesDefault = explicitOfficialRefs.some(ref => defaultRefs.includes(ref))

  // Cross-provider credential isolation: scan ALL configurable provider entries
  // (including nativeAuth.env and defaultApiKeyEnv) using effective endpoint precedence
  // (`profile.baseURL` > `entry.baseURLEnv` > `entry.defaultBaseURL`) so a custom gateway
  // provider sharing a ref name blocks it from ever reaching official OpenAI/Google endpoints.
  for (const entry of entries) {
    if (!entry || providerIds.includes(entry.provider)) continue
    const profile = sections && Array.isArray(entry.settingsPath)
      ? entry.settingsPath.reduce((val, k) => val?.[k], sections.get(entry.settingsNs)?.value)
      : undefined
    const explicitKeyRef = isRef(profile?.apiKeyEnv) ? profile.apiKeyEnv : null
    const fallbackRefs = explicitKeyRef === null
      ? [...new Set([...toStringList(entry.nativeAuth?.env), ...toStringList(entry.defaultApiKeyEnv)].filter(isRef))]
      : []
    if (!explicitKeyRef && fallbackRefs.length === 0) continue

    const entryEnvUrlNames = toStringList(entry.baseURLEnv)
    const envBase = entryEnvUrlNames
      .map(name => envGet(name))
      .find(val => typeof val === 'string' && val.trim() !== '')
    const profileBase = typeof profile?.baseURL === 'string' && profile.baseURL.trim() !== ''
      ? profile.baseURL.trim()
      : (typeof profile?.baseUrl === 'string' && profile.baseUrl.trim() !== '' ? profile.baseUrl.trim() : undefined)
    const entryDefaultBase = typeof entry.defaultBaseURL === 'string' && entry.defaultBaseURL.trim() !== ''
      ? entry.defaultBaseURL.trim()
      : (typeof entry.defaultBaseUrl === 'string' && entry.defaultBaseUrl.trim() !== '' ? entry.defaultBaseUrl.trim() : undefined)
    const effectiveBase = profileBase ?? (envBase !== undefined ? envBase.trim() : entryDefaultBase)
    const effectiveOrigin = originOf(effectiveBase)
    const envLayerGateway = entryEnvUrlNames.some(name =>
      envGetLayers(name).some((value) => {
        const origin = originOf(value)
        return origin !== undefined && origin !== officialOrigin
      }))
    const effectiveNonOfficial = effectiveOrigin !== undefined && effectiveOrigin !== officialOrigin

    if (explicitKeyRef) {
      if (effectiveNonOfficial) {
        blockedRefs.add(explicitKeyRef)
        if (!blockReason && defaultRefs.includes(explicitKeyRef)) {
          blockReason = `Provider "${entry.provider}" shares ${explicitKeyRef} with a custom gateway; official voice services require a dedicated official API key.`
        }
      } else if (profileBase === undefined && envLayerGateway) {
        blockedEnvRefs.add(explicitKeyRef)
      }
      continue
    }

    if (effectiveNonOfficial) {
      for (const ref of fallbackRefs) {
        blockedRefs.add(ref)
        if (!blockReason && defaultRefs.includes(ref)) {
          blockReason = `Provider "${entry.provider}" shares ${ref} with a custom gateway; official voice services require a dedicated official API key.`
        }
      }
    } else if (envLayerGateway) {
      for (const ref of fallbackRefs) blockedEnvRefs.add(ref)
    }
  }

  const allEnvUrlNames = [...new Set([
    ...envUrlList,
    ...matched.flatMap(entry => toStringList(entry.baseURLEnv)),
  ])]
  const gatewayEnvName = allEnvUrlNames.find((name) =>
    envGetLayers(name).some((value) => {
      const origin = originOf(value)
      return origin !== undefined && origin !== officialOrigin
    }))
  const winningGatewayEnvName = allEnvUrlNames.find((name) => {
    const origin = originOf(envGet(name))
    return origin !== undefined && origin !== officialOrigin
  })
  const envGatewayActive = gatewayEnvName !== undefined
  if (envGatewayActive) {
    for (const ref of [...defaultRefs, ...explicitEnvBaseRefs]) blockedEnvRefs.add(ref)
  }
  const hasOfficialEntry = matched.some(entry => {
    const profile = sections && Array.isArray(entry.settingsPath)
      ? entry.settingsPath.reduce((val, k) => val?.[k], sections.get(entry.settingsNs)?.value)
      : undefined
    if (profile?.enabled === false) return false
    const profileBase = typeof profile?.baseURL === 'string' && profile.baseURL.trim() !== ''
      ? profile.baseURL.trim()
      : (typeof profile?.baseUrl === 'string' && profile.baseUrl.trim() !== '' ? profile.baseUrl.trim() : undefined)
    const entryDefaultBase = typeof entry.defaultBaseURL === 'string' && entry.defaultBaseURL.trim() !== ''
      ? entry.defaultBaseURL.trim()
      : (typeof entry.defaultBaseUrl === 'string' && entry.defaultBaseUrl.trim() !== '' ? entry.defaultBaseUrl.trim() : undefined)
    const o = originOf(profileBase ?? entryDefaultBase)
    return o === undefined || o === officialOrigin
  })
  if (winningGatewayEnvName !== undefined && !sawExplicitOfficialDefaultBase && !explicitUsesDefault && !hasOfficialEntry) {
    for (const ref of defaultRefs) blockedRefs.add(ref)
    if (!blockReason) {
      blockReason = `${winningGatewayEnvName} points to a custom gateway; official voice services require an official API key.`
    }
  }

  const orderedCandidates = [
    ...explicitOfficialRefs,
    ...defaultRefs.filter(ref => !explicitOfficialRefs.includes(ref)),
  ]
  const allowedRefs = orderedCandidates.filter(ref => !blockedRefs.has(ref))
  if (allowedRefs.length === 0) {
    return {
      blocked: true,
      ref: defaultRefs[0],
      reason: blockReason || 'Configured endpoint points to a custom gateway; official voice services require an official API key.',
    }
  }
  return { blocked: false, refs: allowedRefs, blockedEnvRefs }
}

const ENV_LAYER_CREDENTIAL_SOURCES = new Set(['env', 'project-env', 'user-env'])

// When an environment gateway URL is active on a default ref, reject empty/whitespace
// and all env-layer credential sources (`env`, `project-env`, `user-env`). Non-env
// persistent stores (including read-only enterprise stores with `writable: false`)
// remain allowed — see `ds-bot/test/live-realtime-credential-source.test.js`.
const isAllowedCredentialSource = (ref, source, blockedEnvRefs) => {
  if (!blockedEnvRefs.has(ref)) return true
  const cleanSource = typeof source === 'string' ? source.trim().toLowerCase() : ''
  return cleanSource !== '' && !ENV_LAYER_CREDENTIAL_SOURCES.has(cleanSource)
}

async function describeCredential(ctx, refs, blockedEnvRefs = new Set()) {
  const credentials = ctx.get?.('credentials')
  for (const ref of refs) {
    if (!isRef(ref)) continue
    try {
      if (typeof credentials?.describe === 'function') {
        const info = await credentials.describe(ref)
        if (info?.configured === true && isAllowedCredentialSource(ref, info?.source, blockedEnvRefs)) {
          return { ref, configured: true }
        }
      } else if (typeof credentials?.get === 'function' && !blockedEnvRefs.has(ref)) {
        const value = await credentials.get(ref)
        if (typeof value === 'string' && value.trim() !== '') return { ref, configured: true }
      }
    } catch {}
    if (!blockedEnvRefs.has(ref)) {
      const envVal = launchEnvironmentOf(ctx)?.get?.(ref)?.value
      if (typeof envVal === 'string' && envVal.trim() !== '') {
        return { ref, configured: true }
      }
    }
  }
  return null
}

async function resolveCredential(ctx, refs, blockedEnvRefs = new Set()) {
  const credentials = ctx.get?.('credentials')
  for (const ref of refs) {
    if (!isRef(ref)) continue
    try {
      if (typeof credentials?.resolve === 'function') {
        const resolved = await credentials.resolve(ref)
        if (
          typeof resolved?.value === 'string'
          && resolved.value.trim() !== ''
          && isAllowedCredentialSource(ref, resolved?.source, blockedEnvRefs)
        ) {
          return { ref, value: resolved.value.trim(), source: resolved?.source }
        }
      } else if (typeof credentials?.get === 'function' && !blockedEnvRefs.has(ref)) {
        const value = await credentials.get(ref)
        if (typeof value === 'string' && value.trim() !== '') {
          return { ref, value: value.trim(), source: 'credentials-get' }
        }
      }
    } catch {}
    if (!blockedEnvRefs.has(ref)) {
      const envVal = launchEnvironmentOf(ctx)?.get?.(ref)?.value
      if (typeof envVal === 'string' && envVal.trim() !== '') {
        return { ref, value: envVal.trim(), source: 'env' }
      }
    }
  }
  return null
}

const providerKeySpecFor = (ctx, kind) => (
  kind === 'openai'
    ? resolveProviderKeySpec(ctx, {
        providerIds: ['openai', 'openai-official'],
        defaultRefs: ['OPENAI_API_KEY'],
        officialOrigin: OPENAI_ORIGIN,
        baseUrlEnvs: ['OPENAI_BASE_URL'],
      })
    : resolveProviderKeySpec(ctx, {
        providerIds: ['google', 'gemini', 'google-gemini'],
        defaultRefs: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
        officialOrigin: GEMINI_ORIGIN,
        baseUrlEnvs: ['GEMINI_BASE_URL', 'GOOGLE_GEMINI_BASE_URL'],
      })
)

async function describeRealtimeProvider(ctx, kind, { resolveSecret = false } = {}) {
  const spec = providerKeySpecFor(ctx, kind)

  const model = kind === 'openai' ? DEFAULT_OPENAI_MODEL : DEFAULT_GEMINI_MODEL
  if (spec.blocked) {
    return { configured: false, model, reason: spec.reason, ref: spec.ref }
  }
  if (!resolveSecret) {
    const info = await describeCredential(ctx, spec.refs, spec.blockedEnvRefs)
    if (!info) {
      return {
        configured: false,
        model,
        ref: spec.refs[0],
        reason: `API key (${spec.refs[0]}) is not configured under Settings → Models`,
      }
    }
    return { configured: true, model, ref: info.ref }
  }
  const found = await resolveCredential(ctx, spec.refs, spec.blockedEnvRefs)
  if (!found) {
    return {
      configured: false,
      model,
      ref: spec.refs[0],
      reason: `API key (${spec.refs[0]}) is not configured under Settings → Models`,
    }
  }
  // Post-resolve route re-validation prevents a concurrent model-route or env
  // change during async credential resolution from leaking a gateway key.
  const postSpec = providerKeySpecFor(ctx, kind)
  if (postSpec.blocked) {
    return { configured: false, model, reason: postSpec.reason, ref: postSpec.ref }
  }
  if (
    !postSpec.refs.includes(found.ref)
    || !isAllowedCredentialSource(found.ref, found.source, postSpec.blockedEnvRefs)
  ) {
    return {
      configured: false,
      model,
      ref: found.ref,
      reason: 'The model route changed while reading the API key. Try again.',
    }
  }
  return { configured: true, model, ref: found.ref, _secret: found.value }
}

function buildRealtimeInstructions(rt, sessionId) {
  const selfId = rt.selfOf?.(sessionId) ?? sessionId
  const bot = rt.botOf?.(selfId)
  const name = bot?.name || 'DS Bot'
  const role = bot?.role ? ` (${bot.role})` : ''
  return [
    `You are the live voice front-end for ${name}${role} inside DS Bot.`,
    'Keep spoken replies natural, concise, and conclusion-first. Never read code blocks, stack traces, or long file paths aloud.',
    'Whenever the user asks to edit files, run commands, search code, browse the web, or do multi-step work, call dispatch_work (or steer_current_work if already running) so the main Bot executes it with full tools and memory, then briefly confirm what you dispatched.',
    'When the user asks to cancel or stop the Bot\'s current task, call stop_current_work.',
    'When you receive a [Background work update] message with the Bot\'s completion, question, or error, briefly summarize it aloud for the user.',
    'Only call read_workspace_context when the user asks about something open on screen; respect when workspace context sharing is disabled.',
    'Never claim you approved a permission or entered a secret on the user\'s behalf; remind them to confirm on screen.',
  ].join(' ')
}

async function readBoundedBytes(response, maxBytes = MAX_RESPONSE_BYTES) {
  const reader = response?.body?.getReader?.()
  if (!reader) {
    if (typeof response?.arrayBuffer === 'function') {
      const buf = Buffer.from(await response.arrayBuffer())
      if (buf.byteLength > maxBytes) {
        throw refused('Upstream audio response exceeded maximum allowed size')
      }
      return buf
    }
    const text = typeof response?.text === 'function' ? await response.text() : ''
    const buf = Buffer.from(text, 'utf8')
    if (buf.byteLength > maxBytes) {
      throw refused('Upstream Realtime response exceeded maximum allowed size')
    }
    return buf
  }
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        void reader.cancel().catch(() => {})
        throw refused('Upstream response exceeded maximum allowed size')
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
    }
  } finally {
    try { reader.releaseLock() } catch {}
  }
  return Buffer.concat(chunks)
}

async function readBoundedText(response, maxBytes = MAX_RESPONSE_BYTES) {
  const buf = await readBoundedBytes(response, maxBytes)
  return buf.toString('utf8')
}

async function readBoundedJson(response, maxBytes = MAX_RESPONSE_BYTES) {
  if (!response?.body?.getReader && typeof response?.json === 'function' && typeof response?.text !== 'function') {
    return response.json().catch(() => null)
  }
  const text = await readBoundedText(response, maxBytes)
  try { return JSON.parse(text) } catch { return null }
}

function rejectUpgrade(socket, status, text) {
  try {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  } catch {}
  try { socket.destroy() } catch {}
}

function isSameOriginUpgrade(req) {
  const origin = req?.headers?.origin
  if (typeof origin !== 'string' || origin.trim() === '') return true
  const host = typeof req?.headers?.host === 'string' ? req.headers.host.trim().toLowerCase() : ''
  if (!host) return false
  try {
    const parsed = new URL(origin)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    return parsed.host.toLowerCase() === host
  } catch {
    return false
  }
}

// Host-side authenticated WebSocket relay for Gemini Live and OpenAI Realtime.
// Keeps permanent API keys strictly inside the host process, obeys Desktop's
// `connect-src 'self' blob:` CSP, and tunnels through HTTP(S) system proxies
// via `im/platforms/socket.js` (`loadWs`).
export function createLiveRealtimeWsRelay(rt, { loadWsImpl = loadWs, signal: hostSignal = null } = {}) {
  const { ctx } = rt
  const tickets = new Map()
  const activeRelays = new Set()
  let disposed = false

  const deleteTicket = (id) => {
    const existing = tickets.get(id)
    if (!existing) return null
    clearTimeout(existing.timer)
    tickets.delete(id)
    return existing
  }

  const sweepExpiredTickets = (now = Date.now()) => {
    for (const [id, entry] of tickets) {
      if (entry.expiresAt <= now) deleteTicket(id)
    }
  }

  const mintTicket = ({ provider, model, secret }) => {
    if (disposed) throw unavailable('Live voice relay is stopped')
    sweepExpiredTickets()
    if (tickets.size >= RELAY_MAX_TICKETS) {
      const oldest = tickets.keys().next().value
      if (oldest !== undefined) deleteTicket(oldest)
    }
    const ticket = randomBytes(32).toString('base64url')
    const expiresAt = Date.now() + RELAY_TICKET_TTL_MS
    const timer = setTimeout(() => { tickets.delete(ticket) }, RELAY_TICKET_TTL_MS)
    timer.unref?.()
    tickets.set(ticket, { provider, model, secret, expiresAt, timer })
    return { ticket, expiresAt }
  }

  const wss = new WebSocketServer({ noServer: true, maxPayload: RELAY_MAX_PAYLOAD_BYTES })

  const handleUpgrade = async (req, socket, head) => {
    if (disposed || hostSignal?.aborted) {
      rejectUpgrade(socket, 503, 'Service Unavailable')
      return
    }
    if (!isSameOriginUpgrade(req)) {
      rejectUpgrade(socket, 403, 'Forbidden')
      return
    }
    const admit = ctx.connection?.admit
    if (typeof admit === 'function') {
      try {
        const headers = new Headers()
        for (const [key, value] of Object.entries(req.headers ?? {})) {
          if (typeof value === 'string') headers.set(key, value)
          else if (Array.isArray(value)) headers.set(key, value.join(', '))
        }
        const host = req.headers?.host || '127.0.0.1'
        const proto = serviceOf(ctx, 'webServer')?.protocol === 'https:' ? 'https:' : 'http:'
        const probeReq = new Request(`${proto}//${host}${req.url || LIVE_REALTIME_WS_ROUTE}`, { method: 'GET', headers })
        const admission = admit(probeReq)
        if (!admission || 'rejection' in admission) {
          const code = admission?.rejection === 403 ? 403 : 401
          rejectUpgrade(socket, code, code === 403 ? 'Forbidden' : 'Unauthorized')
          return
        }
        if (admission.peer?.principal?.kind !== 'owner') {
          rejectUpgrade(socket, 403, 'Forbidden')
          return
        }
      } catch {
        rejectUpgrade(socket, 401, 'Unauthorized')
        return
      }
    }

    let ticketId = ''
    try {
      const parsed = new URL(req.url || '', 'http://127.0.0.1')
      ticketId = parsed.searchParams.get('ticket') ?? ''
    } catch {
      ticketId = ''
    }
    sweepExpiredTickets()
    if (!ticketId || !tickets.has(ticketId)) {
      rejectUpgrade(socket, 401, 'Unauthorized')
      return
    }
    if (activeRelays.size >= RELAY_MAX_ACTIVE) {
      rejectUpgrade(socket, 429, 'Too Many Requests')
      return
    }
    const entry = deleteTicket(ticketId)
    if (!entry) {
      rejectUpgrade(socket, 401, 'Unauthorized')
      return
    }

    // Reserve a relay concurrency slot synchronously BEFORE awaiting loadWsImpl()
    // and upstream dial so concurrent upgrades cannot race past RELAY_MAX_ACTIVE,
    // and always release it on socket drop, upstream failure, or aborted upgrade.
    let upstreamWs = null
    const pendingSlot = {
      close: () => {
        try { upstreamWs?.terminate?.() } catch {}
        try { socket.destroy() } catch {}
      },
    }
    const releasePending = () => {
      activeRelays.delete(pendingSlot)
      socket.off?.('close', onSocketDrop)
      socket.off?.('error', onSocketDrop)
    }
    const onSocketDrop = () => {
      releasePending()
      try { upstreamWs?.terminate?.() } catch {}
    }
    activeRelays.add(pendingSlot)
    socket.once?.('close', onSocketDrop)
    socket.once?.('error', onSocketDrop)

    let WsCtor
    try {
      WsCtor = await loadWsImpl()
    } catch {
      releasePending()
      rejectUpgrade(socket, 503, 'Service Unavailable')
      return
    }
    if (disposed || hostSignal?.aborted || socket.destroyed) {
      releasePending()
      rejectUpgrade(socket, 503, 'Service Unavailable')
      return
    }

    const upstreamUrl = entry.provider === 'gemini'
      ? GEMINI_LIVE_WS_DIRECT
      : `${OPENAI_REALTIME_WS}?model=${encodeURIComponent(entry.model)}`
    const upstreamHeaders = entry.provider === 'gemini'
      ? { 'x-goog-api-key': entry.secret }
      : {
          Authorization: `Bearer ${entry.secret}`,
          ...(isLegacyPreviewModel(entry.model) ? { 'OpenAI-Beta': 'realtime=v1' } : {}),
        }

    // Dial upstream BEFORE completing the client 101 upgrade so the client's
    // connectTimeoutMs covers DNS/proxy/TLS/auth, upstream failures surface
    // cleanly as HTTP 502/504, and early PCM frames never overflow a queue.
    const earlyUpstreamFrames = []
    let clientWsRef = null
    let upstreamClosed = false
    let upstreamCloseCode = 1000
    let upstreamCloseReason = ''
    let activeCloseBoth = null
    let settleDial = null

    try {
      upstreamWs = new WsCtor(upstreamUrl, {
        headers: upstreamHeaders,
        handshakeTimeout: RELAY_CONNECT_TIMEOUT_MS,
        maxPayload: RELAY_MAX_PAYLOAD_BYTES,
      })
    } catch {
      releasePending()
      rejectUpgrade(socket, 502, 'Bad Gateway')
      return
    }

    // Attach persistent error and close listeners IMMEDIATELY on construction
    // and never remove them: ws can emit an async 'error' when terminating a
    // connecting socket (dial timeout / browser abort) or synchronously in the
    // microtask gap right after 'open' on coalesced handshake bytes.
    const onUpstreamError = () => {
      upstreamClosed = true
      if (activeCloseBoth) {
        activeCloseBoth(1011, 'Upstream Realtime socket error')
      } else {
        settleDial?.('error')
      }
    }
    const onUpstreamClose = (code, reasonBuf) => {
      upstreamClosed = true
      upstreamCloseCode = code || 1000
      upstreamCloseReason = Buffer.isBuffer(reasonBuf) ? reasonBuf.toString('utf8') : String(reasonBuf ?? '')
      if (activeCloseBoth) {
        activeCloseBoth(upstreamCloseCode, upstreamCloseReason)
      } else {
        settleDial?.('closed')
      }
    }
    upstreamWs.on?.('error', onUpstreamError)
    upstreamWs.on?.('close', onUpstreamClose)

    const onEarlyUpstreamMessage = (data, isBinary) => {
      if (clientWsRef) {
        if (clientWsRef.readyState === 1) {
          try { clientWsRef.send(isBinary ? data : data.toString('utf8')) } catch {}
        }
      } else if (earlyUpstreamFrames.length < RELAY_MAX_QUEUED_FRAMES) {
        earlyUpstreamFrames.push({ data, isBinary })
      }
    }
    upstreamWs.on?.('message', onEarlyUpstreamMessage)

    const upstreamOpenResult = await new Promise((resolve) => {
      if (upstreamClosed) { resolve('closed'); return }
      if (upstreamWs.readyState === 1) { resolve('open'); return }
      let settled = false
      const finish = (outcome) => {
        if (settled) return
        settled = true
        settleDial = null
        clearTimeout(dialTimer)
        upstreamWs.off?.('open', onOpen)
        socket.off?.('close', onAbort)
        socket.off?.('error', onAbort)
        resolve(outcome)
      }
      settleDial = finish
      const onOpen = () => finish('open')
      const onAbort = () => finish('aborted')
      const dialTimer = setTimeout(() => finish('timeout'), RELAY_CONNECT_TIMEOUT_MS)
      dialTimer.unref?.()
      if (typeof upstreamWs.once === 'function') {
        upstreamWs.once('open', onOpen)
      } else {
        upstreamWs.on?.('open', onOpen)
      }
      socket.once?.('close', onAbort)
      socket.once?.('error', onAbort)
    })

    if (upstreamOpenResult !== 'open' || upstreamClosed || upstreamWs.readyState !== 1 || disposed || hostSignal?.aborted || socket.destroyed) {
      releasePending()
      try { terminateSocket(upstreamWs) } catch {
        try { upstreamWs.terminate?.() } catch {}
        try { upstreamWs.close?.() } catch {}
      }
      if (!socket.destroyed) {
        rejectUpgrade(
          socket,
          upstreamOpenResult === 'timeout' ? 504 : 502,
          upstreamOpenResult === 'timeout' ? 'Gateway Timeout' : 'Bad Gateway',
        )
      }
      return
    }

    let upgraded = false
    try {
      wss.handleUpgrade(req, socket, head, (clientWs) => {
        upgraded = true
        clientWsRef = clientWs
        releasePending()

        let closed = false
        const relayHandle = {
          close: () => closeBoth(1001, 'Host shutting down'),
        }
        activeRelays.add(relayHandle)

        const safeCode = (code) => (
          typeof code === 'number' && code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 && code !== 1015
            ? code
            : 1000
        )

        const closeBoth = (code = 1000, reason = '') => {
          if (closed) return
          closed = true
          earlyUpstreamFrames.length = 0
          activeRelays.delete(relayHandle)
          try {
            if (clientWs.readyState === 0 || clientWs.readyState === 1) {
              clientWs.close(safeCode(code), truncateUtf8Bytes(reason, 123))
            }
          } catch {
            try { clientWs.terminate() } catch {}
          }
          try { terminateSocket(upstreamWs) } catch {
            try { upstreamWs.terminate?.() } catch {}
            try { upstreamWs.close?.() } catch {}
          }
        }
        activeCloseBoth = closeBoth

        if (upstreamClosed || upstreamWs.readyState !== 1) {
          closeBoth(upstreamCloseCode || 1011, upstreamCloseReason || 'Upstream Realtime socket closed')
          return
        }

        while (earlyUpstreamFrames.length > 0 && clientWs.readyState === 1) {
          const frame = earlyUpstreamFrames.shift()
          try {
            clientWs.send(frame.isBinary ? frame.data : frame.data.toString('utf8'))
          } catch {
            closeBoth(1011, 'Client send failed')
            return
          }
        }

        clientWs.on('message', (data, isBinary) => {
          if (closed || upstreamWs.readyState !== 1) return
          try {
            upstreamWs.send(isBinary ? data : data.toString('utf8'))
          } catch {
            closeBoth(1011, 'Upstream send failed')
          }
        })

        clientWs.on('close', (code, reasonBuf) => {
          const reason = Buffer.isBuffer(reasonBuf) ? reasonBuf.toString('utf8') : String(reasonBuf ?? '')
          closeBoth(code || 1000, reason)
        })
        clientWs.on('error', () => {
          closeBoth(1011, 'Client socket error')
        })
      })
    } catch {
      releasePending()
      try { terminateSocket(upstreamWs) } catch {
        try { upstreamWs.terminate?.() } catch {}
      }
      if (!socket.destroyed) rejectUpgrade(socket, 400, 'Bad Request')
    } finally {
      releasePending()
      if (!upgraded) {
        try { terminateSocket(upstreamWs) } catch {
          try { upstreamWs.terminate?.() } catch {}
        }
      }
    }
  }

  let mounted = false
  let unregister = null
  let injectBound = false
  const mountOnWebServer = (webServer) => {
    if (disposed || mounted || typeof webServer?.registerUpgrade !== 'function') return null
    const off = webServer.registerUpgrade({
      path: LIVE_REALTIME_WS_ROUTE,
      handler: handleUpgrade,
    })
    mounted = true
    unregister = typeof off === 'function' ? off : null
    return () => {
      mounted = false
      if (unregister === off) unregister = null
      try { off?.() } catch {}
    }
  }
  const register = () => {
    if (disposed) return false
    if (mounted) return true
    if (typeof ctx.inject === 'function') {
      if (!injectBound) {
        injectBound = true
        ctx.inject(['webServer'], (sub) => {
          const webServer = serviceOf(sub, 'webServer')
          if (typeof webServer?.registerUpgrade !== 'function') return
          if (typeof sub.effect === 'function') {
            sub.effect(() => mountOnWebServer(webServer), 'ds-bot live-realtime-ws')
          } else {
            mountOnWebServer(webServer)
          }
        })
      }
      if (mounted) return true
    }
    const webServer = serviceOf(ctx, 'webServer')
    if (webServer) mountOnWebServer(webServer)
    return mounted
  }

  const dispose = () => {
    disposed = true
    mounted = false
    for (const id of Array.from(tickets.keys())) deleteTicket(id)
    for (const handle of Array.from(activeRelays)) handle.close()
    activeRelays.clear()
    try { unregister?.() } catch {}
    unregister = null
    try { wss.close() } catch {}
  }

  hostSignal?.addEventListener?.('abort', dispose, { once: true })

  return {
    register,
    available: () => !disposed && (mounted || (!injectBound && typeof serviceOf(ctx, 'webServer')?.registerUpgrade === 'function')),
    mintTicket,
    handleUpgrade,
    dispose,
  }
}

async function synthesizeOpenAiSpeech({ fetchImpl, secret, text, voice, rate, signal }) {
  const cleanText = String(text ?? '').trim()
  if (!cleanText) throw invalid('Give the text to read')
  if (cleanText.length > MAX_TTS_TEXT_CHARS) {
    throw invalid(`The text is too long to read in one go (at most ${MAX_TTS_TEXT_CHARS} characters).`)
  }
  const safeVoice = OPENAI_TTS_VOICES.includes(voice) ? voice : 'coral'
  const speed = clampTtsRate(rate)
  const response = await fetchImpl(`${OPENAI_ORIGIN}/v1/audio/speech`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${secret}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: DEFAULT_OPENAI_TTS_MODEL,
      voice: safeVoice,
      input: cleanText,
      response_format: 'mp3',
      speed,
    }),
    signal,
    redirect: 'error',
  })
  if (!response.ok) {
    void response.body?.cancel?.().catch(() => {})
    throw refused(`OpenAI speech synthesis failed (HTTP ${response.status})`)
  }
  const bytes = await readBoundedBytes(response, MAX_TTS_AUDIO_BYTES)
  if (bytes.byteLength === 0) throw refused('OpenAI speech synthesis returned empty audio')
  return {
    audioBase64: bytes.toString('base64'),
    mediaType: 'audio/mpeg',
    engine: 'openai',
    voice: safeVoice,
  }
}

async function transcribeOpenAiAudio({ fetchImpl, secret, audioBase64, mediaType, language, signal }) {
  const trimmedBase64 = typeof audioBase64 === 'string' ? audioBase64.trim() : ''
  if (!trimmedBase64) {
    throw invalid('Audio data is required for transcription')
  }
  // Pre-check encoded base64 length before allocating a full decoded Buffer.
  if (trimmedBase64.length > Math.ceil(MAX_ASR_AUDIO_BYTES / 3) * 4 + 16) {
    throw invalid('Audio recording exceeds the 8 MiB transcription limit')
  }
  const bytes = Buffer.from(trimmedBase64, 'base64')
  if (bytes.byteLength === 0) throw invalid('Audio data is empty')
  if (bytes.byteLength > MAX_ASR_AUDIO_BYTES) {
    throw invalid('Audio recording exceeds the 8 MiB transcription limit')
  }
  const mime = typeof mediaType === 'string' && /^audio\/[a-z0-9.+-]+$/i.test(mediaType.trim())
    ? mediaType.trim()
    : 'audio/wav'
  const ext = mime.includes('webm') ? 'webm' : mime.includes('mp4') || mime.includes('m4a') ? 'm4a' : mime.includes('mpeg') ? 'mp3' : 'wav'
  const lang = typeof language === 'string' && /^[a-z]{2}(?:-[A-Za-z]{2,4})?$/.test(language.trim())
    ? language.trim().slice(0, 2).toLowerCase()
    : ''

  const sendWithModel = async (model) => {
    const form = new FormData()
    form.append('file', new Blob([bytes], { type: mime }), `speech.${ext}`)
    form.append('model', model)
    if (lang) form.append('language', lang)
    return fetchImpl(`${OPENAI_ORIGIN}/v1/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}` },
      body: form,
      signal,
      redirect: 'error',
    })
  }

  let response = await sendWithModel(DEFAULT_OPENAI_ASR_MODEL)
  if (!response.ok && (response.status === 400 || response.status === 404)) {
    void response.body?.cancel?.().catch(() => {})
    response = await sendWithModel(FALLBACK_OPENAI_ASR_MODEL)
  }
  if (!response.ok) {
    void response.body?.cancel?.().catch(() => {})
    throw refused(`OpenAI speech recognition failed (HTTP ${response.status})`)
  }
  const json = await readBoundedJson(response)
  return { text: String(json?.text ?? '').trim() }
}

export function liveVoiceRoutes(rt, { fetchImpl = globalThis.fetch, signal: hostSignal = null, relay = null } = {}) {
  const { ctx } = rt

  const makeReqSignal = (signal, timeoutMs) => {
    const signals = [AbortSignal.timeout(timeoutMs)]
    if (hostSignal) signals.push(hostSignal)
    if (signal) signals.push(signal)
    return AbortSignal.any(signals)
  }

  const buildVoiceStatus = async () => {
    const prefs = resolveVoicePrefs(rt.state?.prefs)
    const [openai, gemini, dsStatus] = await Promise.all([
      describeRealtimeProvider(ctx, 'openai'),
      describeRealtimeProvider(ctx, 'gemini'),
      typeof rt.servicesStatus === 'function'
        ? Promise.resolve().then(() => rt.servicesStatus()).catch(() => null)
        : Promise.resolve(null),
    ])
    const speechController = serviceOf(ctx, 'speechController') ?? serviceOf(ctx, 'speechToText')
    let localAsr = { available: false, ready: false, providerId: null, phase: 'unavailable', reason: undefined }
    if (speechController && typeof speechController.catalog === 'function') {
      try {
        const cat = await speechController.catalog()
        const providers = Array.isArray(cat?.providers)
          ? cat.providers
          : (Array.isArray(cat?.value?.providers) ? cat.value.providers : [])
        const localProvider = providers.find(p => p?.id && p.location === 'host-local')
          ?? providers.find(p => p?.id && p.location === undefined && p.id !== 'deepseek-asr')
        const phase = localProvider?.preparation?.phase ?? (localProvider ? 'ready' : 'unavailable')
        localAsr = {
          available: Boolean(localProvider),
          ready: phase === 'ready' || phase === 'standby' || phase === 'waking',
          providerId: localProvider?.id ?? null,
          phase,
          reason: localProvider ? localProvider.preparation?.reason : 'No local speech model installed',
        }
      } catch {
        localAsr = { available: true, ready: false, providerId: null, phase: 'unknown', reason: 'Could not read local speech catalog' }
      }
    } else {
      localAsr.available = false
      localAsr.reason = 'Voice input plugin is not active on this host'
    }

    const dsTtsConfigured = dsStatus?.tts?.configured === true
    const dsAsrReady = dsStatus?.speech?.ready === true
    const pubRt = entry => ({
      configured: entry.configured === true,
      model: entry.model,
      ...(entry.reason ? { reason: entry.reason } : {}),
    })

    return {
      prefs,
      tts: {
        system: { available: true, configured: true },
        deepseek: {
          available: Boolean(dsStatus?.tts?.supported),
          configured: dsTtsConfigured,
          voices: [...DEEPSEEK_TTS_VOICES],
          ...(dsStatus?.tts?.reason ? { reason: dsStatus.tts.reason } : {}),
        },
        openai: {
          available: true,
          configured: openai.configured === true,
          model: DEFAULT_OPENAI_TTS_MODEL,
          voices: [...OPENAI_TTS_VOICES],
          ...(openai.reason ? { reason: openai.reason } : {}),
        },
      },
      asr: {
        local: localAsr,
        deepseek: {
          available: Boolean(dsStatus?.speech?.registered || dsStatus?.speech?.source === 'upstream'),
          configured: dsStatus?.speech?.configured === true,
          enabled: dsStatus?.speech?.enabled !== false,
          ready: dsAsrReady,
          ...(dsStatus?.speech?.reason ? { reason: dsStatus.speech.reason } : {}),
        },
        openai: {
          available: true,
          configured: openai.configured === true,
          model: DEFAULT_OPENAI_ASR_MODEL,
          ...(openai.reason ? { reason: openai.reason } : {}),
        },
      },
      realtime: {
        wsRelay: Boolean(relay?.available?.()),
        openai: { ...pubRt(openai), voices: [...OPENAI_REALTIME_VOICES] },
        gemini: { ...pubRt(gemini), voices: [...GEMINI_REALTIME_VOICES] },
      },
    }
  }

  return {
    'live-realtime-status': {
      readOnly: true,
      handler: async () => {
        const [openai, gemini] = await Promise.all([
          describeRealtimeProvider(ctx, 'openai'),
          describeRealtimeProvider(ctx, 'gemini'),
        ])
        const pub = entry => ({
          configured: entry.configured === true,
          model: entry.model,
          ...(entry.reason ? { reason: entry.reason } : {}),
        })
        return {
          wsRelay: Boolean(relay?.available?.()),
          providers: { openai: pub(openai), gemini: pub(gemini) },
        }
      },
    },
    'live-realtime-session': {
      readOnly: false,
      handler: async ({ body, signal }) => {
        await rt.load?.()
        const provider = body?.provider === 'openai' || body?.provider === 'gemini' ? body.provider : ''
        if (!provider) throw invalid('Realtime provider must be "openai" or "gemini"')
        const sessionId = typeof body?.sessionId === 'string' && body.sessionId.trim() !== '' ? body.sessionId.trim() : ''
        const described = await describeRealtimeProvider(ctx, provider, { resolveSecret: true })
        if (!described.configured || !described._secret) {
          throw unavailable(described.reason || `${provider} Realtime API key is not configured`)
        }
        const prefs = resolveVoicePrefs(rt.state?.prefs)
        const instructions = buildRealtimeInstructions(rt, sessionId)
        const reqSignal = makeReqSignal(signal, TOKEN_TIMEOUT_MS)
        const requestedTransport = typeof body?.transport === 'string' ? body.transport.trim() : ''
        const relayReady = Boolean(relay?.available?.())

        if (provider === 'openai') {
          const rawModel = typeof body?.model === 'string' ? body.model.trim() : ''
          const model = rawModel && /^[a-z0-9][a-z0-9._-]{1,95}$/i.test(rawModel) ? rawModel : DEFAULT_OPENAI_MODEL
          const rawVoice = typeof body?.voice === 'string' ? body.voice.trim() : ''
          const voice = OPENAI_REALTIME_VOICES.includes(rawVoice)
            ? rawVoice
            : (rawVoice && /^[a-z0-9_-]{2,24}$/i.test(rawVoice) ? rawVoice : prefs.openaiRealtimeVoice)

          if (requestedTransport === 'ws') {
            if (!relayReady || !relay.register()) {
              throw unavailable('Host WebSocket relay is not available for OpenAI Realtime')
            }
            const { ticket, expiresAt } = relay.mintTicket({ provider: 'openai', model, secret: described._secret })
            return {
              provider: 'openai',
              transport: 'ws',
              protocol: isLegacyPreviewModel(model) ? 'beta' : 'ga',
              relayPath: LIVE_REALTIME_WS_ROUTE,
              ticket,
              expiresAt,
              model,
              voice,
              instructions,
            }
          }

          // WebRTC path: prefer GA `/v1/realtime/client_secrets` + `/v1/realtime/calls`,
          // with automatic fallback to legacy beta `/v1/realtime/sessions` + `/v1/realtime?model=...`.
          let usedGa = !isLegacyPreviewModel(model)
          let token = ''
          let expiresAt = null

          if (usedGa) {
            const gaRes = await fetchImpl(`${OPENAI_ORIGIN}/v1/realtime/client_secrets`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${described._secret}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                session: {
                  type: 'realtime',
                  model,
                  instructions,
                  audio: { output: { voice } },
                },
              }),
              signal: reqSignal,
              redirect: 'error',
            })
            if (gaRes.ok) {
              const json = await readBoundedJson(gaRes)
              token = typeof json?.value === 'string' ? json.value : (typeof json?.client_secret?.value === 'string' ? json.client_secret.value : '')
              expiresAt = json?.expires_at ?? json?.client_secret?.expires_at ?? null
            } else if (gaRes.status === 400 || gaRes.status === 404) {
              void gaRes.body?.cancel?.().catch(() => {})
              usedGa = false
            } else {
              void gaRes.body?.cancel?.().catch(() => {})
              const fatal = isFatalOpenAiAuthStatus(gaRes.status)
              throw refused(`OpenAI Realtime session creation failed (HTTP ${gaRes.status})`, {
                status: gaRes.status,
                scope: fatal ? 'provider' : 'webrtc',
                wsFallback: !fatal,
              })
            }
          }

          if (!token) {
            usedGa = false
            const betaRes = await fetchImpl(`${OPENAI_ORIGIN}/v1/realtime/sessions`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${described._secret}`,
                'Content-Type': 'application/json',
                'OpenAI-Beta': 'realtime=v1',
              },
              body: JSON.stringify({ model, voice, instructions }),
              signal: reqSignal,
              redirect: 'error',
            })
            if (!betaRes.ok) {
              void betaRes.body?.cancel?.().catch(() => {})
              const fatal = isFatalOpenAiAuthStatus(betaRes.status)
              throw refused(`OpenAI Realtime session creation failed (HTTP ${betaRes.status})`, {
                status: betaRes.status,
                scope: fatal ? 'provider' : 'webrtc',
                wsFallback: !fatal,
              })
            }
            const json = await readBoundedJson(betaRes)
            token = typeof json?.client_secret?.value === 'string' ? json.client_secret.value : ''
            expiresAt = json?.client_secret?.expires_at ?? null
          }
          if (!token) {
            throw refused('OpenAI Realtime returned no ephemeral session token', {
              scope: 'webrtc',
              wsFallback: true,
            })
          }

          const offerSdp = typeof body?.sdp === 'string' && body.sdp.trim() !== '' ? body.sdp : ''
          if (offerSdp) {
            let sdpRes
            if (usedGa) {
              sdpRes = await fetchImpl(`${OPENAI_ORIGIN}/v1/realtime/calls`, {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${token}`,
                  'Content-Type': 'application/sdp',
                },
                body: offerSdp,
                signal: reqSignal,
                redirect: 'error',
              })
              if (!sdpRes.ok && sdpRes.status === 404) {
                void sdpRes.body?.cancel?.().catch(() => {})
                usedGa = false
                sdpRes = null
              }
            }
            if (!sdpRes) {
              sdpRes = await fetchImpl(`${OPENAI_ORIGIN}/v1/realtime?model=${encodeURIComponent(model)}`, {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${token}`,
                  'Content-Type': 'application/sdp',
                },
                body: offerSdp,
                signal: reqSignal,
                redirect: 'error',
              })
            }
            if (!sdpRes.ok) {
              void sdpRes.body?.cancel?.().catch(() => {})
              throw refused(`OpenAI Realtime SDP exchange failed (HTTP ${sdpRes.status})`, {
                status: sdpRes.status,
                scope: 'webrtc',
                wsFallback: true,
              })
            }
            const answerSdp = await readBoundedText(sdpRes)
            if (!answerSdp) {
              throw refused('OpenAI Realtime returned an empty SDP answer', {
                scope: 'webrtc',
                wsFallback: true,
              })
            }
            return {
              provider: 'openai',
              transport: 'webrtc',
              protocol: usedGa ? 'ga' : 'beta',
              answerSdp,
              expiresAt,
              model,
              voice,
              instructions,
            }
          }
          return {
            provider: 'openai',
            transport: 'webrtc',
            protocol: usedGa ? 'ga' : 'beta',
            token,
            expiresAt,
            model,
            voice,
            instructions,
          }
        }

        // Gemini Live: prefer same-origin host WebSocket relay when available (works
        // inside Desktop Electron CSP and tunnels through system HTTP/HTTPS proxy with
        // permanent API key staying strictly on the host). Fall back to v1alpha/auth_tokens
        // when no host WebSocket relay is mounted or when `transport: 'direct'` is asked.
        const rawModel = typeof body?.model === 'string' ? body.model.trim() : ''
        const geminiModelMatch = /^(?:models\/)?([a-z0-9][a-z0-9._-]{1,95})$/i.exec(rawModel)
        const model = geminiModelMatch ? `models/${geminiModelMatch[1]}` : DEFAULT_GEMINI_MODEL
        const rawVoice = typeof body?.voice === 'string' ? body.voice.trim() : ''
        const voice = GEMINI_REALTIME_VOICES.includes(rawVoice) ? rawVoice : prefs.geminiRealtimeVoice

        if (requestedTransport !== 'direct' && relayReady && relay.register()) {
          const { ticket, expiresAt } = relay.mintTicket({ provider: 'gemini', model, secret: described._secret })
          return {
            provider: 'gemini',
            transport: 'ws',
            relayPath: LIVE_REALTIME_WS_ROUTE,
            ticket,
            expiresAt,
            model,
            voice,
            instructions,
          }
        }
        if (requestedTransport === 'ws' && !relayReady) {
          throw unavailable('Host WebSocket relay is not available for Gemini Live')
        }
        const expireTime = new Date(Date.now() + 10 * 60_000).toISOString()
        const response = await fetchImpl(`${GEMINI_ORIGIN}/v1alpha/auth_tokens`, {
          method: 'POST',
          headers: {
            'x-goog-api-key': described._secret,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ uses: 1, expireTime }),
          signal: reqSignal,
          redirect: 'error',
        })
        if (!response.ok) {
          void response.body?.cancel?.().catch(() => {})
          throw refused(`Gemini Live token creation failed (HTTP ${response.status})`)
        }
        const json = await readBoundedJson(response)
        const token = typeof json?.name === 'string' ? json.name : (typeof json?.token === 'string' ? json.token : '')
        if (!token) {
          throw refused('Gemini Live returned no ephemeral auth token')
        }
        return {
          provider: 'gemini',
          transport: 'direct',
          token,
          expiresAt: json?.expireTime ?? expireTime,
          model,
          voice,
          wsUrl: GEMINI_LIVE_WS_CONSTRAINED,
          instructions,
        }
      },
    },
    'voice-status': {
      readOnly: true,
      handler: async () => {
        await rt.load?.()
        return buildVoiceStatus()
      },
    },
    'voice-config': {
      readOnly: false,
      handler: async ({ body }) => {
        await rt.load?.()
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
          throw invalid('Voice config must be an object')
        }
        const state = rt.state
        if (!state || typeof state !== 'object') throw unavailable('Host state is not ready')
        const statePrefs = (state.prefs ??= {})
        const prevVoice = own(statePrefs, 'voice')
        const prevDs = own(statePrefs, 'deepseekServices')
        const next = { ...(prevVoice ?? {}) }

        if (Object.hasOwn(body, 'ttsEngine')) {
          if (body.ttsEngine === null) delete next.ttsEngine
          else if (TTS_ENGINES.includes(body.ttsEngine)) next.ttsEngine = body.ttsEngine
          else throw invalid(`ttsEngine must be ${TTS_ENGINES.join(', ')} or null`)
        }
        if (Object.hasOwn(body, 'ttsVoice')) {
          if (body.ttsVoice === null || body.ttsVoice === '') delete next.ttsVoice
          else if (typeof body.ttsVoice === 'string' && body.ttsVoice.trim().length <= 200) next.ttsVoice = body.ttsVoice.trim()
          else throw invalid('ttsVoice must be a string or null')
        }
        if (Object.hasOwn(body, 'ttsRate')) {
          if (body.ttsRate === null) delete next.ttsRate
          else {
            const num = Number(body.ttsRate)
            if (!Number.isFinite(num) || num < TTS_RATE_MIN || num > TTS_RATE_MAX) {
              throw invalid(`ttsRate must be between ${TTS_RATE_MIN} and ${TTS_RATE_MAX}`)
            }
            next.ttsRate = clampTtsRate(num)
          }
        }
        if (Object.hasOwn(body, 'asrEngine')) {
          if (body.asrEngine === null) delete next.asrEngine
          else if (ASR_ENGINES.includes(body.asrEngine)) next.asrEngine = body.asrEngine
          else throw invalid(`asrEngine must be ${ASR_ENGINES.join(', ')} or null`)
        }
        if (Object.hasOwn(body, 'liveEngine')) {
          if (body.liveEngine === null) delete next.liveEngine
          else if (LIVE_ENGINES.includes(body.liveEngine)) next.liveEngine = body.liveEngine
          else throw invalid(`liveEngine must be ${LIVE_ENGINES.join(', ')} or null`)
        }
        if (Object.hasOwn(body, 'liveInputMode')) {
          if (body.liveInputMode === null) delete next.liveInputMode
          else if (LIVE_INPUT_MODES.includes(body.liveInputMode)) next.liveInputMode = body.liveInputMode
          else throw invalid(`liveInputMode must be ${LIVE_INPUT_MODES.join(', ')} or null`)
        }
        if (Object.hasOwn(body, 'liveTransport')) {
          if (body.liveTransport === null) delete next.liveTransport
          else if (LIVE_TRANSPORTS.includes(body.liveTransport)) next.liveTransport = body.liveTransport
          else throw invalid(`liveTransport must be ${LIVE_TRANSPORTS.join(', ')} or null`)
        }
        if (Object.hasOwn(body, 'openaiRealtimeVoice')) {
          if (body.openaiRealtimeVoice === null) delete next.openaiRealtimeVoice
          else if (OPENAI_REALTIME_VOICES.includes(body.openaiRealtimeVoice)) next.openaiRealtimeVoice = body.openaiRealtimeVoice
          else throw invalid(`openaiRealtimeVoice must be one of ${OPENAI_REALTIME_VOICES.join(', ')}`)
        }
        if (Object.hasOwn(body, 'geminiRealtimeVoice')) {
          if (body.geminiRealtimeVoice === null) delete next.geminiRealtimeVoice
          else if (GEMINI_REALTIME_VOICES.includes(body.geminiRealtimeVoice)) next.geminiRealtimeVoice = body.geminiRealtimeVoice
          else throw invalid(`geminiRealtimeVoice must be one of ${GEMINI_REALTIME_VOICES.join(', ')}`)
        }

        // Validate ttsVoice against selected engine allowlist when switching engines.
        const prevEffectiveEngine = prevVoice?.ttsEngine ?? (prevDs?.tts === 'deepseek' ? 'deepseek' : 'system')
        const clearedTtsEngine = Object.hasOwn(body, 'ttsEngine') && body.ttsEngine === null
        const effectiveEngine = clearedTtsEngine
          ? 'system'
          : (next.ttsEngine ?? (prevDs?.tts === 'deepseek' ? 'deepseek' : 'system'))
        if (effectiveEngine === 'deepseek' && next.ttsVoice && !DEEPSEEK_TTS_VOICES.includes(next.ttsVoice)) {
          delete next.ttsVoice
        }
        if (effectiveEngine === 'openai' && next.ttsVoice && !OPENAI_TTS_VOICES.includes(next.ttsVoice)) {
          delete next.ttsVoice
        }
        if (
          effectiveEngine === 'system'
          && !Object.hasOwn(body, 'ttsVoice')
          && next.ttsVoice
          && (
            prevEffectiveEngine !== 'system'
            || DEEPSEEK_TTS_VOICES.includes(next.ttsVoice)
            || OPENAI_TTS_VOICES.includes(next.ttsVoice)
          )
        ) {
          delete next.ttsVoice
        }

        const cleaned = normalizeVoicePrefs(next)
        if (Object.keys(cleaned).length === 0) delete rt.state.prefs.voice
        else rt.state.prefs.voice = cleaned

        // Keep legacy `prefs.deepseekServices.tts`, `.voice`, and `.asr` in sync so
        // DeepSeek Services UI and legacy clients never conflict with `prefs.voice`.
        const syncDsTts = Object.hasOwn(body, 'ttsEngine') || (effectiveEngine === 'deepseek' && Object.hasOwn(body, 'ttsVoice'))
        const syncDsAsr = Object.hasOwn(body, 'asrEngine') && cleaned.asrEngine === 'deepseek' && prevDs?.asr === false
        if (syncDsTts || syncDsAsr) {
          const nextDs = { ...(prevDs ?? {}) }
          if (syncDsTts) {
            if (effectiveEngine === 'deepseek') {
              nextDs.tts = 'deepseek'
              if (DEEPSEEK_TTS_VOICES.includes(cleaned.ttsVoice)) nextDs.voice = cleaned.ttsVoice
            } else if (prevDs?.tts === 'deepseek') {
              nextDs.tts = 'system'
            }
          }
          if (syncDsAsr) {
            delete nextDs.asr
          }
          if (Object.keys(nextDs).length === 0) delete rt.state.prefs.deepseekServices
          else rt.state.prefs.deepseekServices = nextDs
        }

        try {
          await rt.save()
        } catch (error) {
          if (prevVoice === undefined) delete rt.state.prefs.voice
          else rt.state.prefs.voice = prevVoice
          if (prevDs === undefined) delete rt.state.prefs.deepseekServices
          else rt.state.prefs.deepseekServices = prevDs
          throw error
        }
        return buildVoiceStatus()
      },
    },
    'voice-synthesize': {
      readOnly: true,
      handler: async ({ body, signal }) => {
        await rt.load?.()
        const prefs = resolveVoicePrefs(rt.state?.prefs)
        const engine = typeof body?.engine === 'string' && TTS_ENGINES.includes(body.engine)
          ? body.engine
          : prefs.ttsEngine
        if (engine === 'deepseek') {
          if (typeof rt.deepseekEndpoint !== 'function') {
            throw unavailable('DeepSeek text-to-speech service is not available on this host')
          }
          const voice = DEEPSEEK_TTS_VOICES.includes(body?.voice) ? body.voice : (DEEPSEEK_TTS_VOICES.includes(prefs.ttsVoice) ? prefs.ttsVoice : 'stella')
          return rt.deepseekEndpoint('deepseek-synthesize', { text: body?.text, voice }, signal)
        }
        if (engine === 'openai') {
          if (prefs.ttsEngine !== 'openai') {
            throw unavailable('OpenAI text-to-speech is off. Select OpenAI in Voice settings first.')
          }
          const described = await describeRealtimeProvider(ctx, 'openai', { resolveSecret: true })
          if (!described.configured || !described._secret) {
            throw unavailable(described.reason || 'OpenAI API key is not configured under Settings → Models')
          }
          return synthesizeOpenAiSpeech({
            fetchImpl,
            secret: described._secret,
            text: body?.text,
            voice: typeof body?.voice === 'string' && body.voice ? body.voice : prefs.ttsVoice,
            rate: body?.rate ?? prefs.ttsRate,
            signal: makeReqSignal(signal, AUDIO_TIMEOUT_MS),
          })
        }
        throw unavailable('System speech synthesis runs locally in the app window')
      },
    },
    'voice-transcribe': {
      readOnly: false,
      handler: async ({ body, signal }) => {
        await rt.load?.()
        const prefs = resolveVoicePrefs(rt.state?.prefs)
        if (prefs.asrEngine !== 'openai') {
          throw refused('OpenAI speech recognition is off. Select OpenAI in Voice settings first.')
        }
        const described = await describeRealtimeProvider(ctx, 'openai', { resolveSecret: true })
        if (!described.configured || !described._secret) {
          throw unavailable(described.reason || 'OpenAI API key is not configured under Settings → Models')
        }
        return transcribeOpenAiAudio({
          fetchImpl,
          secret: described._secret,
          audioBase64: body?.audioBase64,
          mediaType: body?.mediaType,
          language: body?.language,
          signal: makeReqSignal(signal, AUDIO_TIMEOUT_MS),
        })
      },
    },
  }
}
