// The recognizer of DSH's Voice Input plugin (local SenseVoice, or a cloud
// provider such as deepseek-asr). Its `speech` Remote exists only while that
// plugin is on; the browser's own speech service stays the fallback. The
// plugin takes one complete 16 kHz mono PCM16 WAV per request.
export { listSystemVoices, onSystemVoicesChanged, replyTts, speechController } from './speech-playback.js'
export const VOICE_BUNDLE = '@deepseek-ai/dsh-experimental-voice-input-bundle'
const USABLE = new Set(['ready', 'standby', 'waking'])

const isExplicitLocalProvider = item => (
  typeof item?.id === 'string'
  && item.id.trim() !== ''
  && item.location === 'host-local'
)
const isLegacyImplicitLocalProvider = item => (
  item?.location === undefined
  && typeof item?.id === 'string'
  && item.id.trim() !== ''
  && item.id.trim() !== 'deepseek-asr'
)

export function findLocalSpeechProvider(providers) {
  const list = Array.isArray(providers) ? providers : []
  return list.find(isExplicitLocalProvider) ?? list.find(isLegacyImplicitLocalProvider)
}

// Resolve the active provider for a catalog across both DSH 0.2.2 (explicit `providerId`)
// and DSH 0.3.0 (`selection.mode === 'auto'` with `providerId: null` or auto-picked
// `'deepseek-asr'`). When `allowDeepseekAsr` is false, explicit `'deepseek-asr'` stays
// refused while `mode === 'auto'` falls back to an eligible non-DeepSeek recognizer.
export function selectedSpeechProvider(catalog, options = undefined) {
  const providers = Array.isArray(catalog?.providers) ? catalog.providers : []
  const preferredEngine = options?.preferredEngine === 'local' || options?.preferredEngine === 'deepseek'
    ? options.preferredEngine
    : 'auto'
  const allowDeepseek = preferredEngine !== 'local' && options?.allowDeepseekAsr !== false
  const isUsable = item => item !== undefined && (item.preparation === undefined || USABLE.has(item.preparation?.phase))
  if (preferredEngine === 'deepseek') {
    if (!allowDeepseek) return undefined
    return providers.find(item => typeof item?.id === 'string' && item.id.trim() === 'deepseek-asr')
  }
  if (preferredEngine === 'local') {
    const explicitLocals = providers.filter(isExplicitLocalProvider)
    const legacyLocals = providers.filter(isLegacyImplicitLocalProvider)
    return explicitLocals.find(isUsable)
      ?? legacyLocals.find(isUsable)
      ?? explicitLocals[0]
      ?? legacyLocals[0]
  }
  const allowed = provider => typeof provider?.id === 'string' && provider.id.trim() !== ''
    && (allowDeepseek || provider.id.trim() !== 'deepseek-asr')
  const rawId = typeof catalog?.selection?.providerId === 'string' ? catalog.selection.providerId.trim() : ''
  const isAuto = catalog?.selection?.mode === 'auto'
  const explicitAuto = options?.preferredEngine === 'auto'
  const candidates = providers.filter(allowed)
  if (explicitAuto) {
    // DS Bot explicit Auto mode chooses the best usable recognizer for DS Bot
    // (on-device `location: 'host-local'` first when ready, falling back to an
    // ID check only when older catalogs omit `location`, then any ready allowed
    // cloud recognizer) without mutating the shared host speech controller.
    const readyLocal = candidates.find(item => isExplicitLocalProvider(item) && isUsable(item))
      ?? candidates.find(item => isLegacyImplicitLocalProvider(item) && isUsable(item))
    if (readyLocal) return readyLocal
    const readyAny = candidates.find(isUsable)
    if (readyAny) return readyAny
  }
  if (rawId !== '') {
    const exact = providers.find(item => item?.id === rawId)
    if (exact !== undefined && allowed(exact)) return exact
    if (!isAuto && !explicitAuto) return undefined
  }
  return candidates.find(item => isExplicitLocalProvider(item) && isUsable(item))
    ?? candidates.find(isUsable)
    ?? candidates[0]
}

export async function speechCatalog(speech, options = undefined) {
  const result = await speech.catalog()
  if (!result?.ok) throw new Error(result?.error?.message ?? 'Speech catalog failed')
  const catalog = result.value
  const provider = selectedSpeechProvider(catalog, options)
  // A provider without preparation (a cloud recognizer) is usable right away;
  // a missing or disabled provider is not.
  return { catalog, usable: provider !== undefined && (provider.preparation === undefined || USABLE.has(provider.preparation.phase)) }
}

// Ask the provider to prepare. A refused request resolves as a result, not a
// rejection, so both shapes come back as false: no preparation task started.
export async function requestPreparation(speech, providerId) {
  try {
    const result = await speech.prepare(providerId)
    return result?.ok !== false
  } catch {
    return false
  }
}

// One catalog poll while the voice pane waits on preparation: 'usable' starts
// listening; 'done' is a terminal state that left the provider unusable —
// cancelled, failed, unavailable (DSH 0.3.0 cloud sign-in required), back at
// unprepared, or the provider gone — where the setup step shows again and can
// be retried; anything else keeps waiting, 'pct' carrying download progress
// when the provider reports byte totals.
export function preparationStep(catalog, options = undefined) {
  const provider = selectedSpeechProvider(catalog, options)
  if (provider === undefined) return { state: 'done', failed: false }
  const { preparation } = provider
  if (preparation === undefined) return { state: 'usable' }
  if (USABLE.has(preparation.phase)) return { state: 'usable' }
  if (
    preparation.phase === 'failed'
    || preparation.phase === 'cancelled'
    || preparation.phase === 'unprepared'
    || preparation.phase === 'unavailable'
  ) {
    return {
      state: 'done',
      failed: preparation.phase === 'failed',
      ...(preparation.phase === 'unavailable' && typeof preparation.reason === 'string'
        ? { reason: preparation.reason }
        : {}),
    }
  }
  const pct = preparation.phase === 'downloading' && preparation.totalBytes
    ? Math.floor((preparation.completedBytes / preparation.totalBytes) * 100)
    : undefined
  return { state: 'waiting', pct }
}

export function waveBytes(samples, rate = 16000) {
  const bytes = new Uint8Array(44 + samples.length * 2)
  const view = new DataView(bytes.buffer)
  const ascii = (at, text) => { for (let index = 0; index < text.length; index += 1) bytes[at + index] = text.charCodeAt(index) }
  ascii(0, 'RIFF')
  view.setUint32(4, 36 + samples.length * 2, true)
  ascii(8, 'WAVEfmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, rate, true)
  view.setUint32(28, rate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  ascii(36, 'data')
  view.setUint32(40, samples.length * 2, true)
  samples.forEach((sample, index) => {
    const value = Math.max(-1, Math.min(1, sample))
    view.setInt16(44 + index * 2, value < 0 ? Math.round(value * 0x8000) : Math.round(value * 0x7fff), true)
  })
  return bytes
}

export function base64Of(bytes) {
  let text = ''
  for (let index = 0; index < bytes.length; index += 0x8000) text += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
  return btoa(text)
}

const captureError = (kind, cause) => Object.assign(new Error(kind), { kind, cause })
const savedMicDeviceId = () => {
  try {
    const raw = globalThis.localStorage?.getItem?.('dsb.voice.inputDeviceId')
    return typeof raw === 'string' ? raw.trim() : ''
  } catch {
    return ''
  }
}

// One microphone recording. level() reads the live loudness (0–1); finish() returns
// the WAV, or null when nothing was recorded; cancel() drops it.
export async function openCapture({ deviceId } = {}) {
  const devices = navigator.mediaDevices
  if (!devices?.getUserMedia || typeof MediaRecorder === 'undefined') throw captureError('unavailable')
  const selected = typeof deviceId === 'string' ? deviceId.trim() : savedMicDeviceId()
  let stream
  try {
    stream = await devices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        ...(selected ? { deviceId: { ideal: selected } } : {}),
      },
      video: false,
    })
  } catch (error) {
    throw captureError(error?.name === 'NotAllowedError' ? 'blocked' : 'failed', error)
  }
  let audio = null
  let analyser
  let frame
  let recorder
  const chunks = []
  try {
    audio = new AudioContext()
    analyser = audio.createAnalyser()
    analyser.fftSize = 512
    audio.createMediaStreamSource(stream).connect(analyser)
    frame = new Float32Array(analyser.fftSize)
    recorder = new MediaRecorder(stream)
    recorder.ondataavailable = (event) => { if (event.data.size > 0) chunks.push(event.data) }
    recorder.start()
  } catch (error) {
    stream.getTracks().forEach(track => track.stop())
    void audio?.close().catch(() => {})
    throw error
  }
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    if (recorder.state !== 'inactive') recorder.stop()
    stream.getTracks().forEach(track => track.stop())
    void audio.close().catch(() => {})
  }
  return {
    level() {
      if (closed) return 0
      analyser.getFloatTimeDomainData(frame)
      let sum = 0
      for (const sample of frame) sum += sample * sample
      return Math.min(1, Math.sqrt(sum / frame.length) * 4)
    },
    cancel: close,
    async finish(maxSeconds) {
      if (closed || recorder.state === 'inactive') { close(); return null }
      try {
        await new Promise((resolve) => { recorder.onstop = resolve; recorder.stop() })
        stream.getTracks().forEach(track => track.stop())
        const blob = new Blob(chunks, { type: recorder.mimeType })
        if (blob.size === 0) return null
        const decoded = await audio.decodeAudioData(await blob.arrayBuffer())
        const length = Math.max(1, Math.floor(Math.min(decoded.duration, maxSeconds) * 16000))
        const offline = new OfflineAudioContext(1, length, 16000)
        const source = offline.createBufferSource()
        source.buffer = decoded
        source.connect(offline.destination)
        source.start()
        return waveBytes((await offline.startRendering()).getChannelData(0))
      } finally { close() }
    },
  }
}

const DEEPSEEK_ASR_DISABLED_MESSAGE = 'DeepSeek speech recognition is off in DS Bot settings.'

function resolveTranscribeLanguage(catalog, providerId, rawSelectionId, rawLanguage) {
  if (!rawLanguage) return undefined
  if (!providerId || providerId === rawSelectionId) return rawLanguage
  const providers = Array.isArray(catalog?.providers) ? catalog.providers : []
  const chosen = providers.find(item => typeof item?.id === 'string' && item.id.trim() === providerId)
  const supported = Array.isArray(chosen?.languages)
    ? chosen.languages.filter(lang => typeof lang === 'string' && lang.trim() !== '').map(lang => lang.trim())
    : []
  if (supported.length === 0) return rawLanguage
  if (supported.includes(rawLanguage)) return rawLanguage
  if (supported.includes('auto')) return 'auto'
  return supported[0]
}

export async function transcribeWave(speech, catalog, wave, signal, options = undefined) {
  if (wave.byteLength > catalog.maxAudioBytes) throw captureError('too-long')
  // Pick only `providerId` and `language`: DSH 0.3.0 adds `mode: 'auto' | 'explicit'`
  // to `catalog.selection`, which is not part of the `transcribe` request schema.
  const sel = catalog.selection ?? {}
  const rawId = typeof sel.providerId === 'string' ? sel.providerId.trim() : ''
  const isAuto = sel.mode === 'auto'
  const rawLanguage = (typeof sel.language === 'string' ? sel.language.trim() : '') || undefined
  const preferredEngine = options?.preferredEngine === 'local' || options?.preferredEngine === 'deepseek'
    ? options.preferredEngine
    : 'auto'
  let providerId = rawId || undefined
  if (preferredEngine === 'deepseek') {
    if (options?.allowDeepseekAsr === false) {
      throw Object.assign(new Error(DEEPSEEK_ASR_DISABLED_MESSAGE), { kind: 'service' })
    }
    const picked = selectedSpeechProvider(catalog, options)
    providerId = picked && (picked.preparation === undefined || USABLE.has(picked.preparation?.phase)) ? picked.id.trim() : undefined
    if (providerId !== 'deepseek-asr') {
      throw Object.assign(new Error('DeepSeek speech recognition is not ready.'), { kind: 'service' })
    }
  } else if (preferredEngine === 'local' || options?.allowDeepseekAsr === false) {
    if (preferredEngine === 'local' || isAuto || options?.preferredEngine === 'auto' || !providerId) {
      const picked = selectedSpeechProvider(catalog, { ...options, allowDeepseekAsr: false })
      providerId = picked && (picked.preparation === undefined || USABLE.has(picked.preparation?.phase)) ? picked.id.trim() : undefined
    }
    if (!providerId || providerId === 'deepseek-asr') {
      const message = preferredEngine === 'local' && options?.allowDeepseekAsr !== false
        ? 'Local speech recognition is not ready.'
        : DEEPSEEK_ASR_DISABLED_MESSAGE
      throw Object.assign(new Error(message), { kind: 'service' })
    }
  } else if (options?.preferredEngine === 'auto') {
    const picked = selectedSpeechProvider(catalog, options)
    if (picked && (picked.preparation === undefined || USABLE.has(picked.preparation?.phase))) {
      providerId = picked.id.trim()
    }
  }
  const language = resolveTranscribeLanguage(catalog, providerId, rawId, rawLanguage)
  const request = { audioBase64: base64Of(wave), ...(providerId ? { providerId } : {}), ...(language ? { language } : {}) }
  const result = await speech.transcribe(request, signal)
  if (!result?.ok) throw Object.assign(new Error(result?.error?.message ?? 'Transcription failed'), { kind: 'service' })
  return String(result.value?.text ?? '').trim()
}

const OPENAI_ASR_MAX_BYTES = 8 * 1024 * 1024

export async function transcribeOpenAiWave(transcribeVoice, wave, signal, options = undefined) {
  if (typeof transcribeVoice !== 'function') throw captureError('service')
  if (wave.byteLength > OPENAI_ASR_MAX_BYTES) throw captureError('too-long')
  const language = typeof options?.language === 'string' && options.language.trim() !== '' && options.language !== 'auto'
    ? options.language.trim()
    : undefined
  const result = await transcribeVoice({
    audioBase64: base64Of(wave),
    mediaType: 'audio/wav',
    ...(language ? { language } : {}),
  }, signal)
  return String(result?.text ?? '').trim()
}

// The full closing Assistant text of a finished turn: what voice chat speaks.
// undefined while the chat view has not materialized the turn; '' when the turn
// closed without assistant text.
export function closingReplyText(chat, turn) {
  const location = chat?.timeline?.turns?.get(turn)
  if (location === undefined) return undefined
  const closing = location.data?.get('turn-tail')?.closing
  if (closing === undefined) return undefined
  if (closing === null) return ''
  return (closing.blocks ?? []).filter(block => block.kind === 'text' && block.text.trim() !== '').map(block => block.text).join('\n\n')
}

// Voice activity on the loudness of each animation frame: speech starts above
// `loud`, and the turn ends after `quietMs` below `quiet`.
export function turnDetector({ loud = 0.12, quiet = 0.06, quietMs = 1200 } = {}) {
  let spokeAt = 0
  let quietSince = 0
  return (level, now) => {
    if (level >= loud) { spokeAt ||= now; quietSince = 0; return 'speech' }
    if (!spokeAt) return 'waiting'
    if (level < quiet) quietSince ||= now
    return quietSince && now - quietSince >= quietMs ? 'done' : 'speech'
  }
}
