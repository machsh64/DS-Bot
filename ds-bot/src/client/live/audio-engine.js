// Full-duplex live audio capture, adaptive noise-floor VAD, 300ms pre-roll PCM
// ring buffer, echo-transcript guard, and 16kHz/24kHz PCM DSP utilities.
import { waveBytes } from '../speech.js'

const TARGET_RATE = 16000
const NOISE_DECAY_DOWN = 0.16
const NOISE_DRIFT_UP = 0.02

export const LIVE_PCM_WORKLET_ROUTE = '/api/bot/live-pcm-worklet.js'
export const MIC_DEVICE_STORAGE_KEY = 'dsb.voice.inputDeviceId'

export function readSavedMicDeviceId() {
  try {
    const raw = globalThis.localStorage?.getItem?.(MIC_DEVICE_STORAGE_KEY)
    return typeof raw === 'string' ? raw.trim() : ''
  } catch {
    return ''
  }
}

export function saveMicDeviceId(deviceId) {
  try {
    const clean = typeof deviceId === 'string' ? deviceId.trim() : ''
    if (!clean) globalThis.localStorage?.removeItem?.(MIC_DEVICE_STORAGE_KEY)
    else globalThis.localStorage?.setItem?.(MIC_DEVICE_STORAGE_KEY, clean)
  } catch { /* storage unavailable */ }
}

export async function enumerateMicrophones() {
  const devices = globalThis.navigator?.mediaDevices
  if (typeof devices?.enumerateDevices !== 'function') return []
  try {
    const list = await devices.enumerateDevices()
    if (!Array.isArray(list)) return []
    const seen = new Set()
    const out = []
    for (const item of list) {
      if (item?.kind !== 'audioinput') continue
      const id = typeof item.deviceId === 'string' ? item.deviceId : ''
      if (!id || id === 'default' || id === 'communications' || seen.has(id)) continue
      seen.add(id)
      out.push({
        deviceId: id,
        label: typeof item.label === 'string' && item.label.trim() !== '' ? item.label.trim() : '',
      })
    }
    return out
  } catch {
    return []
  }
}

export function buildAudioConstraints({ deviceId, autoGainControl = true } = {}) {
  const selected = typeof deviceId === 'string' ? deviceId.trim() : readSavedMicDeviceId()
  return {
    echoCancellation: true,
    noiseSuppression: true,
    ...(autoGainControl ? { autoGainControl: true } : {}),
    ...(selected ? { deviceId: { ideal: selected } } : {}),
  }
}

// Linear-interpolation resampler to any target mono PCM sample rate (16 kHz for
// ASR & Gemini Live; 24 kHz for OpenAI Realtime WebSocket).
export function resamplePcm(samples, inputRate, targetRate = TARGET_RATE) {
  if (!(samples instanceof Float32Array) || samples.length === 0) return new Float32Array(0)
  const outRate = Number.isFinite(targetRate) && targetRate > 0 ? targetRate : TARGET_RATE
  if (!Number.isFinite(inputRate) || inputRate <= 0 || inputRate === outRate) return samples.slice()
  const ratio = inputRate / outRate
  const outLength = Math.max(1, Math.round(samples.length / ratio))
  const out = new Float32Array(outLength)
  for (let i = 0; i < outLength; i += 1) {
    const pos = i * ratio
    const lo = Math.floor(pos)
    const hi = Math.min(samples.length - 1, lo + 1)
    const frac = pos - lo
    out[i] = samples[lo] * (1 - frac) + samples[hi] * frac
  }
  return out
}

// Stateful streaming resampler that carries fractional phase and the boundary
// sample across small AudioWorklet quanta (128 samples), eliminating sample-rate
// drift and periodic 375 Hz phase discontinuities on 48 kHz / 44.1 kHz mics.
export function createPcmResampler(targetRate = TARGET_RATE) {
  const outRate = Number.isFinite(targetRate) && targetRate > 0 ? targetRate : TARGET_RATE
  let lastRate = 0
  let phase = 0
  let prevSample = 0
  let hasPrev = false

  return {
    push(samples, inputRate) {
      if (!(samples instanceof Float32Array) || samples.length === 0) return new Float32Array(0)
      if (!Number.isFinite(inputRate) || inputRate <= 0 || inputRate === outRate) {
        lastRate = inputRate
        phase = 0
        prevSample = samples[samples.length - 1]
        hasPrev = true
        return samples.slice()
      }
      if (lastRate !== inputRate) {
        lastRate = inputRate
        phase = 0
        hasPrev = false
      }
      const ratio = inputRate / outRate
      const len = samples.length
      const out = []
      let pos = phase
      while (pos < len) {
        const lo = Math.floor(pos)
        const frac = pos - lo
        if (lo < 0) {
          const s0 = hasPrev ? prevSample : samples[0]
          out.push(s0 * (1 - frac) + samples[0] * frac)
        } else if (lo + 1 < len) {
          out.push(samples[lo] * (1 - frac) + samples[lo + 1] * frac)
        } else {
          // Defer interpolation across the block edge until the next quantum arrives
          // so we carry exact phase instead of clamping to the last sample.
          break
        }
        pos += ratio
      }
      phase = pos - len
      prevSample = samples[len - 1]
      hasPrev = true
      return Float32Array.from(out)
    },
    reset() {
      phase = 0
      prevSample = 0
      hasPrev = false
    },
  }
}

// Linear-interpolation resampler to 16 kHz mono Float32 for ASR and Gemini Live.
export function downsampleTo16k(samples, inputRate) {
  return resamplePcm(samples, inputRate, TARGET_RATE)
}

// Convert Float32 [-1, 1] PCM into little-endian Int16 bytes.
export function encodePcm16(samples) {
  const bytes = new Uint8Array(samples.length * 2)
  const view = new DataView(bytes.buffer)
  for (let i = 0; i < samples.length; i += 1) {
    const v = Math.max(-1, Math.min(1, samples[i]))
    view.setInt16(i * 2, v < 0 ? Math.round(v * 0x8000) : Math.round(v * 0x7fff), true)
  }
  return bytes
}

// Convert little-endian Int16 PCM bytes (e.g. Gemini Live 24kHz output) to Float32.
export function decodePcm16ToFloat32(bytes) {
  const count = Math.floor(bytes.byteLength / 2)
  const out = new Float32Array(count)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let i = 0; i < count; i += 1) {
    out[i] = view.getInt16(i * 2, true) / 0x8000
  }
  return out
}

// Circular Float32 ring buffer for pre-roll audio so the first syllable of an
// utterance or barge-in is never clipped.
export function createPcmRingBuffer(maxSamples) {
  const cap = Math.max(1, Math.floor(maxSamples))
  const buf = new Float32Array(cap)
  let writeAt = 0
  let filled = 0
  return {
    push(chunk) {
      if (!chunk || chunk.length === 0) return
      if (chunk.length >= cap) {
        buf.set(chunk.subarray(chunk.length - cap))
        writeAt = 0
        filled = cap
        return
      }
      const first = Math.min(chunk.length, cap - writeAt)
      buf.set(chunk.subarray(0, first), writeAt)
      if (first < chunk.length) {
        buf.set(chunk.subarray(first), 0)
      }
      writeAt = (writeAt + chunk.length) % cap
      filled = Math.min(cap, filled + chunk.length)
    },
    snapshot() {
      if (filled === 0) return new Float32Array(0)
      const out = new Float32Array(filled)
      const start = (writeAt - filled + cap) % cap
      const first = Math.min(filled, cap - start)
      out.set(buf.subarray(start, start + first), 0)
      if (first < filled) out.set(buf.subarray(0, filled - first), first)
      return out
    },
    clear() {
      writeAt = 0
      filled = 0
    },
  }
}

// Adaptive noise-floor Voice Activity Detector with dedicated barge-in mode.
// In idle listening, continuously tracks ambient room noise so quiet mics still
// trigger and noisy rooms still detect silence. During Bot playback (`speaking:
// true`), requires sustained loudness above the barge-in threshold for `bargeInMs`
// before emitting `'barge-in'`.
export function createAdaptiveVad({
  initialNoise = 0.015,
  minLoud = 0.045,
  speechMargin = 2.6,
  quietMargin = 1.6,
  quietMs = 700,
  bargeInMs = 180,
  bargeInMargin = 3.2,
  minBargeLoud = 0.085,
  maxNoiseFloor = 0.14,
} = {}) {
  let floor = initialNoise
  let spokeAt = 0
  let quietSince = 0
  let bargeSince = 0
  let speechAt = 0
  let completedSpeechAt = 0

  const resetTurn = () => {
    spokeAt = 0
    quietSince = 0
    bargeSince = 0
    speechAt = 0
  }

  return {
    noiseFloor: () => floor,
    lastSpeechAt: () => speechAt || completedSpeechAt,
    reset: () => {
      resetTurn()
      completedSpeechAt = 0
    },
    step(level, now, { speaking = false } = {}) {
      const clamped = Number.isFinite(level) ? Math.max(0, Math.min(1, level)) : 0
      if (speaking) {
        const bargeThreshold = Math.max(minBargeLoud, floor * bargeInMargin)
        if (clamped >= bargeThreshold) {
          bargeSince ||= now
          if (now - bargeSince >= bargeInMs) {
            spokeAt = now
            speechAt = now
            completedSpeechAt = now
            quietSince = 0
            bargeSince = 0
            return 'barge-in'
          }
          return 'waiting'
        }
        bargeSince = 0
        return 'waiting'
      }

      const loudThreshold = Math.max(minLoud, floor * speechMargin)
      const quietThreshold = Math.max(minLoud * 0.55, floor * quietMargin)

      if (!spokeAt) {
        // Update ambient noise floor only when clearly below speech threshold.
        if (clamped < loudThreshold) {
          const alpha = clamped < floor ? NOISE_DECAY_DOWN : NOISE_DRIFT_UP
          floor = Math.min(maxNoiseFloor, Math.max(0.004, floor + (clamped - floor) * alpha))
          return 'waiting'
        }
        spokeAt = now
        speechAt = now
        completedSpeechAt = now
        quietSince = 0
        return 'speech'
      }

      if (clamped >= loudThreshold) {
        speechAt = now
        completedSpeechAt = now
        quietSince = 0
        return 'speech'
      }
      // Below speech threshold: advance silence timing even inside the hysteresis
      // band (quietThreshold <= clamped < loudThreshold) with a modest hangover and
      // gentle upward noise-floor adaptation so steady fan/keyboard noise never stalls
      // an utterance until maxDurationSeconds.
      if (clamped >= quietThreshold && clamped > floor) {
        floor = Math.min(maxNoiseFloor, floor + (clamped - floor) * NOISE_DRIFT_UP)
      }
      quietSince ||= now
      const endMs = clamped < quietThreshold ? quietMs : Math.round(quietMs * 1.4)
      if (now - quietSince >= endMs) {
        completedSpeechAt = speechAt || spokeAt || now
        resetTurn()
        return 'done'
      }
      return 'speech'
    },
  }
}

const ECHO_STRIP = /[\s\p{P}\p{S}]+/gu
const ECHO_CJK = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/
const normalizeEcho = text => String(text ?? '').toLowerCase().replace(ECHO_STRIP, '')

// Detects when a transcript is the Bot's own loudspeaker audio leaking back into
// the microphone. During active playback (`tailOnly: false`, barge-in), uses
// normalized substring + bigram overlap on the recent spoken window so short
// bleed fragments are caught while distinct commands ("stop", "等一下") pass.
// After playback has already stopped (`tailOnly: true`), only trailing acoustic
// reverb of the end of the utterance (or a near-complete repeat) can remain, so
// require substantive length AND tail-anchored / near-full match to avoid
// swallowing deliberate short confirmations like "Yes" or "Restart the server".
export function isLikelyEcho(transcript, spokenWindow, { tailOnly = false } = {}) {
  const heard = normalizeEcho(transcript)
  const spoken = normalizeEcho(spokenWindow)
  if (!heard || !spoken) return false
  if (heard.length > 60) return false
  if (tailOnly) {
    const hasCjk = ECHO_CJK.test(heard)
    if (hasCjk) {
      if (heard.length < 8) return false
    } else {
      const words = String(transcript ?? '').trim().split(/\s+/).filter(Boolean)
      if (heard.length < 20 || words.length < 4) return false
    }
    if (spoken.endsWith(heard)) return true
    if (heard.length < Math.ceil(spoken.length * 0.75)) return false
    const spokenBigrams = new Set()
    for (let i = 0; i < spoken.length - 1; i += 1) spokenBigrams.add(spoken.slice(i, i + 2))
    let hits = 0
    const total = heard.length - 1
    for (let i = 0; i < total; i += 1) {
      if (spokenBigrams.has(heard.slice(i, i + 2))) hits += 1
    }
    return hits / total >= 0.85
  }
  if (heard.length >= 3 && spoken.includes(heard)) return true
  if (heard.length < 4 || spoken.length < 4) return false
  const spokenBigrams = new Set()
  for (let i = 0; i < spoken.length - 1; i += 1) spokenBigrams.add(spoken.slice(i, i + 2))
  let hits = 0
  const total = heard.length - 1
  for (let i = 0; i < total; i += 1) {
    if (spokenBigrams.has(heard.slice(i, i + 2))) hits += 1
  }
  return hits / total >= 0.72
}

const WORKLET_CODE = `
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

const captureError = (kind, cause) => Object.assign(new Error(kind), { kind, cause })

// Persistent full-duplex microphone capture. Opens one MediaStream with hardware
// AEC/NS/AGC, keeps a 300ms 16kHz pre-roll buffer, and slices utterances into
// 16kHz PCM16 WAV without reopening the mic between turns.
export async function openLiveAudioCapture({
  preRollMs = 300,
  maxUtteranceSeconds = 120,
  deviceId = undefined,
  pcmSampleRate = TARGET_RATE,
  onPcm16 = null,
  onLevel = null,
} = {}) {
  const devices = navigator.mediaDevices
  if (!devices?.getUserMedia) throw captureError('unavailable')
  let stream
  try {
    stream = await devices.getUserMedia({
      audio: buildAudioConstraints({ deviceId, autoGainControl: true }),
      video: false,
    })
  } catch (error) {
    throw captureError(error?.name === 'NotAllowedError' ? 'blocked' : 'failed', error)
  }

  let audio = null
  let source = null
  let processor = null
  let silentGain = null
  let workletUrl = null
  let closed = false
  let muted = false
  let currentLevel = 0
  let capturing = false
  let utteranceChunks = []
  let utteranceSamples = 0
  const maxUtteranceSamples = Math.max(TARGET_RATE, Math.round(maxUtteranceSeconds * TARGET_RATE))
  const streamRate = Number.isFinite(pcmSampleRate) && pcmSampleRate > 0 ? pcmSampleRate : TARGET_RATE
  const resampler16k = createPcmResampler(TARGET_RATE)
  const resamplerStream = streamRate === TARGET_RATE ? null : createPcmResampler(streamRate)
  // Coalesce PCM into ~60ms frames so Realtime WebSockets send ~17 frames/sec
  // instead of spamming 128-sample AudioWorklet quanta (~375 frames/sec).
  const PCM_CHUNK_SAMPLES = Math.max(320, Math.round(streamRate * 0.06))
  let pcmPending = []
  let pcmPendingSamples = 0
  let lastLevelAt = 0
  const preRoll = createPcmRingBuffer(Math.round((TARGET_RATE * preRollMs) / 1000))

  const flushPcmPending = () => {
    if (pcmPendingSamples === 0 || typeof onPcm16 !== 'function') {
      pcmPending = []
      pcmPendingSamples = 0
      return
    }
    const merged = new Float32Array(pcmPendingSamples)
    let offset = 0
    for (const chunk of pcmPending) {
      merged.set(chunk, offset)
      offset += chunk.length
    }
    pcmPending = []
    pcmPendingSamples = 0
    onPcm16(encodePcm16(merged))
  }

  const handleSamples = (raw, sampleRate) => {
    if (closed) return
    if (muted) {
      currentLevel = 0
      return
    }
    let sum = 0
    for (let i = 0; i < raw.length; i += 1) sum += raw[i] * raw[i]
    const rms = Math.sqrt(sum / raw.length)
    currentLevel = Math.min(1, rms * 4)

    const pcm16k = resampler16k.push(raw, sampleRate)
    if (typeof onPcm16 === 'function') {
      const pcmOut = resamplerStream ? resamplerStream.push(raw, sampleRate) : pcm16k
      if (pcmOut.length > 0) {
        pcmPending.push(pcmOut)
        pcmPendingSamples += pcmOut.length
        if (pcmPendingSamples >= PCM_CHUNK_SAMPLES) flushPcmPending()
      }
    }
    if (capturing) {
      // Enforce a hard ceiling on buffered utterance samples so backgrounded tabs
      // can never accumulate PCM memory unboundedly.
      const remaining = maxUtteranceSamples - utteranceSamples
      if (remaining > 0) {
        const slice = pcm16k.length <= remaining ? pcm16k : pcm16k.subarray(0, remaining)
        utteranceChunks.push(slice)
        utteranceSamples += slice.length
      }
    } else {
      preRoll.push(pcm16k)
    }
    if (typeof onLevel === 'function') {
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
      if (now - lastLevelAt >= 20) {
        lastLevelAt = now
        onLevel(currentLevel, now)
      }
    }
  }

  try {
    audio = new AudioContext()
    if (audio.state === 'suspended' && typeof audio.resume === 'function') {
      void audio.resume().catch(() => {})
    }
    source = audio.createMediaStreamSource(stream)
    // Mute graph sink so mic audio is never echoed locally.
    silentGain = audio.createGain()
    silentGain.gain.value = 0
    silentGain.connect(audio.destination)

    let workletMounted = false
    // Electron Desktop enforces `script-src 'self'` (which Chromium applies to AudioWorklet
    // blob: modules), so skip the blob: addModule fallback inside the desktop shell.
    const isDesktop = Boolean(
      (typeof window !== 'undefined' && (window.dsBotApp ?? window.dshDesktop))
      || (typeof globalThis !== 'undefined' && (globalThis.dsBotApp ?? globalThis.dshDesktop)),
    )
    const mountWorkletNode = () => {
      const node = new AudioWorkletNode(audio, 'ds-bot-live-pcm')
      node.port.onmessage = (event) => {
        if (event.data instanceof Float32Array) handleSamples(event.data, audio.sampleRate)
      }
      source.connect(node)
      node.connect(silentGain)
      processor = node
      workletMounted = true
    }

    // Prefer the same-origin static AudioWorklet script served by the Host so both
    // Desktop Electron (`script-src 'self'`) and DSH Web capture on a dedicated audio
    // thread without any CSP violation or deprecated ScriptProcessorNode fallback.
    if (audio.audioWorklet && typeof AudioWorkletNode === 'function') {
      const origin = typeof window !== 'undefined' && /^https?:$/i.test(window.location?.protocol ?? '')
        ? window.location.origin
        : ''
      if (origin) {
        try {
          await audio.audioWorklet.addModule(`${origin}${LIVE_PCM_WORKLET_ROUTE}`)
          mountWorkletNode()
        } catch { /* fall through to blob (non-desktop) or ScriptProcessor */ }
      }
      if (!workletMounted && !isDesktop && typeof URL.createObjectURL === 'function' && typeof Blob === 'function') {
        try {
          workletUrl = URL.createObjectURL(new Blob([WORKLET_CODE], { type: 'application/javascript' }))
          await audio.audioWorklet.addModule(workletUrl)
          URL.revokeObjectURL(workletUrl)
          workletUrl = null
          mountWorkletNode()
        } catch {
          if (workletUrl) { URL.revokeObjectURL(workletUrl); workletUrl = null }
        }
      }
    }

    if (!workletMounted && typeof audio.createScriptProcessor === 'function') {
      const node = audio.createScriptProcessor(2048, 1, 1)
      node.onaudioprocess = (event) => {
        const input = event.inputBuffer.getChannelData(0)
        handleSamples(input, audio.sampleRate)
      }
      source.connect(node)
      node.connect(silentGain)
      processor = node
    }
    if (!processor) {
      throw captureError('unavailable')
    }
  } catch (error) {
    if (workletUrl) URL.revokeObjectURL(workletUrl)
    stream.getTracks().forEach(track => track.stop())
    void audio?.close().catch(() => {})
    throw error
  }

  const close = () => {
    if (closed) return
    closed = true
    capturing = false
    utteranceChunks = []
    utteranceSamples = 0
    pcmPending = []
    pcmPendingSamples = 0
    currentLevel = 0
    preRoll.clear()
    try { processor?.disconnect() } catch {}
    try { source?.disconnect() } catch {}
    try { silentGain?.disconnect() } catch {}
    stream.getTracks().forEach(track => track.stop())
    void audio?.close().catch(() => {})
  }

  return {
    stream,
    level: () => (closed || muted ? 0 : currentLevel),
    setMuted(next) {
      muted = Boolean(next)
      const tracks = typeof stream.getAudioTracks === 'function' ? stream.getAudioTracks() : (stream.getTracks?.() ?? [])
      for (const track of tracks) track.enabled = !muted
      if (muted) {
        currentLevel = 0
        capturing = false
        utteranceChunks = []
        utteranceSamples = 0
        pcmPending = []
        pcmPendingSamples = 0
        resampler16k.reset()
        resamplerStream?.reset()
        preRoll.clear()
      }
    },
    isMuted: () => muted,
    flushPcm() {
      if (closed || muted) return
      flushPcmPending()
    },
    beginUtterance() {
      if (closed || muted || capturing) return
      capturing = true
      const lead = preRoll.snapshot()
      preRoll.clear()
      utteranceChunks = lead.length > 0 ? [lead] : []
      utteranceSamples = lead.length
    },
    cancelUtterance() {
      capturing = false
      utteranceChunks = []
      utteranceSamples = 0
    },
    finishUtterance(maxSeconds = 115) {
      if (!capturing) return null
      capturing = false
      const chunks = utteranceChunks
      const total = utteranceSamples
      utteranceChunks = []
      utteranceSamples = 0
      if (total === 0) return null
      const limit = Math.max(1, Math.floor(maxSeconds * TARGET_RATE))
      const length = Math.min(total, limit)
      const merged = new Float32Array(length)
      let offset = 0
      for (const chunk of chunks) {
        const take = Math.min(chunk.length, length - offset)
        if (take <= 0) break
        merged.set(chunk.subarray(0, take), offset)
        offset += take
      }
      return waveBytes(merged, TARGET_RATE)
    },
    close,
  }
}

// Lightweight microphone level probe for Voice Settings live mic testing.
export async function openMicLevelProbe({ deviceId = undefined, onLevel } = {}) {
  const devices = navigator.mediaDevices
  if (!devices?.getUserMedia) throw captureError('unavailable')
  let stream
  try {
    stream = await devices.getUserMedia({
      audio: buildAudioConstraints({ deviceId, autoGainControl: true }),
      video: false,
    })
  } catch (error) {
    throw captureError(error?.name === 'NotAllowedError' ? 'blocked' : 'failed', error)
  }
  let audio = null
  let source = null
  let analyser = null
  let silentGain = null
  let frame = null
  let rafId = 0
  let closed = false
  try {
    audio = new AudioContext()
    if (audio.state === 'suspended' && typeof audio.resume === 'function') {
      void audio.resume().catch(() => {})
    }
    source = audio.createMediaStreamSource(stream)
    analyser = audio.createAnalyser()
    analyser.fftSize = 512
    silentGain = audio.createGain()
    silentGain.gain.value = 0
    source.connect(analyser)
    analyser.connect(silentGain)
    silentGain.connect(audio.destination)
    frame = new Float32Array(analyser.fftSize)
  } catch (error) {
    stream.getTracks().forEach(track => track.stop())
    void audio?.close().catch(() => {})
    throw error
  }
  const tick = () => {
    if (closed) return
    analyser.getFloatTimeDomainData(frame)
    let sum = 0
    for (let i = 0; i < frame.length; i += 1) sum += frame[i] * frame[i]
    const level = Math.min(1, Math.sqrt(sum / frame.length) * 4)
    onLevel?.(level)
    if (typeof requestAnimationFrame === 'function') rafId = requestAnimationFrame(tick)
  }
  if (typeof requestAnimationFrame === 'function') rafId = requestAnimationFrame(tick)
  const close = () => {
    if (closed) return
    closed = true
    if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
    try { source?.disconnect() } catch {}
    try { analyser?.disconnect() } catch {}
    try { silentGain?.disconnect() } catch {}
    stream.getTracks().forEach(track => track.stop())
    void audio?.close().catch(() => {})
    onLevel?.(0)
  }
  return { close, stop: close }
}
