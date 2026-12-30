// Native Realtime LiveSession front-end (OpenAI Realtime via WebRTC or Host WS
// proxy relay, and Gemini Live via Host WS proxy relay or constrained WebSocket).
// Keeps permanent API keys strictly on the host and delegates all real work
// (code, terminal, browser, CLI, memory) to DS Bot via 5 bridge tools.
import { base64Of } from '../speech.js'
import { bytesOf, speechController } from '../speech-playback.js'
import { decodePcm16ToFloat32, openLiveAudioCapture } from './audio-engine.js'
import { buildLiveContextPayload } from './context-collector.js'

const GEMINI_LIVE_WS = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained'
const OPENAI_REALTIME_URL = 'https://api.openai.com/v1/realtime'
const OPENAI_REALTIME_CALLS_URL = 'https://api.openai.com/v1/realtime/calls'
const DEFAULT_CONNECT_TIMEOUT_MS = 12_000
const DEFAULT_DISCONNECT_GRACE_MS = 4_000
const isDesktopShell = () => {
  const scope = typeof window === 'undefined' ? globalThis : window
  return Boolean(scope?.dsBotApp ?? scope?.dshDesktop ?? globalThis.dsBotApp ?? globalThis.dshDesktop)
}

export const REALTIME_BRIDGE_TOOLS = Object.freeze([
  {
    name: 'dispatch_work',
    description: 'Send a concrete task or request to the Bot so it executes tools, edits code, runs commands, or uses the browser in the main chat.',
    parameters: {
      type: 'object',
      properties: { instruction: { type: 'string', description: 'Clear instruction for the Bot to execute.' } },
      required: ['instruction'],
    },
  },
  {
    name: 'steer_current_work',
    description: 'Steer or redirect work the Bot is currently executing.',
    parameters: {
      type: 'object',
      properties: { instruction: { type: 'string', description: 'Correction or updated direction.' } },
      required: ['instruction'],
    },
  },
  {
    name: 'stop_current_work',
    description: 'Stop or cancel the Bot work currently running in the main chat.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'read_work_status',
    description: 'Read the Bot current running status, pending approvals or questions, and latest reply summary.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'read_workspace_context',
    description: 'Read the currently open file, browser URL, or highlighted text in the user workspace when workspace context sharing is enabled.',
    parameters: { type: 'object', properties: {} },
  },
])

async function decodeWsPayload(data) {
  if (typeof data === 'string') return data
  if (typeof Blob !== 'undefined' && data instanceof Blob) return data.text()
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data))
  if (ArrayBuffer.isView(data)) return new TextDecoder().decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
  return ''
}

function buildSameOriginWsUrl(relayPath, ticket) {
  const loc = typeof window !== 'undefined' ? window.location : globalThis.location
  const protocol = loc?.protocol === 'https:' ? 'wss:' : 'ws:'
  const host = loc?.host || '127.0.0.1'
  return `${protocol}//${host}${relayPath}?ticket=${encodeURIComponent(ticket)}`
}

function buildOpenAiSessionUpdate({ protocol, transport = 'ws', instructions, voice, ptt }) {
  const tools = REALTIME_BRIDGE_TOOLS.map(tool => ({ type: 'function', ...tool }))
  if (protocol === 'ga') {
    const isWs = transport === 'ws'
    const output = {
      ...(isWs ? { format: { type: 'audio/pcm', rate: 24000 } } : {}),
      ...(voice ? { voice } : {}),
    }
    return {
      type: 'session.update',
      session: {
        type: 'realtime',
        instructions,
        tools,
        audio: {
          input: {
            ...(isWs ? { format: { type: 'audio/pcm', rate: 24000 } } : {}),
            transcription: { model: 'gpt-4o-mini-transcribe' },
            turn_detection: ptt ? null : { type: 'server_vad', create_response: true, interrupt_response: true },
          },
          ...(Object.keys(output).length > 0 ? { output } : {}),
        },
      },
    }
  }
  return {
    type: 'session.update',
    session: {
      instructions,
      ...(voice ? { voice } : {}),
      tools,
      input_audio_format: 'pcm16',
      output_audio_format: 'pcm16',
      turn_detection: ptt ? null : { type: 'server_vad', create_response: true, interrupt_response: true },
      input_audio_transcription: { model: 'gpt-4o-mini-transcribe' },
    },
  }
}

export function createRealtimeLiveSession({
  provider, // 'openai' | 'gemini'
  sessionId,
  botId = null,
  actions,
  getPrefs,
  getRunning,
  getWorkSummary,
  getWorkStatus,
  getWorkspaceContext,
  getAttachWorkspace,
  getInitialMuted,
  getInputMode,
  getTransport,
  hasWsRelay,
  connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  disconnectGraceMs = DEFAULT_DISCONNECT_GRACE_MS,
  onState,
  onCaption,
  onLevel,
  onNote,
} = {}) {
  let active = false
  let connected = false
  let phase = 'idle'
  let muted = false
  let pttHolding = false
  let pttTurnPending = false
  let suspendedByReadAloud = false
  let startGen = 0
  let pc = null
  let dc = null
  let remoteAudio = null
  let ws = null
  let wsKind = '' // 'openai' | 'gemini'
  let capture = null
  let outAudioCtx = null
  let nextPlayTime = 0
  let activeSources = new Set()
  let levelFrame = 0
  let decodeChain = Promise.resolve()
  let sessionCtl = null
  let cancelHandshake = null
  let connectTimer = null
  let disconnectTimer = null
  let webRtcConnectTimer = null
  let geminiSetupTimer = null
  let geminiTurnInFlight = false
  let geminiAwaitingReply = false
  let silencedGeminiTurn = false
  const activeGeminiToolCalls = new Set()
  let openAiResponseActive = false
  let openAiResponsePending = false
  let openAiOutputSilenced = false
  let openAiPendingTools = 0
  let openAiToolResponseNeeded = false
  let openAiResponseGen = 0
  let openAiPcmBytesSinceClear = 0
  let pendingOpenAiWorkPrompt = ''
  let pendingGeminiWorkPrompt = ''
  let openAiDeltaBuf = ''
  let geminiInputBuf = ''
  let geminiOutputBuf = ''

  const isPtt = () => getInputMode?.() === 'ptt'
  const isGeminiGenerationActive = () => geminiTurnInFlight || activeGeminiToolCalls.size > 0 || geminiAwaitingReply

  const clearConnectTimer = () => {
    if (connectTimer !== null) {
      clearTimeout(connectTimer)
      connectTimer = null
    }
  }

  const clearDisconnectTimer = () => {
    if (disconnectTimer !== null) {
      clearTimeout(disconnectTimer)
      disconnectTimer = null
    }
  }

  const emitPhase = (next) => {
    if (phase === next) return
    phase = next
    onState?.(next)
  }

  const clearPcmAudio = () => {
    for (const src of activeSources) {
      try { src.stop() } catch {}
    }
    activeSources.clear()
    if (outAudioCtx) nextPlayTime = outAudioCtx.currentTime
  }

  const safeSend = (target, payload) => {
    if (!target || target.readyState !== 'open' && target.readyState !== 1) return false
    try {
      target.send(typeof payload === 'string' ? payload : JSON.stringify(payload))
      return true
    } catch {
      return false
    }
  }

  const teardownTransport = () => {
    connected = false
    pttHolding = false
    pttTurnPending = false
    if (webRtcConnectTimer !== null) {
      clearTimeout(webRtcConnectTimer)
      webRtcConnectTimer = null
    }
    if (geminiSetupTimer !== null) {
      clearTimeout(geminiSetupTimer)
      geminiSetupTimer = null
    }
    geminiTurnInFlight = false
    geminiAwaitingReply = false
    silencedGeminiTurn = false
    activeGeminiToolCalls.clear()
    clearConnectTimer()
    clearDisconnectTimer()
    openAiResponseActive = false
    openAiResponsePending = false
    openAiOutputSilenced = false
    openAiPendingTools = 0
    openAiToolResponseNeeded = false
    openAiResponseGen += 1
    openAiPcmBytesSinceClear = 0
    pendingOpenAiWorkPrompt = ''
    pendingGeminiWorkPrompt = ''
    openAiDeltaBuf = ''
    geminiInputBuf = ''
    geminiOutputBuf = ''
    wsKind = ''
    sessionCtl?.abort()
    sessionCtl = null
    const rejectHandshake = cancelHandshake
    cancelHandshake = null
    rejectHandshake?.(new Error('Realtime session closed'))
    cancelAnimationFrame(levelFrame)
    levelFrame = 0
    clearPcmAudio()
    const prevDc = dc
    const prevPc = pc
    const prevWs = ws
    dc = null
    pc = null
    ws = null
    if (prevDc) {
      prevDc.onopen = prevDc.onmessage = prevDc.onclose = prevDc.onerror = null
      try { prevDc.close() } catch {}
    }
    if (prevPc) {
      prevPc.ontrack = prevPc.onconnectionstatechange = null
      try { prevPc.close() } catch {}
    }
    if (prevWs) {
      prevWs.onopen = prevWs.onmessage = prevWs.onclose = prevWs.onerror = null
      try { prevWs.close() } catch {}
    }
    if (remoteAudio) {
      remoteAudio.pause()
      remoteAudio.srcObject = null
      remoteAudio = null
    }
    void outAudioCtx?.close().catch(() => {})
    outAudioCtx = null
    nextPlayTime = 0
    decodeChain = Promise.resolve()
    capture?.close()
    capture = null
    onLevel?.(0)
  }

  const armConnectTimeout = (ownStart, label, onTimeout = null) => {
    clearConnectTimer()
    const ms = Number.isFinite(connectTimeoutMs) && connectTimeoutMs > 0 ? connectTimeoutMs : DEFAULT_CONNECT_TIMEOUT_MS
    connectTimer = setTimeout(() => {
      connectTimer = null
      if (!active || ownStart !== startGen || connected) return
      if (typeof onTimeout === 'function') {
        onTimeout(`${label} connection timed out`)
        return
      }
      startGen += 1
      teardownTransport()
      muted = true
      onNote?.(`${label} connection timed out`)
      emitPhase('muted')
    }, ms)
    connectTimer.unref?.()
  }

  const executeBridgeTool = async (name, rawArgs) => {
    const args = typeof rawArgs === 'string'
      ? (() => { try { return JSON.parse(rawArgs) } catch { return {} } })()
      : (rawArgs && typeof rawArgs === 'object' ? rawArgs : {})
    const attached = getAttachWorkspace?.() === true
    const liveContext = buildLiveContextPayload({
      attachWorkspace: attached,
      workspace: attached ? getWorkspaceContext?.() : null,
    })
    if (name === 'dispatch_work') {
      const instruction = String(args.instruction ?? '').trim()
      if (!instruction) return { ok: false, error: 'instruction is required' }
      await actions.send(sessionId, instruction, { liveContext })
      return { ok: true, status: 'dispatched' }
    }
    if (name === 'steer_current_work') {
      const instruction = String(args.instruction ?? '').trim()
      if (!instruction) return { ok: false, error: 'instruction is required' }
      await actions.send(sessionId, instruction, { mode: 'steer', liveContext })
      return { ok: true, status: 'steered' }
    }
    if (name === 'stop_current_work') {
      if (typeof actions?.stopChat === 'function') {
        await actions.stopChat(botId || sessionId)
        return { ok: true, status: 'stopped' }
      }
      return { ok: false, error: 'Stop action is unavailable' }
    }
    if (name === 'read_work_status') {
      if (typeof getWorkStatus === 'function') {
        return { ok: true, ...getWorkStatus() }
      }
      return {
        ok: true,
        running: getRunning?.() === true,
        summary: getWorkSummary?.() || 'idle',
      }
    }
    if (name === 'read_workspace_context') {
      if (!attached) {
        return { ok: false, disabled: true, workspace: null, message: 'Workspace context sharing is turned off by the user.' }
      }
      return {
        ok: true,
        workspace: getWorkspaceContext?.() ?? null,
      }
    }
    return { ok: false, error: `Unknown tool: ${name}` }
  }

  const playPcm24k = (base64) => {
    if (!active || muted || suspendedByReadAloud || !base64) return
    if (!outAudioCtx) outAudioCtx = new AudioContext({ sampleRate: 24000 })
    if (outAudioCtx.state === 'suspended' && typeof outAudioCtx.resume === 'function') {
      void outAudioCtx.resume().catch(() => {})
    }
    const float32 = decodePcm16ToFloat32(bytesOf(base64))
    if (float32.length === 0) return
    const buffer = outAudioCtx.createBuffer(1, float32.length, 24000)
    buffer.copyToChannel(float32, 0)
    const src = outAudioCtx.createBufferSource()
    src.buffer = buffer
    src.connect(outAudioCtx.destination)
    const startAt = Math.max(outAudioCtx.currentTime, nextPlayTime)
    nextPlayTime = startAt + buffer.duration
    activeSources.add(src)
    emitPhase('speaking')
    src.onended = () => {
      activeSources.delete(src)
      if (active && activeSources.size === 0 && phase === 'speaking') {
        emitPhase(muted ? 'muted' : 'listening')
      }
    }
    src.start(startAt)
  }

  const startLevelMeter = () => {
    let smooth = 0
    const tick = () => {
      if (!active || !capture) return
      smooth = smooth * 0.78 + capture.level() * 0.22
      onLevel?.(Math.round(smooth * 100) / 100)
      levelFrame = requestAnimationFrame(tick)
    }
    levelFrame = requestAnimationFrame(tick)
  }

  const sendOpenAiEvent = (payload) => {
    if (dc && dc.readyState === 'open') return safeSend(dc, payload)
    if (ws && wsKind === 'openai' && ws.readyState === 1) return safeSend(ws, payload)
    return false
  }

  const requestOpenAiResponse = () => {
    const sent = sendOpenAiEvent({ type: 'response.create' })
    if (sent) openAiResponsePending = true
    return sent
  }

  const canSendOpenAiWorkPrompt = () => (
    !openAiResponseActive
    && !openAiResponsePending
    && openAiPendingTools === 0
    && !openAiToolResponseNeeded
    && !pttHolding
    && !pttTurnPending
    && active
    && !muted
    && !suspendedByReadAloud
    && connected
  )

  const canSendGeminiWorkPrompt = (socket = ws) => (
    !pttHolding
    && !isGeminiGenerationActive()
    && active
    && !muted
    && !suspendedByReadAloud
    && connected
    && wsKind === 'gemini'
    && Boolean(socket)
    && ws === socket
    && socket.readyState === 1
  )

  const handleOpenAiMessage = (rawData, ownStart) => {
    if (!active || ownStart !== startGen) return
    let msg
    try { msg = JSON.parse(rawData) } catch { return }
    if (msg.type === 'input_audio_buffer.speech_started') {
      clearPcmAudio()
      openAiOutputSilenced = false
      if (!muted && !suspendedByReadAloud) emitPhase('hearing')
    } else if (msg.type === 'response.created') {
      openAiResponsePending = false
      openAiResponseActive = true
      pttTurnPending = false
      openAiOutputSilenced = false
    } else if (msg.type === 'conversation.item.input_audio_transcription.completed' && msg.transcript) {
      const text = String(msg.transcript).trim()
      if (text) onCaption?.({ role: 'user', text })
    } else if ((msg.type === 'response.output_audio.delta' || msg.type === 'response.audio.delta') && msg.delta) {
      if (!openAiOutputSilenced && !muted && !suspendedByReadAloud) {
        playPcm24k(msg.delta)
      }
    } else if ((msg.type === 'response.output_audio_transcript.delta' || msg.type === 'response.audio_transcript.delta') && msg.delta) {
      if (!openAiOutputSilenced && !muted && !suspendedByReadAloud) {
        openAiDeltaBuf += String(msg.delta)
        emitPhase('speaking')
      }
    } else if ((msg.type === 'response.output_audio_transcript.done' || msg.type === 'response.audio_transcript.done')) {
      const finalText = String(msg.transcript ?? openAiDeltaBuf).trim()
      openAiDeltaBuf = ''
      if (finalText) onCaption?.({ role: 'bot', text: finalText })
    } else if (msg.type === 'response.done' || msg.type === 'response.cancelled') {
      openAiResponsePending = false
      openAiResponseActive = false
      openAiOutputSilenced = false
      openAiDeltaBuf = ''
      if (msg.type === 'response.cancelled') {
        openAiResponseGen += 1
        openAiPendingTools = 0
        openAiToolResponseNeeded = false
      } else if (openAiToolResponseNeeded && openAiPendingTools === 0) {
        openAiToolResponseNeeded = false
        if (!muted && !suspendedByReadAloud && requestOpenAiResponse()) return
      }
      if (openAiPendingTools > 0) return
      if (drainPendingOpenAiWorkPrompt()) return
      if (!pttHolding && !pttTurnPending && activeSources.size === 0 && (phase === 'speaking' || phase === 'thinking')) {
        emitPhase(muted ? 'muted' : 'listening')
      }
    } else if (msg.type === 'response.function_call_arguments.done') {
      if (!muted && !suspendedByReadAloud) emitPhase('thinking')
      const callGen = openAiResponseGen
      openAiPendingTools += 1
      void executeBridgeTool(msg.name, msg.arguments)
        .catch((err) => {
          const message = err?.message ?? String(err)
          onNote?.(message)
          return { ok: false, error: message }
        })
        .then((result) => {
          if (!active || ownStart !== startGen || callGen !== openAiResponseGen) return
          openAiPendingTools = Math.max(0, openAiPendingTools - 1)
          openAiOutputSilenced = false
          const okSent = sendOpenAiEvent({
            type: 'conversation.item.create',
            item: { type: 'function_call_output', call_id: msg.call_id, output: JSON.stringify(result) },
          })
          if (okSent) {
            openAiToolResponseNeeded = true
            // Wait for both the active response turn and any sibling parallel tool calls
            // in the same turn to finish before requesting one follow-up response.
            if (!openAiResponseActive && !openAiResponsePending && openAiPendingTools === 0) {
              openAiToolResponseNeeded = false
              if (muted || suspendedByReadAloud) {
                if (phase === 'thinking') emitPhase(muted ? 'muted' : 'listening')
              } else if (!requestOpenAiResponse() && !drainPendingOpenAiWorkPrompt() && phase === 'thinking') {
                emitPhase(muted ? 'muted' : 'listening')
              }
            }
          } else if (!openAiResponseActive && !openAiResponsePending && openAiPendingTools === 0 && !openAiToolResponseNeeded) {
            if (!drainPendingOpenAiWorkPrompt() && phase === 'thinking') {
              emitPhase(muted ? 'muted' : 'listening')
            }
          }
        })
    } else if (msg.type === 'error') {
      openAiResponsePending = false
      pttTurnPending = false
      onNote?.(msg.error?.message || 'Realtime connection error')
      if (!openAiResponseActive && activeSources.size === 0 && phase === 'thinking') {
        emitPhase(muted ? 'muted' : 'listening')
      }
    }
  }

  const startOpenAiWebSocket = async (ownStart) => {
    const voice = getPrefs?.()?.voice?.openaiRealtimeVoice || 'verse'
    // Capture microphone BEFORE minting the 30s single-use relay ticket so
    // macOS/browser permission prompts never expire the ticket or mint unused tickets.
    const opened = await openLiveAudioCapture({
      preRollMs: 0,
      pcmSampleRate: 24000,
      onPcm16: (pcmBytes) => {
        if (!active || !connected || muted || suspendedByReadAloud || !ws || ws.readyState !== 1) return
        if (isPtt() && !pttHolding) return
        if (safeSend(ws, { type: 'input_audio_buffer.append', audio: base64Of(pcmBytes) })) {
          openAiPcmBytesSinceClear += pcmBytes.byteLength
        }
      },
    })
    if (!active || ownStart !== startGen) { opened.close(); return }
    capture = opened
    if (muted || suspendedByReadAloud || isPtt()) capture.setMuted(true)
    startLevelMeter()

    const ctl = new AbortController()
    sessionCtl = ctl
    let tokenInfo
    try {
      tokenInfo = await actions.createRealtimeSession({
        provider: 'openai',
        sessionId,
        voice,
        transport: 'ws',
      }, ctl.signal)
    } finally {
      if (sessionCtl === ctl) sessionCtl = null
    }
    if (!active || ownStart !== startGen) return
    if (!tokenInfo?.relayPath || !tokenInfo?.ticket) {
      throw new Error('OpenAI Realtime WebSocket relay is unavailable')
    }

    const url = buildSameOriginWsUrl(tokenInfo.relayPath, tokenInfo.ticket)
    const socket = new WebSocket(url)
    ws = socket
    wsKind = 'openai'

    socket.onmessage = (event) => {
      if (!active || ownStart !== startGen || ws !== socket) return
      const payload = event.data
      decodeChain = decodeChain.then(async () => {
        if (!active || ownStart !== startGen || ws !== socket) return
        const raw = await decodeWsPayload(payload)
        if (!raw) return
        handleOpenAiMessage(raw, ownStart)
      }).catch(() => {})
    }

    await new Promise((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => done(reject, new Error('OpenAI Realtime connection timed out')), connectTimeoutMs)
      const done = (fn, arg) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (cancelHandshake === abortHandshake) cancelHandshake = null
        fn(arg)
      }
      const abortHandshake = err => done(reject, err)
      cancelHandshake = abortHandshake
      socket.onopen = () => done(resolve)
      socket.onerror = () => done(reject, new Error('OpenAI Realtime connection failed'))
      socket.onclose = () => {
        if (!settled) done(reject, new Error('OpenAI Realtime connection closed during handshake'))
        else if (active && ownStart === startGen && ws === socket) {
          teardownTransport()
          muted = true
          onNote?.('Realtime session disconnected')
          emitPhase('muted')
        }
      }
    })
    if (!active || ownStart !== startGen) { teardownTransport(); return }

    connected = true
    safeSend(socket, buildOpenAiSessionUpdate({
      protocol: tokenInfo.protocol || 'ga',
      transport: 'ws',
      instructions: tokenInfo.instructions,
      voice: tokenInfo.voice || voice,
      ptt: isPtt(),
    }))
    emitPhase(muted ? 'muted' : 'listening')
  }

  const startOpenAiWebRtc = async (ownStart) => {
    const voice = getPrefs?.()?.voice?.openaiRealtimeVoice || 'verse'
    const opened = await openLiveAudioCapture({ preRollMs: 0 })
    if (!active || ownStart !== startGen) { opened.close(); return }
    capture = opened
    if (muted || suspendedByReadAloud || isPtt()) capture.setMuted(true)
    startLevelMeter()

    let sessionInfo = null
    const peer = new RTCPeerConnection()
    pc = peer
    const audioEl = new Audio()
    audioEl.autoplay = true
    audioEl.muted = muted || suspendedByReadAloud
    remoteAudio = audioEl
    peer.ontrack = (event) => {
      if (remoteAudio !== audioEl) return
      const stream = event?.streams?.[0]
        ?? (event?.track && typeof MediaStream === 'function' ? new MediaStream([event.track]) : null)
      if (!stream) return
      audioEl.srcObject = stream
      void Promise.resolve(audioEl.play?.()).catch(() => {})
    }
    const willAwaitChannel = (getTransport?.() || 'auto') === 'auto' && hasWsRelay?.() === true
    let resolveChannelOpen = null
    let rejectChannelOpen = null
    const channelReady = new Promise((resolve, reject) => {
      resolveChannelOpen = resolve
      rejectChannelOpen = reject
    })
    // Prevent unhandled rejection when caller tears down before awaiting channelReady.
    channelReady.catch(() => {})

    const failPreConnect = (message) => {
      clearConnectTimer()
      if (willAwaitChannel) {
        rejectChannelOpen?.(new Error(message))
        return
      }
      if (!active || ownStart !== startGen || connected) return
      startGen += 1
      teardownTransport()
      muted = true
      onNote?.(message)
      emitPhase('muted')
    }

    if (!willAwaitChannel) {
      armConnectTimeout(ownStart, 'OpenAI Realtime')
    }

    peer.onconnectionstatechange = () => {
      if (!active || ownStart !== startGen || pc !== peer) return
      if (peer.connectionState === 'connected') {
        clearDisconnectTimer()
        return
      }
      if (peer.connectionState === 'failed' || peer.connectionState === 'closed') {
        if (!connected) {
          failPreConnect(`OpenAI WebRTC connection ${peer.connectionState}`)
          return
        }
        startGen += 1
        teardownTransport()
        muted = true
        onNote?.('Realtime session disconnected')
        emitPhase('muted')
        return
      }
      if (peer.connectionState === 'disconnected') {
        if (!connected) {
          failPreConnect('OpenAI WebRTC connection disconnected')
          return
        }
        if (disconnectTimer === null) {
          disconnectTimer = setTimeout(() => {
            disconnectTimer = null
            if (!active || ownStart !== startGen || pc !== peer || peer.connectionState !== 'disconnected') return
            startGen += 1
            teardownTransport()
            muted = true
            onNote?.('Realtime session disconnected')
            emitPhase('muted')
          }, disconnectGraceMs)
          disconnectTimer?.unref?.()
        }
      }
    }
    for (const track of capture.stream.getTracks()) peer.addTrack(track, capture.stream)

    const channel = peer.createDataChannel('oai-events')
    dc = channel

    const handleOpenAiChannelDrop = (message) => {
      if (dc !== channel) return
      if (!connected) {
        failPreConnect(message)
        return
      }
      if (active && ownStart === startGen) {
        startGen += 1
        teardownTransport()
        muted = true
        onNote?.(message)
        emitPhase('muted')
      }
    }
    channel.onopen = () => {
      if (!active || ownStart !== startGen || dc !== channel) return
      clearConnectTimer()
      if (webRtcConnectTimer !== null) {
        clearTimeout(webRtcConnectTimer)
        webRtcConnectTimer = null
      }
      connected = true
      const sent = safeSend(channel, buildOpenAiSessionUpdate({
        protocol: sessionInfo?.protocol || 'beta',
        transport: 'webrtc',
        instructions: sessionInfo?.instructions,
        voice: sessionInfo?.voice || voice,
        ptt: isPtt(),
      }))
      if (!sent) {
        handleOpenAiChannelDrop('Realtime connection error')
        return
      }
      emitPhase(muted ? 'muted' : 'listening')
      resolveChannelOpen?.()
    }
    channel.onclose = () => handleOpenAiChannelDrop(connected ? 'Realtime session disconnected' : 'OpenAI Realtime data channel closed')
    channel.onerror = () => handleOpenAiChannelDrop(connected ? 'Realtime connection error' : 'OpenAI Realtime data channel error')
    channel.onmessage = (event) => {
      handleOpenAiMessage(event.data, ownStart)
    }

    const offer = await peer.createOffer()
    await peer.setLocalDescription(offer)
    if (!active || ownStart !== startGen) return
    const ctl = new AbortController()
    sessionCtl = ctl
    let tokenInfo
    let answerSdp = ''
    try {
      tokenInfo = await actions.createRealtimeSession({
        provider: 'openai',
        sessionId,
        voice,
        sdp: offer.sdp,
      }, ctl.signal)
      if (!active || ownStart !== startGen) return
      sessionInfo = tokenInfo
      answerSdp = typeof tokenInfo?.answerSdp === 'string' ? tokenInfo.answerSdp : ''
      if (!answerSdp) {
        if (isDesktopShell()) {
          throw new Error('OpenAI Realtime SDP exchange requires host signaling on desktop')
        }
        const endpoint = tokenInfo.protocol === 'ga'
          ? OPENAI_REALTIME_CALLS_URL
          : `${OPENAI_REALTIME_URL}?model=${encodeURIComponent(tokenInfo.model || 'gpt-realtime')}`
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenInfo.token}`,
            'Content-Type': 'application/sdp',
          },
          body: offer.sdp,
          signal: ctl.signal,
        })
        if (!res.ok) throw new Error(`OpenAI Realtime handshake failed (HTTP ${res.status})`)
        answerSdp = await res.text()
      }
    } finally {
      if (sessionCtl === ctl) sessionCtl = null
    }
    if (!active || ownStart !== startGen) return
    await peer.setRemoteDescription({ type: 'answer', sdp: answerSdp })

    // If caller wants WebRTC->WS auto fallback, enforce a bounded connect timeout on
    // `channel.onopen` when running against real peer connections (keep synchronous test
    // doubles that fire `onopen` after `start()` resolves non-blocking when no WS fallback).
    if (willAwaitChannel) {
      await new Promise((resolve, reject) => {
        let settled = false
        const timer = setTimeout(() => done(reject, new Error('OpenAI WebRTC connection timed out')), connectTimeoutMs)
        const done = (fn, arg) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (cancelHandshake === abortHandshake) cancelHandshake = null
          fn(arg)
        }
        const abortHandshake = err => done(reject, err)
        cancelHandshake = abortHandshake
        channelReady.then(() => done(resolve), err => done(reject, err))
      })
    } else if (!connected) {
      // Bound pre-connect wait for direct WebRTC (liveTransport='webrtc' or no host relay)
      // so ICE/DTLS failures never wedge in 'connecting' or leak microphone capture.
      webRtcConnectTimer = setTimeout(() => {
        webRtcConnectTimer = null
        if (!active || ownStart !== startGen || pc !== peer || connected) return
        failPreConnect('OpenAI WebRTC connection timed out')
      }, connectTimeoutMs)
      webRtcConnectTimer.unref?.()
    }
  }

  const startGeminiWebSocket = async (ownStart) => {
    const voice = getPrefs?.()?.voice?.geminiRealtimeVoice || 'Aoede'
    if (isDesktopShell() && hasWsRelay?.() !== true) {
      throw new Error('Gemini Live WebSocket is blocked by the desktop renderer connection policy')
    }

    let setupReady = false
    // Capture microphone BEFORE minting the 30s single-use relay ticket so
    // permission prompts never expire the ticket or mint unused host tickets.
    const opened = await openLiveAudioCapture({
      preRollMs: 0,
      pcmSampleRate: 16000,
      onPcm16: (pcmBytes) => {
        if (!active || !setupReady || muted || suspendedByReadAloud || !ws || ws.readyState !== 1) return
        if (isPtt() && !pttHolding) return
        safeSend(ws, {
          realtimeInput: {
            mediaChunks: [{ mimeType: 'audio/pcm;rate=16000', data: base64Of(pcmBytes) }],
          },
        })
      },
    })
    if (!active || ownStart !== startGen) { opened.close(); return }
    capture = opened
    if (muted || suspendedByReadAloud || isPtt()) capture.setMuted(true)
    startLevelMeter()
    armConnectTimeout(ownStart, 'Gemini Live')

    const ctl = new AbortController()
    sessionCtl = ctl
    let tokenInfo
    try {
      tokenInfo = await actions.createRealtimeSession({
        provider: 'gemini',
        sessionId,
        voice,
        ...(hasWsRelay?.() === true ? { transport: 'ws' } : {}),
      }, ctl.signal)
    } finally {
      if (sessionCtl === ctl) sessionCtl = null
    }
    if (!active || ownStart !== startGen) return
    const useHostRelay = tokenInfo?.transport === 'ws' && Boolean(tokenInfo?.relayPath) && Boolean(tokenInfo?.ticket)
    if (!useHostRelay && isDesktopShell()) {
      throw new Error('Gemini Live WebSocket is blocked by the desktop renderer connection policy')
    }

    const url = useHostRelay
      ? buildSameOriginWsUrl(tokenInfo.relayPath, tokenInfo.ticket)
      : `${tokenInfo.wsUrl || GEMINI_LIVE_WS}?access_token=${encodeURIComponent(tokenInfo.token)}`
    const socket = new WebSocket(url)
    ws = socket
    wsKind = 'gemini'

    socket.onmessage = (event) => {
      if (!active || ownStart !== startGen) return
      const payload = event.data
      decodeChain = decodeChain.then(async () => {
        if (!active || ownStart !== startGen || ws !== socket) return
        const raw = await decodeWsPayload(payload)
        if (!active || ownStart !== startGen || ws !== socket || !raw) return
        let msg
        try { msg = JSON.parse(raw) } catch { return }
        if (msg.setupComplete) {
          clearConnectTimer()
          if (geminiSetupTimer !== null) {
            clearTimeout(geminiSetupTimer)
            geminiSetupTimer = null
          }
          setupReady = true
          connected = true
          emitPhase(muted ? 'muted' : 'listening')
          return
        }
        if (msg.serverContent?.interrupted) {
          geminiTurnInFlight = false
          geminiAwaitingReply = false
          if (activeGeminiToolCalls.size === 0) silencedGeminiTurn = false
          geminiOutputBuf = ''
          clearPcmAudio()
          if (drainPendingGeminiWorkPrompt(socket)) return
          emitPhase(muted ? 'muted' : 'listening')
          return
        }
        const cancelledIds = msg.toolCallCancellation?.ids
        if (Array.isArray(cancelledIds) && cancelledIds.length > 0) {
          const cancelled = new Set(cancelledIds)
          for (const entry of activeGeminiToolCalls) {
            if (entry.id !== null && cancelled.has(entry.id)) {
              activeGeminiToolCalls.delete(entry)
            }
          }
          if (!isGeminiGenerationActive()) {
            silencedGeminiTurn = false
            if (drainPendingGeminiWorkPrompt(socket)) return
            if (!pttHolding && phase === 'thinking') emitPhase(muted ? 'muted' : 'listening')
          }
        }
        const inText = msg.serverContent?.inputTranscription?.text
        if (typeof inText === 'string' && inText.length > 0) {
          geminiInputBuf += inText
          const cleanIn = geminiInputBuf.trim()
          if (cleanIn) onCaption?.({ role: 'user', text: cleanIn })
        }
        const outText = msg.serverContent?.outputTranscription?.text
        if (typeof outText === 'string' && outText.length > 0) {
          geminiOutputBuf += outText
          const cleanOut = geminiOutputBuf.trim()
          if (cleanOut) onCaption?.({ role: 'bot', text: cleanOut })
        }
        const parts = msg.serverContent?.modelTurn?.parts
        if (Array.isArray(parts)) {
          geminiTurnInFlight = true
          geminiAwaitingReply = false
          geminiInputBuf = ''
          if (muted || suspendedByReadAloud) {
            silencedGeminiTurn = true
          } else if (!silencedGeminiTurn) {
            for (const part of parts) {
              if (part.inlineData?.data) playPcm24k(part.inlineData.data)
              if (typeof part.text === 'string' && part.text.trim()) {
                onCaption?.({ role: 'bot', text: part.text.trim() })
              }
            }
          }
        }
        if (msg.serverContent?.turnComplete) {
          geminiTurnInFlight = false
          geminiAwaitingReply = false
          if (activeGeminiToolCalls.size === 0) silencedGeminiTurn = false
          geminiOutputBuf = ''
          if (drainPendingGeminiWorkPrompt(socket)) return
          if (!pttHolding && activeSources.size === 0 && (phase === 'thinking' || phase === 'speaking')) {
            emitPhase(muted ? 'muted' : 'listening')
          }
        }
        const calls = msg.toolCall?.functionCalls
        if (Array.isArray(calls) && calls.length > 0) {
          const entries = calls.map(call => ({ id: call?.id ?? null, call }))
          for (const entry of entries) activeGeminiToolCalls.add(entry)
          geminiTurnInFlight = false
          geminiAwaitingReply = false
          if (!muted && !suspendedByReadAloud && !silencedGeminiTurn) emitPhase('thinking')
          void Promise.all(entries.map(async (entry) => ({
            entry,
            id: entry.call.id,
            name: entry.call.name,
            response: await executeBridgeTool(entry.call.name, entry.call.args).catch(err => ({ ok: false, error: err?.message ?? String(err) })),
          }))).then((results) => {
            if (!active || ownStart !== startGen || ws !== socket) return
            const liveResponses = []
            for (const { entry, id, name, response } of results) {
              if (activeGeminiToolCalls.delete(entry)) {
                liveResponses.push({ id, name, response })
              }
            }
            if (liveResponses.length > 0 && socket.readyState === 1 && safeSend(socket, { toolResponse: { functionResponses: liveResponses } })) {
              geminiAwaitingReply = true
              geminiTurnInFlight = true
              return
            }
            if (!isGeminiGenerationActive()) {
              silencedGeminiTurn = false
              if (drainPendingGeminiWorkPrompt(socket)) return
              if (!pttHolding && activeSources.size === 0 && phase === 'thinking') {
                emitPhase(muted ? 'muted' : 'listening')
              }
            }
          })
        }
      }).catch(() => {})
    }

    socket.onclose = () => {
      if (!active || ownStart !== startGen || ws !== socket) return
      startGen += 1
      teardownTransport()
      muted = true
      onNote?.('Realtime session disconnected')
      emitPhase('muted')
    }

    await new Promise((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => done(reject, new Error('Gemini Live connection timed out')), connectTimeoutMs)
      const done = (fn, arg) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (cancelHandshake === abortHandshake) cancelHandshake = null
        fn(arg)
      }
      const abortHandshake = err => done(reject, err)
      cancelHandshake = abortHandshake
      socket.onopen = () => done(resolve)
      socket.onerror = () => done(reject, new Error('Gemini Live connection failed'))
      const onDisconnect = socket.onclose
      socket.onclose = (ev) => {
        if (!settled) done(reject, new Error('Gemini Live connection closed during handshake'))
        else onDisconnect?.(ev)
      }
    })
    if (!active || ownStart !== startGen) { teardownTransport(); return }

    const setupVoice = tokenInfo.voice || voice
    geminiSetupTimer = setTimeout(() => {
      geminiSetupTimer = null
      if (!active || ownStart !== startGen || ws !== socket || setupReady) return
      startGen += 1
      teardownTransport()
      muted = true
      onNote?.('Gemini Live setup timed out')
      emitPhase('muted')
    }, connectTimeoutMs)
    geminiSetupTimer.unref?.()
    if (!safeSend(socket, {
      setup: {
        model: tokenInfo.model || 'models/gemini-2.5-flash-native-audio-preview-12-2025',
        generationConfig: {
          responseModalities: ['AUDIO'],
          ...(setupVoice ? {
            speechConfig: {
              voiceConfig: { prebuiltVoiceConfig: { voiceName: setupVoice } },
            },
          } : {}),
        },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        ...(isPtt() ? {
          realtimeInputConfig: {
            automaticActivityDetection: { disabled: true },
          },
        } : {}),
        systemInstruction: { parts: [{ text: tokenInfo.instructions }] },
        tools: [{ functionDeclarations: REALTIME_BRIDGE_TOOLS }],
      },
    })) {
      throw new Error('Gemini Live setup send failed')
    }
  }

  const sendOpenAiWorkPrompt = (prompt) => {
    openAiOutputSilenced = false
    const sent = sendOpenAiEvent({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: prompt }],
      },
    })
    if (!sent) return false
    return requestOpenAiResponse()
  }

  const drainPendingOpenAiWorkPrompt = () => {
    if (!pendingOpenAiWorkPrompt || !canSendOpenAiWorkPrompt()) return false
    const nextPrompt = pendingOpenAiWorkPrompt
    pendingOpenAiWorkPrompt = ''
    return sendOpenAiWorkPrompt(nextPrompt)
  }

  const sendGeminiWorkPrompt = (prompt) => {
    if (wsKind !== 'gemini' || ws?.readyState !== 1) return false
    if (!isGeminiGenerationActive()) silencedGeminiTurn = false
    const sent = safeSend(ws, {
      clientContent: {
        turns: [{ role: 'user', parts: [{ text: prompt }] }],
        turnComplete: true,
      },
    })
    if (sent) {
      geminiAwaitingReply = true
      geminiTurnInFlight = true
    }
    return sent
  }

  const drainPendingGeminiWorkPrompt = (socket = ws) => {
    if (!pendingGeminiWorkPrompt || !canSendGeminiWorkPrompt(socket)) return false
    const nextPrompt = pendingGeminiWorkPrompt
    pendingGeminiWorkPrompt = ''
    return sendGeminiWorkPrompt(nextPrompt)
  }

  const closeGeminiPttIfHeld = () => {
    if (wsKind !== 'gemini' || !pttHolding) return
    capture?.flushPcm?.()
    pttHolding = false
    safeSend(ws, { realtimeInput: { activityEnd: {} } })
  }

  const cancelOpenAiOutput = () => {
    clearPcmAudio()
    if (openAiResponseActive) {
      openAiOutputSilenced = true
      sendOpenAiEvent({ type: 'response.cancel' })
    }
    if (dc && dc.readyState === 'open') {
      safeSend(dc, { type: 'output_audio_buffer.clear' })
    }
  }

  const liveAudioOwner = {
    onSuspend() {
      // Close held Gemini PTT before setting `suspendedByReadAloud` so synchronous
      // `flushPcm()` delivers trailing buffered samples before `activityEnd`.
      closeGeminiPttIfHeld()
      suspendedByReadAloud = true
      pttHolding = false
      if (ws && wsKind === 'gemini' && isGeminiGenerationActive()) silencedGeminiTurn = true
      capture?.setMuted(true)
      clearPcmAudio()
      if (remoteAudio) remoteAudio.muted = true
      cancelOpenAiOutput()
      onLevel?.(0)
      if (active && (phase === 'speaking' || phase === 'hearing')) {
        emitPhase(muted ? 'muted' : 'listening')
      }
    },
    onResume() {
      if (!suspendedByReadAloud) return
      suspendedByReadAloud = false
      openAiOutputSilenced = false
      if (!isGeminiGenerationActive()) silencedGeminiTurn = false
      if (!active || muted) return
      if (!isPtt()) capture?.setMuted(false)
      if (remoteAudio) remoteAudio.muted = false
      drainPendingOpenAiWorkPrompt()
      drainPendingGeminiWorkPrompt()
    },
  }

  const isDeterministicOpenAiSignalingError = (error) => {
    if (!error || typeof error !== 'object') return false
    if (error.kind === 'blocked' || error.noWsFallback === true || error.details?.wsFallback === false) return true
    if (error.details?.wsFallback === true || error.details?.scope === 'webrtc') return false
    const code = typeof error.code === 'string' ? error.code : ''
    const message = String(error.message ?? '')
    if (code === 'bot/unavailable' || code === 'bot/invalid') return true
    if (code === 'bot/refused') {
      // SDP exchange, missing ephemeral token, and non-auth/non-quota token endpoint
      // failures (e.g. HTTP 5xx) only affect WebRTC signaling and still allow Auto
      // mode to fall back to the host WebSocket relay.
      if (/SDP exchange|empty SDP|no ephemeral session token/i.test(message)) return false
      const httpMatch = /session creation failed \(HTTP (\d{3})\)/i.exec(message)
      if (httpMatch) {
        const status = Number(httpMatch[1])
        return status === 401 || status === 403 || status === 429
      }
      return true
    }
    if (/not configured|custom gateway|session creation failed \(HTTP (?:401|403|429)\)/i.test(message)) {
      return true
    }
    return false
  }

  const start = async ({ ignoreInitialMuted = false } = {}) => {
    const ownStart = ++startGen
    active = true
    muted = !ignoreInitialMuted && getInitialMuted?.() === true
    suspendedByReadAloud = false
    teardownTransport()
    if (muted) {
      emitPhase('muted')
      return
    }
    emitPhase('connecting')
    speechController.claimLive(liveAudioOwner)
    try {
      if (provider === 'openai') {
        const mode = getTransport?.() || 'auto'
        if (mode === 'ws') {
          await startOpenAiWebSocket(ownStart)
        } else {
          try {
            await startOpenAiWebRtc(ownStart)
          } catch (rtcError) {
            if (!active || ownStart !== startGen) return
            if (isDeterministicOpenAiSignalingError(rtcError)) throw rtcError
            if (mode === 'auto' && hasWsRelay?.() === true) {
              teardownTransport()
              await startOpenAiWebSocket(ownStart)
            } else {
              throw rtcError
            }
          }
        }
      } else if (provider === 'gemini') {
        await startGeminiWebSocket(ownStart)
      } else {
        throw new Error(`Unsupported realtime provider: ${provider}`)
      }
    } catch (error) {
      if (!active || ownStart !== startGen) return
      teardownTransport()
      muted = true
      onNote?.(error?.kind === 'blocked' ? 'Microphone access is blocked' : (error?.message || "Couldn't start Realtime session"))
      emitPhase('muted')
    }
  }

  return {
    kind: provider,
    start,
    mute() {
      // Flush held Gemini PTT before setting `muted` so trailing buffered PCM frames
      // precede `activityEnd` rather than being dropped by the PCM sender guard.
      closeGeminiPttIfHeld()
      muted = true
      pttHolding = false
      if (ws && wsKind === 'gemini' && isGeminiGenerationActive()) silencedGeminiTurn = true
      capture?.setMuted(true)
      clearPcmAudio()
      if (remoteAudio) remoteAudio.muted = true
      cancelOpenAiOutput()
      onLevel?.(0)
      emitPhase('muted')
    },
    unmute() {
      if (!active) return
      if (phase === 'connecting') {
        // Handshake is already in flight: clear muted state without aborting and restarting it.
        muted = false
        suspendedByReadAloud = false
        capture?.setMuted(false)
        if (remoteAudio) remoteAudio.muted = false
        return
      }
      if (!connected || !capture) {
        void start({ ignoreInitialMuted: true })
        return
      }
      muted = false
      suspendedByReadAloud = false
      openAiOutputSilenced = false
      if (!isGeminiGenerationActive()) silencedGeminiTurn = false
      speechController.claimLive(liveAudioOwner)
      if (!isPtt()) capture.setMuted(false)
      if (remoteAudio) remoteAudio.muted = false
      emitPhase('listening')
      drainPendingOpenAiWorkPrompt()
      drainPendingGeminiWorkPrompt()
    },
    interrupt() {
      if (ws && wsKind === 'gemini' && isGeminiGenerationActive()) silencedGeminiTurn = true
      clearPcmAudio()
      cancelOpenAiOutput()
      if (active && (phase === 'speaking' || phase === 'thinking')) emitPhase(muted ? 'muted' : 'listening')
    },
    beginPushToTalk() {
      if (!active || muted || suspendedByReadAloud || !connected || !capture) return false
      if (pttHolding) return false
      pttHolding = true
      if (wsKind === 'gemini') {
        if (geminiTurnInFlight) silencedGeminiTurn = true
        clearPcmAudio()
        safeSend(ws, { realtimeInput: { activityStart: {} } })
      } else {
        cancelOpenAiOutput()
        openAiPcmBytesSinceClear = 0
        sendOpenAiEvent({ type: 'input_audio_buffer.clear' })
      }
      capture.setMuted(false)
      emitPhase('hearing')
      return true
    },
    endPushToTalk() {
      if (!active || !pttHolding) return
      // Flush trailing 0-60ms buffered PCM before muting so final syllables are not clipped.
      capture?.flushPcm?.()
      pttHolding = false
      capture?.setMuted(true)
      if (wsKind === 'gemini') {
        silencedGeminiTurn = false
        safeSend(ws, { realtimeInput: { activityEnd: {} } })
      } else {
        if (wsKind === 'openai' && openAiPcmBytesSinceClear === 0) {
          emitPhase(muted ? 'muted' : 'listening')
          drainPendingOpenAiWorkPrompt()
          return
        }
        openAiOutputSilenced = false
        pttTurnPending = true
        sendOpenAiEvent({ type: 'input_audio_buffer.commit' })
        requestOpenAiResponse()
      }
      emitPhase('thinking')
    },
    notifyWorkEvent(summary) {
      if (!active || muted || suspendedByReadAloud || !connected || !summary) return
      const prompt = `[Background work update] ${summary}. Briefly report this to the user aloud.`
      if (dc?.readyState === 'open' || (wsKind === 'openai' && ws?.readyState === 1)) {
        if (
          openAiResponseActive
          || openAiResponsePending
          || openAiPendingTools > 0
          || openAiToolResponseNeeded
          || pttHolding
          || pttTurnPending
        ) {
          pendingOpenAiWorkPrompt = pendingOpenAiWorkPrompt
            ? `${pendingOpenAiWorkPrompt} ${summary}`
            : prompt
          return
        }
        sendOpenAiWorkPrompt(prompt)
      } else if (wsKind === 'gemini' && ws?.readyState === 1) {
        if (pttHolding || isGeminiGenerationActive()) {
          pendingGeminiWorkPrompt = pendingGeminiWorkPrompt
            ? `${pendingGeminiWorkPrompt} ${summary}`
            : prompt
          return
        }
        sendGeminiWorkPrompt(prompt)
      }
    },
    stop() {
      active = false
      suspendedByReadAloud = false
      pttHolding = false
      startGen += 1
      teardownTransport()
      speechController.releaseLive(liveAudioOwner)
      emitPhase('idle')
    },
  }
}
