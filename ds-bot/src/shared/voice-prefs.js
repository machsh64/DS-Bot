// Pure shared voice preference schema, engine allowlists, and backward-compatible
// resolution between `prefs.voice` and legacy `prefs.deepseekServices`.
// Zero Node/DOM dependencies so host, desktop, plugin, and tests share one source of truth.

export const TTS_ENGINES = Object.freeze(['system', 'deepseek', 'openai'])
export const ASR_ENGINES = Object.freeze(['auto', 'local', 'deepseek', 'openai'])
export const LIVE_ENGINES = Object.freeze(['cascade', 'openai', 'gemini'])
export const LIVE_INPUT_MODES = Object.freeze(['vad', 'ptt'])
export const LIVE_TRANSPORTS = Object.freeze(['auto', 'webrtc', 'ws'])

export const DEEPSEEK_TTS_VOICES = Object.freeze(['stella', 'tide'])
export const OPENAI_TTS_VOICES = Object.freeze([
  'coral', 'verse', 'alloy', 'ash', 'ballad', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer',
])
export const OPENAI_REALTIME_VOICES = Object.freeze([
  'verse', 'coral', 'alloy', 'ash', 'ballad', 'echo', 'sage', 'shimmer', 'marin', 'cedar',
])
export const GEMINI_REALTIME_VOICES = Object.freeze([
  'Aoede', 'Puck', 'Charon', 'Kore', 'Fenrir', 'Leda', 'Orus', 'Zephyr',
])

export const TTS_RATE_MIN = 0.75
export const TTS_RATE_MAX = 1.75
export const TTS_RATE_DEFAULT = 1

export const DEFAULT_VOICE_PREFS = Object.freeze({
  ttsEngine: 'system',
  ttsVoice: '',
  ttsRate: TTS_RATE_DEFAULT,
  asrEngine: 'auto',
  liveEngine: 'cascade',
  liveInputMode: 'vad',
  liveTransport: 'auto',
  openaiRealtimeVoice: 'verse',
  geminiRealtimeVoice: 'Aoede',
})

const MAX_SYSTEM_VOICE_URI = 200

export function clampTtsRate(value) {
  const num = Number(value)
  if (!Number.isFinite(num)) return TTS_RATE_DEFAULT
  const clamped = Math.max(TTS_RATE_MIN, Math.min(TTS_RATE_MAX, num))
  return Math.round(clamped * 100) / 100
}

export function normalizeVoicePrefs(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {}
  const out = {}
  if (TTS_ENGINES.includes(input.ttsEngine)) out.ttsEngine = input.ttsEngine
  if (typeof input.ttsVoice === 'string') {
    const trimmed = input.ttsVoice.trim()
    if (trimmed.length > 0 && trimmed.length <= MAX_SYSTEM_VOICE_URI) out.ttsVoice = trimmed
  }
  if (input.ttsRate !== undefined && input.ttsRate !== null && Number.isFinite(Number(input.ttsRate))) {
    const rate = clampTtsRate(input.ttsRate)
    if (rate !== TTS_RATE_DEFAULT) out.ttsRate = rate
  }
  if (ASR_ENGINES.includes(input.asrEngine) && input.asrEngine !== 'auto') out.asrEngine = input.asrEngine
  if (LIVE_ENGINES.includes(input.liveEngine) && input.liveEngine !== 'cascade') out.liveEngine = input.liveEngine
  if (LIVE_INPUT_MODES.includes(input.liveInputMode) && input.liveInputMode !== 'vad') out.liveInputMode = input.liveInputMode
  if (LIVE_TRANSPORTS.includes(input.liveTransport) && input.liveTransport !== 'auto') out.liveTransport = input.liveTransport
  if (OPENAI_REALTIME_VOICES.includes(input.openaiRealtimeVoice) && input.openaiRealtimeVoice !== 'verse') {
    out.openaiRealtimeVoice = input.openaiRealtimeVoice
  }
  if (GEMINI_REALTIME_VOICES.includes(input.geminiRealtimeVoice) && input.geminiRealtimeVoice !== 'Aoede') {
    out.geminiRealtimeVoice = input.geminiRealtimeVoice
  }
  return out
}

export function resolveVoicePrefs(prefs) {
  const rawVoice = normalizeVoicePrefs(prefs?.voice)
  const ds = prefs?.deepseekServices
  const merged = { ...DEFAULT_VOICE_PREFS, ...rawVoice }

  // Preserve backward compatibility with legacy prefs.deepseekServices when voice.ttsEngine
  // was not explicitly set yet.
  if (rawVoice.ttsEngine === undefined && ds?.tts === 'deepseek') {
    merged.ttsEngine = 'deepseek'
    if (!rawVoice.ttsVoice) {
      merged.ttsVoice = DEEPSEEK_TTS_VOICES.includes(ds?.voice) ? ds.voice : 'stella'
    }
  }
  if (merged.ttsEngine === 'deepseek' && !DEEPSEEK_TTS_VOICES.includes(merged.ttsVoice)) {
    merged.ttsVoice = DEEPSEEK_TTS_VOICES.includes(ds?.voice) ? ds.voice : 'stella'
  }
  if (merged.ttsEngine === 'openai' && !OPENAI_TTS_VOICES.includes(merged.ttsVoice)) {
    merged.ttsVoice = 'coral'
  }
  return merged
}

export function resolveEffectiveTts(prefs) {
  const resolved = resolveVoicePrefs(prefs)
  return {
    engine: resolved.ttsEngine,
    voice: resolved.ttsVoice,
    rate: resolved.ttsRate,
  }
}
