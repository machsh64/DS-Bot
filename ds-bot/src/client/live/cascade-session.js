// Universal Cascade LiveSession: works with every DS Bot model & local CLI
// (no vendor lock-in). Combines persistent full-duplex audio capture (AEC +
// adaptive VAD + 300ms pre-roll + barge-in), streaming sentence-level TTS with
// 1-chunk prefetch, mid-work `steer` interruption, and verbal status updates.
import { speechCatalog, transcribeOpenAiWave, transcribeWave } from '../speech.js'
import { createSentenceSplitter, createStreamingSpeechQueue, plainSpeakableText, replyTts, speechController, splitSpeech } from '../speech-playback.js'
import { createAdaptiveVad, isLikelyEcho, openLiveAudioCapture } from './audio-engine.js'
import { buildLiveContextPayload } from './context-collector.js'

const speechApi = () => (typeof window !== 'undefined' ? (window.SpeechRecognition ?? window.webkitSpeechRecognition) : undefined)
const SILENT_SENTINEL = /^\s*\[PASS\]\s*$/i
const ECHO_TAIL_MS = 1000
const nowMs = () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now())
const canonicalSpoken = text => (text ? splitSpeech(text, 800).join(' ') : '')
const isDesktopShell = () => {
  const scope = typeof window === 'undefined' ? globalThis : window
  return Boolean(scope?.dsBotApp ?? scope?.dshDesktop ?? globalThis.dsBotApp ?? globalThis.dshDesktop)
}

export function createCascadeLiveSession({
  sessionId,
  actions,
  getPrefs,
  getRunning,
  getWorkspaceContext,
  getAttachWorkspace,
  getInitialMuted,
  getInputMode,
  onState,
  onCaption,
  onLevel,
  onNote,
  onSetupNeeded,
} = {}) {
  let active = false
  let phase = 'idle'
  let muted = false
  let suspendedByReadAloud = false
  let turnGen = 0
  let startGen = 0
  let capture = null
  let frame = 0
  let speech = null
  let catalog = null
  let asrMode = 'speech'
  const activeTranscribes = new Set()
  const activeBrowserSubmits = new Set()
  let submitChain = Promise.resolve()
  let browserRec = null
  let streamOff = null
  let speechQueue = null
  let spokenWindow = ''
  let lastSpokeAt = 0
  let pendingAnnounce = []
  let activeReplyTurn = false
  let activeAttemptSettled = false
  let earlySettledEnd = 0
  let earlySettledSeq = null
  let streamInFlight = false
  let replySilenced = false
  let awaitingNewAttempt = false
  let activeAttemptId = null
  let activeAttemptMeta = { turn: null, step: null }
  let lastEndedAttempt = null
  let silencedAttemptId = null
  const retiredAttempts = new Map()
  const endedAttemptCovers = new Map()
  let lastUserMessageSeq = null
  let lastUserMessageTurn = null
  let expectingSteerUserMessage = false
  let activeMessageSeq = null
  const MAX_SILENCED_MESSAGE_SEQS = 32
  const silencedMessageSeqs = new Set()
  const recordSilencedMessageSeq = (seq) => {
    if (!Number.isInteger(seq)) return
    if (silencedMessageSeqs.has(seq)) silencedMessageSeqs.delete(seq)
    silencedMessageSeqs.add(seq)
    while (silencedMessageSeqs.size > MAX_SILENCED_MESSAGE_SEQS) {
      const oldest = silencedMessageSeqs.values().next().value
      if (oldest === undefined) break
      silencedMessageSeqs.delete(oldest)
    }
  }
  let silencedCoverText = ''
  let pendingZeroTextSilence = false
  let pendingZeroTextMeta = { turn: null, step: null }
  const ZERO_TEXT_SETTLE_GRACE_MS = 1_500
  let zeroTextGraceTimer = null
  const clearZeroTextGrace = () => {
    if (zeroTextGraceTimer !== null) {
      clearTimeout(zeroTextGraceTimer)
      zeroTextGraceTimer = null
    }
  }
  const scheduleZeroTextGrace = () => {
    clearZeroTextGrace()
    zeroTextGraceTimer = setTimeout(() => {
      zeroTextGraceTimer = null
      if (!active || streamInFlight || getRunning?.() === true) return
      const hasSilencedCover = Boolean(
        silencedCoverText
        || (silencedAttemptId !== null && retiredAttempts.get(silencedAttemptId)?.cover),
      )
      if (pendingZeroTextSilence && !hasSilencedCover) {
        pendingZeroTextSilence = false
        pendingZeroTextMeta = { turn: null, step: null }
        expectingSteerUserMessage = false
      }
      if (replySilenced && !hasSilencedCover) {
        replySilenced = false
        awaitingNewAttempt = false
        expectingSteerUserMessage = false
        silencedAttemptId = null
      }
    }, ZERO_TEXT_SETTLE_GRACE_MS)
    zeroTextGraceTimer?.unref?.()
  }
  const armCoverlessGraceIfIdle = () => {
    if (!active || getRunning?.() === true || streamInFlight || recordingUtterance || speechQueue?.isBusy?.() === true) return
    if (!replySilenced && !pendingZeroTextSilence) return
    const hasSilencedCover = Boolean(
      silencedCoverText
      || (silencedAttemptId !== null && retiredAttempts.get(silencedAttemptId)?.cover),
    )
    if (!hasSilencedCover && zeroTextGraceTimer === null) {
      scheduleZeroTextGrace()
    }
  }
  const armZeroTextSilence = (attemptId) => {
    const meta = attemptId !== null && attemptId !== undefined ? retiredAttempts.get(attemptId) : null
    pendingZeroTextSilence = true
    pendingZeroTextMeta = {
      turn: meta?.turn ?? null,
      step: meta?.step ?? null,
    }
    if (!streamInFlight && getRunning?.() !== true) {
      scheduleZeroTextGrace()
    }
  }
  const clearZeroTextSilence = () => {
    clearZeroTextGrace()
    pendingZeroTextSilence = false
    pendingZeroTextMeta = { turn: null, step: null }
  }
  let turnTtsFailed = false
  let queueCycle = 0
  let pendingEndedFinish = false
  let lastStreamRaw = ''
  let streamedCoverText = ''
  let streamedCoverSeq = null
  let browserBargeIn = false
  let browserUtteranceAt = 0
  let browserPttHolding = false
  let browserPttPendingSubmit = false
  let browserPttFinals = []
  let recordingUtterance = false
  let utteranceStart = 0
  let bargeActive = false
  let sawRunning = false
  const vad = createAdaptiveVad()
  const splitter = createSentenceSplitter({ limit: 800, minChars: 4 })

  const isPtt = () => getInputMode?.() === 'ptt'
  const speechOptions = () => {
    const engine = getPrefs?.()?.voice?.asrEngine ?? 'auto'
    const preferredEngine = engine === 'local' || engine === 'deepseek' ? engine : 'auto'
    const allowDeepseekAsr = preferredEngine !== 'local' && getPrefs?.()?.deepseekServices?.asr !== false
    return { allowDeepseekAsr, preferredEngine }
  }

  const retireAttempt = (id, cover = '', meta = null) => {
    if (id === null || id === undefined) return
    endedAttemptCovers.delete(id)
    const prev = retiredAttempts.get(id)
    retiredAttempts.set(id, {
      cover: cover || prev?.cover || '',
      turn: Number.isInteger(meta?.turn) ? meta.turn : (prev?.turn ?? null),
      step: Number.isInteger(meta?.step) ? meta.step : (prev?.step ?? null),
    })
    if (retiredAttempts.size > 32) {
      const oldest = retiredAttempts.keys().next().value
      if (oldest !== undefined) retiredAttempts.delete(oldest)
    }
  }

  // Track already-spoken cover for normally-ended attempts whose settled message
  // hasn't arrived yet when a newer attempt or user turn starts: deduplicates
  // already-spoken text WITHOUT fully suppressing any unspoken tail.
  const recordEndedAttemptCover = (id, cover = '', meta = null, { afterUserBoundary = false, userSeq = null, unspoken = false } = {}) => {
    if (id === null || id === undefined || retiredAttempts.has(id)) return
    endedAttemptCovers.set(id, {
      cover: canonicalSpoken(cover),
      seq: null,
      turn: Number.isInteger(meta?.turn) ? meta.turn : null,
      step: Number.isInteger(meta?.step) ? meta.step : null,
      afterUserBoundary,
      userSeq: Number.isInteger(userSeq) ? userSeq : null,
      unspoken: unspoken === true,
    })
    if (endedAttemptCovers.size > 32) {
      const oldest = endedAttemptCovers.keys().next().value
      if (oldest !== undefined) endedAttemptCovers.delete(oldest)
    }
  }

  const extractUnspokenTail = (coverText, canonicalBlock) => {
    const rawSuffix = canonicalBlock.slice(coverText.length)
    const midWordSplit = /[A-Za-z0-9_]$/.test(coverText) && /^[A-Za-z0-9_]/.test(rawSuffix)
    if (!midWordSplit) return rawSuffix.trim()
    let sentenceStart = 0
    const boundaryRe = /(?:[.!?]["')\]\u201d\u2019]*\s+|[。！？]["')\]」』\u201d\u2019]*|\n+)/g
    for (let m = boundaryRe.exec(coverText); m !== null; m = boundaryRe.exec(coverText)) {
      sentenceStart = m.index + m[0].length
    }
    return canonicalBlock.slice(sentenceStart).trim()
  }

  // Require exact equality or a substantive prefix/substring (>= 12 chars) so a
  // single aborted token like "I" or "好的" can never swallow an unrelated future reply.
  const matchesRetiredCover = (cover, candidate) => {
    const c1 = canonicalSpoken(cover)
    const c2 = canonicalSpoken(candidate)
    if (!c1 || !c2) return false
    if (c2 === c1) return true
    if (c1.length >= 12 && c2.startsWith(c1)) return true
    if (c2.length >= 12 && c1.includes(c2)) return true
    return false
  }

  const emitPhase = (next) => {
    if (phase === next) return
    phase = next
    onState?.(next)
  }

  const stopPlayback = ({ silenceCurrent = false, preserveTurn = false, at = nowMs() } = {}) => {
    // Detach speechQueue BEFORE calling stop() so synchronous onState('idle') callbacks
    // from the stopped queue can never re-enter flushAnnouncement() and orphan a live queue.
    queueCycle += 1
    pendingEndedFinish = false
    const prev = speechQueue
    if (phase === 'speaking' || prev?.isPlaying?.() === true) {
      lastSpokeAt = at
    }
    speechQueue = null
    prev?.stop()
    if (silenceCurrent && (activeReplyTurn || streamInFlight || Boolean(streamedCoverText))) {
      const targetAttemptId = activeAttemptId ?? lastEndedAttempt?.id ?? null
      const targetAttemptMeta = activeAttemptId !== null ? activeAttemptMeta : (lastEndedAttempt?.meta ?? null)
      const settledKnownSeq = streamedCoverSeq ?? activeMessageSeq
      if (!activeReplyTurn && !streamInFlight && targetAttemptId === null) {
        // Already-settled reply (e.g. Block 0 of a streamed multi-block message already
        // cleared `lastEndedAttempt` and left Block 1 in `streamedCoverText`): never latch
        // an unattributed `replySilenced = true` with `silencedAttemptId = null` that would
        // swallow the next unrelated non-streamed reply. Suppress remaining blocks via
        // `silencedMessageSeqs` when `seq` is known, or cover-only matching on seq-less feeds.
        if (settledKnownSeq !== null) recordSilencedMessageSeq(settledKnownSeq)
        else if (streamedCoverText) silencedCoverText = streamedCoverText
        streamedCoverText = ''
        streamedCoverSeq = null
      } else {
        replySilenced = true
        const covered = plainSpeakableText(lastStreamRaw) || streamedCoverText
        if (targetAttemptId !== null) {
          silencedAttemptId = targetAttemptId
          retireAttempt(targetAttemptId, covered, targetAttemptMeta)
        }
        lastEndedAttempt = null
        expectingSteerUserMessage = false
        if (covered) silencedCoverText = covered
        streamedCoverText = ''
        streamedCoverSeq = null
      }
    }
    if (silenceCurrent && activeMessageSeq !== null) {
      recordSilencedMessageSeq(activeMessageSeq)
    }
    activeMessageSeq = null
    if (silenceCurrent || !preserveTurn) {
      activeReplyTurn = false
      activeAttemptSettled = false
      earlySettledEnd = 0
      earlySettledSeq = null
    }
  }

  const teardownIO = () => {
    clearZeroTextGrace()
    cancelAnimationFrame(frame)
    frame = 0
    for (const ctl of activeTranscribes) ctl.abort()
    activeTranscribes.clear()
    activeBrowserSubmits.clear()
    streamOff?.()
    streamOff = null
    capture?.close()
    capture = null
    try { browserRec?.abort() } catch {}
    browserRec = null
    browserBargeIn = false
    browserUtteranceAt = 0
    browserPttHolding = false
    browserPttPendingSubmit = false
    browserPttFinals = []
    recordingUtterance = false
    vad.reset()
  }

  const liveAudioOwner = {
    onSuspend() {
      // Another message read-aloud claimed audio; silence Live output AND temporarily
      // mute mic/VAD so loudspeaker playback never triggers a self-recording loop.
      suspendedByReadAloud = true
      recordingUtterance = false
      browserBargeIn = false
      browserUtteranceAt = 0
      browserPttHolding = false
      browserPttPendingSubmit = false
      browserPttFinals = []
      capture?.setMuted(true)
      vad.reset()
      try { browserRec?.stop() } catch {}
      stopPlayback({ silenceCurrent: true })
      onLevel?.(0)
      if (active && (phase === 'speaking' || phase === 'hearing')) {
        emitPhase(muted ? 'muted' : (getRunning?.() === true ? 'thinking' : 'listening'))
      }
    },
    onResume() {
      if (!suspendedByReadAloud) return
      suspendedByReadAloud = false
      if (!active || muted) return
      if (!isPtt()) capture?.setMuted(false)
      vad.reset()
      if (browserRec && !isPtt()) {
        try { browserRec.start() } catch {}
      }
      flushAnnouncement()
    },
  }

  const ensureQueue = () => {
    if (muted || suspendedByReadAloud) return null
    if (speechQueue) return speechQueue
    const prefs = getPrefs?.()
    const tts = replyTts(prefs)
    const cloudSynth = tts.engine === 'openai' && typeof actions?.synthesizeVoice === 'function'
      ? (text, voice, signal) => actions.synthesizeVoice({ engine: 'openai', text, voice, rate: tts.rate }, signal)
      : tts.engine === 'deepseek'
        ? (typeof actions?.synthesizeVoice === 'function'
            ? (text, voice, signal) => actions.synthesizeVoice({ engine: 'deepseek', text, voice, rate: tts.rate }, signal)
            : (typeof actions?.synthesizeSpeech === 'function'
                ? (text, voice, signal) => actions.synthesizeSpeech({ text, voice }, signal)
                : null))
        : null
    const cloudVoice = cloudSynth ? tts.voice : null
    if (!cloudSynth && (typeof window === 'undefined' || !window.speechSynthesis)) return null
    speechController.claimLive(liveAudioOwner)
    const created = createStreamingSpeechQueue({
      synthesize: cloudSynth,
      voice: cloudVoice,
      systemRate: tts.engine === 'openai' ? 1 : tts.rate,
      systemVoiceURI: tts.engine === 'system' ? tts.voice : '',
      prefetch: 1,
      onState: (status, text) => {
        if (!active || speechQueue !== created) return
        if (status === 'speaking') {
          lastSpokeAt = nowMs()
          spokenWindow = `${spokenWindow} ${text}`.slice(-260)
          onCaption?.({ role: 'bot', text })
          // Do not clobber 'hearing' while the user is actively recording a steering utterance.
          if (!muted && !recordingUtterance) emitPhase('speaking')
        } else if (status === 'loading') {
          if (phase === 'speaking' && spokenWindow) lastSpokeAt = nowMs()
        } else if (status === 'failed') {
          // Only latch turnTtsFailed while an active stream is in flight so a failure
          // on an already-settled reply never suppresses the next unrelated reply.
          const wasStreaming = streamInFlight || activeReplyTurn
          if (!wasStreaming || !turnTtsFailed) {
            if (wasStreaming) turnTtsFailed = true
            onNote?.("Couldn't read the reply")
          }
          if (!recordingUtterance && (phase === 'speaking' || phase === 'thinking')) {
            emitPhase(muted ? 'muted' : (getRunning?.() === true ? 'thinking' : 'listening'))
          }
        } else if (status === 'idle') {
          if (spokenWindow) lastSpokeAt = nowMs()
          activeMessageSeq = null
          if (phase === 'speaking' && !recordingUtterance) {
            emitPhase(muted ? 'muted' : (getRunning?.() === true ? 'thinking' : 'listening'))
          }
          flushAnnouncement()
          armCoverlessGraceIfIdle()
        }
      },
    })
    speechQueue = created
    return created
  }

  const flushAnnouncement = () => {
    // Allow verbal reminders while listening OR while waiting on a blocked/thinking turn
    // (for example, a tool approval card waiting for confirmation on screen), while
    // keeping reminders queued until Read Aloud, active microphone recording, or an
    // in-flight assistant reply stream / active TTS queue finishes.
    if (
      !active
      || muted
      || suspendedByReadAloud
      || recordingUtterance
      || streamInFlight
      || activeReplyTurn
      || speechQueue?.isBusy?.() === true
      || (phase !== 'listening' && phase !== 'thinking')
      || pendingAnnounce.length === 0
    ) return
    const next = pendingAnnounce.shift()
    if (!next) return
    const q = ensureQueue()
    if (!q) return
    const ownCycle = ++queueCycle
    spokenWindow = ''
    emitPhase('speaking')
    q.enqueue(next)
    void q.finish().then((outcome) => {
      if (!active || outcome === 'aborted' || speechQueue !== q || ownCycle !== queueCycle || q.isActive() || q.isBusy()) return
      if (phase === 'speaking') emitPhase(muted ? 'muted' : (getRunning?.() === true ? 'thinking' : 'listening'))
      flushAnnouncement()
    })
  }

  const recoverIdlePhase = () => {
    if (
      !active
      || recordingUtterance
      || browserUtteranceAt > 0
      || (activeTranscribes.size + activeBrowserSubmits.size) > 1
      || speechQueue?.isPlaying?.() === true
    ) return
    if (phase === 'transcribing' || phase === 'hearing' || phase === 'speaking') {
      emitPhase(muted ? 'muted' : (getRunning?.() === true ? 'thinking' : 'listening'))
      flushAnnouncement()
    }
  }

  const submitSpoken = async (text, { fromBargeIn = false, triggeredAt = null, endedAt = null } = {}) => {
    if (!active) return
    const clean = String(text ?? '').trim()
    if (!clean) {
      recoverIdlePhase()
      armCoverlessGraceIfIdle()
      return
    }
    const startRef = triggeredAt ?? nowMs()
    const endRef = endedAt ?? nowMs()
    const recentlySpoke = lastSpokeAt > 0
      && startRef >= lastSpokeAt
      && startRef - lastSpokeAt <= ECHO_TAIL_MS
      && endRef >= lastSpokeAt
      && endRef - lastSpokeAt <= ECHO_TAIL_MS
    const echoHit = fromBargeIn
      ? isLikelyEcho(clean, spokenWindow)
      : (recentlySpoke && isLikelyEcho(clean, spokenWindow, { tailOnly: true }))
    if (echoHit) {
      recoverIdlePhase()
      armCoverlessGraceIfIdle()
      return
    }
    const running = getRunning?.() === true
    // Always silence any queued pre-steer TTS before submitting the new spoken turn
    // so old sentences never interleave with the steered reply. Only expect an
    // unsettled Turn 1 reply to drop when an assistant stream is actually in flight
    // (or mid-work steer while `running === true`); a brand-new post-idle turn must
    // not inherit dead coverless zero-text grace debt as a steer.
    const priorInFlight = streamInFlight || activeReplyTurn || (running && replySilenced)
    const hadZeroTextSilence = pendingZeroTextSilence
    const priorZeroTextMeta = pendingZeroTextMeta
    const priorSilencedId = silencedAttemptId
    const priorAttempt = activeAttemptId ?? lastEndedAttempt?.id ?? silencedAttemptId
    const priorMeta = activeAttemptId !== null ? activeAttemptMeta : (lastEndedAttempt?.meta ?? null)
    const priorRaw = lastStreamRaw
    const priorCover = (priorRaw && !SILENT_SENTINEL.test(priorRaw) ? plainSpeakableText(priorRaw) : '') || silencedCoverText
    stopPlayback({ silenceCurrent: true })
    onCaption?.({ role: 'user', text: clean })
    splitter.reset()
    spokenWindow = ''
    lastSpokeAt = 0
    lastStreamRaw = ''
    streamedCoverText = ''
    streamedCoverSeq = null
    turnTtsFailed = false
    if (priorInFlight) {
      replySilenced = true
      silencedAttemptId = priorAttempt
      retireAttempt(priorAttempt, priorCover, priorMeta)
      silencedCoverText = priorCover
      clearZeroTextSilence()
      expectingSteerUserMessage = true
      awaitingNewAttempt = true
      activeReplyTurn = false
      activeAttemptSettled = false
      earlySettledEnd = 0
      earlySettledSeq = null
      lastEndedAttempt = null
    } else {
      replySilenced = false
      const hadUnsettledAttempt = activeAttemptId !== null || lastEndedAttempt !== null || Boolean(priorCover)
      silencedAttemptId = hadUnsettledAttempt ? priorAttempt : (running && hadZeroTextSilence ? priorSilencedId : null)
      if (hadUnsettledAttempt) retireAttempt(priorAttempt, priorCover, priorMeta)
      silencedCoverText = priorCover
      // Preserve an already-armed zero-text silence debt (or arm one for an unsettled
      // zero-text attempt) ONLY for mid-work steers (`running === true`); on a brand-new
      // post-idle turn (`!running`), clear coverless grace debt so the new turn's reply
      // cannot be swallowed (late settled messages from retired attempts remain blocked
      // by `retiredAttempts` and `msgSeq < lastUserMessageSeq`).
      if (running && hadZeroTextSilence && !hadUnsettledAttempt) {
        pendingZeroTextSilence = true
        pendingZeroTextMeta = priorZeroTextMeta
        expectingSteerUserMessage = true
      } else if (running && hadUnsettledAttempt && !priorCover) {
        armZeroTextSilence(priorAttempt)
        expectingSteerUserMessage = true
      } else {
        clearZeroTextSilence()
        expectingSteerUserMessage = false
      }
      awaitingNewAttempt = false
      activeAttemptId = null
      activeAttemptMeta = { turn: null, step: null }
      lastEndedAttempt = null
      activeReplyTurn = false
      activeAttemptSettled = false
      earlySettledEnd = 0
      earlySettledSeq = null
    }
    sawRunning = running
    if (!recordingUtterance) emitPhase('thinking')
    const liveContext = buildLiveContextPayload({
      attachWorkspace: getAttachWorkspace?.() === true,
      workspace: getAttachWorkspace?.() === true ? getWorkspaceContext?.() : null,
    })
    try {
      await actions.send(sessionId, clean, {
        ...(running ? { mode: 'steer' } : {}),
        liveContext,
      })
      if (active && !recordingUtterance && browserUtteranceAt === 0 && (activeTranscribes.size + activeBrowserSubmits.size) <= 1) {
        flushAnnouncement()
      }
    } catch (error) {
      activeReplyTurn = false
      awaitingNewAttempt = false
      expectingSteerUserMessage = false
      // A failed send never commits a steer user/message; do not leave coverless
      // silence debt latched to swallow a future non-streamed/unattributed reply.
      clearZeroTextSilence()
      const hasSilencedCover = Boolean(
        silencedCoverText
        || (silencedAttemptId !== null && retiredAttempts.get(silencedAttemptId)?.cover),
      )
      if (!streamInFlight && !hasSilencedCover) {
        replySilenced = false
        silencedAttemptId = null
      }
      if (!active) return
      onNote?.(error?.message || 'Message could not be sent')
      if (!recordingUtterance && browserUtteranceAt === 0 && (activeTranscribes.size + activeBrowserSubmits.size) <= 1) {
        emitPhase(muted ? 'muted' : 'listening')
        flushAnnouncement()
      }
    }
  }

  const settleQueue = (q) => {
    const ownCycle = ++queueCycle
    void q.finish().then((outcome) => {
      if (!active || outcome === 'aborted' || speechQueue !== q || ownCycle !== queueCycle || q.isActive() || q.isBusy()) return
      if (!recordingUtterance && (phase === 'speaking' || phase === 'thinking')) {
        emitPhase(muted ? 'muted' : (getRunning?.() === true ? 'thinking' : 'listening'))
      }
      flushAnnouncement()
    })
  }

  const handleStreamEvent = (event, data) => {
    if (!active || !data || data.sessionId !== sessionId) return
    if (event === 'stream') {
      const incomingId = data.attemptId ?? null
      // Any late event (chunk, replay start, or end) belonging to a previously retired/silenced
      // attempt is dropped immediately while updating that retired attempt's cover map entry so
      // interleaved Turn A chunks/settled messages never corrupt Turn B's active splitter state.
      if (incomingId !== null && retiredAttempts.has(incomingId)) {
        const retiredEntry = retiredAttempts.get(incomingId)
        if (Number.isInteger(data.turn) || Number.isInteger(data.step)) {
          retireAttempt(incomingId, retiredEntry?.cover || '', { turn: data.turn, step: data.step })
        }
        if (data.phase === undefined && data.text) {
          const covered = plainSpeakableText(String(data.text))
          if (covered) {
            retireAttempt(incomingId, covered)
            if (silencedAttemptId === incomingId) silencedCoverText = covered
          }
        } else if (data.phase === 'end') {
          let covered = retiredAttempts.get(incomingId)?.cover || ''
          if (activeAttemptId === incomingId) {
            streamInFlight = false
            const rawCovered = plainSpeakableText(lastStreamRaw)
            if (rawCovered) {
              covered = rawCovered
              retireAttempt(incomingId, rawCovered)
            }
            activeAttemptId = null
            activeAttemptMeta = { turn: null, step: null }
          }
          if (covered && silencedAttemptId === incomingId) silencedCoverText = covered
          if (awaitingNewAttempt && silencedAttemptId === incomingId) {
            if (covered) {
              awaitingNewAttempt = false
              replySilenced = false
            } else {
              // Steered/interrupted attempt ended with zero streamed text: keep a one-shot
              // silence debt so its imminent settled message is still suppressed.
              armZeroTextSilence(incomingId)
              awaitingNewAttempt = false
              replySilenced = false
            }
          } else if (replySilenced && silencedAttemptId === incomingId && !covered) {
            armZeroTextSilence(incomingId)
            // One-shot zero-text silence debt now owns suppression so a strictly newer
            // non-streamed (turn, step) reply is not additionally trapped by replySilenced.
            replySilenced = false
          }
        }
        return
      }
      // Late stream frames (`start` replay, cumulative chunk, or `end`) for a previously ended
      // attempt recorded in `endedAttemptCovers` (e.g. an early-settled Attempt A superseded by
      // Attempt B) must be ignored so they never flush, replay, or retire the active attempt.
      if (incomingId !== null && endedAttemptCovers.has(incomingId)) return
      if (data.phase === 'start') {
        // SSE reconnect replay of an already-silenced attempt must stay suppressed.
        if (incomingId !== null && incomingId === silencedAttemptId && (replySilenced || awaitingNewAttempt)) {
          streamInFlight = true
          return
        }
        // SSE reconnect replay of the currently active attempt must NOT reset splitter/emittedCount
        // or already-spoken sentences would replay from sentence 0.
        if (incomingId !== null && incomingId === activeAttemptId && (activeReplyTurn || streamInFlight)) {
          streamInFlight = true
          return
        }
        // If a new attempt starts while an earlier attempt is still active (e.g. external typed steer),
        // retire the old attempt with its streamed cover and stop its queued playback so late
        // interleaved chunks or settled messages from the old attempt never corrupt the new attempt.
        if (activeAttemptId !== null && activeAttemptId !== incomingId) {
          if (activeAttemptSettled) {
            const fullSpoken = splitter.spokenSoFar()
            const leftover = earlySettledEnd > 0 ? fullSpoken.slice(earlySettledEnd).trim() : (streamedCoverText || plainSpeakableText(lastStreamRaw))
            recordEndedAttemptCover(activeAttemptId, leftover, activeAttemptMeta, { unspoken: false })
            if (speechQueue?.isActive?.()) pendingEndedFinish = true
          } else {
            retireAttempt(activeAttemptId, plainSpeakableText(lastStreamRaw), activeAttemptMeta)
            stopPlayback()
          }
        } else if (lastEndedAttempt !== null && lastEndedAttempt.id !== incomingId) {
          // A normally-ended attempt has not delivered its settled assistant/message yet:
          // preserve its already-spoken cover by attemptId (instead of full suppression)
          // so already-spoken text is deduplicated while any unspoken tail is still spoken.
          recordEndedAttemptCover(
            lastEndedAttempt.id,
            streamedCoverText || plainSpeakableText(lastStreamRaw),
            lastEndedAttempt.meta,
            { unspoken: lastEndedAttempt.unspoken === true },
          )
        }
        replySilenced = false
        silencedAttemptId = null
        silencedCoverText = ''
        clearZeroTextSilence()
        expectingSteerUserMessage = false
        awaitingNewAttempt = false
        turnTtsFailed = false
        streamInFlight = true
        activeAttemptId = incomingId
        activeAttemptMeta = {
          turn: Number.isInteger(data.turn) ? data.turn : null,
          step: Number.isInteger(data.step) ? data.step : null,
        }
        lastEndedAttempt = null
        activeReplyTurn = false
        activeAttemptSettled = false
        earlySettledEnd = 0
        earlySettledSeq = null
        lastStreamRaw = ''
        streamedCoverText = ''
        streamedCoverSeq = null
        splitter.reset()
        return
      }
      if (data.phase === 'end') {
        // Flush any buffered tail on stream end so aborted/partial streams do not leave
        // the last sentence unpronounced or wedge the queue open — while skipping the
        // Bot's silent `[PASS]` sentinel marker and any silenced/interrupted attempt.
        if (silencedAttemptId !== null && data.attemptId === silencedAttemptId) {
          streamInFlight = false
          const covered = plainSpeakableText(lastStreamRaw)
          if (covered) silencedCoverText = covered
          if (awaitingNewAttempt) {
            // Steered Turn 1 finished streaming: clear awaitingNewAttempt so an aborted
            // Turn 1 (with no settled message) never eats Turn 2, while silencedCoverText
            // still catches Turn 1's settled message if it arrives afterward.
            awaitingNewAttempt = false
            replySilenced = false
          }
          // When NOT awaiting a steered turn (e.g. user clicked Stop speaking), keep
          // replySilenced = true so the settled message of this interrupted turn is
          // consumed silently instead of replaying from sentence 0.
          flushAnnouncement()
          return
        }
        // Ignore a stale `phase:'end'` belonging to a different attempt than the currently
        // active one (e.g. an attempt started before Live voice opened, or an overlapped prior
        // attempt) so it never prematurely flushes or resets the active reply's splitter.
        if (incomingId !== null && activeAttemptId !== null && incomingId !== activeAttemptId) return
        const endedUnspoken = replySilenced || awaitingNewAttempt || turnTtsFailed || muted || suspendedByReadAloud || recordingUtterance || SILENT_SENTINEL.test(lastStreamRaw)
        const spokeDuringAttempt = !endedUnspoken && activeReplyTurn
        const wasEarlySettled = activeAttemptSettled
        if (spokeDuringAttempt) {
          pendingEndedFinish = false
          const tail = splitter.flush()
          const fullSpoken = splitter.spokenSoFar()
          const leftover = earlySettledEnd > 0 ? fullSpoken.slice(earlySettledEnd).trim() : fullSpoken
          streamedCoverText = leftover
          streamedCoverSeq = earlySettledEnd > 0 ? (leftover ? earlySettledSeq : null) : null
          earlySettledEnd = 0
          earlySettledSeq = null
          activeAttemptSettled = false
          activeReplyTurn = false
          splitter.reset()
          if (tail.length > 0) {
            const q = ensureQueue()
            if (q) for (const sentence of tail) q.enqueue(sentence)
          }
          if (speechQueue?.isActive()) {
            settleQueue(speechQueue)
          }
        } else {
          if (wasEarlySettled || endedUnspoken) {
            earlySettledEnd = 0
            earlySettledSeq = null
            activeAttemptSettled = false
            if (!recordingUtterance) {
              activeReplyTurn = false
              splitter.reset()
            }
          }
          if (pendingEndedFinish) {
            pendingEndedFinish = false
            if (speechQueue) settleQueue(speechQueue)
          }
        }
        streamInFlight = false
        // Decouple active-attempt lifecycle from settled multi-block dedup cover: once a
        // non-recording stream ends cleanly, clear activeAttemptId so a subsequent tool
        // step starting while TTS is still playing never calls stopPlayback() and cuts off
        // legitimate speech. Keep lastEndedAttempt so user barge-in before settlement can
        // still retire the attempt by ID.
        if (!recordingUtterance && (data.attemptId === undefined || data.attemptId === activeAttemptId)) {
          if (activeAttemptId !== null && (!wasEarlySettled || Boolean(streamedCoverText))) {
            const endMeta = {
              turn: Number.isInteger(data.turn) ? data.turn : activeAttemptMeta.turn,
              step: Number.isInteger(data.step) ? data.step : activeAttemptMeta.step,
            }
            lastEndedAttempt = { id: activeAttemptId, meta: endMeta, unspoken: endedUnspoken }
          }
          activeAttemptId = null
          activeAttemptMeta = { turn: null, step: null }
        }
        flushAnnouncement()
        return
      }
      if (data.phase !== undefined) return
      // Drop late cumulative chunks belonging to an already-silenced attempt.
      if (silencedAttemptId !== null && data.attemptId === silencedAttemptId) {
        if (data.text) lastStreamRaw = String(data.text)
        return
      }
      const distinctFromLastEnded = data.attemptId !== undefined
        && data.attemptId !== silencedAttemptId
        && activeAttemptId === null
        && lastEndedAttempt !== null
        && data.attemptId !== lastEndedAttempt.id
      // A distinct new attemptId unblocks a previously silenced / steered turn.
      if (
        data.attemptId !== undefined
        && data.attemptId !== silencedAttemptId
        && (awaitingNewAttempt || (activeAttemptId !== null && data.attemptId !== activeAttemptId) || distinctFromLastEnded)
      ) {
        if (activeAttemptId !== null && activeAttemptId !== data.attemptId) {
          if (activeAttemptSettled) {
            const fullSpoken = splitter.spokenSoFar()
            const leftover = earlySettledEnd > 0 ? fullSpoken.slice(earlySettledEnd).trim() : (streamedCoverText || plainSpeakableText(lastStreamRaw))
            recordEndedAttemptCover(activeAttemptId, leftover, activeAttemptMeta, { unspoken: false })
            if (speechQueue?.isActive?.()) pendingEndedFinish = true
          } else {
            retireAttempt(activeAttemptId, plainSpeakableText(lastStreamRaw), activeAttemptMeta)
            stopPlayback()
          }
        } else if (lastEndedAttempt !== null && lastEndedAttempt.id !== data.attemptId) {
          recordEndedAttemptCover(
            lastEndedAttempt.id,
            streamedCoverText || plainSpeakableText(lastStreamRaw),
            lastEndedAttempt.meta,
            { unspoken: lastEndedAttempt.unspoken === true },
          )
        }
        replySilenced = false
        silencedAttemptId = null
        silencedCoverText = ''
        clearZeroTextSilence()
        expectingSteerUserMessage = false
        awaitingNewAttempt = false
        turnTtsFailed = false
        activeAttemptId = data.attemptId
        activeAttemptMeta = {
          turn: Number.isInteger(data.turn) ? data.turn : null,
          step: Number.isInteger(data.step) ? data.step : null,
        }
        lastEndedAttempt = null
        activeReplyTurn = false
        activeAttemptSettled = false
        earlySettledEnd = 0
        earlySettledSeq = null
        lastStreamRaw = ''
        streamedCoverText = ''
        streamedCoverSeq = null
        splitter.reset()
      } else if (awaitingNewAttempt) {
        // Ignore stale chunks without a fresh attemptId while waiting for the steered turn.
        return
      }
      streamInFlight = true
      if (data.text) lastStreamRaw = String(data.text)
      if (replySilenced || turnTtsFailed || muted || suspendedByReadAloud || recordingUtterance || !data.text) return
      if (SILENT_SENTINEL.test(lastStreamRaw)) return
      if (!activeReplyTurn) {
        activeReplyTurn = true
        activeAttemptId = data.attemptId ?? activeAttemptId
        splitter.reset()
        spokenWindow = ''
      }
      const sentences = splitter.push(data.text, { cumulative: true })
      if (sentences.length > 0) {
        const q = ensureQueue()
        if (q) {
          for (const sentence of sentences) q.enqueue(sentence)
        }
      }
      return
    }
    if (event === 'message' && data.item?.kind === 'user') {
      const wasSteerCommit = expectingSteerUserMessage
      if (Number.isInteger(data.item.seq) && (lastUserMessageSeq === null || data.item.seq > lastUserMessageSeq)) {
        lastUserMessageSeq = data.item.seq
      }
      if (Number.isInteger(data.item.turn) && (lastUserMessageTurn === null || data.item.turn > lastUserMessageTurn)) {
        lastUserMessageTurn = data.item.turn
      }
      if (wasSteerCommit) {
        // Consume the steering turn's own committed user/message without clearing any
        // armed zero-text silence debt before the interrupted attempt settles.
        expectingSteerUserMessage = false
      } else {
        // A genuinely new user turn (after interrupt/mute, or a second user turn after an
        // earlier steer) expires any leftover zero-text silence debt.
        clearZeroTextSilence()
      }
      if (!streamInFlight) {
        if (replySilenced && wasSteerCommit) {
          // If a zero-text interrupted attempt lost streamInFlight via syncRunning(false)
          // before phase:'end', transfer suppression to one-shot pendingZeroTextSilence
          // before clearing replySilenced on the steer's own committed user/message.
          const hasSilencedCover = Boolean(
            silencedCoverText
            || (silencedAttemptId !== null && retiredAttempts.get(silencedAttemptId)?.cover),
          )
          if (!hasSilencedCover && !pendingZeroTextSilence) {
            armZeroTextSilence(silencedAttemptId)
          }
        }
        if (lastEndedAttempt !== null && (streamedCoverText || lastEndedAttempt.unspoken)) {
          recordEndedAttemptCover(
            lastEndedAttempt.id,
            streamedCoverText || (lastEndedAttempt.unspoken ? plainSpeakableText(lastStreamRaw) : ''),
            lastEndedAttempt.meta,
            {
              afterUserBoundary: true,
              userSeq: Number.isInteger(data.item.seq) ? data.item.seq : lastUserMessageSeq,
              unspoken: lastEndedAttempt.unspoken === true,
            },
          )
        }
        lastEndedAttempt = null
        streamedCoverText = ''
        streamedCoverSeq = null
        replySilenced = false
        awaitingNewAttempt = false
      }
      return
    }
    if (event === 'message' && data.item?.kind === 'bot') {
      const text = typeof data.item.text === 'string' ? data.item.text : ''
      const msgSeq = Number.isInteger(data.item.seq) ? data.item.seq : null
      const msgTurn = Number.isInteger(data.item.turn) ? data.item.turn : null
      const msgStep = Number.isInteger(data.item.step) ? data.item.step : null
      const itemAttemptId = data.item.attemptId ?? null
      if (msgSeq !== null && silencedMessageSeqs.has(msgSeq)) {
        // Suppress remaining blocks (block 1, 2, ...) of the same interrupted assistant message
        // WITHOUT disturbing any currently active newer streaming attempt.
        return
      }
      if (itemAttemptId !== null && retiredAttempts.has(itemAttemptId)) {
        if (msgSeq !== null) recordSilencedMessageSeq(msgSeq)
        retiredAttempts.delete(itemAttemptId)
        if (silencedAttemptId === itemAttemptId) {
          replySilenced = false
          awaitingNewAttempt = false
          clearZeroTextSilence()
          expectingSteerUserMessage = false
          silencedAttemptId = null
          silencedCoverText = ''
        }
        if (activeAttemptId === itemAttemptId) {
          streamInFlight = false
          lastStreamRaw = ''
          activeAttemptId = null
          activeAttemptMeta = { turn: null, step: null }
          activeReplyTurn = false
          activeAttemptSettled = false
          earlySettledEnd = 0
          earlySettledSeq = null
          splitter.reset()
        }
        return
      }
      const cleanPreview = text && !SILENT_SENTINEL.test(text) ? plainSpeakableText(text) : ''
      const canonicalPreview = canonicalSpoken(cleanPreview)
      // Never match a retired or prior-ended attempt against the currently active or just-streamed reply.
      const activeMetaConflicts = activeAttemptId !== null && (
        (msgTurn !== null && activeAttemptMeta.turn !== null && msgTurn !== activeAttemptMeta.turn)
        || (msgStep !== null && activeAttemptMeta.step !== null && msgStep !== activeAttemptMeta.step)
      )
      const activeClean = activeReplyTurn ? plainSpeakableText(lastStreamRaw) : ''
      const belongsToCurrent = Boolean(cleanPreview) && !activeMetaConflicts && (
        (Boolean(activeClean) && matchesRetiredCover(activeClean, cleanPreview))
        || (Boolean(canonicalPreview) && Boolean(streamedCoverText) && matchesRetiredCover(streamedCoverText, cleanPreview))
      )
      let matchedEndedId = itemAttemptId !== null && endedAttemptCovers.has(itemAttemptId) ? itemAttemptId : null
      if (matchedEndedId === null && itemAttemptId === null && !belongsToCurrent && endedAttemptCovers.size > 0) {
        const matchesActiveMeta = activeAttemptId !== null
          && activeAttemptMeta.turn !== null
          && msgTurn === activeAttemptMeta.turn
          && activeAttemptMeta.step !== null
          && msgStep === activeAttemptMeta.step
        if (!matchesActiveMeta) {
          for (const [endedId, ended] of endedAttemptCovers) {
            const turnConflict = msgTurn !== null && ended.turn !== null && msgTurn !== ended.turn
            const stepConflict = msgStep !== null && ended.step !== null && msgStep !== ended.step
            if (turnConflict || stepConflict) continue
            const metaMatch = msgTurn !== null && ended.turn !== null && msgTurn === ended.turn
              && msgStep !== null && ended.step !== null && msgStep === ended.step
            const coverMatch = Boolean(cleanPreview) && Boolean(ended.cover) && matchesRetiredCover(ended.cover, cleanPreview)
            if (ended.afterUserBoundary) {
              // Across a user-turn boundary, match an unattributed message when sequence or
              // turn metadata strictly proves it predates the boundary, OR on turnless/stepless
              // feeds when a substantive (>=12 char) recorded cover matches the delayed
              // settled message (feed.js strips attemptId via afterUserMessage on commit-after-user).
              const olderBySeq = msgSeq !== null && ended.userSeq !== null && msgSeq < ended.userSeq
              const olderByTurn = msgTurn !== null && ended.turn !== null && msgTurn === ended.turn
                && lastUserMessageTurn !== null && msgTurn < lastUserMessageTurn
              const longCoverMatch = coverMatch && ended.cover.length >= 12 && ended.turn === null && msgTurn === null
              if (!olderBySeq && !olderByTurn && !longCoverMatch) continue
            }
            if (metaMatch || coverMatch) {
              matchedEndedId = endedId
              break
            }
          }
        }
      }
      if (matchedEndedId !== null) {
        // Late settled message for a normally-ended prior attempt (not silenced): deduplicate
        // against its recorded spoken cover and speak only any unspoken tail WITHOUT disturbing
        // a newer active streaming attempt's speechQueue, splitter, or cover state.
        const endedEntry = endedAttemptCovers.get(matchedEndedId)
        if (endedEntry.unspoken) {
          endedEntry.cover = ''
          endedEntry.seq = msgSeq
          if (msgSeq !== null) recordSilencedMessageSeq(msgSeq)
          return
        }
        if (muted || suspendedByReadAloud || recordingUtterance || !text || SILENT_SENTINEL.test(text)) {
          if (endedEntry.seq === null || msgSeq === null || endedEntry.seq !== msgSeq) {
            endedAttemptCovers.delete(matchedEndedId)
          }
          return
        }
        const newerAttemptSpoke = activeReplyTurn || lastEndedAttempt !== null || Boolean(streamedCoverText)
        const newerAttemptActive = activeReplyTurn || streamInFlight || activeAttemptId !== null
        if (newerAttemptSpoke) {
          // A newer attempt has already begun speaking into speechQueue (or already finished):
          // consume this late settled message silently rather than splicing stale text behind
          // the newer reply or mutating the newer reply's queue/cycle state.
          endedEntry.unspoken = true
          endedEntry.cover = ''
          endedEntry.seq = msgSeq
          if (msgSeq !== null) recordSilencedMessageSeq(msgSeq)
          return
        }
        const cleanEnded = cleanPreview
        const canonicalEnded = canonicalPreview
        let endedRemaining = []
        if (
          canonicalEnded
          && endedEntry.cover
          && (endedEntry.seq === null || (msgSeq !== null && msgSeq === endedEntry.seq))
          && endedEntry.cover.includes(canonicalEnded)
        ) {
          const idx = endedEntry.cover.indexOf(canonicalEnded)
          const leftover = endedEntry.cover.slice(idx + canonicalEnded.length).trim()
          endedEntry.cover = leftover
          endedEntry.seq = msgSeq
          endedRemaining = []
        } else if (
          canonicalEnded
          && endedEntry.cover
          && (endedEntry.seq === null || (msgSeq !== null && msgSeq === endedEntry.seq))
          && canonicalEnded.startsWith(endedEntry.cover)
        ) {
          const tailToSpeak = extractUnspokenTail(endedEntry.cover, canonicalEnded)
          endedEntry.cover = ''
          endedEntry.seq = msgSeq
          if (tailToSpeak) endedRemaining = splitSpeech(tailToSpeak, 800)
        } else if (cleanEnded) {
          endedEntry.cover = ''
          endedEntry.seq = msgSeq
          endedRemaining = splitSpeech(cleanEnded, 800)
        }
        if (endedRemaining.length > 0) {
          const q = ensureQueue()
          if (q) {
            for (const sentence of endedRemaining) q.enqueue(sentence)
            // When a newer attempt has already started (phase:'start') and may stream onto
            // this shared speechQueue at any moment, do NOT overwrite activeMessageSeq, bump
            // queueCycle, or call q.finish() (which marks ended=true on the shared queue).
            if (!newerAttemptActive) {
              pendingEndedFinish = false
              if (msgSeq !== null) activeMessageSeq = msgSeq
              const ownCycle = ++queueCycle
              void q.finish().then((outcome) => {
                if (!active || outcome === 'aborted' || speechQueue !== q || ownCycle !== queueCycle || q.isActive() || q.isBusy()) return
                if (!recordingUtterance && (phase === 'speaking' || phase === 'thinking')) {
                  emitPhase(muted ? 'muted' : (getRunning?.() === true ? 'thinking' : 'listening'))
                }
              })
            } else {
              pendingEndedFinish = true
            }
          }
        }
        return
      }
      // Causality guard: if a bot message strictly predates the latest committed user
      // message in the session log while a prior attempt was retired/silenced, swallow it
      // even if the user/message commit cleared pendingZeroTextSilence first.
      if (
        !belongsToCurrent
        && msgSeq !== null
        && lastUserMessageSeq !== null
        && msgSeq < lastUserMessageSeq
        && (retiredAttempts.size > 0 || silencedAttemptId !== null)
      ) {
        recordSilencedMessageSeq(msgSeq)
        if (pendingZeroTextSilence) {
          clearZeroTextSilence()
          expectingSteerUserMessage = false
        }
        return
      }
      if (!belongsToCurrent && itemAttemptId === null && retiredAttempts.size > 0) {
        for (const [retiredId, retired] of retiredAttempts) {
          const retiredTurnMatch = msgTurn !== null && retired.turn !== null && msgTurn === retired.turn && (
            (lastUserMessageTurn !== null && msgTurn < lastUserMessageTurn)
            || (msgStep !== null && retired.step !== null && msgStep === retired.step)
          )
          if (retiredTurnMatch || (cleanPreview && matchesRetiredCover(retired.cover, cleanPreview))) {
            // Late settled message from a retired/interrupted attempt: swallow it without
            // disturbing any newer active Turn B; if it was the active silenced attempt,
            // release the silence latch so a subsequent non-streamed reply speaks cleanly.
            if (msgSeq !== null) recordSilencedMessageSeq(msgSeq)
            retiredAttempts.delete(retiredId)
            if (silencedAttemptId === retiredId) {
              replySilenced = false
              awaitingNewAttempt = false
              clearZeroTextSilence()
              expectingSteerUserMessage = false
              silencedAttemptId = null
              silencedCoverText = ''
              if (activeAttemptId === retiredId) {
                streamInFlight = false
                lastStreamRaw = ''
                activeAttemptId = null
                activeAttemptMeta = { turn: null, step: null }
                activeReplyTurn = false
                activeAttemptSettled = false
                earlySettledEnd = 0
                earlySettledSeq = null
                splitter.reset()
              }
              if (!recordingUtterance && (phase === 'thinking' || phase === 'speaking')) {
                emitPhase(muted ? 'muted' : (getRunning?.() === true ? 'thinking' : 'listening'))
              }
            }
            return
          }
        }
      }
      if (pendingZeroTextSilence) {
        // Release pendingZeroTextSilence on an unattributed bot message ONLY when explicit
        // (turn, step) provenance proves it is strictly newer than the retired zero-text
        // attempt. Never treat `msgSeq > steerUserMessageSeq` alone as proof on turnless or
        // stepless feeds, because feed.js strips attemptId via afterUserMessage when an
        // interrupted zero-text attempt's delayed settled message commits after user/message.
        const retiredTurn = pendingZeroTextMeta.turn
        const retiredStep = pendingZeroTextMeta.step
        const provablyNewer = retiredTurn !== null
          && msgTurn !== null
          && (
            msgTurn > retiredTurn
            || (
              msgTurn === retiredTurn
              && retiredStep !== null
              && msgStep !== null
              && msgStep > retiredStep
            )
          )
        if (provablyNewer) {
          clearZeroTextSilence()
          expectingSteerUserMessage = false
          replySilenced = false
          awaitingNewAttempt = false
          silencedAttemptId = null
          silencedCoverText = ''
        }
      }
      if (pendingZeroTextSilence && !belongsToCurrent && (itemAttemptId === null || itemAttemptId === silencedAttemptId)) {
        clearZeroTextSilence()
        expectingSteerUserMessage = false
        replySilenced = false
        awaitingNewAttempt = false
        if (msgSeq !== null) recordSilencedMessageSeq(msgSeq)
        silencedAttemptId = null
        silencedCoverText = ''
        streamInFlight = false
        lastStreamRaw = ''
        activeAttemptId = null
        activeReplyTurn = false
        activeAttemptSettled = false
        earlySettledEnd = 0
        earlySettledSeq = null
        splitter.reset()
        if (!recordingUtterance && (phase === 'thinking' || phase === 'speaking')) {
          emitPhase(muted ? 'muted' : (getRunning?.() === true ? 'thinking' : 'listening'))
        }
        return
      }
      if (
        activeAttemptId !== null
        && itemAttemptId !== null
        && itemAttemptId !== activeAttemptId
        && (streamInFlight || activeReplyTurn)
      ) {
        // Delayed settled message from an unrecognized/pre-mount attempt while a newer
        // attempt is actively streaming: ignore without resetting active streaming state.
        return
      }
      const wasStreamInFlight = streamInFlight
      const prevStreamRaw = lastStreamRaw
      clearZeroTextSilence()
      streamInFlight = false
      lastStreamRaw = ''
      const silencedMeta = silencedAttemptId !== null ? retiredAttempts.get(silencedAttemptId) : null
      const strictlyNewerThanSilenced = itemAttemptId === null
        && silencedMeta !== null
        && silencedMeta !== undefined
        && silencedMeta.turn !== null
        && msgTurn !== null
        && (
          msgTurn > silencedMeta.turn
          || (msgTurn === silencedMeta.turn && silencedMeta.step !== null && msgStep !== null && msgStep > silencedMeta.step)
        )
      const matchesSilencedAttempt = (itemAttemptId === null && !strictlyNewerThanSilenced) || itemAttemptId === silencedAttemptId
      if (awaitingNewAttempt) {
        if (matchesSilencedAttempt) {
          // Consume the settled message of the interrupted Turn 1 silently without
          // prematurely dropping phase out of 'thinking', keeping silencedAttemptId
          // and silencedMessageSeq intact so remaining blocks stay suppressed.
          awaitingNewAttempt = false
          replySilenced = false
          if (msgSeq !== null) recordSilencedMessageSeq(msgSeq)
          silencedCoverText = ''
          activeAttemptId = null
          activeReplyTurn = false
          streamedCoverText = ''
          splitter.reset()
          return
        }
        awaitingNewAttempt = false
        replySilenced = false
        silencedAttemptId = null
        silencedCoverText = ''
      }
      if (replySilenced) {
        if (matchesSilencedAttempt) {
          replySilenced = false
          if (msgSeq !== null) recordSilencedMessageSeq(msgSeq)
          silencedCoverText = ''
          activeAttemptId = null
          activeReplyTurn = false
          streamedCoverText = ''
          splitter.reset()
          if (!recordingUtterance && (phase === 'thinking' || phase === 'speaking')) emitPhase(muted ? 'muted' : 'listening')
          return
        }
        replySilenced = false
        silencedAttemptId = null
        silencedCoverText = ''
      }
      if (turnTtsFailed) {
        // Streaming TTS already failed and notified once for this reply. Match against the
        // failed attempt's ID (activeAttemptId or lastEndedAttempt.id after phase:'end')
        // so a distinct non-streamed attemptId is never swallowed by an earlier TTS failure.
        const failedAttemptId = activeAttemptId ?? lastEndedAttempt?.id ?? null
        const sameFailedAttempt = itemAttemptId === null || (failedAttemptId !== null && itemAttemptId === failedAttemptId)
        turnTtsFailed = false
        if (sameFailedAttempt) {
          if (failedAttemptId !== null && lastEndedAttempt?.id === failedAttemptId) lastEndedAttempt = null
          activeAttemptId = null
          activeAttemptMeta = { turn: null, step: null }
          activeReplyTurn = false
          activeAttemptSettled = false
          earlySettledEnd = 0
          earlySettledSeq = null
          splitter.reset()
          if (!recordingUtterance && (phase === 'thinking' || phase === 'speaking')) emitPhase(muted ? 'muted' : 'listening')
          return
        }
      }
      if (muted || suspendedByReadAloud || recordingUtterance) {
        activeAttemptId = null
        activeAttemptMeta = { turn: null, step: null }
        activeReplyTurn = false
        activeAttemptSettled = false
        earlySettledEnd = 0
        earlySettledSeq = null
        splitter.reset()
        return
      }
      if (!text || SILENT_SENTINEL.test(text)) {
        activeAttemptId = null
        activeAttemptMeta = { turn: null, step: null }
        activeReplyTurn = false
        activeAttemptSettled = false
        earlySettledEnd = 0
        earlySettledSeq = null
        splitter.reset()
        if (phase === 'thinking') emitPhase('listening')
        return
      }
      const cleanBlock = plainSpeakableText(text)
      const canonicalBlock = canonicalSpoken(cleanBlock)
      if (
        silencedCoverText
        && (itemAttemptId === null || itemAttemptId === silencedAttemptId)
        && cleanBlock
        && matchesRetiredCover(silencedCoverText, cleanBlock)
      ) {
        // Late settled message belonging to the silenced/interrupted Turn 1 after stream end.
        if (msgSeq !== null) recordSilencedMessageSeq(msgSeq)
        silencedCoverText = ''
        splitter.reset()
        return
      }
      // Keep retiredAttempts intact (bounded to 32 entries and deleted on settled match)
      // so a late Turn A settled message arriving AFTER Turn B settles is still suppressed.
      // Only clear short (<12 char) fallback covers on unrelated settled turns so an old
      // aborted short token never collides with a later brief reply.
      for (const [id, retired] of retiredAttempts) {
        if (retired?.cover && retired.cover.length < 12) {
          retiredAttempts.set(id, { ...retired, cover: '' })
        }
      }
      let remaining = []
      lastEndedAttempt = null
      if (activeReplyTurn) {
        const priorSpoken = splitter.spokenSoFar()
        const sameEarlySeq = earlySettledSeq === null || msgSeq === null || msgSeq === earlySettledSeq
        const availablePrior = earlySettledEnd > 0 && sameEarlySeq ? priorSpoken.slice(earlySettledEnd) : priorSpoken
        if (canonicalBlock && availablePrior && availablePrior.includes(canonicalBlock)) {
          const idx = availablePrior.indexOf(canonicalBlock)
          const consumedEnd = (earlySettledEnd > 0 && sameEarlySeq ? earlySettledEnd : 0) + idx + canonicalBlock.length
          if (wasStreamInFlight && (itemAttemptId === null || activeAttemptId === null || itemAttemptId === activeAttemptId)) {
            // Stream has not emitted phase:'end' yet: restore streamInFlight + lastStreamRaw
            // and keep splitter + activeReplyTurn intact so any subsequent cumulative chunk
            // or SSE replay for this attemptId diffs cleanly without replaying sentence 0,
            // while marking activeAttemptSettled so a following tool step never calls stopPlayback().
            streamInFlight = true
            lastStreamRaw = prevStreamRaw
            earlySettledEnd = consumedEnd
            earlySettledSeq = msgSeq ?? earlySettledSeq
            activeAttemptSettled = true
            if (msgSeq !== null) activeMessageSeq = msgSeq
            return
          }
          const leftover = priorSpoken.slice(consumedEnd).trim()
          streamedCoverText = leftover
          streamedCoverSeq = leftover && msgSeq !== null ? msgSeq : null
          earlySettledEnd = 0
          earlySettledSeq = null
          activeAttemptSettled = false
          activeReplyTurn = false
          activeAttemptId = null
          activeAttemptMeta = { turn: null, step: null }
          splitter.reset()
        } else {
          // When flushing a subsequent block of an early-settled multi-block message before
          // phase:'end', preserve the cumulative baseline instead of replacing it with only
          // the new block so subsequent cumulative stream chunks or SSE replays never replay
          // Block 0.
          const settledPrefix = earlySettledEnd > 0 && sameEarlySeq ? priorSpoken.slice(0, earlySettledEnd).trim() : ''
          const flushInput = settledPrefix ? `${settledPrefix} ${text}` : text
          remaining = splitter.flush(flushInput)
          if (wasStreamInFlight && (itemAttemptId === null || activeAttemptId === null || itemAttemptId === activeAttemptId)) {
            // Settled assistant/message arrived before phase:'end' with a held-back trailing
            // sentence (e.g. period without trailing space): enqueue the flushed tail while
            // keeping streamInFlight/activeAttemptId/activeReplyTurn/splitter intact so late
            // chunks or SSE replay never replay sentence 0 and phase:'end' settles cleanly
            // without leaving stale streamedCoverText behind.
            streamInFlight = true
            lastStreamRaw = prevStreamRaw
            earlySettledEnd = splitter.spokenSoFar().length
            earlySettledSeq = msgSeq ?? earlySettledSeq
            activeAttemptSettled = true
            streamedCoverText = ''
            streamedCoverSeq = null
            if (msgSeq !== null) activeMessageSeq = msgSeq
            if (remaining.length > 0) {
              const q = ensureQueue()
              if (q) for (const sentence of remaining) q.enqueue(sentence)
            }
            return
          }
          streamedCoverText = ''
          streamedCoverSeq = null
          earlySettledEnd = 0
          earlySettledSeq = null
          activeAttemptSettled = false
          activeReplyTurn = false
          activeAttemptId = null
          activeAttemptMeta = { turn: null, step: null }
          splitter.reset()
        }
      } else if (
        canonicalBlock
        && streamedCoverText
        && (streamedCoverSeq === null || (msgSeq !== null && msgSeq === streamedCoverSeq))
        && streamedCoverText.includes(canonicalBlock)
      ) {
        // Already spoken in full by the streaming path (scoped to this single settled message).
        // Advance streamedCoverText past this block so subsequent blocks in the same multi-block
        // turn align cleanly against the remaining streamed cover prefix.
        const idx = streamedCoverText.indexOf(canonicalBlock)
        const leftover = streamedCoverText.slice(idx + canonicalBlock.length).trim()
        streamedCoverText = leftover
        streamedCoverSeq = leftover && msgSeq !== null ? msgSeq : null
        activeAttemptId = null
        activeAttemptMeta = { turn: null, step: null }
        remaining = []
      } else if (
        canonicalBlock
        && streamedCoverText
        && (streamedCoverSeq === null || (msgSeq !== null && msgSeq === streamedCoverSeq))
        && canonicalBlock.startsWith(streamedCoverText)
      ) {
        // Partial stream ended early before full settled text arrived: speak only the unspoken
        // suffix on a clean boundary; if cut mid-word (e.g. "suc" / "ceeded."), back up to the
        // start of the interrupted sentence so TTS never speaks a broken word fragment.
        const tailToSpeak = extractUnspokenTail(streamedCoverText, canonicalBlock)
        streamedCoverText = ''
        streamedCoverSeq = null
        activeAttemptId = null
        if (tailToSpeak) {
          splitter.reset()
          remaining = splitter.flush(tailToSpeak)
          splitter.reset()
        }
      } else if (cleanBlock) {
        // Non-streamed / missed-stream fallback: clear any prior stream cover and reset
        // splitter per block so block 2+ in a multi-block turn are never dropped.
        streamedCoverText = ''
        streamedCoverSeq = null
        activeAttemptId = null
        splitter.reset()
        remaining = splitter.flush(cleanBlock)
        splitter.reset()
      }
      if (remaining.length > 0) {
        const q = ensureQueue()
        if (q) {
          if (msgSeq !== null) activeMessageSeq = msgSeq
          for (const sentence of remaining) q.enqueue(sentence)
          settleQueue(q)
          return
        }
      } else if (speechQueue?.isActive()) {
        if (msgSeq !== null) activeMessageSeq = msgSeq
        settleQueue(speechQueue)
        return
      }
      if (phase === 'thinking' && getRunning?.() !== true) emitPhase(muted ? 'muted' : 'listening')
      flushAnnouncement()
    }
  }

  const finishRecordedUtterance = async ({ fromBargeIn = false, triggeredAt = null, endedAt = null } = {}) => {
    if (!active || !capture) return
    if (asrMode !== 'openai' && (!speech || !catalog)) return
    if (asrMode === 'openai' && typeof actions?.transcribeVoice !== 'function') return
    const own = turnGen
    const maxSec = asrMode === 'openai' ? 115 : Math.max(1, (catalog.maxDurationSeconds ?? 120) - 1)
    const wave = capture.finishUtterance(maxSec)
    if (isPtt()) capture.setMuted(true)
    if (!wave || !active || own !== turnGen) {
      if (active && own === turnGen && !recordingUtterance && !(speechQueue?.isPlaying?.() || phase === 'speaking')) {
        emitPhase(muted ? 'muted' : (getRunning?.() === true ? 'thinking' : 'listening'))
        flushAnnouncement()
        armCoverlessGraceIfIdle()
      }
      return
    }
    if (!recordingUtterance) emitPhase('transcribing')
    const ctl = new AbortController()
    activeTranscribes.add(ctl)
    const opts = speechOptions()
    const transcribePromise = asrMode === 'openai'
      ? transcribeOpenAiWave(actions.transcribeVoice, wave, ctl.signal)
      : transcribeWave(speech, catalog, wave, ctl.signal, opts)
    // Attach no-op catch handler immediately so a rejected transcribePromise never triggers
    // an unhandledRejection before submitChain awaits it.
    transcribePromise.catch(() => {})
    // Serialize submission strictly in utterance order even when the user starts speaking
    // the next utterance while the previous one is still transcribing.
    submitChain = submitChain.then(async () => {
      try {
        const text = await transcribePromise
        if (!active || own !== turnGen || ctl.signal.aborted) return
        if (text) {
          await submitSpoken(text, { fromBargeIn, triggeredAt, endedAt })
        } else if (!recordingUtterance && activeTranscribes.size <= 1 && !(speechQueue?.isPlaying?.() || phase === 'speaking')) {
          emitPhase(muted ? 'muted' : (getRunning?.() === true ? 'thinking' : 'listening'))
          flushAnnouncement()
          armCoverlessGraceIfIdle()
        }
      } catch (error) {
        if (!active || own !== turnGen || ctl.signal.aborted) return
        const kind = error?.kind
        const detail = typeof error?.message === 'string' && error.message.trim() !== '' ? error.message.trim() : ''
        const noteText = kind === 'too-long'
          ? 'That was too long to recognize'
          : ((error?.code === 'bot/unavailable' || error?.code === 'bot/refused' || (asrMode === 'openai' && detail !== '')) && detail !== ''
              ? detail
              : "Couldn't reach the speech service")
        onNote?.(noteText)
        if (!recordingUtterance && activeTranscribes.size <= 1 && !(speechQueue?.isPlaying?.() || phase === 'speaking')) {
          emitPhase(muted ? 'muted' : (getRunning?.() === true ? 'thinking' : 'listening'))
          flushAnnouncement()
          armCoverlessGraceIfIdle()
        }
      } finally {
        activeTranscribes.delete(ctl)
      }
    })
    await submitChain
  }

  const stepVad = (rawLevel, now) => {
    if (!active || !capture) return
    const limitMs = Math.max(2000, ((catalog?.maxDurationSeconds ?? 120) - 1) * 1000)
    if (getInputMode?.() === 'ptt') {
      if (recordingUtterance && utteranceStart > 0 && now - utteranceStart >= limitMs) {
        bargeActive = false
        recordingUtterance = false
        void finishRecordedUtterance({ fromBargeIn: false })
      }
      return
    }
    // Drive VAD & max-duration enforcement directly from audio frames (never rAF) so
    // hands-free voice stays live and utterance buffers never grow unbounded when backgrounded.
    if (!muted && !suspendedByReadAloud && (recordingUtterance || phase === 'listening' || phase === 'hearing' || phase === 'speaking' || phase === 'thinking' || phase === 'transcribing')) {
      const state = vad.step(rawLevel, now, { speaking: phase === 'speaking' && !recordingUtterance })
      if (state === 'barge-in') {
        bargeActive = true
        recordingUtterance = true
        utteranceStart = now
        stopPlayback({ silenceCurrent: true, at: now })
        capture.beginUtterance()
        emitPhase('hearing')
      } else if (state === 'speech') {
        if (!recordingUtterance && (phase === 'listening' || phase === 'thinking' || phase === 'transcribing')) {
          // Stop any active or queued local TTS immediately so mid-work audio is clean,
          // without permanently retiring/silencing an in-flight stream until ASR produces
          // real speech (submitSpoken handles silencing on non-empty user speech).
          bargeActive = false
          recordingUtterance = true
          utteranceStart = now
          stopPlayback({ silenceCurrent: false, preserveTurn: true, at: now })
          capture.beginUtterance()
          emitPhase('hearing')
        } else if (recordingUtterance && now - utteranceStart >= limitMs) {
          const wasBarge = bargeActive
          const startedAt = utteranceStart
          const endedAt = vad.lastSpeechAt() || now
          bargeActive = false
          recordingUtterance = false
          vad.reset()
          void finishRecordedUtterance({ fromBargeIn: wasBarge, triggeredAt: startedAt, endedAt })
        }
      } else if (state === 'done' && recordingUtterance) {
        const wasBarge = bargeActive
        const startedAt = utteranceStart
        const endedAt = vad.lastSpeechAt() || now
        bargeActive = false
        recordingUtterance = false
        void finishRecordedUtterance({ fromBargeIn: wasBarge, triggeredAt: startedAt, endedAt })
      }
    }
  }

  const startLevelMeter = () => {
    let smooth = 0
    const tick = () => {
      if (!active || !capture) return
      smooth = smooth * 0.78 + capture.level() * 0.22
      onLevel?.(Math.round(smooth * 100) / 100)
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
  }

  const bindStream = () => {
    streamOff?.()
    streamOff = typeof actions?.watchStream === 'function'
      ? actions.watchStream(sessionId, handleStreamEvent)
      : null
  }

  const startBrowserFallback = () => {
    const Api = speechApi()
    if (!Api || isDesktopShell()) {
      emitPhase('unsupported')
      return
    }
    const ptt = isPtt()
    const rec = new Api()
    rec.lang = navigator.language || 'zh-CN'
    rec.interimResults = true
    rec.continuous = true
    rec.onresult = (event) => {
      if (!active || muted || suspendedByReadAloud) return
      const own = turnGen
      if (isPtt()) {
        if (!browserPttHolding && !browserPttPendingSubmit) return
        let interim = ''
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          const res = event.results[i]
          const text = String(res[0]?.transcript ?? '').trim()
          if (!text) continue
          if (res.isFinal) browserPttFinals.push(text)
          else interim += (interim ? ' ' : '') + text
        }
        const preview = [...browserPttFinals, interim].filter(Boolean).join(' ').trim()
        if (preview) onCaption?.({ role: 'user', text: preview })
        return
      }
      let interim = ''
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const res = event.results[i]
        const text = res[0]?.transcript ?? ''
        if (res.isFinal) {
          const hadBargeIn = browserBargeIn
          const fromBargeIn = hadBargeIn || phase === 'speaking'
          const endedAt = nowMs()
          const triggeredAt = browserUtteranceAt || endedAt
          browserBargeIn = false
          browserUtteranceAt = 0
          const cleanText = text.trim()
          if (phase === 'speaking' && cleanText && (hadBargeIn || !isLikelyEcho(cleanText, spokenWindow))) {
            stopPlayback({ silenceCurrent: true, at: endedAt })
            emitPhase('transcribing')
          }
          const token = {}
          activeBrowserSubmits.add(token)
          submitChain = submitChain.then(async () => {
            try {
              if (!active || own !== turnGen || !activeBrowserSubmits.has(token)) return
              await submitSpoken(text, { fromBargeIn, triggeredAt, endedAt })
            } finally {
              activeBrowserSubmits.delete(token)
            }
          }).catch(() => {})
        } else {
          interim += text
        }
      }
      if (interim.trim()) {
        if (!browserUtteranceAt) browserUtteranceAt = nowMs()
        if (phase === 'speaking') {
          browserBargeIn = true
          stopPlayback({ silenceCurrent: true, at: browserUtteranceAt })
        }
        onCaption?.({ role: 'user', text: interim.trim() })
        emitPhase('hearing')
      }
    }
    rec.onerror = (event) => {
      if (!active) return
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed' || event.error === 'audio-capture') {
        try { rec.abort() } catch {}
        if (browserRec === rec) browserRec = null
        browserBargeIn = false
        browserUtteranceAt = 0
        browserPttHolding = false
        browserPttPendingSubmit = false
        browserPttFinals = []
        muted = true
        onNote?.('Microphone access is blocked')
        emitPhase('muted')
      }
    }
    rec.onend = () => {
      browserBargeIn = false
      browserUtteranceAt = 0
      if (isPtt()) {
        // Browser may end recognition during a brief mid-hold pause: keep listening while held.
        if (browserPttHolding && active && !muted && !suspendedByReadAloud && browserRec === rec) {
          try { rec.start() } catch { browserPttHolding = false }
          return
        }
        const shouldSubmit = browserPttPendingSubmit
        const combined = browserPttFinals.join(' ').trim()
        browserPttPendingSubmit = false
        browserPttFinals = []
        if (shouldSubmit && combined && active && !muted && !suspendedByReadAloud) {
          void submitSpoken(combined, { fromBargeIn: false })
          return
        }
        if (active && !muted && !suspendedByReadAloud && (phase === 'hearing' || phase === 'transcribing')) {
          emitPhase(getRunning?.() === true ? 'thinking' : 'listening')
          flushAnnouncement()
          armCoverlessGraceIfIdle()
        }
        return
      }
      if (active && !muted && !suspendedByReadAloud && browserRec === rec) {
        if (phase === 'hearing' && activeBrowserSubmits.size === 0 && speechQueue?.isPlaying?.() !== true) {
          emitPhase(getRunning?.() === true ? 'thinking' : 'listening')
          flushAnnouncement()
          armCoverlessGraceIfIdle()
        }
        try { rec.start() } catch {}
      }
    }
    browserRec = rec
    try {
      if (!muted && !suspendedByReadAloud && !ptt) {
        rec.start()
      }
      bindStream()
      emitPhase(muted ? 'muted' : 'listening')
      if (!muted) flushAnnouncement()
    } catch {
      browserRec = null
      emitPhase('unsupported')
    }
  }

  const start = async ({ ignoreInitialMuted = false } = {}) => {
    const ownStart = ++startGen
    active = true
    muted = !ignoreInitialMuted && getInitialMuted?.() === true
    suspendedByReadAloud = false
    turnGen += 1
    replySilenced = false
    awaitingNewAttempt = false
    streamInFlight = false
    activeAttemptId = null
    activeAttemptMeta = { turn: null, step: null }
    lastEndedAttempt = null
    silencedAttemptId = null
    retiredAttempts.clear()
    endedAttemptCovers.clear()
    lastUserMessageSeq = null
    lastUserMessageTurn = null
    expectingSteerUserMessage = false
    activeMessageSeq = null
    silencedMessageSeqs.clear()
    silencedCoverText = ''
    clearZeroTextSilence()
    activeAttemptSettled = false
    earlySettledEnd = 0
    earlySettledSeq = null
    spokenWindow = ''
    lastSpokeAt = 0
    utteranceStart = 0
    bargeActive = false
    turnTtsFailed = false
    lastStreamRaw = ''
    streamedCoverText = ''
    streamedCoverSeq = null
    // Idempotent restart: always tear down any previous capture/stream before starting.
    teardownIO()
    stopPlayback()
    if (muted) {
      // Defer microphone acquisition / SpeechRecognition until the user explicitly unmutes.
      emitPhase('muted')
      return
    }
    emitPhase('connecting')
    speechController.claimLive(liveAudioOwner)
    const configuredAsr = getPrefs?.()?.voice?.asrEngine ?? 'auto'
    if (configuredAsr === 'openai' && typeof actions?.transcribeVoice === 'function') {
      try {
        if (typeof actions?.voiceStatus === 'function') {
          const st = await Promise.resolve(actions.voiceStatus()).catch(() => null)
          if (!active || ownStart !== startGen) return
          if (st?.asr?.openai && st.asr.openai.configured !== true) {
            muted = true
            onNote?.(st.asr.openai.reason || 'OpenAI API key is not configured under Settings → Models')
            emitPhase('muted')
            return
          }
        }
        asrMode = 'openai'
        speech = null
        catalog = { maxDurationSeconds: 120, maxAudioBytes: 8 * 1024 * 1024 }
        const opened = await openLiveAudioCapture({
          preRollMs: isPtt() ? 0 : 300,
          maxUtteranceSeconds: 115,
          onLevel: (rawLevel, now) => stepVad(rawLevel, now),
        })
        if (!active || ownStart !== startGen) { opened.close(); return }
        capture = opened
        if (muted || suspendedByReadAloud || isPtt()) capture.setMuted(true)
        bindStream()
        emitPhase(muted ? 'muted' : 'listening')
        if (!muted) flushAnnouncement()
        startLevelMeter()
        return
      } catch (error) {
        if (!active || ownStart !== startGen) return
        const kind = error?.kind
        muted = true
        onNote?.(kind === 'blocked' ? 'Microphone access is blocked' : "Couldn't open the microphone")
        emitPhase('muted')
        return
      }
    }
    asrMode = 'speech'
    speech = typeof actions?.speech === 'function' ? actions.speech() : undefined
    if (speech) {
      try {
        const res = await speechCatalog(speech, speechOptions())
        if (!active || ownStart !== startGen) return
        catalog = res.catalog
        if (!res.usable) {
          emitPhase('setup')
          onSetupNeeded?.(res.catalog)
          return
        }
        const maxUtteranceSeconds = Math.max(2, (catalog?.maxDurationSeconds ?? 120) - 1)
        const opened = await openLiveAudioCapture({
          preRollMs: isPtt() ? 0 : 300,
          maxUtteranceSeconds,
          onLevel: (rawLevel, now) => stepVad(rawLevel, now),
        })
        if (!active || ownStart !== startGen) { opened.close(); return }
        capture = opened
        if (muted || suspendedByReadAloud || isPtt()) capture.setMuted(true)
        bindStream()
        emitPhase(muted ? 'muted' : 'listening')
        if (!muted) flushAnnouncement()
        startLevelMeter()
        return
      } catch (error) {
        if (!active || ownStart !== startGen) return
        const kind = error?.kind
        if (kind === 'blocked') {
          muted = true
          onNote?.('Microphone access is blocked')
          emitPhase('muted')
          return
        }
        if (kind === 'failed' || kind === 'unavailable') {
          muted = true
          onNote?.("Couldn't open the microphone")
          emitPhase('muted')
          return
        }
        emitPhase('setup')
        onSetupNeeded?.(catalog)
        return
      }
    }
    if (configuredAsr === 'local') {
      emitPhase('setup')
      onSetupNeeded?.(null)
      return
    }
    startBrowserFallback()
  }

  return {
    kind: 'cascade',
    start,
    syncRunning(isRunning) {
      if (!active) return
      if (isRunning) {
        sawRunning = true
        return
      }
      // Recover out of 'thinking' or idle-'speaking' when a turn fails, is stopped,
      // or aborts without a final settled message event.
      const queueBusy = speechQueue?.isBusy?.() === true
      if (speechQueue && !queueBusy) {
        const prev = speechQueue
        speechQueue = null
        prev.stop()
      }
      if (sawRunning && !recordingUtterance && !queueBusy) {
        sawRunning = false
        // Preserve silencedAttemptId, silencedCoverText, and live activeReplyTurn so
        // trailing settled messages from an interrupted or streaming turn are never
        // replayed if running flips false right before message delivery.
        if (replySilenced) {
          streamInFlight = false
          activeReplyTurn = false
          // Only clear replySilenced when silencedCoverText (or the retired attempt's cover)
          // can still identify the interrupted turn's trailing settled message; zero-text
          // interrupted turns must stay silenced across running=false until their settled
          // message, a new user message, or a fresh attemptId arrives.
          const hasSilencedCover = Boolean(
            silencedCoverText
            || (silencedAttemptId !== null && retiredAttempts.get(silencedAttemptId)?.cover),
          )
          if (hasSilencedCover) {
            replySilenced = false
            clearZeroTextSilence()
          } else {
            // Bound coverless zero-text silence after running=false so an aborted attempt
            // that never commits a settled message cannot permanently swallow future replies.
            scheduleZeroTextGrace()
          }
          awaitingNewAttempt = false
        } else if (!streamInFlight) {
          awaitingNewAttempt = false
          if (pendingZeroTextSilence) {
            const hasSilencedCover = Boolean(
              silencedCoverText
              || (silencedAttemptId !== null && retiredAttempts.get(silencedAttemptId)?.cover),
            )
            if (!hasSilencedCover) scheduleZeroTextGrace()
          }
        }
        if (phase === 'thinking' || phase === 'speaking') {
          emitPhase(muted ? 'muted' : 'listening')
        }
        flushAnnouncement()
      }
      armCoverlessGraceIfIdle()
      sawRunning = false
    },
    mute() {
      muted = true
      turnGen += 1
      browserBargeIn = false
      browserUtteranceAt = 0
      browserPttHolding = false
      browserPttPendingSubmit = false
      browserPttFinals = []
      recordingUtterance = false
      for (const ctl of activeTranscribes) ctl.abort()
      activeTranscribes.clear()
      capture?.setMuted(true)
      vad.reset()
      try { browserRec?.stop() } catch {}
      stopPlayback({ silenceCurrent: true })
      emitPhase('muted')
      onLevel?.(0)
    },
    unmute() {
      if (!active) return
      // If capture/recognizer never started or was torn down after an error, restart cleanly
      // rather than falsely reporting 'listening' with no input channel.
      if (!capture && !browserRec) {
        void start({ ignoreInitialMuted: true })
        return
      }
      muted = false
      suspendedByReadAloud = false
      speechController.claimLive(liveAudioOwner)
      if (!isPtt()) capture?.setMuted(false)
      vad.reset()
      if (browserRec && !isPtt()) {
        try { browserRec.start() } catch { void start({ ignoreInitialMuted: true }); return }
      }
      emitPhase(getRunning?.() === true ? 'thinking' : 'listening')
      flushAnnouncement()
    },
    interrupt() {
      stopPlayback({ silenceCurrent: true })
      if (active && phase === 'speaking') emitPhase(muted ? 'muted' : 'listening')
    },
    beginPushToTalk() {
      if (!active || muted || suspendedByReadAloud) return false
      if (!capture && browserRec) {
        if (browserPttHolding) return false
        browserPttFinals = []
        browserPttPendingSubmit = false
        browserPttHolding = true
        stopPlayback({ silenceCurrent: true })
        try {
          browserRec.start()
          emitPhase('hearing')
          return true
        } catch {
          browserPttHolding = false
          return false
        }
      }
      if (!capture) return false
      if (recordingUtterance) return false
      bargeActive = false
      recordingUtterance = true
      utteranceStart = typeof performance !== 'undefined' ? performance.now() : Date.now()
      stopPlayback({ silenceCurrent: true })
      capture.setMuted(false)
      capture.beginUtterance()
      emitPhase('hearing')
      return true
    },
    endPushToTalk() {
      if (!active) return
      if (browserPttHolding && browserRec) {
        browserPttHolding = false
        browserPttPendingSubmit = true
        try { browserRec.stop() } catch {}
        emitPhase('transcribing')
        return
      }
      if (!recordingUtterance) return
      bargeActive = false
      recordingUtterance = false
      void finishRecordedUtterance({ fromBargeIn: false })
    },
    notifyWorkEvent(summary) {
      const clean = plainSpeakableText(summary)
      if (!clean || !active) return
      pendingAnnounce.push(clean)
      if (pendingAnnounce.length > 4) pendingAnnounce.shift()
      flushAnnouncement()
    },
    stop() {
      active = false
      suspendedByReadAloud = false
      startGen += 1
      turnGen += 1
      teardownIO()
      stopPlayback()
      speechController.releaseLive(liveAudioOwner)
      pendingAnnounce = []
      lastUserMessageSeq = null
      lastUserMessageTurn = null
      expectingSteerUserMessage = false
      silencedMessageSeqs.clear()
      clearZeroTextSilence()
      activeAttemptSettled = false
      earlySettledEnd = 0
      earlySettledSeq = null
      activeAttemptMeta = { turn: null, step: null }
      lastEndedAttempt = null
      endedAttemptCovers.clear()
      onLevel?.(0)
      emitPhase('idle')
    },
  }
}
