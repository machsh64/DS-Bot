// Unified Voice settings page: microphone device & permission, speech recognition (ASR),
// read aloud (TTS + voice + speed + live preview), and Live voice defaults.
import { createElement as h, Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { hostText, t } from './i18n.js'
import { Slider } from './ui/slider.js'
import {
  enumerateMicrophones,
  openMicLevelProbe,
  readSavedMicDeviceId,
  saveMicDeviceId,
} from './live/audio-engine.js'
import { findLocalSpeechProvider, preparationStep, selectedSpeechProvider, speechCatalog } from './speech.js'
import {
  listSystemVoices,
  onSystemVoicesChanged,
  speechController,
} from './speech-playback.js'
import {
  GEMINI_REALTIME_VOICES,
  OPENAI_REALTIME_VOICES,
  OPENAI_TTS_VOICES,
  resolveVoicePrefs,
} from '../shared/voice-prefs.js'

export const VOICE_SETTINGS_CSS = `
.bt-voice-set{display:grid;gap:20px}
.bt-voice-set-state{display:inline-flex;align-items:flex-start;gap:6px;font-size:12px;line-height:16px;color:var(--bt-ink-2);max-width:100%}
.bt-voice-set-state[data-state=missing]{color:var(--bt-danger)}
.bt-voice-set-dot{flex:none;width:7px;height:7px;margin-top:4px;border-radius:50%;corner-shape:round;background:var(--bt-ink-3)}
.bt-voice-set-state[data-state=ready] .bt-voice-set-dot{background:var(--bt-green)}
.bt-voice-set-state[data-state=warn] .bt-voice-set-dot{background:var(--bt-warn)}
.bt-voice-set-state[data-state=missing] .bt-voice-set-dot{background:var(--bt-danger)}
.bt-voice-set-actions{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap;min-width:0;max-width:100%}
@container (max-width:440px){.bt-voice-set-actions{justify-content:flex-start}}
.bt-voice-set-meter{width:96px;height:8px;border-radius:999px;background:var(--bt-hover);overflow:hidden;flex:none}
.bt-voice-set-meter-fill{display:block;height:100%;width:100%;background:var(--bt-accent);transform-origin:left center;transform:scaleX(var(--bt-level,0));transition:transform .08s linear}
.bt-voice-set-slider{width:180px;max-width:100%}
.bt-voice-set-note{font-size:12px;line-height:16px;color:var(--bt-ink-2)}
.bt-voice-set :focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
@media (prefers-reduced-motion:reduce){.bt-voice-set-meter-fill{transition:none}}
`

const PREVIEW_KEY = '__voice_settings_preview__'
const voiceLabel = id => String(id).charAt(0).toUpperCase() + String(id).slice(1)
const formatRate = rate => `${Number(Number(rate || 1).toFixed(2))}×`

function Pill({ state, text }) {
  return h('span', { className: 'bt-voice-set-state', 'data-state': state, role: 'status' },
    h('span', { className: 'bt-voice-set-dot', 'aria-hidden': 'true' }),
    h('span', null, text))
}

function Choice({ label, value, options, disabled, pick, Segmented }) {
  return h(Segmented, { label, value }, options.map(([id, text]) => h('button', {
    key: id,
    type: 'button',
    'aria-pressed': value === id,
    disabled,
    onClick: () => { if (value !== id) pick(id) },
  }, text)))
}

function micPermissionPill(perm) {
  if (!perm || !perm.status || perm.status === 'unknown') return null
  if (perm.status === 'granted') return { state: 'ready', text: t('Granted') }
  if (perm.status === 'denied' || perm.status === 'restricted') return { state: 'missing', text: t('Blocked') }
  return { state: 'warn', text: t('Not requested') }
}

const isLocalPreparingPhase = phase => phase === 'downloading' || phase === 'preparing'
const localPrepPercent = (prep) => {
  if (typeof prep?.totalBytes === 'number' && prep.totalBytes > 0) {
    return Math.max(0, Math.min(100, Math.floor(((prep.completedBytes ?? 0) / prep.totalBytes) * 100)))
  }
  if (typeof prep?.progress?.percent === 'number') {
    return Math.max(0, Math.min(100, Math.round(prep.progress.percent)))
  }
  return null
}

const isProviderUsable = (provider) => {
  if (!provider) return false
  const phase = provider.preparation?.phase
  return phase === undefined || phase === 'ready' || phase === 'standby' || phase === 'waking'
}

function isAutoAsrUsable(status, catalog) {
  const allowDeepseekAsr = status?.asr?.deepseek?.enabled !== false
  const selected = selectedSpeechProvider(catalog, { allowDeepseekAsr, preferredEngine: 'auto' })
  if (isProviderUsable(selected)) return true
  if (status?.asr?.local?.ready === true) return true
  if (allowDeepseekAsr && status?.asr?.deepseek?.ready === true) return true
  return false
}

function asrStatusPill(engine, status, catalog, preparingPct) {
  if (preparingPct !== null) {
    return {
      state: 'warn',
      text: preparingPct >= 0
        ? t('Downloading the speech model… {pct}%', { pct: preparingPct })
        : t('Preparing voice input…'),
    }
  }
  if (engine === 'openai') {
    const cap = status?.asr?.openai
    if (!cap) return null
    return cap.configured
      ? { state: 'ready', text: t('Ready') }
      : { state: 'missing', text: hostText(cap.reason || t('Needs an API key')) }
  }
  if (engine === 'deepseek') {
    const cap = status?.asr?.deepseek
    if (!cap) return null
    if (cap.enabled === false) return { state: 'warn', text: t('Off') }
    if (cap.configured && cap.available && cap.ready !== false) return { state: 'ready', text: t('Ready') }
    return { state: 'missing', text: hostText(cap.reason || t('Not ready')) }
  }
  if (engine === 'local' || engine === 'auto') {
    const localProvider = findLocalSpeechProvider(catalog?.providers)
    const localPhase = localProvider?.preparation?.phase
    if (isLocalPreparingPhase(localPhase)) {
      const pct = localPrepPercent(localProvider.preparation)
      return {
        state: 'warn',
        text: pct !== null
          ? t('Downloading the speech model… {pct}%', { pct })
          : t('Preparing voice input…'),
      }
    }
    if (engine === 'auto') {
      if (isAutoAsrUsable(status, catalog)) return { state: 'ready', text: t('Ready') }
      if (localProvider || status?.asr?.local?.available) {
        return { state: 'warn', text: t('Model not downloaded') }
      }
      return null
    }
    if (localProvider) {
      if (localPhase === 'ready' || localPhase === 'standby' || localPhase === 'waking' || (!localPhase && status?.asr?.local?.ready)) {
        return { state: 'ready', text: t('Ready') }
      }
      return { state: 'warn', text: t('Model not downloaded') }
    }
    if (status?.asr?.local?.available) {
      return status.asr.local.ready
        ? { state: 'ready', text: t('Ready') }
        : { state: 'warn', text: t('Model not downloaded') }
    }
  }
  return null
}

function ttsStatusPill(engine, status) {
  if (engine === 'system') return null
  if (engine === 'deepseek') {
    const cap = status?.tts?.deepseek
    if (!cap) return null
    return cap.configured && cap.available !== false
      ? { state: 'ready', text: t('Ready') }
      : { state: 'missing', text: hostText(cap.reason || t('Needs an API key')) }
  }
  if (engine === 'openai') {
    const cap = status?.tts?.openai
    if (!cap) return null
    return cap.configured
      ? { state: 'ready', text: t('Ready') }
      : { state: 'missing', text: hostText(cap.reason || t('Needs an API key')) }
  }
  return null
}

function liveEnginePill(engine, status) {
  if (engine === 'cascade') return null
  const cap = status?.realtime?.[engine]
  if (!cap) return null
  return cap.configured
    ? { state: 'ready', text: t('Ready') }
    : { state: 'missing', text: hostText(cap.reason || t('Needs an API key')) }
}

export function VoiceSettingsForm({
  prefs,
  status,
  catalog,
  micDevices,
  micDeviceId,
  micPerm,
  micTesting,
  micMeterRef,
  micError,
  systemVoices,
  previewState,
  preparingPct,
  busy,
  readOnly = false,
  onPickMic,
  onRequestMic,
  onOpenSystemMic,
  onToggleMicTest,
  onSave,
  onSelectAsr,
  onDownloadLocalAsr,
  onTogglePreview,
  onOpenModels,
  Section,
  Row,
  Segmented,
  SelectMenu,
}) {
  const micPermView = micPermissionPill(micPerm)
  const showOpenSystemMic = typeof onOpenSystemMic === 'function' && (
    micPerm?.status === 'denied'
    || micPerm?.status === 'restricted'
    || (micPerm?.canOpenSettings === true && micError === t('Microphone access is blocked'))
  )
  const effectiveMicPermView = micPermView ?? (showOpenSystemMic ? { state: 'missing', text: t('Blocked') } : null)
  const asrPill = asrStatusPill(prefs.asrEngine, status, catalog, preparingPct)
  const ttsPill = ttsStatusPill(prefs.ttsEngine, status)
  const livePill = liveEnginePill(prefs.liveEngine, status)

  const localProvider = findLocalSpeechProvider(catalog?.providers)
  const localPhase = localProvider?.preparation?.phase
  const localReady = localPhase === 'ready' || localPhase === 'standby' || localPhase === 'waking'
  const autoReady = prefs.asrEngine === 'auto' && isAutoAsrUsable(status, catalog)
  const showLocalDownload = Boolean(
    localProvider
    && !localReady
    && !isLocalPreparingPhase(localPhase)
    && preparingPct === null
    && (prefs.asrEngine === 'local' || (prefs.asrEngine === 'auto' && !autoReady))
    && typeof onDownloadLocalAsr === 'function',
  )
  const showAsrProviders = (prefs.asrEngine === 'openai' && status?.asr?.openai?.configured === false)
    || (prefs.asrEngine === 'deepseek' && status?.asr?.deepseek?.configured === false)
  const showTtsProviders = (prefs.ttsEngine === 'openai' && status?.tts?.openai?.configured === false)
    || (prefs.ttsEngine === 'deepseek' && status?.tts?.deepseek?.configured === false)
  const showLiveProviders = (prefs.liveEngine === 'openai' && status?.realtime?.openai?.configured === false)
    || (prefs.liveEngine === 'gemini' && status?.realtime?.gemini?.configured === false)

  const micOptions = [
    { value: '', label: t('System default') },
    ...(micDevices ?? []).map((dev, index) => ({
      value: dev.deviceId,
      label: dev.label || t('Microphone {n}', { n: index + 1 }),
    })),
  ]

  const deepseekVoices = status?.tts?.deepseek?.voices?.length
    ? status.tts.deepseek.voices
    : ['stella', 'tide']
  const openaiTtsVoices = status?.tts?.openai?.voices?.length
    ? status.tts.openai.voices
    : OPENAI_TTS_VOICES

  const systemVoiceOptions = [
    { value: '', label: t('System default') },
    ...(systemVoices ?? []).map(voice => ({
      value: voice.voiceURI,
      label: voice.lang ? `${voice.name} (${voice.lang})` : voice.name,
    })),
  ]

  const openaiTtsOptions = openaiTtsVoices.map(id => ({ value: id, label: voiceLabel(id) }))
  const realtimeVoiceList = prefs.liveEngine === 'gemini'
    ? (status?.realtime?.gemini?.voices?.length ? status.realtime.gemini.voices : GEMINI_REALTIME_VOICES)
    : (status?.realtime?.openai?.voices?.length ? status.realtime.openai.voices : OPENAI_REALTIME_VOICES)
  const realtimeVoiceValue = prefs.liveEngine === 'gemini' ? prefs.geminiRealtimeVoice : prefs.openaiRealtimeVoice
  const realtimeVoiceOptions = realtimeVoiceList.map(id => ({ value: id, label: voiceLabel(id) }))

  const previewBusy = previewState === 'loading'
  const previewPlaying = previewState === 'speaking'

  return h('div', { className: 'bt-voice-set' },
    h('style', { 'data-ds-bot': 'voice-settings' }, VOICE_SETTINGS_CSS),

    // 1. Microphone
    h(Section, { key: 'mic', title: t('Microphone') },
      h(Row, { label: t('Input device'), settingId: 'voice-mic-device' },
        h(SelectMenu, {
          label: t('Input device'),
          value: micDeviceId,
          options: micOptions,
          onChange: onPickMic,
        })),
      effectiveMicPermView ? h(Row, { label: t('Microphone access') },
        h('div', { className: 'bt-voice-set-actions' },
          h(Pill, effectiveMicPermView),
          micPerm?.status === 'not-determined' && typeof onRequestMic === 'function'
            ? h('button', { type: 'button', className: 'bt-send bt-soft-sm', onClick: onRequestMic }, t('Allow'))
            : null,
          showOpenSystemMic
            ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onOpenSystemMic }, t('Open system settings'))
            : null)) : null,
      h(Row, { label: t('Microphone test'), hint: micError || undefined, settingId: 'voice-mic-test' },
        h('div', { className: 'bt-voice-set-actions' },
          h('span', { className: 'bt-voice-set-meter', 'aria-hidden': 'true' },
            h('span', { ref: micMeterRef, className: 'bt-voice-set-meter-fill' })),
          h('button', {
            type: 'button',
            className: micTesting ? 'bt-send bt-soft-sm' : 'bt-soft bt-soft-sm',
            onClick: onToggleMicTest,
          }, micTesting ? t('Stop') : t('Test'))))),

    // 2. Speech recognition (ASR)
    h(Section, { key: 'asr', title: t('Speech recognition') },
      h(Row, { label: t('Engine'), hint: asrPill ? h(Pill, asrPill) : undefined, settingId: 'voice-asr-engine' },
        h('div', { className: 'bt-voice-set-actions' },
          h(Choice, {
            label: t('Speech recognition engine'),
            value: prefs.asrEngine,
            disabled: readOnly || busy,
            Segmented,
            options: [
              ['auto', t('Auto')],
              ['local', t('Local')],
              ['deepseek', t('DeepSeek')],
              ['openai', 'OpenAI'],
            ],
            pick: onSelectAsr,
          }),
          showLocalDownload
            ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly, onClick: () => onDownloadLocalAsr(localProvider.id) }, t('Set up voice input'))
            : null,
          showAsrProviders && typeof onOpenModels === 'function'
            ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onOpenModels }, t('Providers'))
            : null))),

    // 3. Read aloud (TTS)
    h(Section, { key: 'tts', title: t('Read aloud') },
      h(Row, { label: t('Engine'), hint: ttsPill ? h(Pill, ttsPill) : undefined, settingId: 'voice-tts-engine' },
        h('div', { className: 'bt-voice-set-actions' },
          h(Choice, {
            label: t('Read aloud engine'),
            value: prefs.ttsEngine,
            disabled: readOnly || busy,
            Segmented,
            options: [
              ['system', t('System')],
              ['deepseek', t('DeepSeek')],
              ['openai', 'OpenAI'],
            ],
            pick: (nextEngine) => {
              const nextVoice = nextEngine === 'deepseek'
                ? (deepseekVoices.includes(prefs.ttsVoice) ? prefs.ttsVoice : deepseekVoices[0])
                : nextEngine === 'openai'
                  ? (openaiTtsVoices.includes(prefs.ttsVoice) ? prefs.ttsVoice : 'coral')
                  : ''
              onSave({ ttsEngine: nextEngine, ttsVoice: nextVoice })
            },
          }),
          showTtsProviders && typeof onOpenModels === 'function'
            ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onOpenModels }, t('Providers'))
            : null)),
      h(Row, { label: t('Voice'), settingId: 'voice-tts-voice' },
        prefs.ttsEngine === 'deepseek'
          ? h(Choice, {
            label: t('Voice'),
            value: deepseekVoices.includes(prefs.ttsVoice) ? prefs.ttsVoice : deepseekVoices[0],
            disabled: readOnly || busy,
            Segmented,
            options: deepseekVoices.map(id => [id, voiceLabel(id)]),
            pick: ttsVoice => onSave({ ttsVoice }),
          })
          : h(SelectMenu, {
            label: t('Voice'),
            value: prefs.ttsEngine === 'openai'
              ? (openaiTtsVoices.includes(prefs.ttsVoice) ? prefs.ttsVoice : 'coral')
              : prefs.ttsVoice,
            options: prefs.ttsEngine === 'openai' ? openaiTtsOptions : systemVoiceOptions,
            disabled: readOnly || busy,
            onChange: ttsVoice => onSave({ ttsVoice }),
          })),
      h(Row, { label: t('Speech speed'), settingId: 'voice-tts-rate' },
        h(Slider, {
          label: t('Speech speed'),
          value: prefs.ttsRate,
          min: 0.75,
          max: 1.75,
          step: 0.05,
          format: formatRate,
          delay: 180,
          disabled: readOnly || busy,
          className: 'bt-voice-set-slider',
          onCommit: ttsRate => onSave({ ttsRate }),
        })),
      h(Row, { label: t('Voice preview') },
        h('button', {
          type: 'button',
          className: previewPlaying ? 'bt-send bt-soft-sm' : 'bt-soft bt-soft-sm',
          disabled: previewBusy,
          onClick: onTogglePreview,
        }, previewBusy ? t('Loading…') : previewPlaying ? t('Stop') : t('Test voice')))),

    // 4. Live voice
    h(Section, { key: 'live', title: t('Live voice') },
      h(Row, { label: t('Default engine'), hint: livePill ? h(Pill, livePill) : undefined, settingId: 'voice-live-engine' },
        h('div', { className: 'bt-voice-set-actions' },
          h(Choice, {
            label: t('Live voice engine'),
            value: prefs.liveEngine,
            disabled: readOnly || busy,
            Segmented,
            options: [
              ['cascade', t('Standard')],
              ['openai', 'OpenAI Live'],
              ['gemini', 'Gemini Live'],
            ],
            pick: liveEngine => onSave({ liveEngine }),
          }),
          showLiveProviders && typeof onOpenModels === 'function'
            ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onOpenModels }, t('Providers'))
            : null)),
      h(Row, { label: t('Input mode'), settingId: 'voice-live-input' },
        h(Choice, {
          label: t('Input mode'),
          value: prefs.liveInputMode,
          disabled: readOnly || busy,
          Segmented,
          options: [
            ['vad', t('Hands-free')],
            ['ptt', t('Push to talk')],
          ],
          pick: liveInputMode => onSave({ liveInputMode }),
        })),
      prefs.liveEngine !== 'cascade' ? h(Row, { label: t('Realtime voice') },
        h(SelectMenu, {
          label: t('Realtime voice'),
          value: realtimeVoiceValue,
          options: realtimeVoiceOptions,
          disabled: readOnly || busy,
          onChange: value => onSave(prefs.liveEngine === 'gemini' ? { geminiRealtimeVoice: value } : { openaiRealtimeVoice: value }),
        })) : null,
      prefs.liveEngine === 'openai' ? h(Row, { label: t('Connection') },
        h(Choice, {
          label: t('Connection'),
          value: prefs.liveTransport,
          disabled: readOnly || busy,
          Segmented,
          options: [
            ['auto', t('Auto')],
            ['webrtc', 'WebRTC'],
            ['ws', t('Host relay')],
          ],
          pick: liveTransport => onSave({ liveTransport }),
        })) : null))
}

export function VoiceSettingsPage({ roster, actions, run, Section, Row, Segmented, SelectMenu, readOnly = false }) {
  const [status, setStatus] = useState(null)
  const [catalog, setCatalog] = useState(null)
  const [micDevices, setMicDevices] = useState([])
  const [micDeviceId, setMicDeviceId] = useState(() => readSavedMicDeviceId())
  const [micPerm, setMicPerm] = useState(null)
  const [micTesting, setMicTesting] = useState(false)
  const [micError, setMicError] = useState('')
  const [systemVoices, setSystemVoices] = useState(() => listSystemVoices())
  const [previewState, setPreviewState] = useState('idle')
  const [preparingPct, setPreparingPct] = useState(null)
  const [busy, setBusy] = useState(false)
  const [loadError, setLoadError] = useState('')
  const micMeterRef = useRef(null)
  const probeRef = useRef(null)
  const micTestGenRef = useRef(0)
  const micSmoothRef = useRef(0)
  const alive = useRef(true)

  useEffect(() => () => {
    alive.current = false
    micTestGenRef.current += 1
    probeRef.current?.close?.()
    probeRef.current = null
    if (speechController.getSnapshot().activeKey === PREVIEW_KEY) speechController.stop(PREVIEW_KEY)
  }, [])

  const prefs = useMemo(
    () => resolveVoicePrefs(status?.prefs ? { ...roster?.prefs, voice: status.prefs } : roster?.prefs),
    [status?.prefs, roster?.prefs],
  )

  const refreshMicDevices = () => {
    void enumerateMicrophones().then((list) => {
      if (alive.current) setMicDevices(list)
    }).catch(() => {})
  }

  const refreshMicPermission = () => {
    const bridge = globalThis.dsBotApp?.microphone
    if (typeof bridge?.status !== 'function') return
    void Promise.resolve(bridge.status()).then((perm) => {
      if (alive.current && perm) setMicPerm(perm)
    }).catch(() => {})
  }

  useEffect(() => {
    refreshMicDevices()
    refreshMicPermission()
    const mediaDevices = globalThis.navigator?.mediaDevices
    const onDeviceChange = () => refreshMicDevices()
    mediaDevices?.addEventListener?.('devicechange', onDeviceChange)
    const offVoices = onSystemVoicesChanged(() => { if (alive.current) setSystemVoices(listSystemVoices()) })
    const offSpeech = speechController.subscribe(() => {
      if (!alive.current) return
      const snap = speechController.getSnapshot()
      setPreviewState(snap.activeKey === PREVIEW_KEY ? snap.status : 'idle')
    })
    return () => {
      mediaDevices?.removeEventListener?.('devicechange', onDeviceChange)
      offVoices()
      offSpeech()
    }
  }, [])

  useEffect(() => {
    if (typeof actions?.voiceStatus === 'function') {
      void Promise.resolve().then(() => actions.voiceStatus()).then((value) => {
        if (alive.current && value) setStatus(value)
      }).catch((failure) => {
        if (alive.current) setLoadError(hostText(failure?.message ?? String(failure)))
      })
    }
    const speech = typeof actions?.speech === 'function' ? actions.speech() : undefined
    if (speech) {
      void speechCatalog(speech, { allowDeepseekAsr: roster?.prefs?.deepseekServices?.asr !== false })
        .then(({ catalog: next }) => { if (alive.current && next) setCatalog(next) })
        .catch(() => {})
    }
  }, [actions, roster?.prefs?.deepseekServices?.asr])

  // Poll local speech model preparation while downloading (explicitly ignoring
  // deepseek-asr so a ready cloud provider never short-circuits local progress).
  const localCatalogPhase = findLocalSpeechProvider(catalog?.providers)?.preparation?.phase
  const pollingLocalDownload = preparingPct !== null || isLocalPreparingPhase(localCatalogPhase)
  useEffect(() => {
    if (!pollingLocalDownload) return undefined
    const speech = typeof actions?.speech === 'function' ? actions.speech() : undefined
    if (!speech) return undefined
    let stopped = false
    let timer
    const tick = async () => {
      try {
        const { catalog: next } = await speechCatalog(speech, { allowDeepseekAsr: false, preferredEngine: 'local' })
        if (stopped || !alive.current) return
        setCatalog(next)
        const step = preparationStep(next, { allowDeepseekAsr: false, preferredEngine: 'local' })
        if (step.state === 'usable' || step.state === 'done') {
          setPreparingPct(null)
          return
        }
        setPreparingPct(typeof step.pct === 'number' ? step.pct : -1)
      } catch {
        if (!stopped && alive.current) setPreparingPct(null)
        return
      }
      timer = setTimeout(tick, 1200)
    }
    timer = setTimeout(tick, 800)
    return () => { stopped = true; clearTimeout(timer) }
  }, [pollingLocalDownload, actions])

  const stopMicTest = () => {
    micTestGenRef.current += 1
    micSmoothRef.current = 0
    probeRef.current?.close?.()
    probeRef.current = null
    setMicTesting(false)
    micMeterRef.current?.style?.setProperty('--bt-level', '0')
  }

  const onToggleMicTest = () => {
    if (micTesting) { stopMicTest(); return }
    const ownGen = ++micTestGenRef.current
    micSmoothRef.current = 0
    setMicError('')
    setMicTesting(true)
    micMeterRef.current?.style?.setProperty('--bt-level', '0.06')
    void openMicLevelProbe({
      deviceId: micDeviceId || undefined,
      onLevel: (level) => {
        if (!alive.current || ownGen !== micTestGenRef.current) return
        const next = Math.max(level, micSmoothRef.current * 0.84)
        micSmoothRef.current = next
        const scaled = Math.max(0.06, Math.min(1, next * 2.4))
        micMeterRef.current?.style?.setProperty('--bt-level', String(scaled))
      },
    }).then((probe) => {
      if (!alive.current || ownGen !== micTestGenRef.current) { probe.close(); return }
      probeRef.current = probe
      refreshMicDevices()
      refreshMicPermission()
    }).catch((error) => {
      if (!alive.current || ownGen !== micTestGenRef.current) return
      setMicTesting(false)
      micMeterRef.current?.style?.setProperty('--bt-level', '0')
      const causeName = String(error?.cause?.name ?? error?.name ?? '')
      if (error?.kind === 'blocked' || causeName === 'NotAllowedError' || causeName === 'SecurityError') {
        setMicError(t('Microphone access is blocked'))
      } else if (causeName === 'NotFoundError' || causeName === 'DevicesNotFoundError') {
        setMicError(t('No microphone found'))
      } else if (error?.kind === 'failed' || error?.kind === 'unavailable' || !error?.message) {
        setMicError(t('Could not access microphone'))
      } else {
        setMicError(hostText(error.message))
      }
      refreshMicPermission()
    })
  }

  const onPickMic = (deviceId) => {
    const next = typeof deviceId === 'string' ? deviceId : ''
    saveMicDeviceId(next)
    setMicDeviceId(next)
    if (micTesting) stopMicTest()
  }

  const onRequestMic = () => {
    const bridge = globalThis.dsBotApp?.microphone
    if (typeof bridge?.request !== 'function') return
    void Promise.resolve(bridge.request()).then((perm) => {
      if (!alive.current) return
      if (perm) setMicPerm(perm)
      refreshMicDevices()
    }).catch(() => {})
  }

  const onOpenSystemMic = () => {
    void globalThis.dsBotApp?.microphone?.openSettings?.()
  }

  const save = async (patch) => {
    if (busy || typeof actions?.setVoiceConfig !== 'function') return false
    setBusy(true)
    let next = null
    try {
      const ok = await run(Promise.resolve().then(() => actions.setVoiceConfig(patch)).then((value) => { next = value }))
      if (alive.current && ok && next) setStatus(next)
      return Boolean(ok)
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const onSelectAsr = async (engine) => {
    if (busy || typeof actions?.setVoiceConfig !== 'function') return
    setLoadError('')
    setBusy(true)
    const speech = typeof actions?.speech === 'function' ? actions.speech() : undefined
    const refreshVoiceStatus = () => (typeof actions?.voiceStatus === 'function'
      ? Promise.resolve().then(() => actions.voiceStatus()).then((value) => { if (alive.current && value) setStatus(value) }).catch(() => {})
      : Promise.resolve())
    const refreshCatalog = (allowDs, prefEngine) => (speech
      ? speechCatalog(speech, { allowDeepseekAsr: allowDs, preferredEngine: prefEngine })
          .then(({ catalog: next }) => { if (alive.current && next) setCatalog(next) })
          .catch(() => {})
      : Promise.resolve())
    const languageFor = (provider) => {
      const langs = Array.isArray(provider?.languages) ? provider.languages : []
      return langs.length === 0 || langs.includes('auto') ? 'auto' : String(langs[0])
    }
    const prevSel = catalog?.selection
    const prevSelWasAuto = prevSel?.mode === 'auto'
    const prevSelProviderId = typeof prevSel?.providerId === 'string' && prevSel.providerId.trim() !== ''
      ? prevSel.providerId.trim()
      : null
    const prevSelLang = typeof prevSel?.language === 'string' && prevSel.language.trim() !== ''
      ? prevSel.language.trim()
      : undefined
    let didConfigureSpeech = false
    const rollback = async () => {
      if (!didConfigureSpeech || typeof speech?.configure !== 'function') return
      didConfigureSpeech = false
      const langPatch = prevSelLang ? { language: prevSelLang } : {}
      const tryConfigure = async (patch) => {
        try {
          const res = await Promise.resolve(speech.configure(patch))
          return res?.ok !== false
        } catch {
          return false
        }
      }
      if (prevSelWasAuto) {
        if (await tryConfigure({ mode: 'auto', ...langPatch })) return
        if (await tryConfigure({ providerId: null, ...langPatch })) return
        if (prevSelProviderId) await tryConfigure({ providerId: prevSelProviderId, ...langPatch })
        return
      }
      if (prevSelProviderId) {
        await tryConfigure({ providerId: prevSelProviderId, ...langPatch })
      }
    }
    try {
      // Configure the host speech controller BEFORE committing `prefs.voice.asrEngine`
      // so a rejected controller switch never persists out-of-sync DS Bot prefs.
      // DeepSeek's `deepseekServices.asr` flag is synced atomically inside `voice-config`
      // on the host so a failed switch or mid-flight unmount can never leave it enabled.
      if (engine === 'local') {
        const local = findLocalSpeechProvider(catalog?.providers)
        if (speech && local && typeof speech.configure === 'function') {
          const result = await Promise.resolve(speech.configure({ providerId: local.id, language: languageFor(local) }))
          if (result?.ok === false) throw new Error(result?.error?.message ?? t('Could not save. Try again.'))
          didConfigureSpeech = true
        }
      } else if (engine === 'deepseek') {
        if (speech && status?.asr?.deepseek?.available && status?.asr?.deepseek?.configured && typeof speech.configure === 'function') {
          const result = await Promise.resolve(speech.configure({ providerId: 'deepseek-asr', language: 'auto' }))
          if (result?.ok === false) throw new Error(result?.error?.message ?? t('Could not save. Try again.'))
          didConfigureSpeech = true
        }
      }
      if (!alive.current) {
        await rollback()
        return
      }
      let next = null
      const savedOk = await run(Promise.resolve().then(() => actions.setVoiceConfig({ asrEngine: engine })).then((value) => { next = value }))
      if (!alive.current) {
        if (!savedOk) await rollback()
        return
      }
      if (savedOk && next) setStatus(next)
      if (!savedOk) {
        await rollback()
        return
      }

      if (engine === 'local') {
        await Promise.all([refreshCatalog(false, 'local'), refreshVoiceStatus()])
      } else if (engine === 'deepseek') {
        await Promise.all([refreshCatalog(true, 'deepseek'), refreshVoiceStatus()])
      } else if (engine === 'auto') {
        // Keep Auto scoped to DS Bot's own preference without overwriting the
        // shared host speech controller's persistent selection.
        const allowDs = roster?.prefs?.deepseekServices?.asr !== false
        await Promise.all([refreshCatalog(allowDs, 'auto'), refreshVoiceStatus()])
      }
    } catch (failure) {
      await rollback()
      if (alive.current) setLoadError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const onDownloadLocalAsr = (providerId) => {
    const setup = typeof actions?.voiceSetup === 'function' ? actions.voiceSetup(providerId) : null
    if (!setup || typeof setup.prepare !== 'function') return
    setPreparingPct(-1)
    void Promise.resolve(setup.prepare()).then((started) => {
      if (alive.current && started === false) setPreparingPct(null)
    }).catch(() => { if (alive.current) setPreparingPct(null) })
  }

  const onTogglePreview = () => {
    setLoadError('')
    let previewText = t('Hello, this is how I will read replies aloud.')
    if (prefs.ttsEngine === 'system' && prefs.ttsVoice) {
      const picked = systemVoices.find(v => v.voiceURI === prefs.ttsVoice || v.name === prefs.ttsVoice)
      const langPrefix = String(picked?.lang ?? '').toLowerCase().split(/[-_]/)[0]
      if (langPrefix === 'zh') previewText = '你好，我会用这个声音为你朗读回复。'
      else if (langPrefix === 'ja') previewText = 'こんにちは、この音声で返信を読み上げます。'
      else if (langPrefix === 'ko') previewText = '안녕하세요, 이 목소리로 답변을 읽어 드리겠습니다.'
    }
    speechController.toggleMessage({
      key: PREVIEW_KEY,
      text: previewText,
      prefs: { ...roster?.prefs, voice: prefs },
      synthesizeSpeech: actions?.synthesizeSpeech,
      synthesizeVoice: actions?.synthesizeVoice,
      forceVoice: true,
      onError: message => { if (alive.current) setLoadError(hostText(message)) },
    })
  }

  return h(Fragment, null,
    loadError ? h('div', { className: 'bt-error', role: 'alert' }, loadError) : null,
    h(VoiceSettingsForm, {
      prefs,
      status,
      catalog,
      micDevices,
      micDeviceId,
      micPerm,
      micTesting,
      micMeterRef,
      micError,
      systemVoices,
      previewState,
      preparingPct,
      busy,
      readOnly,
      onPickMic,
      onRequestMic: typeof globalThis.dsBotApp?.microphone?.request === 'function' ? onRequestMic : undefined,
      onOpenSystemMic: typeof globalThis.dsBotApp?.microphone?.openSettings === 'function' ? onOpenSystemMic : undefined,
      onToggleMicTest,
      onSave: save,
      onSelectAsr,
      onDownloadLocalAsr: typeof actions?.voiceSetup === 'function' ? onDownloadLocalAsr : undefined,
      onTogglePreview,
      onOpenModels: typeof actions?.openModels === 'function'
        ? () => actions.openModels()
        : typeof actions?.openSettings === 'function'
          ? () => actions.openSettings('models')
          : undefined,
      Section,
      Row,
      Segmented,
      SelectMenu,
    }))
}
