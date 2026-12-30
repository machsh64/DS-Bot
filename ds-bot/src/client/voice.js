// Live voice working pod inside DynamicIsland (non-blocking).
// Replaces the legacy full-pane voice overlay so the user can see and use
// chat, code previews, terminal, and built-in browser while speaking naturally.
import { createElement as h, useEffect, useMemo, useRef, useState } from 'react'
import { CloseIcon, GearIcon, MicIcon, MicOffIcon, MonitorIcon, StopIcon } from './icons.js'
import { Shimmer } from './cells.js'
import { hostText, t } from './i18n.js'
import { Segmented } from './ui/controls.js'
import { HoverTip } from './ui/hover.js'
import { IslandPanel, IslandPod } from './ui/island.js'
import { frameLayout } from './frame-layout.js'
import { preparationStep, selectedSpeechProvider, speechCatalog, transcribeWave } from './speech.js'
import { plainSpeakableText } from './speech-playback.js'
import { createCascadeLiveSession } from './live/cascade-session.js'
import { createRealtimeLiveSession } from './live/realtime-session.js'
import { collectWorkspaceContext, resolveRosterBot } from './live/context-collector.js'
import { resolveVoicePrefs } from '../shared/voice-prefs.js'

const LIVE_LABELS = {
  connecting: 'Connecting…',
  listening: 'Listening',
  hearing: 'Hearing…',
  transcribing: 'Recognizing…',
  thinking: 'Thinking',
  speaking: 'Speaking',
  muted: 'Muted',
  setup: 'Voice input needs its speech model',
  preparing: 'Preparing voice input…',
  unsupported: 'Voice chat is not available in this browser',
}

// Preserved utility for unit-tested utterance transcription lifecycle.
export async function transcribeUtterance({ speech, catalog, capture, isCurrent, ctl, submit, resume, fail, allowDeepseekAsr }) {
  const controller = new AbortController()
  try {
    const wave = await capture.finish(catalog.maxDurationSeconds)
    if (!wave || !isCurrent() || controller.signal.aborted) { if (isCurrent()) resume(); return }
    ctl.current = controller
    const text = await transcribeWave(speech, catalog, wave, controller.signal, { allowDeepseekAsr })
    if (!isCurrent() || controller.signal.aborted) return
    if (text) submit(text)
    else resume()
  } catch (error) {
    if (!isCurrent() || controller.signal.aborted) return
    fail(error)
  } finally {
    if (ctl.current === controller) ctl.current = null
  }
}

// Preserved utility: reads a reply until it lands, then consumes it once.
export function watchReply(read, watch, consume) {
  let off = () => {}
  let consumed = false
  const attempt = () => {
    if (consumed) return
    const text = read()
    if (text === undefined) return
    consumed = true
    off()
    consume(text)
  }
  off = watch(attempt)
  attempt()
  return () => { consumed = true; off() }
}

const WAVE_BARS = [0.45, 0.9, 1, 0.78, 0.5]
const MAX_CAPTION_HISTORY = 6
const MAX_WORK_SUMMARY = 480
const useNullHook = () => null
const useFalseHook = () => false
const useZeroHook = () => 0
const useEmptyListHook = () => []
const isDesktopShell = () => {
  const scope = typeof window === 'undefined' ? globalThis : window
  return Boolean(scope?.dsBotApp ?? scope?.dshDesktop ?? globalThis.dsBotApp ?? globalThis.dshDesktop)
}
const INTERACTIVE_PTT_SELECTOR = 'input,textarea,select,button,a[href],summary,[contenteditable]:not([contenteditable="false"]),[role="button"],[role="menuitem"],[role="option"],[role="switch"],[role="slider"],[role="tab"],[role="checkbox"],[role="radio"]'
export const isInteractiveOrEditableTarget = (target) => {
  if (!target || typeof target !== 'object') return false
  // Exempt the Hold-to-talk button itself so keyboard users who focus it can hold Space to speak.
  if (typeof target.closest === 'function' && target.closest('[data-live-ptt-btn]')) return false
  if (typeof target.hasAttribute === 'function' && target.hasAttribute('data-live-ptt-btn')) return false
  const tag = String(target.tagName ?? '').toUpperCase()
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY' || target.isContentEditable === true) {
    return true
  }
  const editableAttr = typeof target.getAttribute === 'function' ? target.getAttribute('contenteditable') : null
  if (editableAttr !== null && String(editableAttr).toLowerCase() !== 'false') return true
  const role = typeof target.getAttribute === 'function' ? String(target.getAttribute('role') ?? '').toLowerCase() : ''
  if (role === 'button' || role === 'menuitem' || role === 'option' || role === 'switch' || role === 'slider' || role === 'tab' || role === 'checkbox' || role === 'radio') {
    return true
  }
  return typeof target.closest === 'function' && Boolean(target.closest(INTERACTIVE_PTT_SELECTOR))
}
const clipWorkSummary = (text) => {
  const clean = plainSpeakableText(text).replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  return clean.length > MAX_WORK_SUMMARY ? `${clean.slice(0, MAX_WORK_SUMMARY - 1)}…` : clean
}

function LiveWaveform({ levelRef, phase }) {
  return h('span', {
    ref: levelRef,
    className: 'bt-live-wave',
    'data-phase': phase,
    'aria-hidden': true,
  }, WAVE_BARS.map((weight, index) => h('i', { key: index, style: { '--live-bar-w': weight } })))
}

export function LiveVoicePod({
  sessionId,
  open = false,
  onToggle,
  roster,
  actions,
  useUi,
  useSessionStatus,
  useWork,
  useUserQuestions,
  useBrowserPages,
  useFrame,
  useSidebarPref,
}) {
  const bot = resolveRosterBot(roster, sessionId)
  const useReadStatus = useSessionStatus ?? useFalseHook
  const useReadUi = useUi ?? useNullHook
  const useReadPages = useBrowserPages ?? useNullHook
  const useReadWork = useWork ?? useZeroHook
  const useReadUserQuestions = useUserQuestions ?? useEmptyListHook
  const useReadFrame = useFrame ?? useNullHook
  const useReadSidebarPref = useSidebarPref ?? useNullHook
  const running = useReadStatus(map => map?.get?.(sessionId)?.running === true) === true
  const runningRef = useRef(running)
  runningRef.current = running
  const prefsRef = useRef(roster?.prefs)
  prefsRef.current = roster?.prefs
  const voicePrefs = useMemo(() => resolveVoicePrefs(roster?.prefs), [roster?.prefs])

  const [engine, setEngine] = useState('cascade')
  const [engineResolved, setEngineResolved] = useState(
    () => !(resolveVoicePrefs(roster?.prefs).liveEngine !== 'cascade' && typeof actions?.liveRealtimeStatus === 'function'),
  )
  const [inputMode, setInputMode] = useState(() => voicePrefs.liveInputMode)
  const [pttActive, setPttActive] = useState(false)
  const [phase, setPhase] = useState('connecting')
  const phaseRef = useRef('connecting')
  const [captions, setCaptions] = useState([])
  const [note, setNote] = useState('')
  const [micBlocked, setMicBlocked] = useState(false)
  // Privacy-first: workspace file/browser/selection context is opt-in per Live session.
  const [attachWorkspace, setAttachWorkspace] = useState(false)
  const [setupCatalog, setSetupCatalog] = useState(null)
  const [realtimeProviders, setRealtimeProviders] = useState({ openai: false, gemini: false, wsRelay: false })
  const waveRef = useRef(null)
  const sessionRef = useRef(null)
  const mountedRef = useRef(true)
  const setupSeqRef = useRef(0)
  const setLivePhase = (next) => {
    if (phaseRef.current === 'preparing' && next !== 'preparing') {
      setupSeqRef.current += 1
    }
    phaseRef.current = next
    setPhase(next)
  }
  const attachRef = useRef(attachWorkspace)
  attachRef.current = attachWorkspace
  const inputModeRef = useRef(inputMode)
  inputModeRef.current = inputMode
  const realtimeProvidersRef = useRef(realtimeProviders)
  realtimeProvidersRef.current = realtimeProviders
  const userChoseEngineRef = useRef(false)
  const latestReplyRef = useRef('')
  // Persist explicit user mute across engine switches and automatic session restarts.
  const userMutedRef = useRef(false)
  const pttActiveRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      setupSeqRef.current += 1
    }
  }, [])

  useEffect(() => {
    setInputMode(voicePrefs.liveInputMode)
  }, [voicePrefs.liveInputMode])

  const appendCaption = (next) => {
    if (!next?.text) return
    setCaptions((prev) => {
      const last = prev.at(-1)
      if (last && last.role === next.role && (next.text.startsWith(last.text) || last.text === next.text)) {
        return [...prev.slice(0, -1), { role: next.role, text: next.text }]
      }
      return [...prev.slice(-(MAX_CAPTION_HISTORY - 1)), { role: next.role, text: next.text }]
    })
  }

  // Read live workspace context snapshot (right panel file / browser page / selection).
  const uiSnap = useReadUi(state => state)
  const browserPages = useReadPages(state => state)
  const frameSnap = useReadFrame(state => state)
  const sidebarPref = useReadSidebarPref(value => value)
  const panelVisible = (() => {
    if (!uiSnap?.details) return false
    if (!frameSnap) return true
    const layout = frameLayout({
      viewport: frameSnap.viewport,
      sidebarWidth: frameSnap.sidebarWidth,
      pref: sidebarPref ?? 'open',
      drawer: uiSnap.leftDrawer === true,
      panel: { view: uiSnap.view ?? 'details', yielded: uiSnap.panelYield === true },
    })
    return layout.panel !== 'folded'
  })()
  const [selectionTick, setSelectionTick] = useState(0)
  const uiSnapRef = useRef(uiSnap)
  uiSnapRef.current = uiSnap
  const rosterRef = useRef(roster)
  rosterRef.current = roster
  const browserPagesRef = useRef(browserPages)
  browserPagesRef.current = browserPages
  const panelVisibleRef = useRef(panelVisible)
  panelVisibleRef.current = panelVisible

  useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
    let timer = null
    const onSelectionChange = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => { timer = null; setSelectionTick(v => v + 1) }, 120)
    }
    document.addEventListener('selectionchange', onSelectionChange)
    return () => {
      document.removeEventListener('selectionchange', onSelectionChange)
      if (timer) clearTimeout(timer)
    }
  }, [])

  const workspaceContext = useMemo(
    () => collectWorkspaceContext({ ui: uiSnap, roster, sessionId, browserPages, panelVisible }),
    [
      uiSnap?.details,
      uiSnap?.view,
      uiSnap?.tab,
      uiSnap?.fileTab,
      uiSnap?.fileTabs,
      uiSnap?.rightPanel,
      panelVisible,
      roster,
      sessionId,
      browserPages,
      selectionTick,
    ],
  )

  // Watch pending approvals & questions on this Bot so Live can verbally remind
  // the user without ever auto-confirming permissions or answers.
  const approvalCount = useReadWork((work) => {
    if (!bot || !Array.isArray(work?.approvals)) return 0
    return work.approvals.filter(a => a.botId === bot.id && !a.roomId && a.answerable !== false).length
  }) ?? 0
  const sessionQuestion = useReadStatus((map) => {
    const pending = map?.get?.(sessionId)?.pendingInteraction
    if (!pending) return null
    if (
      pending.kind === 'question'
      || pending.kind === 'ask_user_question'
      || pending.type === 'ask_user_question'
      || Array.isArray(pending.questions)
    ) {
      return pending
    }
    return null
  })
  const desktopQuestions = useReadUserQuestions((items) => {
    if (!Array.isArray(items)) return []
    return items.filter(item => item?.sessionId === sessionId && item.kind !== 'plan-review')
  })
  const questionCount = useMemo(() => {
    const ids = new Set()
    if (Array.isArray(desktopQuestions)) {
      desktopQuestions.forEach((item, index) => {
        const key = item?.callId ?? item?.id ?? `desktop-${index}`
        ids.add(String(key))
      })
    }
    if (sessionQuestion) {
      const key = sessionQuestion.callId ?? sessionQuestion.id ?? sessionQuestion.requestId
      if (key !== undefined && key !== null && key !== '') ids.add(String(key))
      else if (ids.size === 0) ids.add('session-question')
    }
    const rosterQuestion = roster?.questions?.[sessionId]
    if (rosterQuestion) {
      const key = rosterQuestion.callId ?? rosterQuestion.id
      if (key !== undefined && key !== null && key !== '') ids.add(String(key))
      else if (ids.size === 0) ids.add('roster-question')
    }
    return ids.size
  }, [desktopQuestions, sessionQuestion, roster?.questions, sessionId])
  const approvalCountRef = useRef(approvalCount)
  approvalCountRef.current = approvalCount
  const questionCountRef = useRef(questionCount)
  questionCountRef.current = questionCount
  const prevApprovalsRef = useRef(approvalCount)
  const prevQuestionsRef = useRef(questionCount)

  // Reset per-session transcript, workspace consent, reply memory, and reminder baselines
  // if `LiveVoicePod` switches to another `sessionId` without unmounting (prevents leaking
  // a Private Bot's reply or captions into another Bot's Realtime context).
  const prevSessionIdRef = useRef(sessionId)
  useEffect(() => {
    if (prevSessionIdRef.current === sessionId) return
    prevSessionIdRef.current = sessionId
    latestReplyRef.current = ''
    setCaptions([])
    setAttachWorkspace(false)
    setNote('')
    setSetupCatalog(null)
    prevApprovalsRef.current = approvalCountRef.current
    prevQuestionsRef.current = questionCountRef.current
  }, [sessionId])

  useEffect(() => {
    if (approvalCount > prevApprovalsRef.current && sessionRef.current) {
      sessionRef.current.notifyWorkEvent(t('A tool approval is waiting for your confirmation on screen.'))
    }
    prevApprovalsRef.current = approvalCount
  }, [approvalCount])

  useEffect(() => {
    if (questionCount > prevQuestionsRef.current && sessionRef.current) {
      sessionRef.current.notifyWorkEvent(t('The Bot asked a question on screen and is waiting for your answer.'))
    }
    prevQuestionsRef.current = questionCount
  }, [questionCount])

  useEffect(() => {
    sessionRef.current?.syncRunning?.(running)
  }, [running])

  // In Realtime mode, watch the Bot's main chat stream so completed work, replies,
  // and errors feed back to the Realtime voice front-end automatically.
  useEffect(() => {
    if (engine === 'cascade' || typeof actions?.watchStream !== 'function') return undefined
    let lastNotifiedText = ''
    const seenItemKeys = new Set()
    let pendingKind = ''
    let pendingParts = []
    let flushTimer = null
    const flushPending = () => {
      if (flushTimer !== null) {
        clearTimeout(flushTimer)
        flushTimer = null
      }
      if (pendingParts.length === 0) return
      const summary = clipWorkSummary(pendingParts.join(' '))
      const kind = pendingKind
      pendingParts = []
      pendingKind = ''
      if (!summary) return
      latestReplyRef.current = summary
      sessionRef.current?.notifyWorkEvent(
        kind === 'error'
          ? `The Bot reported an error: ${summary}`
          : `The Bot finished and replied: ${summary}`,
      )
    }
    const off = actions.watchStream(sessionId, (event, data) => {
      if (data?.sessionId !== undefined && data.sessionId !== sessionId) return
      if (event === 'stream' && data?.phase === 'start') {
        lastNotifiedText = ''
        return
      }
      if (event !== 'message') return
      const item = data?.item
      const kind = item?.kind
      if (kind === 'user') {
        lastNotifiedText = ''
        return
      }
      if (kind !== 'bot' && kind !== 'error') return
      if (String(item?.text ?? '').trim() === '[PASS]') return
      const summary = clipWorkSummary(item.text)
      if (!summary) return
      const rawItemId = item?.id ?? item?.seq ?? item?.at
      if (rawItemId !== undefined && rawItemId !== null && rawItemId !== '') {
        const itemKey = `${kind}:${String(rawItemId)}:${summary}`
        if (seenItemKeys.has(itemKey)) return
        seenItemKeys.add(itemKey)
        if (seenItemKeys.size > 64) {
          const oldest = seenItemKeys.values().next().value
          if (oldest !== undefined) seenItemKeys.delete(oldest)
        }
      } else if (summary === lastNotifiedText) {
        return
      }
      lastNotifiedText = summary
      if (pendingKind && pendingKind !== kind) flushPending()
      pendingKind = kind
      if (!pendingParts.includes(summary)) pendingParts.push(summary)
      if (flushTimer !== null) clearTimeout(flushTimer)
      flushTimer = setTimeout(flushPending, 180)
    })
    return () => {
      if (flushTimer !== null) clearTimeout(flushTimer)
      off?.()
    }
  }, [engine, sessionId, actions])

  // Query host for optional Realtime provider availability (official keys only).
  useEffect(() => {
    if (typeof actions?.liveRealtimeStatus !== 'function') {
      setEngineResolved(true)
      return undefined
    }
    let live = true
    void Promise.resolve(actions.liveRealtimeStatus()).then((res) => {
      if (!live) return
      if (res?.providers) {
        const nextProviders = {
          openai: res.providers.openai?.configured === true,
          gemini: res.providers.gemini?.configured === true,
          wsRelay: res.wsRelay === true,
        }
        setRealtimeProviders(nextProviders)
        if (!userChoseEngineRef.current) {
          const preferred = resolveVoicePrefs(prefsRef.current).liveEngine
          const desktop = isDesktopShell()
          if (preferred === 'openai' && nextProviders.openai) setEngine('openai')
          else if (preferred === 'gemini' && nextProviders.gemini && (!desktop || nextProviders.wsRelay)) setEngine('gemini')
        }
      }
    }).catch(() => {}).finally(() => {
      if (live) setEngineResolved(true)
    })
    return () => { live = false }
  }, [actions])

  useEffect(() => {
    if (!note) return undefined
    const timer = setTimeout(() => setNote(''), 4200)
    return () => clearTimeout(timer)
  }, [note])

  // Mount & drive the active LiveSession (cascade by default, or openai/gemini Realtime).
  const cascadeAsrKey = engine === 'cascade' ? (voicePrefs.asrEngine ?? 'auto') : ''
  const liveTransportKey = engine !== 'cascade' ? (voicePrefs.liveTransport ?? 'auto') : ''
  useEffect(() => {
    if (!engineResolved) {
      setLivePhase('connecting')
      return undefined
    }
    setSetupCatalog(null)
    setNote('')
    let live = true
    pttActiveRef.current = false
    setPttActive(false)
    setMicBlocked(false)
    const writeLevel = (val) => {
      waveRef.current?.style.setProperty('--bt-level', String(val))
    }
    const common = {
      sessionId,
      botId: bot?.id ?? sessionId,
      actions,
      getPrefs: () => prefsRef.current,
      getRunning: () => runningRef.current,
      getInputMode: () => inputModeRef.current,
      getTransport: () => resolveVoicePrefs(prefsRef.current).liveTransport,
      hasWsRelay: () => realtimeProvidersRef.current.wsRelay === true,
      getWorkspaceContext: () => collectWorkspaceContext({
        ui: uiSnapRef.current,
        roster: rosterRef.current,
        sessionId,
        browserPages: browserPagesRef.current,
        panelVisible: panelVisibleRef.current,
      }),
      getAttachWorkspace: () => attachRef.current,
      getInitialMuted: () => userMutedRef.current,
      getWorkSummary: () => (
        approvalCountRef.current > 0 ? 'Waiting for user approval'
          : questionCountRef.current > 0 ? 'Waiting for user answer'
            : runningRef.current ? 'Working' : 'Idle'
      ),
      getWorkStatus: () => ({
        running: runningRef.current === true,
        pendingApprovals: approvalCountRef.current,
        pendingQuestions: questionCountRef.current,
        latestReply: latestReplyRef.current || null,
        summary: approvalCountRef.current > 0
          ? 'Waiting for user approval on screen'
          : questionCountRef.current > 0
            ? 'Waiting for user answer on screen'
            : runningRef.current
              ? 'Working'
              : (latestReplyRef.current ? `Idle. Latest reply: ${latestReplyRef.current}` : 'Idle'),
      }),
      onState: (next) => {
        if (!live) return
        if (next === 'unsupported' || next === 'setup' || next === 'preparing' || next === 'connecting' || next === 'muted') {
          pttActiveRef.current = false
          setPttActive(false)
        }
        setLivePhase(next)
      },
      onCaption: (next) => { if (live) appendCaption(next) },
      onLevel: (val) => { if (live) writeLevel(val) },
      onNote: (msg) => {
        if (!live) return
        setMicBlocked(msg === 'Microphone access is blocked')
        setNote(hostText(msg))
      },
      onSetupNeeded: (cat) => { if (live) setSetupCatalog(cat ?? null) },
    }
    const session = engine === 'cascade'
      ? createCascadeLiveSession(common)
      : createRealtimeLiveSession({ ...common, provider: engine })
    sessionRef.current = session
    void session.start()
    return () => {
      live = false
      setupSeqRef.current += 1
      pttActiveRef.current = false
      session.stop()
      if (sessionRef.current === session) sessionRef.current = null
      writeLevel(0)
    }
  }, [sessionId, engine, engineResolved, inputMode, actions, cascadeAsrKey, liveTransportKey])

  const blocked = phase === 'unsupported' || phase === 'setup' || phase === 'preparing' || phase === 'connecting'
  const muted = phase === 'muted'
  const pttReady = !blocked && !muted
  const pttReadyRef = useRef(false)
  pttReadyRef.current = pttReady

  useEffect(() => {
    if (!pttReady) {
      pttActiveRef.current = false
      setPttActive(false)
    }
  }, [pttReady])

  const activatePtt = () => {
    if (pttActiveRef.current || !pttReadyRef.current) return false
    const started = sessionRef.current?.beginPushToTalk?.()
    if (started === false) return false
    pttActiveRef.current = true
    setPttActive(true)
    return true
  }

  const releasePtt = () => {
    if (!pttActiveRef.current) return
    pttActiveRef.current = false
    setPttActive(false)
    sessionRef.current?.endPushToTalk?.()
  }

  // Spacebar Push-to-Talk shortcut when inputMode is 'ptt' and focus is outside editable or interactive controls.
  useEffect(() => {
    if (inputMode !== 'ptt' || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
    const onKeyDown = (event) => {
      if (event.code !== 'Space' || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return
      if (!pttReadyRef.current) return
      if (isInteractiveOrEditableTarget(event.target)) return
      if (!activatePtt()) return
      event.preventDefault()
    }
    const onKeyUp = (event) => {
      if (event.code !== 'Space') return
      releasePtt()
    }
    const onBlur = () => {
      releasePtt()
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
    }
  }, [inputMode])

  // Poll speech model preparation while in 'preparing' phase.
  const preferredAsrEngine = voicePrefs.asrEngine === 'local' || voicePrefs.asrEngine === 'deepseek' ? voicePrefs.asrEngine : 'auto'
  const allowDeepseekAsr = preferredAsrEngine !== 'local' && roster?.prefs?.deepseekServices?.asr !== false
  useEffect(() => {
    if (phase !== 'preparing' || engine !== 'cascade') return undefined
    const speech = typeof actions?.speech === 'function' ? actions.speech() : undefined
    if (!speech) return undefined
    let stopped = false
    let timer
    const tick = async () => {
      try {
        const { catalog: next } = await speechCatalog(speech, { allowDeepseekAsr, preferredEngine: preferredAsrEngine })
        if (stopped) return
        setSetupCatalog(next)
        const step = preparationStep(next, { allowDeepseekAsr, preferredEngine: preferredAsrEngine })
        if (step.state === 'usable') {
          setLivePhase('connecting')
          void sessionRef.current?.start()
          return
        }
        if (step.state === 'done') {
          setLivePhase('setup')
          if (step.failed) setNote(t("Couldn't prepare voice input"))
          else if (step.reason === 'sign-in-required') setNote(t('Sign in to DeepSeek to use cloud speech recognition'))
          else if (typeof step.reason === 'string' && step.reason !== '') setNote(hostText(step.reason))
          return
        }
        setNote(step.pct === undefined ? '' : t('Downloading the speech model… {pct}%', { pct: step.pct }))
      } catch {
        if (!stopped) { setLivePhase('setup'); return }
      }
      timer = setTimeout(tick, 1500)
    }
    timer = setTimeout(tick, 800)
    return () => { stopped = true; clearTimeout(timer) }
  }, [phase, engine, actions, allowDeepseekAsr, preferredAsrEngine])

  const close = (event) => {
    event?.stopPropagation?.()
    setupSeqRef.current += 1
    pttActiveRef.current = false
    sessionRef.current?.stop()
    actions?.closeVoice?.()
  }

  const toggleMute = (event) => {
    event.stopPropagation()
    if (phase === 'muted') {
      userMutedRef.current = false
      setMicBlocked(false)
      sessionRef.current?.unmute()
    } else {
      userMutedRef.current = true
      pttActiveRef.current = false
      setPttActive(false)
      sessionRef.current?.mute()
    }
  }

  const startPtt = (event) => {
    event.stopPropagation()
    if (blocked || muted) return
    if (!activatePtt()) return
    try { event.currentTarget?.setPointerCapture?.(event.pointerId) } catch {}
  }

  const endPtt = (event) => {
    event.stopPropagation()
    releasePtt()
  }

  const toggleAttach = (event) => {
    event.stopPropagation()
    setAttachWorkspace(value => !value)
  }

  const interruptSpeech = (event) => {
    event.stopPropagation()
    sessionRef.current?.interrupt()
  }

  const openVoiceSettings = (event) => {
    event?.stopPropagation?.()
    actions?.openSettings?.('voice')
  }

  const openSystemMicSettings = (event) => {
    event?.stopPropagation?.()
    void globalThis.dsBotApp?.microphone?.openSettings?.()
  }

  const setupProviderId = selectedSpeechProvider(setupCatalog, { allowDeepseekAsr, preferredEngine: preferredAsrEngine })?.id
  const openSetup = phase === 'setup' && typeof actions?.voiceSetup === 'function'
    ? actions.voiceSetup(setupProviderId)
    : null
  const startSetup = () => {
    if (!openSetup) return
    if (openSetup.navigate) { close(); openSetup.navigate(); return }
    const seq = ++setupSeqRef.current
    setLivePhase('preparing')
    void Promise.resolve()
      .then(() => openSetup.prepare())
      .then((started) => {
        if (!mountedRef.current || setupSeqRef.current !== seq || phaseRef.current !== 'preparing') return
        if (started === false) { setLivePhase('setup'); setNote(t("Couldn't prepare voice input")) }
      })
      .catch((error) => {
        if (!mountedRef.current || setupSeqRef.current !== seq || phaseRef.current !== 'preparing') return
        setLivePhase('setup')
        const message = typeof error?.message === 'string' && error.message.trim() !== ''
          ? hostText(error.message)
          : t("Couldn't prepare voice input")
        setNote(message)
      })
  }

  const speaking = phase === 'speaking'
  const statusLabel = inputMode === 'ptt' && phase === 'listening'
    ? t('Hold to talk')
    : t(LIVE_LABELS[phase] ?? 'Live voice')
  const labelNode = phase === 'thinking' || phase === 'transcribing'
    ? h(Shimmer, null, statusLabel)
    : statusLabel

  const desktopShell = isDesktopShell()
  const geminiUsable = realtimeProviders.gemini && (!desktopShell || realtimeProviders.wsRelay)
  const engineOptions = [
    ['cascade', t('Standard')],
    ...(realtimeProviders.openai ? [['openai', 'OpenAI Live']] : []),
    ...(geminiUsable ? [['gemini', 'Gemini Live']] : []),
  ]
  const canOpenSystemMic = micBlocked && typeof globalThis.dsBotApp?.microphone?.openSettings === 'function'

  const barActions = h('span', { className: 'bt-live-acts', onClick: event => event.stopPropagation() },
    speaking ? h(HoverTip, { label: t('Stop speaking') },
      h('button', {
        type: 'button',
        className: 'bt-live-act',
        'aria-label': t('Stop speaking'),
        onClick: interruptSpeech,
      }, h(StopIcon))) : null,
    inputMode === 'ptt' && !blocked && !muted
      ? h(HoverTip, { label: t('Hold to talk') },
        h('button', {
          type: 'button',
          className: 'bt-live-act',
          'data-live-ptt-btn': '',
          'data-accent': pttActive ? '' : undefined,
          'aria-pressed': pttActive,
          'aria-label': t('Hold to talk'),
          onPointerDown: startPtt,
          onPointerUp: endPtt,
          onPointerLeave: endPtt,
          onPointerCancel: endPtt,
        }, h(MicIcon)))
      : h(HoverTip, { label: muted ? t('Unmute microphone') : t('Mute microphone') },
        h('button', {
          type: 'button',
          className: 'bt-live-act',
          'data-active': muted ? '' : undefined,
          'aria-pressed': muted,
          'aria-label': muted ? t('Unmute microphone') : t('Mute microphone'),
          disabled: blocked,
          onClick: toggleMute,
        }, muted ? h(MicOffIcon) : h(MicIcon))),
    h(HoverTip, { label: attachWorkspace ? t('Workspace context attached') : t('Attach workspace context') },
      h('button', {
        type: 'button',
        className: 'bt-live-act',
        'data-accent': attachWorkspace ? '' : undefined,
        'aria-pressed': attachWorkspace,
        'aria-label': attachWorkspace ? t('Detach workspace context') : t('Attach workspace context'),
        onClick: toggleAttach,
      }, h(MonitorIcon))),
    h(HoverTip, { label: t('End live voice') },
      h('button', {
        type: 'button',
        className: 'bt-live-act bt-live-act-end',
        'aria-label': t('End live voice'),
        onClick: close,
      }, h(CloseIcon))))

  const setupAutoOpened = useRef(false)
  useEffect(() => {
    if ((phase === 'setup' || micBlocked) && !open && !setupAutoOpened.current) {
      setupAutoOpened.current = true
      onToggle?.()
    }
    if (phase !== 'setup' && !micBlocked) setupAutoOpened.current = false
  }, [phase, micBlocked, open, onToggle])

  const hasPanelContent = true
  const panel = h(IslandPanel, { label: t('Live voice'), className: 'bt-live-panel' },
    captions.length > 0 ? h('div', { className: 'bt-live-captions' },
      captions.map((item, idx) => h('div', { key: `${item.role}-${idx}`, className: 'bt-live-caption', 'data-role': item.role }, item.text))) : null,
    attachWorkspace && workspaceContext?.summary
      ? h('div', { className: 'bt-live-ctx' },
        h(MonitorIcon),
        h('span', { className: 'bt-live-ctx-text' }, workspaceContext.summary))
      : null,
    engineOptions.length > 1
      ? h('div', { className: 'bt-live-engine' },
        h(Segmented, { label: t('Live voice engine'), value: engine },
          engineOptions.map(([id, text]) => h('button', {
            key: id,
            type: 'button',
            'aria-pressed': engine === id,
            onClick: () => { if (engine !== id) { userChoseEngineRef.current = true; setEngine(id) } },
          }, text))))
      : null,
    h('div', { className: 'bt-live-controls' },
      h(Segmented, { label: t('Input mode'), value: inputMode },
        h('button', { type: 'button', 'aria-pressed': inputMode === 'vad', onClick: () => setInputMode('vad') }, t('Hands-free')),
        h('button', { type: 'button', 'aria-pressed': inputMode === 'ptt', onClick: () => setInputMode('ptt') }, t('Push to talk'))),
      typeof actions?.openSettings === 'function'
        ? h(HoverTip, { label: t('Voice settings') },
          h('button', {
            type: 'button',
            className: 'bt-live-act',
            'aria-label': t('Voice settings'),
            onClick: openVoiceSettings,
          }, h(GearIcon)))
        : null),
    openSetup ? h('div', { className: 'bt-live-setup-row' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: startSetup }, t('Set up voice input'))) : null,
    canOpenSystemMic ? h('div', { className: 'bt-live-setup-row' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: openSystemMicSettings }, t('Open system settings'))) : null,
    note ? h('div', { className: 'bt-live-note', role: 'alert' }, note) : null)

  return h(IslandPod, {
    icon: h(LiveWaveform, { levelRef: waveRef, phase }),
    label: labelNode,
    meta: attachWorkspace && workspaceContext?.label && !open ? workspaceContext.label : null,
    action: barActions,
    splitAction: true,
    open: hasPanelContent && open,
    expandable: hasPanelContent,
    onClick: hasPanelContent ? onToggle : null,
    barClassName: 'bt-live-pod-bar',
    barAttrs: {
      'data-live-voice': '',
      'data-phase': phase,
    },
    panel,
  })
}

// Keep VoiceMode exported as an alias for any external caller expecting it.
export const VoiceMode = LiveVoicePod
