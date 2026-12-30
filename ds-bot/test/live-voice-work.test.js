import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createSentenceSplitter,
  createSpeechPlayer,
  createStreamingSpeechQueue,
  detectSpeechLang,
  plainSpeakableText,
  playSystemChunk,
  replyTts,
  speechController,
} from '../src/client/speech-playback.js'
import {
  createAdaptiveVad,
  createPcmResampler,
  createPcmRingBuffer,
  decodePcm16ToFloat32,
  downsampleTo16k,
  encodePcm16,
  isLikelyEcho,
  openLiveAudioCapture,
  resamplePcm,
} from '../src/client/live/audio-engine.js'
import { buildLiveContextPayload, collectWorkspaceContext, isSameLiveTarget, resolveRosterBot } from '../src/client/live/context-collector.js'
import { createCascadeLiveSession } from '../src/client/live/cascade-session.js'
import { createRealtimeLiveSession } from '../src/client/live/realtime-session.js'
import { selectedSpeechProvider, transcribeWave } from '../src/client/speech.js'
import { stripHeader, stripLiveVoiceHeader } from '../src/client/text.js'
import { LIVE_VOICE_HEADER_RE, stripLiveVoiceHeader as sharedStripLiveVoiceHeader } from '../src/shared/live-voice-header.js'
import { roomItems } from '../src/host/mobile.js'
import { apply } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createLivePcmWorkletRoute,
  createLiveRealtimeWsRelay,
  formatLiveContextHeader,
  LIVE_PCM_WORKLET_ROUTE,
  LIVE_REALTIME_WS_ROUTE,
  liveVoiceRoutes,
} from '../src/host/live-realtime.js'
import { resolveVoicePrefs } from '../src/shared/voice-prefs.js'

class FakeAudio {
  static all = []
  constructor() { FakeAudio.all.push(this); this.paused = true; this.src = '' }
  play() { this.paused = false; return Promise.resolve() }
  pause() { this.paused = true }
  removeAttribute() { this.src = '' }
  end() { this.onended?.() }
  fail() { this.onerror?.() }
}

const tick = () => new Promise(resolve => setTimeout(resolve, 10))
const clip = (base64 = 'AQID') => ({ audioBase64: base64, mediaType: 'audio/wav' })

function setupAudioEnv() {
  FakeAudio.all = []
  const made = []
  const revoked = []
  globalThis.Audio = FakeAudio
  globalThis.URL.createObjectURL = () => { const u = `blob:${made.length}`; made.push(u); return u }
  globalThis.URL.revokeObjectURL = u => revoked.push(u)
  return { made, revoked }
}

test('plainSpeakableText strips fences (complete & unclosed), tables, URLs and live headers', () => {
  assert.equal(plainSpeakableText('[Live voice · speak short]\nHello **world**!'), 'Hello world!')
  assert.equal(plainSpeakableText('Intro.\n```js\nconst x = 1\n```\nDone.'), 'Intro.\n\nDone.')
  // Mid-stream unclosed code block must not leak code into speech.
  assert.equal(plainSpeakableText('Look at this.\n```ts\nfunction secret() {'), 'Look at this.')
  assert.equal(plainSpeakableText('Check https://example.com/a/b/c now.'), 'Check now.')
  assert.equal(plainSpeakableText('See [docs](https://example.com) here.'), 'See docs here.')
  assert.equal(plainSpeakableText('Summary:\n| A | B |\n|---|---|\n| 1 | 2 |\nAll good.'), 'Summary:\n\nAll good.')
})

test('detectSpeechLang picks language per sentence for mixed-language replies', () => {
  assert.equal(detectSpeechLang('你好，测试通过了。'), 'zh-CN')
  assert.equal(detectSpeechLang('テストが完了しました。'), 'ja-JP')
  assert.equal(detectSpeechLang('테스트가 완료되었습니다.'), 'ko-KR')
  assert.equal(detectSpeechLang('All unit tests passed.'), 'en-US')
})

test('createSentenceSplitter streams completed sentences immediately and flushes tail once', () => {
  const splitter = createSentenceSplitter({ limit: 800, minChars: 4 })
  assert.deepEqual(splitter.push('First part'), [])
  assert.deepEqual(splitter.push('First part is done。Second'), ['First part is done。'])
  // Hold unclosed code fence and do not repeat already-emitted sentence.
  assert.deepEqual(splitter.push('First part is done。Second sentence!\n```js\nconst a = 1'), ['Second sentence!'])
  assert.deepEqual(splitter.push('First part is done。Second sentence!\n```js\nconst a = 1\n```\nFinal tail'), [])
  assert.deepEqual(splitter.flush('First part is done。Second sentence!\n```js\nconst a = 1\n```\nFinal tail'), ['Final tail'])
  // Flushing again emits nothing.
  assert.deepEqual(splitter.flush(), [])
})

test('createSpeechPlayer with prefetch=1 overlaps next synthesis and aborts both on stop()', async () => {
  const { revoked } = setupAudioEnv()
  const started = []
  const signals = []
  const resolvers = []
  const player = createSpeechPlayer((text, voice, signal) => {
    started.push(text)
    signals.push(signal)
    return new Promise(resolve => resolvers.push(resolve))
  }, { prefetch: 1 })

  const said = player.say('One. Two. Three.', 'stella')
  await tick()
  assert.deepEqual(started, ['One.'])
  resolvers[0](clip())
  await tick()
  // While chunk 1 plays, chunk 2 is already prefetched!
  assert.equal(FakeAudio.all.length, 1)
  assert.deepEqual(started, ['One.', 'Two.'])
  // Stopping aborts both active playback AND in-flight chunk 2 prefetch.
  player.stop()
  assert.equal(signals[1].aborted, true)
  resolvers[1](clip())
  assert.equal(await said, 'aborted')
  assert.equal(FakeAudio.all[0].paused, true)
  assert.equal(revoked.length, 1)
})

test('createStreamingSpeechQueue speaks incremental sentences with prefetch and stops cleanly', async () => {
  setupAudioEnv()
  const synthCalls = []
  const states = []
  const q = createStreamingSpeechQueue({
    synthesize: async (text, voice) => { synthCalls.push([text, voice]); return clip() },
    voice: 'tide',
    prefetch: 1,
    onState: status => states.push(status),
  })
  q.enqueue('Sentence one.')
  await tick()
  assert.deepEqual(synthCalls, [['Sentence one.', 'tide']])
  // Enqueue second sentence while first is playing -> triggers immediate prefetch.
  q.enqueue('Sentence two.')
  await tick()
  assert.deepEqual(synthCalls, [['Sentence one.', 'tide'], ['Sentence two.', 'tide']])
  FakeAudio.all[0].end()
  await tick()
  FakeAudio.all[1].end()
  assert.equal(await q.finish(), 'done')
  assert.ok(states.includes('speaking'))
  assert.equal(states.at(-1), 'idle')
})

test('speechController enforces mutual exclusion between messages and Live voice', async () => {
  setupAudioEnv()
  const synth = async () => clip()
  let liveInterrupted = 0
  const onLiveInterrupt = () => { liveInterrupted += 1 }
  speechController.claimLive(onLiveInterrupt)

  speechController.toggleMessage({
    key: 'msg:1',
    text: 'Hello first message.',
    prefs: { deepseekServices: { tts: 'deepseek', voice: 'stella' } },
    synthesizeSpeech: synth,
  })
  assert.equal(liveInterrupted, 1)
  assert.equal(speechController.getSnapshot().activeKey, 'msg:1')
  await tick()

  // Toggling second message immediately stops first message.
  speechController.toggleMessage({
    key: 'msg:2',
    text: 'Hello second message.',
    prefs: { deepseekServices: { tts: 'deepseek', voice: 'stella' } },
    synthesizeSpeech: synth,
  })
  assert.equal(speechController.getSnapshot().activeKey, 'msg:2')
  assert.equal(FakeAudio.all[0].paused, true)

  // Claiming Live stops active message read-aloud.
  speechController.claimLive(onLiveInterrupt)
  assert.equal(speechController.getSnapshot().activeKey, null)
  assert.equal(speechController.getSnapshot().status, 'idle')
  speechController.releaseLive(onLiveInterrupt)
})

test('createAdaptiveVad adapts to ambient noise and detects sustained barge-in', () => {
  const vad = createAdaptiveVad({ quietMs: 600, bargeInMs: 180 })
  // Feed steady ambient room noise (~0.04) — should stay waiting and raise floor.
  let t = 0
  for (let i = 0; i < 40; i += 1) {
    t += 20
    assert.equal(vad.step(0.04, t), 'waiting')
  }
  assert.ok(vad.noiseFloor() > 0.025)

  // Loud speech above margin triggers 'speech', then quiet for 600ms triggers 'done'.
  t += 20
  assert.equal(vad.step(0.28, t), 'speech')
  t += 100
  assert.equal(vad.step(0.02, t), 'speech')
  t += 650
  assert.equal(vad.step(0.02, t), 'done')

  // During Bot playback (`speaking: true`), a brief 60ms spike is ignored.
  t += 20
  assert.equal(vad.step(0.35, t, { speaking: true }), 'waiting')
  t += 60
  assert.equal(vad.step(0.02, t, { speaking: true }), 'waiting')

  // Sustained user speech >= 180ms triggers 'barge-in'.
  t += 20
  assert.equal(vad.step(0.35, t, { speaking: true }), 'waiting')
  t += 200
  assert.equal(vad.step(0.35, t, { speaking: true }), 'barge-in')
})

test('isLikelyEcho drops loudspeaker bleed while passing distinct user interruptions', () => {
  const spoken = '我已经把权限校验的问题修好了，测试结果都放在右侧终端里。'
  assert.equal(isLikelyEcho('权限校验的问题修好了', spoken), true)
  assert.equal(isLikelyEcho('等一下，先别提交', spoken), false)
  assert.equal(isLikelyEcho('stop and check the build', 'I updated the stylesheet tokens.'), false)
})

test('PCM ring buffer, downsampleTo16k, and PCM16 round-trip preserve audio accurately', () => {
  const ring = createPcmRingBuffer(4)
  ring.push(new Float32Array([1, 2, 3]))
  ring.push(new Float32Array([4, 5]))
  assert.deepEqual([...ring.snapshot()], [2, 3, 4, 5])

  const input48k = new Float32Array(480)
  for (let i = 0; i < input48k.length; i += 1) input48k[i] = Math.sin(i / 10) * 0.5
  const down16k = downsampleTo16k(input48k, 48000)
  assert.equal(down16k.length, 160)

  const encoded = encodePcm16(new Float32Array([0, 0.5, -0.5, 1, -1]))
  assert.equal(encoded.byteLength, 10)
  const decoded = decodePcm16ToFloat32(encoded)
  assert.ok(Math.abs(decoded[1] - 0.5) < 0.001)
  assert.ok(Math.abs(decoded[2] + 0.5) < 0.001)
})

test('live workspace context formats a prefix-cache-safe header stripped cleanly from user bubbles', () => {
  const ws = collectWorkspaceContext({
    sessionId: 'b1',
    roster: { byId: { b1: { id: 'b1', name: 'Dev' } } },
    ui: { details: 'b1', view: 'workspace', rightPanel: { active: 'preview', activePreview: 'p1', previews: { p1: { path: '/repo/src/app.js', line: 42, botId: 'b1', sessionId: 'b1' } } } },
    browserPages: { b1: { url: 'http://localhost:3000', title: 'Preview App' } },
    panelVisible: true,
  })
  assert.equal(ws.label, 'app.js:42')
  // Browser URL is omitted while the preview tab (not browser view) is active.
  assert.equal(ws.browserUrl, undefined)

  // Browser URL IS included when the browser panel view is visible, and hidden when panelVisible=false.
  const browserWs = collectWorkspaceContext({
    sessionId: 'b1',
    roster: { byId: { b1: { id: 'b1', name: 'Dev' } } },
    ui: { details: 'b1', view: 'browser' },
    browserPages: { b1: { url: 'http://localhost:3000', title: 'Preview App' } },
    panelVisible: true,
  })
  assert.equal(browserWs.browserTitle, 'Preview App')
  assert.equal(collectWorkspaceContext({
    sessionId: 'b1',
    roster: { byId: { b1: { id: 'b1', name: 'Dev' } } },
    ui: { details: null, view: 'browser' },
    browserPages: { b1: { url: 'http://localhost:3000', title: 'Preview App' } },
    panelVisible: false,
  }), null)

  const payload = buildLiveContextPayload({ attachWorkspace: true, workspace: { ...ws, browserUrl: browserWs.browserUrl, browserTitle: browserWs.browserTitle } })
  const header = formatLiveContextHeader(payload)
  assert.match(header, /^\[Live voice · /)
  assert.ok(header.includes('file=/repo/src/app.js:42'))
  assert.ok(header.includes('Preview App'))

  const rawPrompt = `${header}帮我把第 42 行的报错修一下`
  assert.equal(stripHeader(rawPrompt), '帮我把第 42 行的报错修一下')
  assert.equal(stripLiveVoiceHeader(rawPrompt), '帮我把第 42 行的报错修一下')
})

test('liveVoiceRoutes uses DSH credentials.describe/resolve, enforces official-origin isolation, and sets redirect:error', async () => {
  const resolveCalls = []
  const makeRt = ({ providers = [], settings = [], creds = {}, env = {} } = {}) => ({
    ctx: {
      llm: { listConfigurableProviders: () => providers },
      get: (name) => {
        if (name === 'credentials') {
          return {
            describe: async k => ({ configured: Boolean(creds[k]) }),
            resolve: async (k) => {
              resolveCalls.push(k)
              return creds[k] ? { value: creds[k] } : undefined
            },
          }
        }
        if (name === 'settings') return { describe: () => settings }
        if (name === 'launchEnvironment') return { get: k => (k in env ? { value: env[k] } : undefined) }
        return undefined
      },
    },
    botOf: () => ({ id: 'b1', name: 'Coder', role: 'Engineer' }),
    selfOf: id => id,
    load: async () => {},
  })

  // Custom proxy gateway under OPENAI_BASE_URL must block sending that key to api.openai.com.
  const proxyRoutes = liveVoiceRoutes(makeRt({
    creds: { OPENAI_API_KEY: 'sk-proxy-secret', GEMINI_API_KEY: 'gem-official-secret' },
    env: { OPENAI_BASE_URL: 'https://my-proxy.example.com/v1' },
  }))
  const status = await proxyRoutes['live-realtime-status'].handler({})
  assert.equal(status.providers.openai.configured, false)
  assert.match(status.providers.openai.reason, /custom gateway/i)
  assert.equal(status.providers.gemini.configured, true)
  // live-realtime-status must use credentials.describe() and never read raw secret values.
  assert.equal(resolveCalls.length, 0)
  assert.equal(JSON.stringify(status).includes('gem-official-secret'), false)
  assert.equal(JSON.stringify(status).includes('sk-proxy-secret'), false)

  // Official keys mint ephemeral tokens cleanly via host fetch with redirect:'error'.
  const calls = []
  const officialRoutes = liveVoiceRoutes(makeRt({
    creds: { OPENAI_API_KEY: 'sk-real-openai', GEMINI_API_KEY: 'gm-real-key' },
  }), {
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      if (url.includes('api.openai.com')) {
        return { ok: true, status: 200, json: async () => ({ client_secret: { value: 'eph-oai-123', expires_at: 999999 } }) }
      }
      return { ok: true, status: 200, json: async () => ({ name: 'auth_tokens/eph-gem-456', expireTime: '2026-12-21T00:00:00Z' }) }
    },
  })

  const oai = await officialRoutes['live-realtime-session'].handler({ body: { provider: 'openai', sessionId: 'b1' } })
  assert.equal(oai.token, 'eph-oai-123')
  assert.equal(oai.provider, 'openai')
  assert.equal(calls[0].init.headers.Authorization, 'Bearer sk-real-openai')
  assert.equal(calls[0].init.redirect, 'error')

  const gem = await officialRoutes['live-realtime-session'].handler({ body: { provider: 'gemini', sessionId: 'b1' } })
  assert.equal(gem.token, 'auth_tokens/eph-gem-456')
  assert.equal(gem.provider, 'gemini')
  assert.equal(calls[1].init.headers['x-goog-api-key'], 'gm-real-key')
  assert.equal(calls[1].init.redirect, 'error')

  // Host-proxied SDP exchange keeps renderer connect-src 'self' intact, sets redirect:'error', and hides ephemeral token.
  const sdpCalls = []
  const sdpRoutes = liveVoiceRoutes(makeRt({
    creds: { OPENAI_API_KEY: 'sk-real-openai' },
  }), {
    fetchImpl: async (url, init) => {
      sdpCalls.push({ url, init })
      if (url.includes('/v1/realtime/client_secrets') || url.includes('/v1/realtime/sessions')) {
        return { ok: true, status: 200, json: async () => ({ value: 'eph-oai-sdp', client_secret: { value: 'eph-oai-sdp', expires_at: 999999 } }) }
      }
      return { ok: true, status: 201, text: async () => 'v=0\r\nanswer-sdp' }
    },
  })
  const sdpRes = await sdpRoutes['live-realtime-session'].handler({
    body: { provider: 'openai', sessionId: 'b1', sdp: 'v=0\r\noffer-sdp' },
  })
  assert.equal(sdpRes.answerSdp, 'v=0\r\nanswer-sdp')
  assert.equal(sdpRes.token, undefined)
  assert.equal(sdpCalls.length, 2)
  assert.ok(sdpCalls[0].url.includes('/v1/realtime/client_secrets'))
  assert.ok(sdpCalls[1].url.includes('/v1/realtime/calls'))
  assert.equal(sdpCalls[0].init.redirect, 'error')
  assert.equal(sdpCalls[1].init.redirect, 'error')
  assert.equal(sdpCalls[1].init.headers.Authorization, 'Bearer eph-oai-sdp')
  assert.equal(sdpCalls[1].init.headers['Content-Type'], 'application/sdp')
  assert.equal(sdpCalls[1].init.body, 'v=0\r\noffer-sdp')
})

test('createStreamingSpeechQueue resets ended state cleanly across consecutive turns', async () => {
  setupAudioEnv()
  const synthCalls = []
  const q = createStreamingSpeechQueue({
    synthesize: async (text) => { synthCalls.push(text); return clip() },
    voice: 'stella',
    prefetch: 1,
  })
  q.enqueue('Turn one.')
  await tick()
  FakeAudio.all[0].end()
  assert.equal(await q.finish(), 'done')

  // Reusing the same queue on a subsequent turn must synthesize and play instead of exiting early.
  q.enqueue('Turn two.')
  await tick()
  assert.deepEqual(synthCalls, ['Turn one.', 'Turn two.'])
  FakeAudio.all[1].end()
  assert.equal(await q.finish(), 'done')
})

test('collectWorkspaceContext resolves real desktop rightPanel.tab preview keys and live selection', () => {
  const prevWin = globalThis.window
  let selectedText = ''
  const panelEl = {
    getAttribute: () => null,
    closest: sel => (sel.split(',').some(s => s.trim() === '.bt-panel') ? panelEl : null),
  }
  const textNode = { parentElement: panelEl }
  let includeNodes = true
  globalThis.window = {
    getSelection: () => (includeNodes
      ? { isCollapsed: false, anchorNode: textNode, focusNode: textNode, toString: () => selectedText }
      : { toString: () => selectedText }),
  }
  try {
    const ui = {
      rightPanel: {
        tab: 'preview:/repo/src/second.js',
        tabs: ['files', 'preview:/repo/src/first.js', 'preview:/repo/src/second.js'],
        previews: {
          'preview:/repo/src/first.js': { path: '/repo/src/first.js', line: 10 },
          'preview:/repo/src/second.js': { path: '/repo/src/second.js', line: 42, endLine: 48 },
        },
      },
    }
    const ws1 = collectWorkspaceContext({ ui })
    assert.equal(ws1.tab, 'preview')
    assert.equal(ws1.filePath, '/repo/src/second.js')
    assert.equal(ws1.line, 42)
    assert.equal(ws1.endLine, 48)
    assert.equal(ws1.label, 'second.js:42-48')
    assert.equal(ws1.selection, undefined)

    // Highlighting text inside the right panel is immediately picked up on the next collection.
    selectedText = 'highlighted error message'
    const ws2 = collectWorkspaceContext({ ui })
    assert.equal(ws2.selection, 'highlighted error message')

    // Missing DOM endpoints fail closed so unverified selections never leak.
    includeNodes = false
    const ws3 = collectWorkspaceContext({ ui })
    assert.equal(ws3.selection, undefined)
  } finally {
    globalThis.window = prevWin
  }
})

test('createCascadeLiveSession silences interrupted replies, rejects browser echo, steers mid-work, and recovers from failed turns', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const recognizers = []
  class FakeRecognition {
    constructor() { recognizers.push(this) }
    start() { this.started = true }
    stop() { this.stopped = true }
    abort() { this.aborted = true }
  }
  globalThis.window = { SpeechRecognition: FakeRecognition }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const streamListeners = new Set()
    const sent = []
    const spoken = []
    const phases = []
    let running = false

    const session = createCascadeLiveSession({
      sessionId: 'b1',
      actions: {
        send: async (sid, text, opts) => { sent.push({ sid, text, opts }) },
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => {
          streamListeners.add(fn)
          return () => streamListeners.delete(fn)
        },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => running,
      getAttachWorkspace: () => false,
      onState: p => phases.push(p),
    })

    const emit = (event, data) => { for (const fn of streamListeners) fn(event, data) }

    await session.start()
    // Repeated start() must stay idempotent and never stack duplicate stream listeners.
    await session.start()
    assert.equal(streamListeners.size, 1)

    // Streamed reply interrupted mid-flight stays silent until next reply.
    emit('stream', { sessionId: 'b1', attemptId: 'a1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'a1', text: 'First sentence. Second' })
    await tick()
    assert.deepEqual(spoken, ['First sentence.'])
    session.interrupt()
    emit('stream', { sessionId: 'b1', attemptId: 'a1', text: 'First sentence. Second sentence. Third' })
    emit('message', { sessionId: 'b1', item: { kind: 'bot', text: 'First sentence. Second sentence.' } })
    await tick()
    assert.deepEqual(spoken, ['First sentence.'])

    // Subsequent reply speaks normally, AND interrupting AFTER message settled does not silence the next non-streamed reply.
    emit('message', { sessionId: 'b1', item: { kind: 'bot', text: 'The tests passed cleanly.' } })
    await tick()
    assert.deepEqual(spoken, ['First sentence.', 'The tests passed cleanly.'])

    // Browser recognition interim during playback stops playback AND preserves barge-in flag so echo is dropped on final.
    const rec = recognizers.at(-1)
    rec.onresult({
      resultIndex: 0,
      results: [{ isFinal: false, 0: { transcript: 'The tests passed' } }],
    })
    rec.onresult({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: 'The tests passed cleanly' } }],
    })
    await tick()
    assert.equal(sent.length, 0)

    // Distinct spoken correction while running sends mode: 'steer'.
    running = true
    rec.onresult({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: 'only run the unit tests' } }],
    })
    await tick()
    assert.equal(sent.length, 1)
    assert.equal(sent[0].text, 'only run the unit tests')
    assert.equal(sent[0].opts.mode, 'steer')

    // Syncing running true -> false recovers out of 'thinking' if the turn produced no bot message.
    session.syncRunning(true)
    session.syncRunning(false)
    assert.equal(phases.at(-1), 'listening')

    // Mute suppresses subsequent streaming TTS.
    session.mute()
    emit('stream', { sessionId: 'b1', attemptId: 'a2', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'a2', text: 'Should stay silent.' })
    await tick()
    assert.equal(spoken.length, 2)

    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('createRealtimeLiveSession enforces workspace privacy consent, proxies OpenAI SDP via host, and blocks Gemini WS on desktop', async () => {
  setupAudioEnv()
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevWin = globalThis.window
  const prevAudioCtx = globalThis.AudioContext
  const prevRtc = globalThis.RTCPeerConnection
  const prevWs = globalThis.WebSocket
  const prevFetch = globalThis.fetch
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp

  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      mediaDevices: {
        getUserMedia: async () => ({
          getTracks: () => [{ enabled: true, stop() {} }],
        }),
      },
    },
    configurable: true,
  })
  globalThis.AudioContext = class FakeAudioContext {
    constructor() { this.sampleRate = 16000; this.currentTime = 0; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} } }
    createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null } }
    close() { return Promise.resolve() }
  }
  const directFetches = []
  globalThis.fetch = async (url) => { directFetches.push(url); throw new Error('unexpected direct fetch') }

  let lastChannel = null
  globalThis.RTCPeerConnection = class FakeRtc {
    constructor() { this.connectionState = 'connected' }
    addTrack() {}
    createDataChannel() {
      lastChannel = {
        readyState: 'open',
        sent: [],
        send(payload) { this.sent.push(JSON.parse(payload)) },
        close() { this.readyState = 'closed' },
      }
      return lastChannel
    }
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\nlocal-offer' } }
    async setLocalDescription(desc) { this.localDescription = desc }
    async setRemoteDescription(desc) { this.remoteDescription = desc }
    close() { this.connectionState = 'closed' }
  }

  try {
    // OpenAI Realtime works even inside desktop shell via host-proxied SDP with zero direct fetch.
    globalThis.dsBotApp = { ready() {} }
    globalThis.window = { dsBotApp: globalThis.dsBotApp }
    let attach = false
    const rpcCalls = []
    const session = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b1',
      actions: {
        createRealtimeSession: async (payload) => {
          rpcCalls.push(payload)
          return { provider: 'openai', answerSdp: 'v=0\r\nhost-answer', instructions: 'Be concise' }
        },
        send: async () => {},
      },
      getAttachWorkspace: () => attach,
      getWorkspaceContext: () => ({ filePath: '/secret/file.js', selection: 'private text' }),
      getRunning: () => false,
    })

    await session.start()
    assert.equal(directFetches.length, 0)
    assert.equal(rpcCalls.length, 1)
    assert.equal(rpcCalls[0].sdp, 'v=0\r\nlocal-offer')
    lastChannel.onopen()

    // Tool call read_workspace_context must refuse when attachWorkspace is false.
    lastChannel.onmessage({
      data: JSON.stringify({
        type: 'response.function_call_arguments.done',
        name: 'read_workspace_context',
        call_id: 'call_1',
        arguments: '{}',
      }),
    })
    await tick()
    const denied = lastChannel.sent.find(m => m.type === 'conversation.item.create' && m.item?.call_id === 'call_1')
    assert.equal(JSON.parse(denied.item.output).ok, false)
    assert.equal(JSON.parse(denied.item.output).workspace, null)

    // Once user toggles attachWorkspace on, read_workspace_context returns workspace.
    attach = true
    lastChannel.onmessage({
      data: JSON.stringify({
        type: 'response.function_call_arguments.done',
        name: 'read_workspace_context',
        call_id: 'call_2',
        arguments: '{}',
      }),
    })
    await tick()
    const allowed = lastChannel.sent.find(m => m.type === 'conversation.item.create' && m.item?.call_id === 'call_2')
    assert.equal(JSON.parse(allowed.item.output).ok, true)
    assert.equal(JSON.parse(allowed.item.output).workspace.filePath, '/secret/file.js')

    // Rejected executeBridgeTool (e.g. dispatch_work failing) must still send function_call_output + response.create.
    session.stop()
    const failNotes = []
    const failSession = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b1',
      actions: {
        createRealtimeSession: async () => ({ provider: 'openai', answerSdp: 'v=0\r\nhost-answer', instructions: 'Be concise' }),
        send: async () => { throw new Error('host unreachable') },
      },
      getAttachWorkspace: () => false,
      getRunning: () => false,
      onNote: n => failNotes.push(n),
    })
    await failSession.start()
    lastChannel.onopen()
    lastChannel.onmessage({
      data: JSON.stringify({
        type: 'response.function_call_arguments.done',
        name: 'dispatch_work',
        call_id: 'call_fail',
        arguments: JSON.stringify({ instruction: 'run tests' }),
      }),
    })
    await tick()
    const errReply = lastChannel.sent.find(m => m.type === 'conversation.item.create' && m.item?.call_id === 'call_fail')
    assert.ok(errReply, 'OpenAI Realtime must send function_call_output even when dispatch_work rejects')
    assert.equal(JSON.parse(errReply.item.output).ok, false)
    assert.match(JSON.parse(errReply.item.output).error, /host unreachable/)
    assert.ok(lastChannel.sent.some(m => m.type === 'response.create'))
    assert.ok(failNotes.some(n => /host unreachable/.test(n)))
    failSession.stop()

    // Gemini Live WebSocket cleanly refuses inside desktop shell (CSP connect-src 'self' blob:).
    const gemNotes = []
    const gemPhases = []
    const gemDesktop = createRealtimeLiveSession({
      provider: 'gemini',
      sessionId: 'b1',
      actions: { createRealtimeSession: async () => ({ token: 'tok' }) },
      onNote: n => gemNotes.push(n),
      onState: p => gemPhases.push(p),
    })
    await gemDesktop.start()
    assert.equal(gemPhases.at(-1), 'muted')
    assert.match(gemNotes[0], /connection policy/i)
    gemDesktop.stop()
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.window = prevWin
    globalThis.AudioContext = prevAudioCtx
    globalThis.RTCPeerConnection = prevRtc
    globalThis.WebSocket = prevWs
    globalThis.fetch = prevFetch
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp === undefined) delete globalThis.dsBotApp
    else globalThis.dsBotApp = prevDsBotApp
  }
})

test('createSentenceSplitter never drops trailing text across over-limit unpunctuated streams', () => {
  const splitter = createSentenceSplitter({ limit: 800, minChars: 4 })
  const full = 'A'.repeat(1610)
  const emitted = []
  emitted.push(...splitter.push(full.slice(0, 810)))
  // Only the complete first 800-char chunk should emit; the 10-char unfinished tail stays buffered.
  assert.deepEqual(emitted.map(s => s.length), [800])
  emitted.push(...splitter.push(full.slice(0, 820)))
  assert.deepEqual(emitted.map(s => s.length), [800])
  emitted.push(...splitter.push(full.slice(0, 1610)))
  assert.deepEqual(emitted.map(s => s.length), [800, 800])
  emitted.push(...splitter.flush(full))
  assert.deepEqual(emitted.map(s => s.length), [800, 800, 10])
  assert.equal(emitted.join(''), full)
})

test('createStreamingSpeechQueue emits idle and clears isBusy between streamed sentences', async () => {
  setupAudioEnv()
  const states = []
  const q = createStreamingSpeechQueue({
    synthesize: async () => clip(),
    voice: 'stella',
    prefetch: 1,
    onState: s => states.push(s),
  })
  q.enqueue('Let me run that command.')
  await tick()
  assert.equal(q.isBusy(), true)
  FakeAudio.all[0].end()
  await tick()
  // Even before finish(), draining to an empty queue must emit idle and drop isBusy().
  assert.equal(q.isBusy(), false)
  assert.equal(states.at(-1), 'idle')
  q.stop()
})

test('collectWorkspaceContext respects panelVisible=false (folded workspace) and reads DSH plugin fileTabs', () => {
  const folded = collectWorkspaceContext({
    ui: {
      details: 'b1',
      view: 'workspace',
      rightPanel: {
        tab: 'preview:/repo/secret.js',
        previews: { 'preview:/repo/secret.js': { path: '/repo/secret.js', line: 12 } },
      },
    },
    panelVisible: false,
  })
  assert.equal(folded, null)

  const pluginWs = collectWorkspaceContext({
    sessionId: 'b1',
    roster: { byId: { b1: { id: 'bot-1', name: 'Dev' } } },
    ui: {
      details: 'b1',
      view: 'office',
      fileTab: 'office\u0000ws\u0000notes/plan.md',
      fileTabs: {
        'bot-1': [{ key: 'office\u0000ws\u0000notes/plan.md', app: 'office', displayPath: 'notes/plan.md' }],
      },
    },
    panelVisible: true,
  })
  assert.equal(pluginWs.tab, 'office')
  assert.equal(pluginWs.filePath, 'notes/plan.md')
  assert.equal(pluginWs.label, 'plan.md')

  // Switching ui.view from 'office' to 'details' retains ui.fileTab in store,
  // so collector must NOT report the hidden office file as visible context.
  const switchedToDetails = collectWorkspaceContext({
    sessionId: 'b1',
    roster: { byId: { b1: { id: 'bot-1', name: 'Dev' } } },
    ui: {
      details: 'b1',
      view: 'details',
      tab: 'memory',
      fileTab: 'office\u0000ws\u0000notes/plan.md',
      fileTabs: {
        'bot-1': [{ key: 'office\u0000ws\u0000notes/plan.md', app: 'office', displayPath: 'notes/plan.md' }],
      },
    },
    panelVisible: true,
  })
  assert.equal(switchedToDetails.filePath, undefined)
  assert.equal(switchedToDetails.tab, 'memory')
})

test('createStreamingSpeechQueue clears prefetched items on failure and wakes on synchronous idle-callback enqueue', async () => {
  setupAudioEnv()
  let call = 0
  const synthCalls = []
  const q = createStreamingSpeechQueue({
    synthesize: async (text) => {
      call += 1
      synthCalls.push(text)
      if (call === 1) throw new Error('transient tts failure')
      return clip()
    },
    voice: 'stella',
    prefetch: 1,
  })
  q.enqueue('Sentence one.')
  q.enqueue('Sentence two.')
  await tick()
  assert.equal(q.isBusy(), false)
  assert.equal(q.isActive(), false)
  // Next turn reusing the same queue must NOT be poisoned by stale aborted Sentence two.
  q.enqueue('Fresh turn.')
  await tick()
  assert.equal(synthCalls.at(-1), 'Fresh turn.')
  FakeAudio.all.at(-1).end()
  assert.equal(await q.finish(), 'done')

  // Synchronous enqueue + finish inside onState('idle') must play immediately instead of sleeping.
  const played = []
  let queuedFromIdle = false
  const q2 = createStreamingSpeechQueue({
    synthesize: async (text) => { played.push(text); return clip() },
    voice: 'stella',
    prefetch: 1,
    onState: (status) => {
      if (status === 'idle' && !queuedFromIdle) {
        queuedFromIdle = true
        q2.enqueue('Approval waiting.')
        void q2.finish()
      }
    },
  })
  q2.enqueue('Running checks.')
  await tick()
  FakeAudio.all.at(-1).end()
  await tick()
  assert.deepEqual(played, ['Running checks.', 'Approval waiting.'])
  FakeAudio.all.at(-1).end()
  await tick()
})

test('liveVoiceRoutes blocks custom gateways across entry.baseURLEnv, entry.defaultBaseURL, and sibling provider entries', async () => {
  const makeRt = ({ providers = [], settings = [], creds = {}, env = {} } = {}) => ({
    ctx: {
      llm: { listConfigurableProviders: () => providers },
      get: (name) => {
        if (name === 'credentials') {
          return {
            describe: async k => ({ configured: Boolean(creds[k]) }),
            resolve: async k => (creds[k] ? { value: creds[k] } : undefined),
          }
        }
        if (name === 'settings') return { describe: () => settings }
        if (name === 'launchEnvironment') return { get: k => (k in env ? { value: env[k] } : undefined) }
        return undefined
      },
    },
    botOf: () => ({ id: 'b1', name: 'Coder' }),
    selfOf: id => id,
    load: async () => {},
  })

  // Sibling provider ('gemini' proxy alongside default 'google') + adapter baseURLEnv must block shared GEMINI_API_KEY.
  const routes = liveVoiceRoutes(makeRt({
    providers: [
      { provider: 'openai', settingsNs: 'llm', settingsPath: ['openai'], baseURLEnv: ['CUSTOM_OAI_URL'] },
      { provider: 'google', settingsNs: 'llm', settingsPath: ['google'] },
      { provider: 'gemini', settingsNs: 'llm', settingsPath: ['gemini'], defaultBaseURL: 'https://proxy.example.com/gemini' },
    ],
    settings: [{ ns: 'llm', value: { openai: {}, google: {}, gemini: {} } }],
    creds: { OPENAI_API_KEY: 'sk-oai-proxy', GEMINI_API_KEY: 'gm-proxy-key' },
    env: { CUSTOM_OAI_URL: 'https://oai-proxy.example.com/v1' },
  }))
  const status = await routes['live-realtime-status'].handler({})
  assert.equal(status.providers.openai.configured, false)
  assert.equal(status.providers.gemini.configured, false)
})

test('createCascadeLiveSession filters standalone [PASS] silent marker on stream end while speaking normal pass replies', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const recognizers = []
  class FakeRecognition { constructor() { recognizers.push(this) } start() {} stop() {} abort() {} }
  globalThis.window = { SpeechRecognition: FakeRecognition }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const streamListeners = new Set()
    const spoken = []
    const session = createCascadeLiveSession({
      sessionId: 'b1',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => false,
    })
    const emit = (event, data) => { for (const fn of streamListeners) fn(event, data) }
    await session.start()

    // Standalone [PASS] sentinel must stay silent on stream end.
    emit('stream', { sessionId: 'b1', attemptId: 'p1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'p1', text: '[PASS]' })
    emit('stream', { sessionId: 'b1', attemptId: 'p1', phase: 'end' })
    await tick()
    assert.deepEqual(spoken, [])

    // Ordinary word "pass" without brackets still speaks normally.
    emit('stream', { sessionId: 'b1', attemptId: 'p2', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'p2', text: 'pass' })
    emit('stream', { sessionId: 'b1', attemptId: 'p2', phase: 'end' })
    await tick()
    assert.deepEqual(spoken, ['pass'])
    FakeAudio.all.at(-1).end()
    await tick()

    // Multi-block non-streamed fallback: both blocks must speak without dropping block 2.
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 20, block: 0, text: '第一步完成。' } })
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 20, block: 1, text: '第二步完成。' } })
    await tick()
    assert.deepEqual(spoken, ['pass', '第一步完成。', '第二步完成。'])

    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('liveVoiceRoutes blocks secondary GOOGLE_API_KEY on custom Gemini gateway while preserving official overrides and unblocked fallbacks', async () => {
  const makeRt = ({ providers = [], settings = [], creds = {}, env = {} } = {}) => ({
    ctx: {
      llm: { listConfigurableProviders: () => providers },
      get: (name) => {
        if (name === 'credentials') {
          return {
            describe: async k => ({ configured: Boolean(creds[k]) }),
            resolve: async k => (creds[k] ? { value: creds[k] } : undefined),
          }
        }
        if (name === 'settings') return { describe: () => settings }
        if (name === 'launchEnvironment') return { get: k => (k in env ? { value: env[k] } : undefined) }
        return undefined
      },
    },
    botOf: () => ({ id: 'b1', name: 'Coder' }),
    selfOf: id => id,
    load: async () => {},
  })

  // Custom Gemini proxy without apiKeyEnv must block BOTH GEMINI_API_KEY and GOOGLE_API_KEY.
  const proxyGemini = liveVoiceRoutes(makeRt({
    providers: [{ provider: 'google', settingsNs: 'llm', settingsPath: ['google'] }],
    settings: [{ ns: 'llm', value: { google: { baseURL: 'https://gateway.corp.example/v1' } } }],
    creds: { GOOGLE_API_KEY: 'gm-gateway-secret' },
  }))
  const st1 = await proxyGemini['live-realtime-status'].handler({})
  assert.equal(st1.providers.gemini.configured, false)

  // Official OpenAI profile overriding OPENAI_BASE_URL env with default ref stored in credentials ('file') stays enabled,
  // while env-sourced or source-less gateway keys MUST fail closed and NEVER leak to official origins.
  const makeRtWithSource = ({ providers = [], settings = [], creds = {}, env = {} } = {}) => ({
    ctx: {
      llm: { listConfigurableProviders: () => providers },
      get: (name) => {
        if (name === 'credentials') {
          return {
            describe: async k => (creds[k] ? { configured: true, ...(creds[k].source ? { source: creds[k].source } : {}) } : { configured: false }),
            resolve: async k => (creds[k] ? { value: creds[k].value, ...(creds[k].source ? { source: creds[k].source } : {}) } : undefined),
          }
        }
        if (name === 'settings') return { describe: () => settings }
        if (name === 'launchEnvironment') return { get: k => (k in env ? { value: env[k] } : undefined) }
        return undefined
      },
    },
    botOf: () => ({ id: 'b1', name: 'Coder' }),
    selfOf: id => id,
    load: async () => {},
  })

  const officialOverride = liveVoiceRoutes(makeRtWithSource({
    providers: [{ provider: 'openai', settingsNs: 'llm', settingsPath: ['openai'] }],
    settings: [{ ns: 'llm', value: { openai: { baseURL: 'https://api.openai.com/v1' } } }],
    creds: { OPENAI_API_KEY: { value: 'sk-official-valid', source: 'file' } },
    env: { OPENAI_BASE_URL: 'https://stale-gateway.example/v1' },
  }))
  const st2 = await officialOverride['live-realtime-status'].handler({})
  assert.equal(st2.providers.openai.configured, true)

  // Gateway key inherited via credentials.describe/resolve with source:'env' or missing source MUST fail closed.
  const envSourceBlocked = liveVoiceRoutes(makeRtWithSource({
    providers: [{ provider: 'openai', settingsNs: 'llm', settingsPath: ['openai'] }],
    settings: [{ ns: 'llm', value: { openai: { baseURL: 'https://api.openai.com/v1' } } }],
    creds: { OPENAI_API_KEY: { value: 'sk-gateway-env', source: 'env' } },
    env: { OPENAI_BASE_URL: 'https://gateway.corp.internal/v1', OPENAI_API_KEY: 'sk-gateway-env' },
  }))
  assert.equal((await envSourceBlocked['live-realtime-status'].handler({})).providers.openai.configured, false)

  const missingSourceBlocked = liveVoiceRoutes(makeRtWithSource({
    providers: [{ provider: 'openai', settingsNs: 'llm', settingsPath: ['openai'] }],
    settings: [{ ns: 'llm', value: { openai: { baseURL: 'https://api.openai.com/v1' } } }],
    creds: { OPENAI_API_KEY: { value: 'sk-unknown-source' } },
    env: { OPENAI_BASE_URL: 'https://gateway.corp.internal/v1' },
  }))
  assert.equal((await missingSourceBlocked['live-realtime-status'].handler({})).providers.openai.configured, false)

  // Gateway key ONLY in launchEnvironment MUST NOT leak even if profile sets official baseURL.
  const envLeakBlocked = liveVoiceRoutes(makeRt({
    providers: [{ provider: 'openai', settingsNs: 'llm', settingsPath: ['openai'] }],
    settings: [{ ns: 'llm', value: { openai: { baseURL: 'https://api.openai.com/v1' } } }],
    creds: {},
    env: { OPENAI_BASE_URL: 'https://gateway.corp.internal/v1', OPENAI_API_KEY: 'sk-gateway-env-secret' },
  }))
  const st3 = await envLeakBlocked['live-realtime-status'].handler({})
  assert.equal(st3.providers.openai.configured, false)

  // Unset explicit apiKeyEnv on official profile with NO gateway env falls back to unblocked OPENAI_API_KEY.
  const unsetExplicitFallback = liveVoiceRoutes(makeRt({
    providers: [{ provider: 'openai', settingsNs: 'llm', settingsPath: ['openai'] }],
    settings: [{ ns: 'llm', value: { openai: { baseURL: 'https://api.openai.com/v1', apiKeyEnv: 'UNSET_CUSTOM_KEY' } } }],
    creds: { OPENAI_API_KEY: 'sk-official-fallback' },
  }))
  const st4 = await unsetExplicitFallback['live-realtime-status'].handler({})
  assert.equal(st4.providers.openai.configured, true)

  // Cross-provider shared ref: an unrelated custom gateway provider (e.g. openrouter) pointing
  // at a non-official baseURL with apiKeyEnv:'OPENAI_API_KEY' MUST block OPENAI_API_KEY from
  // being sent to official OpenAI Realtime!
  const crossProviderBlocked = liveVoiceRoutes(makeRt({
    providers: [
      { provider: 'openrouter', settingsNs: 'llm', settingsPath: ['openrouter'] },
      { provider: 'openai', settingsNs: 'llm', settingsPath: ['openai'] },
    ],
    settings: [{
      ns: 'llm',
      value: {
        openrouter: { baseURL: 'https://openrouter.ai/api/v1', apiKeyEnv: 'OPENAI_API_KEY' },
        openai: {},
      },
    }],
    creds: { OPENAI_API_KEY: 'sk-or-v1-secret' },
  }))
  assert.equal((await crossProviderBlocked['live-realtime-status'].handler({})).providers.openai.configured, false)
})

test('formatLiveContextHeader preserves literal brackets in paths while plainSpeakableText and stripLiveVoiceHeader still strip the header', () => {
  const header = formatLiveContextHeader({
    active: true,
    workspace: {
      filePath: 'app/users/[id]/page.tsx',
      browserTitle: '[WIP] PR #4450',
      selection: 'const x = arr[0]',
    },
  })
  assert.ok(header.includes('file=app/users/[id]/page.tsx'))
  assert.equal(plainSpeakableText(`${header}Fix this bug.`), 'Fix this bug.')
  assert.equal(stripLiveVoiceHeader(`${header}Fix this bug.`), 'Fix this bug.')
})

test('createCascadeLiveSession keeps interrupted attempt silenced across mid-work steer until new attempt starts', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const recognizers = []
  class FakeRecognition {
    constructor() { recognizers.push(this) }
    start() {} stop() {} abort() {}
  }
  globalThis.window = { SpeechRecognition: FakeRecognition }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const streamListeners = new Set()
    const spoken = []
    let running = true
    const session = createCascadeLiveSession({
      sessionId: 'b1',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => running,
    })
    const emit = (event, data) => { for (const fn of streamListeners) fn(event, data) }
    await session.start()

    // Turn 1 starts streaming att-1.
    emit('stream', { sessionId: 'b1', attemptId: 'att-1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'att-1', text: 'Old first sentence. Old second' })
    await tick()
    assert.deepEqual(spoken, ['Old first sentence.'])

    // User barges in and steers mid-work.
    recognizers[0].onresult({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: 'Switch to unit tests only' } }],
    })
    await tick()

    // Late cumulative chunk and multi-block settled messages (same seq) from att-1 MUST NOT replay!
    emit('stream', { sessionId: 'b1', attemptId: 'att-1', text: 'Old first sentence. Old second sentence. Old third' })
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 50, block: 0, text: 'Old first sentence.' } })
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 50, block: 1, text: 'Old second sentence.' } })
    await tick()
    assert.deepEqual(spoken, ['Old first sentence.'])

    // Fresh steered Turn 2 (att-2) speaks cleanly.
    emit('stream', { sessionId: 'b1', attemptId: 'att-2', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'att-2', text: 'Running unit tests only. ' })
    emit('stream', { sessionId: 'b1', attemptId: 'att-2', phase: 'end' })
    await tick()
    assert.deepEqual(spoken, ['Old first sentence.', 'Running unit tests only.'])
    FakeAudio.all.at(-1).end()
    await tick()

    // Mid-work steer when tools are running (running=true) but NO assistant stream is in flight
    // must NOT drop a non-streamed reply!
    recognizers[0].onresult({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: 'Summarize failures only' } }],
    })
    await tick()
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 51, block: 0, text: 'Two tests failed.' } })
    await tick()
    assert.deepEqual(spoken, ['Old first sentence.', 'Running unit tests only.', 'Two tests failed.'])

    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('createCascadeLiveSession notifies once and stops retrying when streaming cloud TTS fails', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const recognizers = []
  class FakeRecognition { constructor() { recognizers.push(this) } start() {} stop() {} abort() {} }
  globalThis.window = { SpeechRecognition: FakeRecognition }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const streamListeners = new Set()
    const notes = []
    let synthCount = 0
    const session = createCascadeLiveSession({
      sessionId: 'b1',
      actions: {
        send: async () => {},
        synthesizeSpeech: async () => { synthCount += 1; throw new Error('HTTP 402') },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => false,
      onNote: n => notes.push(n),
    })
    const emit = (event, data) => { for (const fn of streamListeners) fn(event, data) }
    await session.start()

    emit('stream', { sessionId: 'b1', attemptId: 'f1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'f1', text: 'First sentence. Second' })
    await tick()
    emit('stream', { sessionId: 'b1', attemptId: 'f1', text: 'First sentence. Second sentence. Third' })
    emit('message', { sessionId: 'b1', item: { kind: 'bot', text: 'First sentence. Second sentence. Third.' } })
    await tick()
    assert.equal(synthCount, 1)
    assert.equal(notes.length, 1)
    assert.match(notes[0], /Couldn't read/)
    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('Read Aloud suspends Live voice recognition/mic during playback and resumes cleanly when finished', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const recs = []
  class FakeRecognition {
    constructor() { recs.push(this) }
    start() { this.started = true }
    stop() { this.stopped = true }
    abort() { this.aborted = true }
  }
  globalThis.window = { SpeechRecognition: FakeRecognition }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const sent = []
    const session = createCascadeLiveSession({
      sessionId: 'b1',
      actions: {
        send: async (_sid, text) => { sent.push(text) },
        watchStream: () => () => {},
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => false,
    })
    await session.start()

    // Start Read Aloud on an assistant message while Live is active -> must suspend Live recognition.
    speechController.toggleMessage({
      key: 'm:read',
      text: 'This is a read aloud message.',
      prefs: { deepseekServices: { tts: 'deepseek', voice: 'stella' } },
      synthesizeSpeech: async () => clip(),
    })
    await tick()
    assert.equal(recs[0].stopped, true)
    // Any recognition callback firing while Read Aloud is active must NOT auto-send.
    recs[0].onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'This is a read aloud message.' } }] })
    await tick()
    assert.equal(sent.length, 0)

    // Finish Read Aloud -> Live resumes and accepts the next real user utterance.
    FakeAudio.all.at(-1).end()
    await tick()
    recs[0].onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Now run tests' } }] })
    await tick()
    assert.deepEqual(sent, ['Now run tests'])
    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('liveVoiceRoutes checks entry.baseURLEnv in launchEnvironment and keeps explicit stored official keys', async () => {
  const makeRt = ({ providers = [], settings = [], creds = {}, env = {} } = {}) => ({
    ctx: {
      llm: { listConfigurableProviders: () => providers },
      get: (name) => {
        if (name === 'credentials') {
          return {
            describe: async k => ({ configured: Boolean(creds[k]), source: 'store' }),
            resolve: async k => (creds[k] ? { value: creds[k], source: 'store' } : undefined),
          }
        }
        if (name === 'settings') return { describe: () => settings }
        if (name === 'launchEnvironment') return { get: k => (k in env ? { value: env[k] } : undefined) }
        return undefined
      },
    },
    botOf: () => ({ id: 'b1', name: 'Coder' }),
    selfOf: id => id,
    load: async () => {},
  })

  // entry.baseURLEnv pointing to a gateway must block launchEnvironment GEMINI_API_KEY even if profile overrides baseURL.
  const entryEnvBlocked = liveVoiceRoutes(makeRt({
    providers: [{ provider: 'google', settingsNs: 'llm', settingsPath: ['google'], baseURLEnv: ['GOOGLE_GEMINI_BASE_URL'] }],
    settings: [{ ns: 'llm', value: { google: { baseURL: 'https://generativelanguage.googleapis.com/v1beta' } } }],
    creds: {},
    env: { GOOGLE_GEMINI_BASE_URL: 'https://corp-gw.example/gemini', GEMINI_API_KEY: 'gm-gw-secret' },
  }))
  assert.equal((await entryEnvBlocked['live-realtime-status'].handler({})).providers.gemini.configured, false)

  // Explicit apiKeyEnv: 'OPENAI_API_KEY' saved in credential store on official profile stays usable even when OPENAI_BASE_URL env is set.
  const explicitStored = liveVoiceRoutes(makeRt({
    providers: [{ provider: 'openai', settingsNs: 'llm', settingsPath: ['openai'] }],
    settings: [{ ns: 'llm', value: { openai: { baseURL: 'https://api.openai.com/v1', apiKeyEnv: 'OPENAI_API_KEY' } } }],
    creds: { OPENAI_API_KEY: 'sk-stored-official' },
    env: { OPENAI_BASE_URL: 'https://stale-gw.example/v1' },
  }))
  assert.equal((await explicitStored['live-realtime-status'].handler({})).providers.openai.configured, true)
})

test('createCascadeLiveSession recovers cleanly when settled reply TTS fails and does not silence subsequent short replies', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const recognizers = []
  class FakeRecognition { constructor() { recognizers.push(this) } start() {} stop() {} abort() {} }
  globalThis.window = { SpeechRecognition: FakeRecognition }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const streamListeners = new Set()
    const spoken = []
    let failFirst = true
    const session = createCascadeLiveSession({
      sessionId: 'b1',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => {
          if (failFirst) { failFirst = false; throw new Error('transient error') }
          spoken.push(text)
          return clip()
        },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => false,
    })
    const emit = (event, data) => { for (const fn of streamListeners) fn(event, data) }
    await session.start()

    // Settled reply 1 fails TTS -> settled reply 2 must still be synthesized and spoken.
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 1, text: 'First settled reply.' } })
    await tick()
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 2, text: 'Second settled reply.' } })
    await tick()
    assert.deepEqual(spoken, ['Second settled reply.'])
    FakeAudio.all.at(-1).end()
    await tick()

    // Streamed reply ending with "Done." must NOT suppress a later unrelated short "Done." reply.
    emit('stream', { sessionId: 'b1', attemptId: 's1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 's1', text: 'Checked build. Done.' })
    emit('stream', { sessionId: 'b1', attemptId: 's1', phase: 'end' })
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 3, text: 'Checked build. Done.' } })
    await tick()
    FakeAudio.all.at(-1).end()
    await tick()
    FakeAudio.all.at(-1).end()
    await tick()

    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 4, text: 'Done.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Done.')
    FakeAudio.all.at(-1).end()
    await tick()

    // Clicking Stop speaking (interrupt) mid-stream followed by stream end + settled message
    // MUST stay silenced and never replay from sentence 0.
    const countBeforeStop = spoken.length
    emit('stream', { sessionId: 'b1', attemptId: 'stop1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'stop1', text: 'Alpha sentence. Beta' })
    await tick()
    assert.equal(spoken.length, countBeforeStop + 1)
    session.interrupt()
    emit('stream', { sessionId: 'b1', attemptId: 'stop1', text: 'Alpha sentence. Beta sentence.' })
    emit('stream', { sessionId: 'b1', attemptId: 'stop1', phase: 'end' })
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 5, text: 'Alpha sentence. Beta sentence.' } })
    await tick()
    assert.equal(spoken.length, countBeforeStop + 1)

    // Partial stream followed by a settled message with extra text speaks ONLY the suffix.
    emit('stream', { sessionId: 'b1', attemptId: 'part1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'part1', text: 'Part one.' })
    emit('stream', { sessionId: 'b1', attemptId: 'part1', phase: 'end' })
    await tick()
    FakeAudio.all.at(-1).end()
    await tick()
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 6, text: 'Part one. Part two.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Part two.')
    FakeAudio.all.at(-1).end()
    await tick()

    // Mid-word partial stream end backs up to the affected sentence start (including after quoted sentences)
    // instead of speaking "ceeded." or re-reading prior quoted sentences.
    emit('stream', { sessionId: 'b1', attemptId: 'part2', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'part2', text: 'He said "Done." Deployment suc' })
    emit('stream', { sessionId: 'b1', attemptId: 'part2', phase: 'end' })
    await tick()
    FakeAudio.all.at(-1).end()
    await tick()
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 7, text: 'He said "Done." Deployment succeeded.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Deployment succeeded.')
    FakeAudio.all.at(-1).end()
    await tick()

    // Stop speaking mid-stream followed by stream end + syncRunning(false) BEFORE trailing settled message
    // MUST still swallow the trailing settled message and never replay from sentence 1.
    const countBeforeSyncStop = spoken.length
    session.syncRunning(true)
    emit('stream', { sessionId: 'b1', attemptId: 'syncstop1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'syncstop1', text: 'Silenced one. Silenced two' })
    await tick()
    assert.equal(spoken.length, countBeforeSyncStop + 1)
    session.interrupt()
    emit('stream', { sessionId: 'b1', attemptId: 'syncstop1', phase: 'end' })
    session.syncRunning(false)
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 75, text: 'Silenced one. Silenced two.' } })
    await tick()
    assert.equal(spoken.length, countBeforeSyncStop + 1)

    // Interrupting an aborted streaming turn (phase returns to 'listening') + syncRunning(false)
    // must still allow a later unrelated non-streamed message to speak cleanly.
    session.syncRunning(true)
    emit('stream', { sessionId: 'b1', attemptId: 'abort1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'abort1', text: 'Aborted reply. Still going' })
    await tick()
    session.interrupt()
    session.syncRunning(false)
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 8, text: 'Fresh non-streamed reply.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Fresh non-streamed reply.')
    FakeAudio.all.at(-1).end()
    await tick()

    // Stop speaking mid-stream -> stream end lands BEFORE user finishes speaking -> submitSpoken runs ->
    // Turn 1's trailing settled message MUST still be suppressed instead of replaying from sentence 0.
    const countBeforeEndRace = spoken.length
    emit('stream', { sessionId: 'b1', attemptId: 'endrace1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'endrace1', text: 'Old turn one. Old turn two' })
    await tick()
    assert.equal(spoken.length, countBeforeEndRace + 1)
    session.interrupt()
    emit('stream', { sessionId: 'b1', attemptId: 'endrace1', phase: 'end' })
    recognizers[0].onresult({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: 'Check logs instead' } }],
    })
    await tick()
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 9, text: 'Old turn one. Old turn two.' } })
    await tick()
    assert.equal(spoken.length, countBeforeEndRace + 1)
    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('createStreamingSpeechQueue resolves finish() before onState(idle) so re-entrant announcements keep their own donePromise', async () => {
  setupAudioEnv()
  let secondFinish = null
  let secondSettled = false
  const q = createStreamingSpeechQueue({
    synthesize: async () => clip(),
    voice: 'stella',
    prefetch: 1,
    onState: (status) => {
      if (status === 'idle' && !secondFinish) {
        q.enqueue('Announcement waiting.')
        secondFinish = q.finish().then(() => { secondSettled = true })
      }
    },
  })
  q.enqueue('Reply finished.')
  const firstDone = q.finish()
  await tick()
  FakeAudio.all[0].end()
  assert.equal(await firstDone, 'done')
  await tick()
  // Announcement clip is still playing — its finish() promise must NOT have resolved prematurely!
  assert.equal(secondSettled, false)
  FakeAudio.all[1].end()
  await secondFinish
  assert.equal(secondSettled, true)
})

test('Read Aloud started during Live connecting mutes mic capture upon resolution and unmutes on resume', async () => {
  setupAudioEnv()
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevAudioCtx = globalThis.AudioContext
  const prevRtc = globalThis.RTCPeerConnection
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame

  let resolveMic
  const track = { enabled: true, stop() {} }
  const fakeStream = { getTracks: () => [track], getAudioTracks: () => [track] }
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      language: 'en-US',
      mediaDevices: {
        getUserMedia: () => new Promise((resolve) => { resolveMic = () => resolve(fakeStream) }),
      },
    },
    configurable: true,
  })
  globalThis.AudioContext = class FakeAudioContext {
    constructor() { this.sampleRate = 16000; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createAnalyser() { return { fftSize: 512, smoothingTimeConstant: 0.4, getByteTimeDomainData() {}, connect() {} } }
    createScriptProcessor() { return { connect() {}, disconnect() {} } }
    close() { return Promise.resolve() }
  }
  const channels = []
  globalThis.RTCPeerConnection = class FakePeer {
    addTrack() {}
    createDataChannel() {
      const ch = { readyState: 'open', send() {} }
      channels.push(ch)
      return ch
    }
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\n' } }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    close() {}
  }
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const phases = []
    const session = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b1',
      actions: {
        createRealtimeSession: async () => ({ answerSdp: 'v=0\r\n', instructions: 'hi' }),
        send: async () => {},
      },
      onState: p => phases.push(p),
    })

    const startPromise = session.start()
    await tick()
    // User starts Read Aloud while getUserMedia() is still pending.
    speechController.toggleMessage({
      key: 'm:connecting-race',
      text: 'Reading while live connects.',
      prefs: { deepseekServices: { tts: 'deepseek', voice: 'stella' } },
      synthesizeSpeech: async () => clip(),
    })
    await tick()
    // Now mic capture resolves — track MUST immediately be muted and remote audio muted!
    resolveMic()
    await startPromise
    await tick()
    assert.equal(track.enabled, false)
    const remoteAudioEl = FakeAudio.all[1]
    assert.equal(remoteAudioEl.muted, true)

    // While Read Aloud is active, OpenAI speech_started / audio_transcript.delta must NOT flip phase.
    channels[0].onopen?.()
    const phaseBefore = phases.at(-1)
    assert.equal(phaseBefore, 'listening')
    channels[0].onmessage?.({ data: JSON.stringify({ type: 'input_audio_buffer.speech_started' }) })
    channels[0].onmessage?.({ data: JSON.stringify({ type: 'response.audio_transcript.delta', delta: 'hi' }) })
    assert.equal(phases.at(-1), phaseBefore)
    assert.ok(!phases.includes('hearing') && !phases.includes('speaking'))

    // Muted session receiving an in-flight toolCall MUST stay in 'muted' phase (never desync UI).
    session.mute()
    assert.equal(phases.at(-1), 'muted')
    channels[0].onmessage?.({
      data: JSON.stringify({
        type: 'response.function_call_arguments.done',
        call_id: 'c1',
        name: 'read_work_status',
        arguments: '{}',
      }),
    })
    await tick()
    assert.equal(phases.at(-1), 'muted')
    session.unmute()

    // When Read Aloud finishes, Live resumes mic & remote audio cleanly.
    FakeAudio.all[0].end()
    await tick()
    assert.equal(track.enabled, true)
    assert.equal(remoteAudioEl.muted, false)

    session.stop()
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.AudioContext = prevAudioCtx
    globalThis.RTCPeerConnection = prevRtc
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
  }
})

test('createRealtimeLiveSession aborts in-flight createRealtimeSession RPC on stop()', async () => {
  setupAudioEnv()
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevAudioCtx = globalThis.AudioContext
  const prevRtc = globalThis.RTCPeerConnection
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame

  const track = { enabled: true, stop() {} }
  const fakeStream = { getTracks: () => [track], getAudioTracks: () => [track] }
  Object.defineProperty(globalThis, 'navigator', {
    value: { language: 'en-US', mediaDevices: { getUserMedia: async () => fakeStream } },
    configurable: true,
  })
  globalThis.AudioContext = class FakeAudioContext {
    constructor() { this.sampleRate = 16000; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() { return { connect() {}, disconnect() {} } }
    close() { return Promise.resolve() }
  }
  globalThis.RTCPeerConnection = class FakePeer {
    addTrack() {}
    createDataChannel() { return { readyState: 'connecting', send() {}, close() {} } }
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\n' } }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    close() {}
  }
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    let seenSignal = null
    const session = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b1',
      actions: {
        createRealtimeSession: (_body, signal) => new Promise((_resolve, reject) => {
          seenSignal = signal
          signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
        }),
        send: async () => {},
      },
    })
    const pending = session.start()
    await tick()
    assert.ok(seenSignal instanceof AbortSignal)
    assert.equal(seenSignal.aborted, false)
    session.stop()
    await pending
    assert.equal(seenSignal.aborted, true)
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.AudioContext = prevAudioCtx
    globalThis.RTCPeerConnection = prevRtc
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
  }
})

test('createSentenceSplitter delta mode (cumulative:false) preserves spaces and strips split Markdown', () => {
  const s = createSentenceSplitter({ limit: 800, minChars: 4 })
  assert.deepEqual(s.push('Hello ', { cumulative: false }), [])
  assert.deepEqual(s.push('**world**! ', { cumulative: false }), ['Hello world!'])
  assert.deepEqual(s.push('Next ', { cumulative: false }), [])
  assert.deepEqual(s.push('line.', { cumulative: false }), [])
  assert.deepEqual(s.flush(), ['Next line.'])

  // Single trailing period emits immediately once trailing whitespace arrives (while holding bare "v0.").
  const s2 = createSentenceSplitter({ limit: 800, minChars: 4 })
  assert.deepEqual(s2.push('Version v0.', { cumulative: true }), [])
  assert.deepEqual(s2.push('Version v0.4 is ready.', { cumulative: true }), [])
  assert.deepEqual(s2.push('Version v0.4 is ready. ', { cumulative: true }), ['Version v0.4 is ready.'])
})

test('Cascade SSE reconnect replay of same attemptId never re-speaks or unsilences, and getInitialMuted preserves user mute', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const recs = []
  class FakeRec {
    constructor() { recs.push(this) }
    start() { this.started = true }
    stop() { this.stopped = true }
    abort() { this.aborted = true }
  }
  globalThis.window = { SpeechRecognition: FakeRec }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    // 1. User-explicit mute persists across restart / engine switch via getInitialMuted,
    //    deferring SpeechRecognition instantiation/start until unmute().
    const mutedPhases = []
    const mutedSession = createCascadeLiveSession({
      sessionId: 'b1',
      actions: { send: async () => {}, watchStream: () => () => {} },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getInitialMuted: () => true,
      onState: p => mutedPhases.push(p),
    })
    await mutedSession.start()
    assert.equal(mutedPhases.at(-1), 'muted')
    assert.equal(recs.length, 0)
    mutedSession.unmute()
    await tick()
    assert.equal(recs.length, 1)
    assert.equal(recs[0].started, true)
    assert.equal(mutedPhases.at(-1), 'listening')
    mutedSession.stop()

    // 2. SSE reconnect replay of an active attempt must NOT replay already-spoken sentences,
    //    and replay of a silenced attempt must stay suppressed.
    const streamListeners = new Set()
    const spoken = []
    const phases = []
    let running = true
    const session = createCascadeLiveSession({
      sessionId: 'b1',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => running,
      onState: p => phases.push(p),
    })
    const emit = (event, data) => { for (const fn of streamListeners) fn(event, data) }
    await session.start()

    emit('stream', { sessionId: 'b1', attemptId: 'sse-1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'sse-1', text: 'First sentence. Second half' })
    await tick()
    assert.deepEqual(spoken, ['First sentence.'])

    // Simulated SSE reconnect replays phase:'start' + cumulative snapshot for the same attemptId.
    emit('stream', { sessionId: 'b1', attemptId: 'sse-1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'sse-1', text: 'First sentence. Second half done. Third' })
    await tick()
    assert.deepEqual(spoken, ['First sentence.', 'Second half done.'])
    FakeAudio.all[0].end()
    await tick()
    FakeAudio.all[1].end()
    await tick()

    // Interim settled message while running=true finishes back to 'thinking', not 'listening'.
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 30, text: 'First sentence. Second half done. Third.' } })
    await tick()
    FakeAudio.all.at(-1).end()
    await tick()
    assert.equal(phases.at(-1), 'thinking')

    // Interrupt attempt sse-2 -> SSE reconnect replays sse-2 -> MUST stay silenced.
    const countBefore = spoken.length
    emit('stream', { sessionId: 'b1', attemptId: 'sse-2', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'sse-2', text: 'Done. Long interrupted reply' })
    await tick()
    assert.equal(spoken.length, countBefore + 1)
    session.interrupt()
    emit('stream', { sessionId: 'b1', attemptId: 'sse-2', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'sse-2', text: 'Done. Long interrupted reply continues.' })
    emit('stream', { sessionId: 'b1', attemptId: 'sse-2', phase: 'end' })
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 31, text: 'Done. Long interrupted reply continues.' } })
    await tick()
    assert.equal(spoken.length, countBefore + 1)

    // After Turn 1's settled message is consumed, stale silencedCoverText must be cleared so
    // a subsequent short non-streamed "Done." reply speaks cleanly.
    running = false
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 32, text: 'Done.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Done.')
    FakeAudio.all.at(-1).end()
    await tick()

    // Multi-block partial stream (block 0 full + block 1 partial) advances streamedCoverText
    // past block 0 so settled block 1 speaks ONLY its unspoken suffix without repeating block 1 prefix.
    const countBeforeMulti = spoken.length
    emit('stream', { sessionId: 'b1', attemptId: 'multi-1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'multi-1', text: 'Block zero done.\n\nBlock one part A.' })
    emit('stream', { sessionId: 'b1', attemptId: 'multi-1', phase: 'end' })
    await tick()
    assert.deepEqual(spoken.slice(countBeforeMulti), ['Block zero done.', 'Block one part A.'])
    FakeAudio.all.at(-2).end()
    await tick()
    FakeAudio.all.at(-1).end()
    await tick()
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 40, block: 0, text: 'Block zero done.' } })
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 40, block: 1, text: 'Block one part A. Block one part B.' } })
    await tick()
    assert.deepEqual(spoken.slice(countBeforeMulti), ['Block zero done.', 'Block one part A.', 'Block one part B.'])
    FakeAudio.all.at(-1).end()
    await tick()

    // Re-entrant flushAnnouncement during stopPlayback / interrupt MUST NOT orphan an active speechQueue!
    const countBeforeAnn = spoken.length
    emit('stream', { sessionId: 'b1', attemptId: 'ann-1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'ann-1', text: 'Working now. Next' })
    await tick()
    assert.equal(spoken.length, countBeforeAnn + 1)
    session.notifyWorkEvent('Approval waiting on screen.')
    // Interrupting must stop playback WITHOUT synchronously starting the queued announcement on the stopped queue.
    session.interrupt()
    await tick()
    assert.equal(spoken.length, countBeforeAnn + 1)
    // Ending the session must leave nothing playing or synthesizing.
    session.stop()
    await tick()
    assert.equal(spoken.length, countBeforeAnn + 1)
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('Gemini Live WebSocket handshake settles cleanly when closed during CONNECTING', async () => {
  setupAudioEnv()
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevAudioCtx = globalThis.AudioContext
  const prevWs = globalThis.WebSocket
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const track = { enabled: true, stop() {} }
  const fakeStream = { getTracks: () => [track], getAudioTracks: () => [track] }
  Object.defineProperty(globalThis, 'navigator', {
    value: { language: 'en-US', mediaDevices: { getUserMedia: async () => fakeStream } },
    configurable: true,
  })
  globalThis.AudioContext = class FakeAudioContext {
    constructor() { this.sampleRate = 16000; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() { return { connect() {}, disconnect() {} } }
    close() { return Promise.resolve() }
  }
  const sockets = []
  globalThis.WebSocket = class FakeWs {
    constructor() { this.readyState = 0; sockets.push(this) }
    send() {}
    close() { this.readyState = 3; this.onclose?.({ code: 1006 }) }
  }
  globalThis.WebSocket.OPEN = 1
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const phases = []
    const session = createRealtimeLiveSession({
      provider: 'gemini',
      sessionId: 'b1',
      actions: {
        createRealtimeSession: async () => ({ token: 'tok', wsUrl: 'wss://example.test/ws', instructions: 'hi' }),
        send: async () => {},
      },
      onState: p => phases.push(p),
    })
    const pending = session.start()
    await tick()
    assert.equal(sockets.length, 1)
    // Server closes during CONNECTING without emitting onerror — start() must settle cleanly to muted.
    sockets[0].close()
    await pending
    assert.equal(phases.at(-1), 'muted')
    session.stop()
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.AudioContext = prevAudioCtx
    globalThis.WebSocket = prevWs
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('Cascade isolates retired Turn A chunks interleaved after Turn B start and suppresses trailing non-streamed blocks on interrupt', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const recs = []
  class FakeRec {
    constructor() { recs.push(this) }
    start() {} stop() {} abort() {}
  }
  globalThis.window = { SpeechRecognition: FakeRec }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const streamListeners = new Set()
    const spoken = []
    let running = true
    const session = createCascadeLiveSession({
      sessionId: 'b1',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => running,
    })
    const emit = (event, data) => { for (const fn of streamListeners) fn(event, data) }
    await session.start()

    // 1. Interleaved A-start -> steer (retires A) -> B-start -> B-chunk -> late-A-chunk -> B-chunk2 -> A-end -> B-end
    //    followed by Turn B settled message: late A-end MUST NOT poison silencedCoverText with Turn B's text!
    emit('stream', { sessionId: 'b1', attemptId: 'att-A', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'att-A', text: 'Old alpha. Old beta' })
    await tick()
    assert.deepEqual(spoken, ['Old alpha.'])

    recs[0].onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Switch to plan B' } }] })
    await tick()

    emit('stream', { sessionId: 'b1', attemptId: 'att-B', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'att-B', text: 'Plan B step one. ' })
    await tick()
    // Late chunk, end, AND late settled message from retired Turn A arriving while Turn B is
    // actively streaming MUST all be swallowed without touching Turn B's splitter or speaking Turn A!
    emit('stream', { sessionId: 'b1', attemptId: 'att-A', text: 'Old alpha. Old beta done. Old gamma.' })
    emit('stream', { sessionId: 'b1', attemptId: 'att-A', phase: 'end' })
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 84, block: 0, text: 'Old alpha. Old beta done. Old gamma.' } })
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 84, block: 1, text: 'Old extra block.' } })
    emit('stream', { sessionId: 'b1', attemptId: 'att-B', text: 'Plan B step one. Plan B step two.' })
    emit('stream', { sessionId: 'b1', attemptId: 'att-B', phase: 'end' })
    await tick()
    assert.deepEqual(spoken, ['Old alpha.', 'Plan B step one.', 'Plan B step two.'])
    FakeAudio.all.at(-2).end()
    await tick()
    FakeAudio.all.at(-1).end()
    await tick()
    // Settled Turn B multi-block message (block 1 unstreamed) must STILL speak block 1 cleanly!
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 85, block: 0, text: 'Plan B step one. Plan B step two.' } })
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 85, block: 1, text: 'Plan B final summary.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Plan B final summary.')
    FakeAudio.all.at(-1).end()
    await tick()

    // 1b. External typed steer (no submitSpoken): Turn C starts while Turn X is active -> late X chunks stay retired!
    const beforeExt = spoken.length
    emit('stream', { sessionId: 'b1', attemptId: 'ext-X', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'ext-X', text: 'External old. Waiting' })
    await tick()
    emit('stream', { sessionId: 'b1', attemptId: 'ext-C', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'ext-C', text: 'External new one. Next' })
    await tick()
    emit('stream', { sessionId: 'b1', attemptId: 'ext-X', text: 'External old. Waiting. Should be ignored.' })
    emit('stream', { sessionId: 'b1', attemptId: 'ext-X', phase: 'end' })
    emit('stream', { sessionId: 'b1', attemptId: 'ext-C', text: 'External new one. External new two.' })
    emit('stream', { sessionId: 'b1', attemptId: 'ext-C', phase: 'end' })
    await tick()
    assert.deepEqual(spoken.slice(beforeExt), ['External old.', 'External new one.', 'External new two.'])
    FakeAudio.all.at(-2).end()
    await tick()
    FakeAudio.all.at(-1).end()
    await tick()

    // 2. Non-streamed multi-block reply: clicking interrupt() on block 0 must suppress block 1 of the same seq.
    running = false
    const beforeNonStream = spoken.length
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 90, block: 0, text: 'Non-stream block zero.' } })
    await tick()
    assert.equal(spoken.length, beforeNonStream + 1)
    session.interrupt()
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 90, block: 1, text: 'Non-stream block one.' } })
    await tick()
    assert.equal(spoken.length, beforeNonStream + 1)

    // 2b. Zero-text steer (start -> steer before any text -> end -> settled message) MUST suppress
    //     the settled message of the interrupted Turn 1!
    const beforeZeroSteer = spoken.length
    running = true
    emit('stream', { sessionId: 'b1', attemptId: 'zero-1', phase: 'start' })
    recs[0].onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Actually stop and run lint' } }] })
    await tick()
    emit('stream', { sessionId: 'b1', attemptId: 'zero-1', phase: 'end' })
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 91, text: 'Old zero-stream reply.' } })
    await tick()
    assert.equal(spoken.length, beforeZeroSteer)

    // 2c. Short 1-token aborted stream ('I') with NO settled message MUST NOT swallow a later
    //     unrelated reply starting with 'I' ('I fixed the bug cleanly.').
    running = false
    emit('stream', { sessionId: 'b1', attemptId: 'short-1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'short-1', text: 'I' })
    session.interrupt()
    emit('stream', { sessionId: 'b1', attemptId: 'short-1', phase: 'end' })
    emit('stream', { sessionId: 'b1', attemptId: 'short-2', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'short-2', phase: 'end' })
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 92, text: 'I fixed the bug cleanly.' } })
    await tick()
    assert.equal(spoken.at(-1), 'I fixed the bug cleanly.')
    FakeAudio.all.at(-1).end()
    await tick()

    // 2d. Post-stream-end pre-message interrupt MUST silence any trailing suffix or second block.
    const beforePostEnd = spoken.length
    emit('stream', { sessionId: 'b1', attemptId: 'post-1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'post-1', text: 'Post stream sentence one.' })
    emit('stream', { sessionId: 'b1', attemptId: 'post-1', phase: 'end' })
    await tick()
    assert.equal(spoken.length, beforePostEnd + 1)
    session.interrupt()
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 93, block: 0, text: 'Post stream sentence one. Extra suffix.' } })
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 93, block: 1, text: 'Second block.' } })
    await tick()
    assert.equal(spoken.length, beforePostEnd + 1)

    // 2e. After a normal streamed reply settles, toggling mute/unmute (or Read Aloud) while idle
    //     MUST NOT latch replySilenced and drop a subsequent non-streamed reply!
    emit('stream', { sessionId: 'b1', attemptId: 'settled-1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'settled-1', text: 'Normal streamed reply.' })
    emit('stream', { sessionId: 'b1', attemptId: 'settled-1', phase: 'end' })
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 94, text: 'Normal streamed reply.' } })
    await tick()
    FakeAudio.all.at(-1).end()
    await tick()
    session.mute()
    session.unmute()
    recs[0].onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Run quick check' } }] })
    await tick()
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 95, text: 'Non-streamed check passed.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Non-streamed check passed.')
    FakeAudio.all.at(-1).end()
    await tick()

    // 3. Aborted speechQueue's finish() callback MUST NOT clobber newer 'thinking' phase after submitSpoken!
    const phasesAfterAbort = []
    let sendResolve
    const s2Listeners = new Set()
    const recs2 = []
    globalThis.window = {
      SpeechRecognition: class FakeRec2 {
        constructor() { recs2.push(this) }
        start() {} stop() {} abort() {}
      },
    }
    const s2 = createCascadeLiveSession({
      sessionId: 'b2',
      actions: {
        send: () => new Promise(r => { sendResolve = r }),
        synthesizeSpeech: async () => clip(),
        watchStream: (_sid, fn) => { s2Listeners.add(fn); return () => s2Listeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => false,
      onState: p => phasesAfterAbort.push(p),
    })
    await s2.start()
    for (const fn of s2Listeners) fn('message', { sessionId: 'b2', item: { kind: 'bot', seq: 1, text: 'Speaking old reply.' } })
    await tick()
    // User speaks a new follow-up while q1 is speaking -> stopPlayback aborts q1 and submitSpoken enters 'thinking'.
    recs2[0].onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'New question' } }] })
    await tick()
    assert.equal(phasesAfterAbort.at(-1), 'thinking')
    sendResolve?.()
    s2.stop()
    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('Gemini Live interrupt() silences remaining audio frames of the in-flight turn until turnComplete', async () => {
  setupAudioEnv()
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevAudioCtx = globalThis.AudioContext
  const prevWs = globalThis.WebSocket
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const track = { enabled: true, stop() {} }
  const fakeStream = { getTracks: () => [track], getAudioTracks: () => [track] }
  Object.defineProperty(globalThis, 'navigator', {
    value: { language: 'en-US', mediaDevices: { getUserMedia: async () => fakeStream } },
    configurable: true,
  })
  let startedSources = 0
  globalThis.AudioContext = class FakeAudioContext {
    constructor() { this.sampleRate = 24000; this.currentTime = 0; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() { return { connect() {}, disconnect() {} } }
    createBuffer(_ch, len) { return { duration: len / 24000, copyToChannel() {} } }
    createBufferSource() { return { connect() {}, start() { startedSources += 1 }, stop() {} } }
    close() { return Promise.resolve() }
  }
  const sockets = []
  globalThis.WebSocket = class FakeWs {
    constructor() { this.readyState = 1; sockets.push(this) }
    send() {}
    close() { this.readyState = 3 }
  }
  globalThis.WebSocket.OPEN = 1
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const phases = []
    const session = createRealtimeLiveSession({
      provider: 'gemini',
      sessionId: 'b1',
      actions: {
        createRealtimeSession: async () => ({ token: 'tok', wsUrl: 'wss://example.test/ws', instructions: 'hi' }),
        send: async () => {},
      },
      onState: p => phases.push(p),
    })
    const pending = session.start()
    await tick()
    sockets[0].onopen?.()
    await pending
    sockets[0].onmessage?.({ data: JSON.stringify({ setupComplete: {} }) })
    await tick()

    // First audio chunk plays normally.
    const pcmChunk = Buffer.from(new Int16Array([1000, -1000, 1000, -1000]).buffer).toString('base64')
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(startedSources, 1)

    // User clicks Stop speaking -> subsequent chunks of the SAME turn MUST stay silent!
    session.interrupt()
    assert.equal(phases.at(-1), 'listening')
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(startedSources, 1)

    // Turn completes -> next turn plays normally again.
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(startedSources, 2)

    // Fast turnComplete followed by Stop speaking on buffered audio MUST NOT swallow the next turn!
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()
    session.interrupt()
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(startedSources, 3)

    // Read Aloud suspend + resume while idle MUST NOT swallow the next Gemini turn!
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()
    speechController.toggleMessage({
      key: 'm:gemini-idle-read',
      text: 'Quick read aloud.',
      prefs: { deepseekServices: { tts: 'deepseek', voice: 'stella' } },
      synthesizeSpeech: async () => clip(),
    })
    await tick()
    FakeAudio.all.at(-1).end()
    await tick()
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(startedSources, 4)
    session.stop()
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.AudioContext = prevAudioCtx
    globalThis.WebSocket = prevWs
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('createSentenceSplitter preserves sentences after streaming abbreviations and list numbers', () => {
  const s1 = createSentenceSplitter()
  assert.deepEqual(s1.push('Hello Dr. '), [])
  assert.deepEqual(s1.push('Hello Dr. Smith is here. '), ['Hello Dr. Smith is here.'])
  assert.deepEqual(s1.flush(), [])

  const s2 = createSentenceSplitter()
  assert.deepEqual(s2.push('Use e.g. '), [])
  assert.deepEqual(s2.push('Use e.g. the fast path.'), [])
  assert.deepEqual(s2.flush(), ['Use e.g. the fast path.'])

  const s3 = createSentenceSplitter()
  assert.deepEqual(s3.push('100. '), [])
  assert.deepEqual(s3.push('100. First item. '), ['100. First item.'])
  assert.deepEqual(s3.flush(), [])

  const s4 = createSentenceSplitter()
  assert.deepEqual(s4.push('Step 1. '), [])
  assert.deepEqual(s4.push('Step 1. Verify tests. '), ['Step 1. Verify tests.'])
  assert.deepEqual(s4.flush(), [])

  // Standalone abbreviation at end of reply still flushes cleanly.
  const s5 = createSentenceSplitter()
  assert.deepEqual(s5.push('Hello Dr. '), [])
  assert.deepEqual(s5.flush(), ['Hello Dr.'])
})

test('isSameLiveTarget matches Bots when sessionId differs from bot.id or parts rolled over', () => {
  const bot = { id: 'bot-alpha', sessionId: 'sess-part-2', parts: ['bot-alpha', 'sess-part-2'] }
  // Unindexed roster where byId only contains bot.id (not sessionId/parts).
  const unindexed = { byId: { 'bot-alpha': bot }, bots: [bot] }
  assert.equal(resolveRosterBot(unindexed, 'sess-part-2')?.id, 'bot-alpha')
  assert.equal(isSameLiveTarget(unindexed, 'sess-part-2', 'bot-alpha'), true)
  assert.equal(isSameLiveTarget(unindexed, 'bot-alpha', 'sess-part-2'), true)
  assert.equal(isSameLiveTarget(unindexed, 'sess-part-2', 'sess-part-2'), true)
  assert.equal(isSameLiveTarget(unindexed, 'sess-part-2', 'bot-other'), false)
  assert.equal(isSameLiveTarget(unindexed, 'sess-part-2', null), false)

  // Part rollover: voice opened on part-1, composer now on part-3 of same Bot.
  const rolled = { bots: [{ id: 'bot-alpha', sessionId: 'part-3', parts: ['bot-alpha', 'part-1', 'part-3'] }], byId: {} }
  assert.equal(isSameLiveTarget(rolled, 'part-3', 'part-1'), true)
})

test('Cascade Live clears zero-text silence after user message commit and does not silence reply on empty ambient noise', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevAudioCtx = globalThis.AudioContext
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const spoken = []
  const listeners = new Set()
  const emit = (ev, data) => { for (const fn of listeners) fn(ev, data) }
  let audioCallback = null
  const track = { enabled: true, stop() {} }
  Object.defineProperty(globalThis, 'navigator', {
    value: { language: 'en-US', mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) } },
    configurable: true,
  })
  globalThis.AudioContext = class FakeAudioCtx {
    constructor() { this.sampleRate = 16000; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() {
      const node = { connect() {}, disconnect() {} }
      Object.defineProperty(node, 'onaudioprocess', {
        set(fn) { audioCallback = fn },
        get() { return audioCallback },
      })
      return node
    }
    close() { return Promise.resolve() }
  }
  globalThis.window = { AudioContext: globalThis.AudioContext }
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  let nextTranscript = ''
  let running = true
  const session = createCascadeLiveSession({
    sessionId: 'b-noise',
    actions: {
      speech: () => ({
        catalog: async () => ({
          ok: true,
          value: {
            selection: { mode: 'auto', providerId: 'local' },
            providers: [{ id: 'local', preparation: { phase: 'ready' } }],
            maxDurationSeconds: 60,
          },
        }),
        transcribe: async () => ({ ok: true, value: { text: nextTranscript } }),
      }),
      send: async () => {},
      synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
      watchStream: (_sid, fn) => { listeners.add(fn); return () => listeners.delete(fn) },
    },
    getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella', asr: false } }),
    getRunning: () => running,
  })

  try {
    await session.start()
    await tick()
    assert.ok(audioCallback, 'audio capture callback registered')

    // 1. Brief ambient noise while thinking + streaming (ASR returns empty "") MUST NOT
    //    permanently silence the in-flight streamed reply.
    emit('stream', { sessionId: 'b-noise', attemptId: 'att-noise', phase: 'start' })
    const pushFrame = (amp) => {
      const buf = new Float32Array(1024).fill(amp)
      audioCallback({ inputBuffer: { getChannelData: () => buf } })
    }
    const prevPerfNow = performance.now
    let fakeNow = 10_000
    performance.now = () => fakeNow
    try {
      for (let i = 0; i < 6; i += 1) { fakeNow += 60; pushFrame(0.25) }
      for (let i = 0; i < 25; i += 1) { fakeNow += 80; pushFrame(0.001) }
    } finally {
      performance.now = prevPerfNow
    }
    await tick()
    await tick()
    emit('stream', { sessionId: 'b-noise', attemptId: 'att-noise', text: 'Still speaking clearly.' })
    emit('stream', { sessionId: 'b-noise', attemptId: 'att-noise', phase: 'end' })
    await tick()
    assert.equal(spoken.at(-1), 'Still speaking clearly.')
    FakeAudio.all.at(-1).end()
    await tick()

    // 2. Zero-text steered attempt on a turnless feed MUST fail closed against an
    //    unattributed delayed settled bot message (even with seq > steerUserMessageSeq,
    //    since feed.js strips attemptId via afterUserMessage), and a fresh stream attempt
    //    or post-consumption reply speaks cleanly.
    emit('stream', { sessionId: 'b-noise', attemptId: 'att-zero', phase: 'start' })
    nextTranscript = 'Check status now'
    performance.now = () => fakeNow
    try {
      for (let i = 0; i < 6; i += 1) { fakeNow += 60; pushFrame(0.25) }
      for (let i = 0; i < 25; i += 1) { fakeNow += 80; pushFrame(0.001) }
    } finally {
      performance.now = prevPerfNow
    }
    await tick()
    await tick()
    const countBeforeAttZero = spoken.length
    emit('stream', { sessionId: 'b-noise', attemptId: 'att-zero', phase: 'end' })
    emit('message', { sessionId: 'b-noise', item: { kind: 'user', seq: 100, text: 'Check status now' } })
    running = false
    emit('message', { sessionId: 'b-noise', item: { kind: 'bot', seq: 101, text: 'Stale zero-text delayed reply.' } })
    await tick()
    assert.equal(spoken.length, countBeforeAttZero, 'delayed unattributed turnless reply after zero-text steer must fail closed')
    emit('message', { sessionId: 'b-noise', item: { kind: 'bot', seq: 102, text: 'Status is green.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Status is green.')
    FakeAudio.all.at(-1).end()
    await tick()

    // 3. Approval reminders arriving while recording a follow-up utterance MUST stay queued
    //    even if an earlier utterance finishes transcribing during that recording, then drain
    //    once the follow-up recording ends.
    let resolveFirstAsr
    let transcribeCalls = 0
    const spokenAnn = []
    const phasesAnn = []
    let audioCbAnn = null
    globalThis.AudioContext = class FakeAudioCtxAnn {
      constructor() { this.sampleRate = 16000; this.destination = {} }
      createMediaStreamSource() { return { connect() {}, disconnect() {} } }
      createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
      createScriptProcessor() {
        const node = { connect() {}, disconnect() {} }
        Object.defineProperty(node, 'onaudioprocess', {
          set(fn) { audioCbAnn = fn },
          get() { return audioCbAnn },
        })
        return node
      }
      close() { return Promise.resolve() }
    }
    globalThis.window = { AudioContext: globalThis.AudioContext }
    const sAnn = createCascadeLiveSession({
      sessionId: 'b-ann-rec',
      actions: {
        speech: () => ({
          catalog: async () => ({
            ok: true,
            value: {
              selection: { mode: 'auto', providerId: 'local' },
              providers: [{ id: 'local', preparation: { phase: 'ready' } }],
              maxDurationSeconds: 60,
            },
          }),
          transcribe: () => {
            transcribeCalls += 1
            if (transcribeCalls === 1) return new Promise(r => { resolveFirstAsr = () => r({ ok: true, value: { text: 'Run build' } }) })
            return Promise.resolve({ ok: true, value: { text: 'And run tests' } })
          },
        }),
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { spokenAnn.push(text); return clip() },
        watchStream: () => () => {},
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella', asr: false } }),
      getRunning: () => true,
      onState: p => phasesAnn.push(p),
    })
    await sAnn.start()
    await tick()
    const pushAnn = (amp) => {
      const buf = new Float32Array(1024).fill(amp)
      audioCbAnn({ inputBuffer: { getChannelData: () => buf } })
    }
    performance.now = () => fakeNow
    try {
      // Utterance 1 completes -> enters transcribing (ASR pending).
      for (let i = 0; i < 6; i += 1) { fakeNow += 60; pushAnn(0.25) }
      for (let i = 0; i < 25; i += 1) { fakeNow += 80; pushAnn(0.001) }
      // User starts Utterance 2 while Utterance 1 is still transcribing.
      for (let i = 0; i < 6; i += 1) { fakeNow += 60; pushAnn(0.25) }
    } finally {
      performance.now = prevPerfNow
    }
    assert.equal(phasesAnn.at(-1), 'hearing')
    // Utterance 1 ASR finishes while Utterance 2 is STILL recording!
    resolveFirstAsr()
    await tick()
    assert.equal(phasesAnn.at(-1), 'hearing')
    // Approval reminder arrives during Utterance 2 recording -> MUST NOT speak over mic.
    sAnn.notifyWorkEvent('Approval needed on screen.')
    await tick()
    assert.equal(spokenAnn.length, 0)
    // Utterance 2 finishes -> submits -> queued approval reminder now plays cleanly!
    performance.now = () => fakeNow
    try {
      for (let i = 0; i < 25; i += 1) { fakeNow += 80; pushAnn(0.001) }
    } finally {
      performance.now = prevPerfNow
    }
    await tick()
    await tick()
    assert.deepEqual(spokenAnn, ['Approval needed on screen.'])
    FakeAudio.all.at(-1).end()
    await tick()
    sAnn.stop()

    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.AudioContext = prevAudioCtx
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('Explicitly muted Cascade audio capture and Realtime sessions defer getUserMedia until unmute()', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevAudioCtx = globalThis.AudioContext
  const prevRtc = globalThis.RTCPeerConnection
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  let gumCalls = 0
  let rpcCalls = 0
  const track = { enabled: true, stop() {} }
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      language: 'en-US',
      mediaDevices: {
        getUserMedia: async () => {
          gumCalls += 1
          return { getTracks: () => [track], getAudioTracks: () => [track] }
        },
      },
    },
    configurable: true,
  })
  globalThis.AudioContext = class FakeAudioCtxMuted {
    constructor() { this.sampleRate = 16000; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() { return { connect() {}, disconnect() {} } }
    close() { return Promise.resolve() }
  }
  globalThis.RTCPeerConnection = class FakePcMuted {
    addTrack() {}
    createDataChannel() { return { readyState: 'open', send() {}, close() {} } }
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\noffer' } }
    async setLocalDescription(d) { this.localDescription = d }
    async setRemoteDescription(d) { this.remoteDescription = d }
    close() {}
  }
  globalThis.window = { AudioContext: globalThis.AudioContext }
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    // Cascade with host speech provider: muted start MUST NOT call getUserMedia until unmute().
    const cascadePhases = []
    const cascade = createCascadeLiveSession({
      sessionId: 'b-muted-audio',
      actions: {
        speech: () => ({
          catalog: async () => ({
            ok: true,
            value: {
              selection: { mode: 'auto', providerId: 'local' },
              providers: [{ id: 'local', preparation: { phase: 'ready' } }],
              maxDurationSeconds: 60,
            },
          }),
          transcribe: async () => ({ ok: true, value: { text: '' } }),
        }),
        send: async () => {},
        watchStream: () => () => {},
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella', asr: false } }),
      getInitialMuted: () => true,
      onState: p => cascadePhases.push(p),
    })
    await cascade.start()
    assert.equal(cascadePhases.at(-1), 'muted')
    assert.equal(gumCalls, 0)
    cascade.unmute()
    await tick()
    assert.equal(gumCalls, 1)
    assert.equal(cascadePhases.at(-1), 'listening')
    cascade.stop()

    // OpenAI Realtime: muted start MUST NOT call getUserMedia or createRealtimeSession until unmute().
    const rtPhases = []
    const rt = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b-muted-rt',
      actions: {
        createRealtimeSession: async () => {
          rpcCalls += 1
          return { provider: 'openai', answerSdp: 'v=0\r\nanswer', instructions: 'hi' }
        },
        send: async () => {},
      },
      getInitialMuted: () => true,
      onState: p => rtPhases.push(p),
    })
    await rt.start()
    assert.equal(rtPhases.at(-1), 'muted')
    assert.equal(gumCalls, 1)
    assert.equal(rpcCalls, 0)
    rt.unmute()
    await tick()
    assert.equal(gumCalls, 2)
    assert.equal(rpcCalls, 1)
    rt.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.AudioContext = prevAudioCtx
    globalThis.RTCPeerConnection = prevRtc
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('Cascade queued announcements keep speaking phase across queue reuse, late retired Turn A stays silenced after Turn B settles, and VAD finishes under steady moderate noise', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevSynthUtterance = globalThis.SpeechSynthesisUtterance
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  // 1. VAD finishes cleanly under sustained hysteresis-band noise (quietThreshold <= level < loudThreshold).
  const vad = createAdaptiveVad({ minLoud: 0.08, quietMs: 900 })
  for (let t = 0; t < 500; t += 50) assert.equal(vad.step(0.01, t), 'waiting')
  assert.equal(vad.step(0.2, 600), 'speech')
  let state = 'speech'
  for (let t = 650; t <= 3000; t += 50) {
    state = vad.step(0.06, t)
    if (state === 'done') break
  }
  assert.equal(state, 'done')

  // 2. Queued announcements under synchronous system speechSynthesis MUST keep phase === 'speaking'
  //    when Cycle 1's q.finish().then() microtask runs after onState('idle') -> flushAnnouncement().
  const utterances = []
  globalThis.SpeechSynthesisUtterance = class FakeUtterance {
    constructor(text) { this.text = text }
  }
  const recs = []
  class FakeRec {
    constructor() { recs.push(this) }
    start() {} stop() {} abort() {}
  }
  globalThis.window = {
    SpeechRecognition: FakeRec,
    speechSynthesis: {
      speak(u) { utterances.push(u) },
      cancel() {},
      getVoices() { return [] },
    },
  }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const phases = []
    const listeners = new Set()
    const emit = (ev, data) => { for (const fn of listeners) fn(ev, data) }
    const session = createCascadeLiveSession({
      sessionId: 'b-cycle',
      actions: {
        send: async () => {},
        watchStream: (_sid, fn) => { listeners.add(fn); return () => listeners.delete(fn) },
      },
      getPrefs: () => ({}),
      getRunning: () => false,
      onState: p => phases.push(p),
    })
    await session.start()
    session.notifyWorkEvent('First approval waiting.')
    session.notifyWorkEvent('Second approval waiting.')
    session.notifyWorkEvent('Third approval waiting.')
    assert.equal(utterances.length, 1)
    assert.equal(phases.at(-1), 'speaking')

    // Complete Announcement #1 -> onState('idle') synchronously starts Announcement #2;
    // Cycle 1's finish().then() microtask MUST NOT clobber phase or prematurely dequeue #3!
    utterances[0].onend?.()
    await tick()
    assert.equal(utterances.length, 2)
    assert.equal(utterances[1].text, 'Second approval waiting.')
    assert.equal(phases.at(-1), 'speaking')

    utterances[1].onend?.()
    await tick()
    assert.equal(utterances.length, 3)
    assert.equal(utterances[2].text, 'Third approval waiting.')
    assert.equal(phases.at(-1), 'speaking')
    utterances[2].onend?.()
    await tick()
    assert.equal(phases.at(-1), 'listening')

    // 3. Late settled Turn A arriving AFTER Turn B settles MUST remain silenced (not replayed).
    const beforeSteerCount = utterances.length
    emit('stream', { sessionId: 'b-cycle', attemptId: 'turn-A', phase: 'start' })
    emit('stream', { sessionId: 'b-cycle', attemptId: 'turn-A', text: 'Old Turn A long plan underway. ' })
    await tick()
    assert.equal(utterances.length, beforeSteerCount + 1)
    // Turn B starts (external or voice steer), retires Turn A, and settles FIRST!
    emit('stream', { sessionId: 'b-cycle', attemptId: 'turn-B', phase: 'start' })
    emit('stream', { sessionId: 'b-cycle', attemptId: 'turn-B', text: 'New Turn B finished.' })
    emit('stream', { sessionId: 'b-cycle', attemptId: 'turn-B', phase: 'end' })
    emit('message', { sessionId: 'b-cycle', item: { kind: 'bot', seq: 50, text: 'New Turn B finished.' } })
    await tick()
    assert.equal(utterances.at(-1).text, 'New Turn B finished.')
    utterances.at(-1).onend?.()
    await tick()
    const afterTurnB = utterances.length
    // Now Turn A's late settled message arrives AFTER Turn B settled (without attemptId AND with attemptId)!
    emit('message', { sessionId: 'b-cycle', item: { kind: 'bot', seq: 49, text: 'Old Turn A long plan underway. Extra tail.' } })
    await tick()
    assert.equal(utterances.length, afterTurnB)

    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    if (prevSynthUtterance === undefined) delete globalThis.SpeechSynthesisUtterance
    else globalThis.SpeechSynthesisUtterance = prevSynthUtterance
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

// ---------------------------------------------------------------------------
// Real Voice Stack: Host WS Relay, OpenAI GA+Fallback, OpenAI TTS/ASR,
// Voice Config Sync, System TTS Keepalive, Resampler, AudioWorklet, PTT
// ---------------------------------------------------------------------------

test('createLiveRealtimeWsRelay enforces same-origin, owner auth, single-use tickets, and tunnels upstream WS without exposing API keys', async () => {
  const { EventEmitter } = await import('node:events')
  const { createServer } = await import('node:http')
  const { WebSocket } = await import('ws')

  const upstreamConns = []
  class FakeUpstreamWs extends EventEmitter {
    constructor(url, opts) {
      super()
      this.url = url
      this.opts = opts
      this.readyState = 0
      this.sent = []
      upstreamConns.push(this)
      queueMicrotask(() => {
        this.readyState = 1
        this.emit('open')
      })
    }
    send(data) { this.sent.push(data) }
    close(code = 1000) {
      if (this.readyState === 3) return
      this.readyState = 3
      this.emit('close', code, Buffer.from(''))
    }
    terminate() { this.close(1006) }
  }

  let admitMode = 'owner'
  const rt = {
    ctx: {
      llm: { listConfigurableProviders: () => [] },
      connection: {
        admit: () => {
          if (admitMode === 'owner') return { peer: { principal: { kind: 'owner' } } }
          if (admitMode === 'guest') return { peer: { principal: { kind: 'paired-phone' } } }
          return { rejection: 401 }
        },
      },
      webServer: { registerUpgrade: () => () => {} },
      get: (name) => {
        if (name === 'credentials') {
          return {
            describe: async k => ({ configured: k === 'GEMINI_API_KEY' || k === 'OPENAI_API_KEY', source: 'file' }),
            resolve: async k => (k === 'GEMINI_API_KEY' ? { value: 'gm-secret-host-only', source: 'file' }
              : k === 'OPENAI_API_KEY' ? { value: 'sk-secret-host-only', source: 'file' }
                : undefined),
          }
        }
        if (name === 'settings') return { describe: () => [] }
        return undefined
      },
    },
    botOf: () => ({ id: 'b1', name: 'Coder' }),
    selfOf: id => id,
    load: async () => {},
  }

  const relay = createLiveRealtimeWsRelay(rt, { loadWsImpl: async () => FakeUpstreamWs })
  const routes = liveVoiceRoutes(rt, { relay })

  // Mint ticket for Gemini WS relay — permanent API key must NEVER appear in response.
  const gemSession = await routes['live-realtime-session'].handler({ body: { provider: 'gemini', transport: 'ws', sessionId: 'b1' } })
  assert.equal(gemSession.transport, 'ws')
  assert.equal(gemSession.relayPath, LIVE_REALTIME_WS_ROUTE)
  assert.ok(gemSession.ticket)
  assert.equal(JSON.stringify(gemSession).includes('gm-secret-host-only'), false)

  const server = createServer()
  server.on('upgrade', (req, socket, head) => { void relay.handleUpgrade(req, socket, head) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const wsUrl = `ws://127.0.0.1:${port}${LIVE_REALTIME_WS_ROUTE}?ticket=${encodeURIComponent(gemSession.ticket)}`

  try {
    // 1. Cross-origin upgrade is rejected with 403 without consuming the ticket.
    const crossOriginStatus = await new Promise((resolve) => {
      const ws = new WebSocket(wsUrl, { headers: { Origin: 'https://evil.example' } })
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode))
      ws.on('error', () => {})
    })
    assert.equal(crossOriginStatus, 403)

    // 2. Non-owner peer (e.g. paired phone) is rejected with 403 without consuming ticket.
    admitMode = 'guest'
    const guestStatus = await new Promise((resolve) => {
      const ws = new WebSocket(wsUrl, { headers: { Origin: `http://127.0.0.1:${port}` } })
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode))
      ws.on('error', () => {})
    })
    assert.equal(guestStatus, 403)

    // 3. Valid same-origin owner upgrade succeeds and tunnels bidirectional messages.
    admitMode = 'owner'
    const clientWs = new WebSocket(wsUrl, { headers: { Origin: `http://127.0.0.1:${port}` } })
    await new Promise((resolve, reject) => { clientWs.once('open', resolve); clientWs.once('error', reject) })
    assert.equal(upstreamConns.length, 1)
    assert.equal(upstreamConns[0].opts.headers['x-goog-api-key'], 'gm-secret-host-only')

    clientWs.send(JSON.stringify({ setup: { model: 'models/gemini-2.5-flash-native-audio-preview-12-2025' } }))
    await tick()
    assert.equal(upstreamConns[0].sent.length, 1)

    const received = []
    clientWs.on('message', buf => received.push(buf.toString('utf8')))
    upstreamConns[0].emit('message', Buffer.from(JSON.stringify({ setupComplete: {} })), false)
    await tick()
    assert.deepEqual(received, [JSON.stringify({ setupComplete: {} })])

    // 4. Reusing the same single-use ticket is rejected with 401.
    const reuseStatus = await new Promise((resolve) => {
      const ws = new WebSocket(wsUrl, { headers: { Origin: `http://127.0.0.1:${port}` } })
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode))
      ws.on('error', () => {})
    })
    assert.equal(reuseStatus, 401)

    clientWs.close()
    await tick()
  } finally {
    relay.dispose()
    await new Promise(resolve => server.close(resolve))
  }
})

test('liveVoiceRoutes supports OpenAI GA fallback to legacy beta, OpenAI TTS/ASR fail-closed, and voice-config/deepseekServices sync', async () => {
  const saved = []
  const dsCalls = []
  const state = { prefs: {} }
  const makeRt = ({ creds = {}, env = {} } = {}) => ({
    state,
    ctx: {
      llm: { listConfigurableProviders: () => [] },
      get: (name) => {
        if (name === 'credentials') {
          return {
            describe: async k => ({ configured: Boolean(creds[k]), source: 'file' }),
            resolve: async k => (creds[k] ? { value: creds[k], source: 'file' } : undefined),
          }
        }
        if (name === 'settings') return { describe: () => [] }
        if (name === 'launchEnvironment') return { get: k => (k in env ? { value: env[k] } : undefined) }
        return undefined
      },
    },
    botOf: () => ({ id: 'b1', name: 'Coder' }),
    selfOf: id => id,
    load: async () => {},
    save: async () => { saved.push(JSON.parse(JSON.stringify(state.prefs))) },
    servicesStatus: async () => ({
      key: { configured: true },
      tts: { configured: true, supported: true, voices: ['stella', 'tide'] },
      speech: { configured: true, registered: true, enabled: true, ready: true },
    }),
    deepseekEndpoint: async (name, body) => {
      dsCalls.push({ name, body })
      if (name === 'deepseek-synthesize') return { audioBase64: 'RFM=', mediaType: 'audio/mp3' }
      return {}
    },
  })

  // 1. OpenAI Realtime GA 404 falls back cleanly to legacy /v1/realtime/sessions + /v1/realtime?model=...
  const fallbackUrls = []
  const fallbackRoutes = liveVoiceRoutes(makeRt({ creds: { OPENAI_API_KEY: 'sk-oai' } }), {
    fetchImpl: async (url) => {
      fallbackUrls.push(url)
      if (url.includes('/v1/realtime/client_secrets')) return { ok: false, status: 404, text: async () => 'not found' }
      if (url.includes('/v1/realtime/sessions')) return { ok: true, status: 200, json: async () => ({ client_secret: { value: 'eph-beta' } }) }
      return { ok: true, status: 201, text: async () => 'v=0\r\nbeta-answer' }
    },
  })
  const fbRes = await fallbackRoutes['live-realtime-session'].handler({ body: { provider: 'openai', sdp: 'v=0\r\noffer' } })
  assert.equal(fbRes.answerSdp, 'v=0\r\nbeta-answer')
  assert.ok(fallbackUrls[0].includes('/v1/realtime/client_secrets'))
  assert.ok(fallbackUrls[1].includes('/v1/realtime/sessions'))
  assert.ok(fallbackUrls[2].includes('/v1/realtime?model='))

  // 2. OpenAI TTS & ASR enforce explicit opt-in first, then fail closed behind a custom gateway proxy.
  const proxyRoutes = liveVoiceRoutes(makeRt({ creds: { OPENAI_API_KEY: 'sk-gw' }, env: { OPENAI_BASE_URL: 'https://gw.example/v1' } }), {
    fetchImpl: async () => { throw new Error('must not call network') },
  })
  await assert.rejects(
    () => proxyRoutes['voice-synthesize'].handler({ body: { engine: 'openai', text: 'hello' } }),
    err => err?.code === 'bot/unavailable',
  )
  await assert.rejects(
    () => proxyRoutes['voice-transcribe'].handler({ body: { engine: 'openai', audioBase64: 'AQID' } }),
    err => err?.code === 'bot/refused',
  )
  state.prefs.voice = { ttsEngine: 'openai', asrEngine: 'openai' }
  await assert.rejects(
    () => proxyRoutes['voice-synthesize'].handler({ body: { engine: 'openai', text: 'hello' } }),
    err => err?.code === 'bot/unavailable',
  )
  await assert.rejects(
    () => proxyRoutes['voice-transcribe'].handler({ body: { engine: 'openai', audioBase64: 'AQID' } }),
    err => err?.code === 'bot/unavailable',
  )

  // 3. Official OpenAI TTS (/v1/audio/speech) & ASR (/v1/audio/transcriptions with whisper-1 fallback) + voice-config sync.
  const voiceCalls = []
  const officialRoutes = liveVoiceRoutes(makeRt({ creds: { OPENAI_API_KEY: 'sk-oai-live' } }), {
    fetchImpl: async (url, init) => {
      voiceCalls.push({ url, init })
      if (url.includes('/v1/audio/speech')) {
        return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer }
      }
      if (url.includes('/v1/audio/transcriptions')) {
        if (voiceCalls.filter(c => c.url.includes('/v1/audio/transcriptions')).length === 1) {
          return { ok: false, status: 404, text: async () => 'model not found' }
        }
        return { ok: true, status: 200, json: async () => ({ text: 'transcribed hello' }) }
      }
      throw new Error(`unexpected url ${url}`)
    },
  })

  const synth = await officialRoutes['voice-synthesize'].handler({ body: { engine: 'openai', text: 'hi there', voice: 'coral', rate: 1.25 } })
  assert.equal(synth.mediaType, 'audio/mpeg')
  assert.equal(synth.audioBase64, Buffer.from([1, 2, 3, 4]).toString('base64'))
  assert.equal(voiceCalls[0].init.redirect, 'error')
  assert.equal(JSON.parse(voiceCalls[0].init.body).speed, 1.25)

  const asr = await officialRoutes['voice-transcribe'].handler({ body: { engine: 'openai', audioBase64: Buffer.from('RIFF').toString('base64') } })
  assert.equal(asr.text, 'transcribed hello')
  assert.equal(voiceCalls.filter(c => c.url.includes('/v1/audio/transcriptions')).length, 2)

  // DeepSeek delegation through voice-synthesize.
  const dsSynth = await officialRoutes['voice-synthesize'].handler({ body: { engine: 'deepseek', text: 'hi', voice: 'tide' } })
  assert.equal(dsSynth.audioBase64, 'RFM=')
  assert.equal(dsCalls[0].name, 'deepseek-synthesize')

  // voice-config persists prefs.voice AND syncs prefs.deepseekServices when ttsEngine changes.
  const cfg1 = await officialRoutes['voice-config'].handler({ body: { ttsEngine: 'deepseek', ttsVoice: 'tide', ttsRate: 1.2, liveInputMode: 'ptt' } })
  assert.equal(cfg1.prefs.ttsEngine, 'deepseek')
  assert.equal(cfg1.prefs.ttsVoice, 'tide')
  assert.equal(cfg1.prefs.ttsRate, 1.2)
  assert.equal(cfg1.prefs.liveInputMode, 'ptt')
  assert.equal(state.prefs.deepseekServices.tts, 'deepseek')
  assert.equal(state.prefs.deepseekServices.voice, 'tide')
  assert.equal(saved.length, 1)
})

test('createRealtimeLiveSession runs Gemini Live inside desktop via Host WS relay, handles stop_current_work, and falls back OpenAI WebRTC -> Host WS', async () => {
  setupAudioEnv()
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevWin = globalThis.window
  const prevAudioCtx = globalThis.AudioContext
  const prevRtc = globalThis.RTCPeerConnection
  const prevWs = globalThis.WebSocket
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp

  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      mediaDevices: {
        getUserMedia: async () => ({ getTracks: () => [{ enabled: true, stop() {} }] }),
      },
    },
    configurable: true,
  })
  globalThis.AudioContext = class FakeAudioContext {
    constructor() { this.sampleRate = 16000; this.currentTime = 0; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} } }
    createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null } }
    createBuffer(_ch, len) { return { copyToChannel() {}, duration: len / 24000 } }
    createBufferSource() { return { connect() {}, start() {}, stop() {}, onended: null } }
    close() { return Promise.resolve() }
  }

  const wsInstances = []
  class FakeClientWs {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.sent = []
      wsInstances.push(this)
      queueMicrotask(() => {
        if (this.readyState === 3) return
        this.readyState = 1
        this.onopen?.()
      })
    }
    send(payload) { this.sent.push(JSON.parse(payload)) }
    close() { this.readyState = 3 }
  }
  FakeClientWs.OPEN = 1
  globalThis.WebSocket = FakeClientWs
  globalThis.dsBotApp = { ready() {} }
  globalThis.window = {
    dsBotApp: globalThis.dsBotApp,
    location: { protocol: 'http:', host: '127.0.0.1:4123' },
  }

  try {
    // 1. Gemini Live on Desktop connects cleanly over same-origin Host WS relay and executes stop_current_work (using botId even across part rollovers)!
    const aborted = []
    const gemSession = createRealtimeLiveSession({
      provider: 'gemini',
      sessionId: 'part-2',
      botId: 'bot-1',
      hasWsRelay: () => true,
      actions: {
        createRealtimeSession: async (body) => {
          assert.equal(body.transport, 'ws')
          return {
            provider: 'gemini',
            transport: 'ws',
            relayPath: LIVE_REALTIME_WS_ROUTE,
            ticket: 'tkt-gem-1',
            model: 'gemini-2.5-flash-native-audio-preview-12-2025',
            instructions: 'Be brief',
          }
        },
        stopChat: async (bid) => { aborted.push(bid) },
      },
      getRunning: () => true,
      getWorkStatus: () => ({ running: true, pendingApprovals: 0, pendingQuestions: 1, summary: 'Waiting for user answer on screen' }),
    })

    await gemSession.start()
    assert.equal(wsInstances.length, 1)
    assert.equal(wsInstances[0].url, `ws://127.0.0.1:4123${LIVE_REALTIME_WS_ROUTE}?ticket=tkt-gem-1`)
    assert.ok(wsInstances[0].sent[0].setup, 'Gemini setup frame sent on open')

    // Gemini invokes stop_current_work tool call -> calls actions.stopChat('bot-1') and returns toolResponse.
    wsInstances[0].onmessage({
      data: JSON.stringify({
        toolCall: {
          functionCalls: [{ id: 'fc_1', name: 'stop_current_work', args: {} }],
        },
      }),
    })
    await tick()
    assert.deepEqual(aborted, ['bot-1'])
    const toolReply = wsInstances[0].sent.find(m => m.toolResponse)
    assert.equal(toolReply.toolResponse.functionResponses[0].response.ok, true)
    gemSession.stop()

    // 2. OpenAI Realtime with transport:'auto' falls back from failing WebRTC to Host WS relay seamlessly.
    globalThis.RTCPeerConnection = class FailingRtc {
      addTrack() {}
      createDataChannel() { return { close() {} } }
      async createOffer() { throw new Error('ICE failed') }
      close() {}
    }
    const oaiCalls = []
    const oaiSession = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b1',
      hasWsRelay: () => true,
      getTransport: () => 'auto',
      actions: {
        createRealtimeSession: async (body) => {
          oaiCalls.push(body)
          return {
            provider: 'openai',
            transport: 'ws',
            relayPath: LIVE_REALTIME_WS_ROUTE,
            ticket: 'tkt-oai-ws',
            model: 'gpt-realtime',
            instructions: 'Be concise',
          }
        },
      },
    })
    await oaiSession.start()
    assert.equal(wsInstances.length, 2)
    assert.equal(wsInstances[1].url, `ws://127.0.0.1:4123${LIVE_REALTIME_WS_ROUTE}?ticket=tkt-oai-ws`)
    assert.equal(oaiCalls.at(-1).transport, 'ws')
    assert.equal(wsInstances[1].sent[0].type, 'session.update')
    oaiSession.stop()
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.window = prevWin
    globalThis.AudioContext = prevAudioCtx
    globalThis.RTCPeerConnection = prevRtc
    globalThis.WebSocket = prevWs
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp === undefined) delete globalThis.dsBotApp
    else globalThis.dsBotApp = prevDsBotApp
  }
})

test('playSystemChunk runs keepalive + watchdog + rate + voiceURI, resamplePcm converts 48k->24k, and worklet route serves JS', async () => {
  // 1. resamplePcm 48kHz -> 24kHz halves length cleanly.
  const src48 = new Float32Array(480)
  for (let i = 0; i < src48.length; i += 1) src48[i] = Math.sin(i / 8) * 0.4
  const dst24 = resamplePcm(src48, 48000, 24000)
  assert.equal(dst24.length, 240)

  // 2. Static AudioWorklet route returns valid JS with no-cache.
  const workletRoute = createLivePcmWorkletRoute()
  assert.equal(workletRoute.path, LIVE_PCM_WORKLET_ROUTE)
  const resp = await workletRoute.fetch()
  assert.equal(resp.status, 200)
  assert.match(resp.headers.get('content-type'), /javascript/)
  assert.equal(resp.headers.get('cache-control'), 'no-cache')
  const jsBody = await resp.text()
  assert.match(jsBody, /registerProcessor\('ds-bot-live-pcm'/)

  // 3. playSystemChunk applies rate, language-matched voiceURI, keepalive pause/resume, and watchdog recovery.
  const prevWin = globalThis.window
  const prevUtt = globalThis.SpeechSynthesisUtterance
  const voices = [
    { voiceURI: 'en-samantha', name: 'Samantha', lang: 'en-US' },
    { voiceURI: 'zh-tingting', name: 'Tingting', lang: 'zh-CN' },
  ]
  let pauses = 0
  let resumes = 0
  let cancels = 0
  let lastUtt = null
  globalThis.SpeechSynthesisUtterance = class FakeUtt {
    constructor(text) { this.text = text; this.lang = ''; this.rate = 1; this.voice = null }
  }
  globalThis.window = {
    speechSynthesis: {
      speaking: true,
      paused: false,
      getVoices: () => voices,
      pause: () => { pauses += 1 },
      resume: () => { resumes += 1 },
      cancel: () => { cancels += 1 },
      speak: (u) => { lastUtt = u },
    },
  }
  try {
    const outcome = await playSystemChunk('Hello world, testing watchdog.', {
      rate: 1.3,
      voiceURI: 'en-samantha',
      keepaliveMs: 15,
      watchdogMs: 55,
    })
    assert.equal(outcome, 'done')
    assert.equal(lastUtt.rate, 1.3)
    assert.equal(lastUtt.voice?.voiceURI, 'en-samantha')
    assert.ok(pauses >= 1 && resumes >= 1, 'Chromium 15s keepalive pause/resume fired')
    assert.equal(cancels, 1, 'watchdog cleanly recovered stalled utterance')

    // Mismatched language voiceURI must NOT be forced on Chinese text.
    const zhDone = playSystemChunk('你好世界。', {
      rate: 1.1,
      voiceURI: 'en-samantha',
      keepaliveMs: 0,
      watchdogMs: 500,
    })
    await tick()
    assert.equal(lastUtt.voice, null)
    lastUtt.onend()
    assert.equal(await zhDone, 'done')

    // replyTts resolves unified prefs.voice cleanly.
    assert.deepEqual(replyTts({ voice: { ttsEngine: 'openai', ttsVoice: 'nova', ttsRate: 1.4 } }), {
      engine: 'openai',
      voice: 'nova',
      rate: 1.4,
    })
  } finally {
    globalThis.window = prevWin
    if (prevUtt === undefined) delete globalThis.SpeechSynthesisUtterance
    else globalThis.SpeechSynthesisUtterance = prevUtt
  }
})

test('R1 regressions: OpenAI WebRTC->WS auto-fallback survives ICE failure/late peer closed and flushes trailing PTT PCM', async () => {
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevWin = globalThis.window
  const prevAudioCtx = globalThis.AudioContext
  const prevRtc = globalThis.RTCPeerConnection
  const prevWs = globalThis.WebSocket
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevAudio = globalThis.Audio
  const wsInstances = []
  let scriptProcessor = null
  const createdPeers = []

  class FakeWs {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.sent = []
      wsInstances.push(this)
      queueMicrotask(() => {
        this.readyState = 1
        this.onopen?.()
      })
    }
    send(payload) { this.sent.push(JSON.parse(payload)) }
    close() { this.readyState = 3; this.onclose?.() }
  }

  class FakeAudioContext {
    constructor() { this.sampleRate = 24000; this.state = 'running' }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() {
      scriptProcessor = { onaudioprocess: null, connect() {}, disconnect() {} }
      return scriptProcessor
    }
    close() { return Promise.resolve() }
  }

  const fakeTrack = { enabled: true, stop() {} }
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [fakeTrack], getAudioTracks: () => [fakeTrack] }) } },
  })
  globalThis.window = { location: { protocol: 'http:', host: '127.0.0.1:4123', origin: 'http://127.0.0.1:4123' } }
  globalThis.AudioContext = FakeAudioContext
  globalThis.WebSocket = FakeWs
  globalThis.Audio = class FakeAudio { pause() {}; play() { return Promise.resolve() } }
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    // 1. Peer transitions to 'failed' BEFORE channel.onopen; fallback WS session must open
    // in 'listening' (NOT muted) with zero spurious disconnect notes, and a late 'closed'
    // event from the discarded peer must NOT tear down the live WS fallback.
    globalThis.RTCPeerConnection = class IceFailPeer {
      constructor() { this.connectionState = 'connecting'; createdPeers.push(this) }
      addTrack() {}
      createDataChannel() {
        return { readyState: 'connecting', close() {} }
      }
      async createOffer() { return { type: 'offer', sdp: 'v=0\r\n' } }
      async setLocalDescription() {}
      async setRemoteDescription() {
        queueMicrotask(() => {
          this.connectionState = 'failed'
          this.onconnectionstatechange?.()
        })
      }
      close() {}
    }

    const phases = []
    const notes = []
    const session = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b1',
      hasWsRelay: () => true,
      getTransport: () => 'auto',
      getInputMode: () => 'ptt',
      connectTimeoutMs: 500,
      onState: p => phases.push(p),
      onNote: n => notes.push(n),
      actions: {
        createRealtimeSession: async (body) => {
          if (body.transport === 'ws') {
            return {
              provider: 'openai',
              transport: 'ws',
              protocol: 'ga',
              relayPath: LIVE_REALTIME_WS_ROUTE,
              ticket: 'tkt-fallback',
              model: 'gpt-realtime',
              instructions: 'Be concise',
            }
          }
          return { provider: 'openai', transport: 'webrtc', protocol: 'ga', answerSdp: 'v=0\r\n' }
        },
      },
    })
    await session.start()
    assert.equal(phases.at(-1), 'listening', `expected WS fallback in listening, got ${phases.join(' -> ')}`)
    assert.deepEqual(notes, [], 'WebRTC auto-fallback must not emit spurious disconnect note')
    assert.equal(wsInstances.length, 1)

    // Simulate late async 'closed' firing on the discarded RTCPeerConnection.
    createdPeers[0].connectionState = 'closed'
    createdPeers[0].onconnectionstatechange?.()
    assert.equal(wsInstances[0].readyState, 1, 'late peer closed must not destroy WS fallback')
    assert.equal(phases.at(-1), 'listening')

    // 2. Push-to-Talk flushes trailing <60ms PCM samples before muting & committing.
    session.beginPushToTalk()
    assert.equal(fakeTrack.enabled, true)
    const shortSamples = new Float32Array(240).fill(0.25) // 10ms (< 60ms chunk threshold)
    scriptProcessor.onaudioprocess({ inputBuffer: { getChannelData: () => shortSamples } })
    assert.equal(wsInstances[0].sent.filter(m => m.type === 'input_audio_buffer.append').length, 0)
    session.endPushToTalk()
    assert.equal(fakeTrack.enabled, false, 'PTT release must mute capture track')
    const appendIdx = wsInstances[0].sent.findIndex(m => m.type === 'input_audio_buffer.append')
    const commitIdx = wsInstances[0].sent.findIndex(m => m.type === 'input_audio_buffer.commit')
    assert.ok(appendIdx >= 0 && commitIdx > appendIdx, 'trailing PCM must flush before input_audio_buffer.commit')
    session.stop()
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.window = prevWin
    globalThis.AudioContext = prevAudioCtx
    globalThis.RTCPeerConnection = prevRtc
    globalThis.WebSocket = prevWs
    globalThis.Audio = prevAudio
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
  }
})

test('R1 regressions: Cascade PTT keeps mic muted when idle, drives browser SpeechRecognition on hold, and honors asrEngine=local strictly', async () => {
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevWin = globalThis.window
  const prevAudioCtx = globalThis.AudioContext
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const fakeTrack = { enabled: true, stop() {} }
  let scriptProcessor = null
  const transcribeReqs = []

  class FakeAudioContext {
    constructor() { this.sampleRate = 16000; this.state = 'running' }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() {
      scriptProcessor = { onaudioprocess: null, connect() {}, disconnect() {} }
      return scriptProcessor
    }
    close() { return Promise.resolve() }
  }

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [fakeTrack], getAudioTracks: () => [fakeTrack] }) } },
  })
  globalThis.AudioContext = FakeAudioContext
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    // 1. Cascade PTT + explicit asrEngine='local' when catalog defaults to deepseek-asr:
    //    mic must stay muted at start, stay muted after unmute(), never leak pre-PTT audio,
    //    mute again on release, and NEVER route to deepseek-asr.
    globalThis.window = { location: { protocol: 'http:', host: '127.0.0.1:4123', origin: 'http://127.0.0.1:4123' } }
    const sent = []
    const speech = {
      catalog: async () => ({
        ok: true,
        value: {
          maxDurationSeconds: 60,
          maxAudioBytes: 4 * 1024 * 1024,
          selection: { mode: 'explicit', providerId: 'deepseek-asr', language: 'auto' },
          providers: [
            { id: 'deepseek-asr' },
            { id: 'sensevoice-local', preparation: { phase: 'ready' } },
          ],
        },
      }),
      transcribe: async (req) => {
        transcribeReqs.push(req)
        return { ok: true, value: { text: 'hello local ptt' } }
      },
    }
    const pttSession = createCascadeLiveSession({
      sessionId: 'b1',
      getInputMode: () => 'ptt',
      getPrefs: () => ({ voice: { asrEngine: 'local' }, deepseekServices: { asr: true } }),
      actions: {
        speech: () => speech,
        send: async (_sid, text) => { sent.push(text) },
      },
    })
    await pttSession.start()
    assert.equal(fakeTrack.enabled, false, 'Cascade PTT must mute microphone immediately on start')
    pttSession.unmute()
    assert.equal(fakeTrack.enabled, false, 'Cascade PTT unmute() must keep mic muted until Talk is held')

    pttSession.beginPushToTalk()
    assert.equal(fakeTrack.enabled, true, 'Cascade PTT beginPushToTalk() must enable mic')
    scriptProcessor.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(1600).fill(0.3) } })
    pttSession.endPushToTalk()
    assert.equal(fakeTrack.enabled, false, 'Cascade PTT endPushToTalk() must re-mute mic immediately')
    await tick()
    await tick()
    assert.equal(transcribeReqs.length, 1)
    assert.equal(transcribeReqs[0].providerId, 'sensevoice-local', 'asrEngine=local must never send audio to deepseek-asr')
    assert.deepEqual(sent, ['hello local ptt'])
    pttSession.stop()

    // 2. Browser SpeechRecognition fallback under PTT must not auto-start continuous capture.
    const recEvents = []
    class FakeSpeechRec {
      constructor() { this.continuous = false }
      start() { recEvents.push('start') }
      stop() { recEvents.push('stop'); this.onend?.() }
      abort() { recEvents.push('abort') }
    }
    globalThis.window = { SpeechRecognition: FakeSpeechRec }
    const browserPtt = createCascadeLiveSession({
      sessionId: 'b1',
      getInputMode: () => 'ptt',
      actions: { send: async () => {} },
    })
    await browserPtt.start()
    assert.deepEqual(recEvents, [], 'Browser SpeechRecognition fallback must stay idle in PTT until Talk is held')
    browserPtt.beginPushToTalk()
    assert.deepEqual(recEvents, ['start'])
    browserPtt.endPushToTalk()
    assert.deepEqual(recEvents, ['start', 'stop'])
    browserPtt.stop()
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.window = prevWin
    globalThis.AudioContext = prevAudioCtx
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
  }
})

test('R1 regressions: Host WS relay reserves concurrency slots atomically before async loadWs', async () => {
  const rt = {
    ctx: {
      get: () => undefined,
      connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    },
  }
  let releaseLoadWs
  const loadWsGate = new Promise((resolve) => { releaseLoadWs = resolve })
  const relay = createLiveRealtimeWsRelay(rt, {
    loadWsImpl: async () => {
      await loadWsGate
      return class DummyUpstream {
        constructor() { this.readyState = 1 }
        on() {}
        send() {}
        close() {}
        terminate() {}
      }
    },
  })
  const makeFakeSocket = () => {
    const writes = []
    return {
      writes,
      destroyed: false,
      write(chunk) { writes.push(String(chunk)) },
      destroy() { this.destroyed = true },
    }
  }
  const pending = []
  for (let i = 0; i < 4; i += 1) {
    const { ticket } = relay.mintTicket({ provider: 'openai', model: 'gpt-realtime', secret: `sk-${i}` })
    const sock = makeFakeSocket()
    pending.push(relay.handleUpgrade({
      url: `${LIVE_REALTIME_WS_ROUTE}?ticket=${encodeURIComponent(ticket)}`,
      headers: { host: '127.0.0.1:4123', origin: 'http://127.0.0.1:4123' },
    }, sock, Buffer.alloc(0)))
  }
  // 5th concurrent upgrade while the first 4 are still awaiting loadWsImpl() must hit 429 immediately.
  const { ticket: fifthTicket } = relay.mintTicket({ provider: 'openai', model: 'gpt-realtime', secret: 'sk-5' })
  const fifthSock = makeFakeSocket()
  await relay.handleUpgrade({
    url: `${LIVE_REALTIME_WS_ROUTE}?ticket=${encodeURIComponent(fifthTicket)}`,
    headers: { host: '127.0.0.1:4123', origin: 'http://127.0.0.1:4123' },
  }, fifthSock, Buffer.alloc(0))
  assert.match(fifthSock.writes.join(''), /HTTP\/1\.1 429 Too Many Requests/)
  relay.dispose()
  releaseLoadWs()
  await Promise.allSettled(pending)
})

test('R2 regressions: Host WS relay releases slots on aborted upgrades/upstream failures, voice-config clears DeepSeek TTS, and post-resolve route change fails closed', async () => {
  const { createServer } = await import('node:http')
  const { EventEmitter } = await import('node:events')
  const { WebSocket } = await import('ws')

  // 1. Aborted WS upgrades (missing Sec-WebSocket-Key) and failing upstream dials must NOT leak RELAY_MAX_ACTIVE slots.
  let failUpstream = false
  class ControllableUpstreamWs extends EventEmitter {
    constructor() {
      super()
      this.readyState = 0
      queueMicrotask(() => {
        if (failUpstream) {
          this.readyState = 3
          this.emit('error', new Error('upstream refused'))
          this.emit('close', 1006, Buffer.from(''))
        } else {
          this.readyState = 1
          this.emit('open')
        }
      })
    }
    send() {}
    close(code = 1000) {
      if (this.readyState === 3) return
      this.readyState = 3
      this.emit('close', code, Buffer.from(''))
    }
    terminate() { this.close(1006) }
  }

  let routeSwitchedToGateway = false
  const rt = {
    state: {
      prefs: {
        voice: { ttsEngine: 'deepseek', ttsVoice: 'stella' },
        deepseekServices: { tts: 'deepseek', voice: 'stella' },
      },
    },
    save: async () => {},
    load: async () => {},
    botOf: () => ({ id: 'b1', name: 'Coder' }),
    selfOf: id => id,
    ctx: {
      llm: { listConfigurableProviders: () => [{ provider: 'openai', settingsNs: 'llm', settingsPath: ['openai'] }] },
      connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
      webServer: { registerUpgrade: () => () => {} },
      get: (name) => {
        if (name === 'credentials') {
          return {
            describe: async k => ({ configured: k === 'OPENAI_API_KEY', source: 'file' }),
            resolve: async (k) => {
              if (k !== 'OPENAI_API_KEY') return undefined
              if (routeSwitchedToGateway) {
                // Simulate concurrent route switch while awaiting resolve().
                return { value: 'sk-gateway-race', source: 'env' }
              }
              return { value: 'sk-official', source: 'file' }
            },
          }
        }
        if (name === 'settings') {
          return {
            describe: () => [{
              ns: 'llm',
              value: {
                openai: {
                  baseURL: routeSwitchedToGateway ? 'https://gateway.corp.example/v1' : 'https://api.openai.com/v1',
                },
              },
            }],
          }
        }
        return undefined
      },
    },
  }

  const relay = createLiveRealtimeWsRelay(rt, { loadWsImpl: async () => ControllableUpstreamWs })
  const server = createServer()
  server.on('upgrade', (req, socket, head) => { void relay.handleUpgrade(req, socket, head) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  try {
    // 5 malformed upgrades (missing Sec-WebSocket-Key so ws aborts handshake without invoking callback)
    // must NOT exhaust the 4-slot RELAY_MAX_ACTIVE pool.
    for (let i = 0; i < 5; i += 1) {
      const { ticket } = relay.mintTicket({ provider: 'openai', model: 'gpt-realtime', secret: 'sk-test' })
      const sock = new EventEmitter()
      sock.writes = []
      sock.destroyed = false
      sock.write = chunk => sock.writes.push(String(chunk))
      sock.end = () => { sock.destroyed = true; sock.emit('close') }
      sock.destroy = () => { sock.destroyed = true; sock.emit('close') }
      await relay.handleUpgrade({
        method: 'GET',
        url: `${LIVE_REALTIME_WS_ROUTE}?ticket=${encodeURIComponent(ticket)}`,
        headers: {
          host: `127.0.0.1:${port}`,
          origin: `http://127.0.0.1:${port}`,
          upgrade: 'websocket',
          connection: 'Upgrade',
          // Intentionally omit Sec-WebSocket-Key so ws.handleUpgrade aborts without callback.
        },
      }, sock, Buffer.alloc(0))
    }

    // Failing upstream dial returns HTTP 502 cleanly (does NOT prematurely 101-upgrade client) and releases slot.
    failUpstream = true
    const { ticket: failTicket } = relay.mintTicket({ provider: 'openai', model: 'gpt-realtime', secret: 'sk-test' })
    const failStatus = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${LIVE_REALTIME_WS_ROUTE}?ticket=${encodeURIComponent(failTicket)}`, {
        headers: { Origin: `http://127.0.0.1:${port}` },
      })
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode))
      ws.on('error', () => {})
    })
    assert.equal(failStatus, 502, 'upstream handshake failure must surface as HTTP 502 before client 101')

    // 6th valid upgrade MUST succeed (proving 0 leaked slots).
    failUpstream = false
    const { ticket: okTicket } = relay.mintTicket({ provider: 'openai', model: 'gpt-realtime', secret: 'sk-test' })
    const okWs = new WebSocket(`ws://127.0.0.1:${port}${LIVE_REALTIME_WS_ROUTE}?ticket=${encodeURIComponent(okTicket)}`, {
      headers: { Origin: `http://127.0.0.1:${port}` },
    })
    await new Promise((resolve, reject) => { okWs.once('open', resolve); okWs.once('error', reject) })
    okWs.close()
    await tick()
  } finally {
    relay.dispose()
    await new Promise(resolve => server.close(resolve))
  }

  // 2. voice-config { ttsEngine: null } resets legacy deepseekServices.tts back to 'system'.
  const routes = liveVoiceRoutes(rt, { relay: { available: () => false, register: () => false } })
  const cleared = await routes['voice-config'].handler({ body: { ttsEngine: null } })
  assert.equal(cleared.prefs.ttsEngine, 'system')
  assert.equal(rt.state.prefs.deepseekServices?.tts, 'system')

  // 3. live-realtime-session refuses WS ticket if relay.register() returns false.
  const unmountedRoutes = liveVoiceRoutes(rt, { relay: { available: () => true, register: () => false, mintTicket: () => { throw new Error('must not mint') } } })
  await assert.rejects(
    unmountedRoutes['live-realtime-session'].handler({ body: { provider: 'openai', transport: 'ws', sessionId: 'b1' } }),
    err => err?.code === 'bot/unavailable',
  )

  // 4. Post-resolve route switch to a custom gateway fails closed during resolveCredential().
  let resolveCount = 0
  const raceRt = {
    ...rt,
    ctx: {
      ...rt.ctx,
      get: (name) => {
        if (name === 'credentials') {
          return {
            describe: async () => ({ configured: true, source: 'file' }),
            resolve: async () => {
              resolveCount += 1
              routeSwitchedToGateway = true
              return { value: 'sk-race', source: 'file' }
            },
          }
        }
        return rt.ctx.get(name)
      },
    },
  }
  routeSwitchedToGateway = false
  const raceRoutes = liveVoiceRoutes(raceRt, { fetchImpl: async () => { throw new Error('must not fetch') } })
  await assert.rejects(
    raceRoutes['live-realtime-session'].handler({ body: { provider: 'openai', sessionId: 'b1' } }),
    err => err?.code === 'bot/unavailable',
  )
  assert.equal(resolveCount, 1)
})

test('R2 regressions: OpenAI Realtime WS cancel frames & post-done interrupt, GA WebRTC PCM format omission, and Gemini setup timeout', async () => {
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevWin = globalThis.window
  const prevAudioCtx = globalThis.AudioContext
  const prevRtc = globalThis.RTCPeerConnection
  const prevWs = globalThis.WebSocket
  const prevAudio = globalThis.Audio
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const wsInstances = []
  let startedSources = 0
  let dcSent = []

  const fakeTrack = { enabled: true, stop() {} }
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [fakeTrack], getAudioTracks: () => [fakeTrack] }) } },
  })
  globalThis.Audio = class FakeOutAudio { constructor() { this.muted = false } play() { return Promise.resolve() } pause() {} }
  globalThis.AudioContext = class FakeAudioCtx {
    constructor() { this.sampleRate = 24000; this.currentTime = 0; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null } }
    createBuffer(_ch, len) { return { copyToChannel() {}, duration: len / 24000 } }
    createBufferSource() { return { connect() {}, start() { startedSources += 1 }, stop() {}, onended: null } }
    close() { return Promise.resolve() }
  }
  globalThis.WebSocket = class FakeWs {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.sent = []
      wsInstances.push(this)
      queueMicrotask(() => { this.readyState = 1; this.onopen?.() })
    }
    send(payload) { this.sent.push(JSON.parse(payload)) }
    close() { this.readyState = 3; this.onclose?.() }
  }
  globalThis.WebSocket.OPEN = 1
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}
  globalThis.window = { location: { protocol: 'http:', host: '127.0.0.1:4123', origin: 'http://127.0.0.1:4123' } }

  try {
    // 1. OpenAI WS: idle PTT press & mute must NOT send response.cancel or WebRTC-only output_audio_buffer.clear;
    //    interrupting after response.done must NOT silence a subsequent tool-triggered response!
    const session = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b1',
      getTransport: () => 'ws',
      getInputMode: () => 'ptt',
      hasWsRelay: () => true,
      actions: {
        createRealtimeSession: async () => ({
          provider: 'openai',
          transport: 'ws',
          protocol: 'ga',
          relayPath: LIVE_REALTIME_WS_ROUTE,
          ticket: 'tkt-ws',
          model: 'gpt-realtime',
          instructions: 'Hi',
        }),
        send: async () => {},
      },
    })
    await session.start()
    const ws = wsInstances[0]
    assert.deepEqual(ws.sent[0].session.audio.input.format, { type: 'audio/pcm', rate: 24000 })

    // Idle PTT press -> no response.cancel, no output_audio_buffer.clear!
    assert.equal(session.beginPushToTalk(), true)
    assert.equal(ws.sent.some(m => m.type === 'response.cancel' || m.type === 'output_audio_buffer.clear'), false)
    session.endPushToTalk()

    // Active response -> response.created -> audio delta -> response.done -> interrupt local audio ->
    // subsequent tool call response MUST still play audio!
    const pcm = Buffer.from(new Int16Array([900, -900, 900, -900]).buffer).toString('base64')
    ws.onmessage({ data: JSON.stringify({ type: 'response.created' }) })
    await tick()
    ws.onmessage({ data: JSON.stringify({ type: 'response.output_audio.delta', delta: pcm }) })
    await tick()
    assert.equal(startedSources, 1)
    ws.onmessage({ data: JSON.stringify({ type: 'response.done' }) })
    await tick()
    session.interrupt()
    assert.equal(ws.sent.some(m => m.type === 'output_audio_buffer.clear'), false, 'WS must never send WebRTC-only output_audio_buffer.clear')

    ws.onmessage({ data: JSON.stringify({ type: 'response.function_call_arguments.done', call_id: 'c1', name: 'read_work_status', arguments: '{}' }) })
    await tick()
    ws.onmessage({ data: JSON.stringify({ type: 'response.output_audio.delta', delta: pcm }) })
    await tick()
    assert.equal(startedSources, 2, 'follow-up tool response audio must NOT stay silenced after post-done interrupt')

    // Muted session beginPushToTalk() returns false.
    session.mute()
    assert.equal(session.beginPushToTalk(), false)
    session.stop()

    // 2. OpenAI GA WebRTC omits raw audio/pcm format fields from session.update.
    globalThis.RTCPeerConnection = class GaRtcPeer {
      addTrack() {}
      createDataChannel() {
        this._dc = {
          readyState: 'open',
          send: payload => dcSent.push(JSON.parse(payload)),
          close() {},
        }
        return this._dc
      }
      async createOffer() { return { type: 'offer', sdp: 'v=0\r\n' } }
      async setLocalDescription() {}
      async setRemoteDescription() {
        queueMicrotask(() => this._dc?.onopen?.())
      }
      close() {}
    }
    const rtcSession = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b1',
      getTransport: () => 'webrtc',
      actions: {
        createRealtimeSession: async () => ({
          provider: 'openai',
          transport: 'webrtc',
          protocol: 'ga',
          answerSdp: 'v=0\r\n',
          voice: 'coral',
          instructions: 'Hi',
        }),
      },
    })
    await rtcSession.start()
    await tick()
    assert.equal(dcSent[0]?.type, 'session.update')
    assert.equal(dcSent[0]?.session?.audio?.input?.format, undefined, 'GA WebRTC must omit raw audio.input.format')
    assert.equal(dcSent[0]?.session?.audio?.output?.format, undefined, 'GA WebRTC must omit raw audio.output.format')
    assert.equal(dcSent[0]?.session?.audio?.output?.voice, 'coral')
    rtcSession.stop()

    // 3. Gemini Live setup timeout recovers out of 'connecting' to 'muted' with a clear note.
    const gemPhases = []
    const gemNotes = []
    const gemStuck = createRealtimeLiveSession({
      provider: 'gemini',
      sessionId: 'b1',
      hasWsRelay: () => true,
      connectTimeoutMs: 40,
      onState: p => gemPhases.push(p),
      onNote: n => gemNotes.push(n),
      actions: {
        createRealtimeSession: async () => ({
          provider: 'gemini',
          transport: 'ws',
          relayPath: LIVE_REALTIME_WS_ROUTE,
          ticket: 'tkt-stuck',
          model: 'gemini-2.5-flash-native-audio-preview-12-2025',
          instructions: 'Hi',
        }),
      },
    })
    await gemStuck.start()
    await new Promise(resolve => setTimeout(resolve, 75))
    assert.equal(gemPhases.at(-1), 'muted', 'stalled Gemini setup must recover out of connecting')
    assert.ok(gemNotes.some(n => /timed out/i.test(n)))
    gemStuck.stop()
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.window = prevWin
    globalThis.AudioContext = prevAudioCtx
    globalThis.RTCPeerConnection = prevRtc
    globalThis.WebSocket = prevWs
    globalThis.Audio = prevAudio
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
  }
})

test('R2 regressions: Cascade OpenAI ASR precheck, continuous browser PTT accumulation, Auto ASR unready fallback, and non-English Latin voices', async () => {
  const prevWin = globalThis.window
  const prevUtt = globalThis.SpeechSynthesisUtterance
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    // 1. Cascade OpenAI ASR prechecks voiceStatus and refuses with explicit host reason before opening mic.
    let getUserMediaCalls = 0
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { mediaDevices: { getUserMedia: async () => { getUserMediaCalls += 1; throw new Error('should not open mic') } } },
    })
    const oaiNotes = []
    const oaiPhases = []
    const oaiCascade = createCascadeLiveSession({
      sessionId: 'b1',
      getPrefs: () => ({ voice: { asrEngine: 'openai' } }),
      onState: p => oaiPhases.push(p),
      onNote: n => oaiNotes.push(n),
      actions: {
        voiceStatus: async () => ({ asr: { openai: { configured: false, reason: 'API key (OPENAI_API_KEY) is not configured' } } }),
        transcribeVoice: async () => ({ text: '' }),
      },
    })
    await oaiCascade.start()
    assert.equal(getUserMediaCalls, 0, 'unconfigured OpenAI ASR must not acquire microphone')
    assert.equal(oaiPhases.at(-1), 'muted')
    assert.match(oaiNotes[0], /OPENAI_API_KEY/)
    oaiCascade.stop()

    // 2. Browser SpeechRecognition fallback in PTT accumulates multiple final segments across mid-hold pause and submits once on release.
    let activeRec = null
    const submitted = []
    let startCount = 0
    class ContinuousFakeRec {
      constructor() { this.continuous = false; activeRec = this }
      start() { startCount += 1 }
      stop() { this.onend?.() }
      abort() {}
    }
    globalThis.window = { SpeechRecognition: ContinuousFakeRec }
    const browserPtt = createCascadeLiveSession({
      sessionId: 'b1',
      getInputMode: () => 'ptt',
      actions: { send: async (_sid, text) => { submitted.push(text) } },
    })
    await browserPtt.start()
    assert.equal(browserPtt.beginPushToTalk(), true)
    assert.equal(activeRec.continuous, true)
    activeRec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Draft an email' } }] })
    assert.deepEqual(submitted, [], 'must not submit early while Talk is still held')
    // Simulate mid-hold recognition timeout -> must restart automatically while still held.
    activeRec.onend()
    assert.equal(startCount, 2, 'must keep capturing if browser ends recognition mid-hold')
    activeRec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'but do not send it' } }] })
    browserPtt.endPushToTalk()
    await tick()
    assert.deepEqual(submitted, ['Draft an email but do not send it'])
    browserPtt.stop()

    // 3. Explicit Auto ASR falls back from an unready pinned local provider to a ready allowed recognizer.
    const autoCatalog = {
      maxAudioBytes: 4 * 1024 * 1024,
      selection: { mode: 'explicit', providerId: 'sensevoice-local', language: 'auto' },
      providers: [
        { id: 'sensevoice-local', preparation: { phase: 'unprepared' } },
        { id: 'deepseek-asr' },
      ],
    }
    assert.equal(selectedSpeechProvider(autoCatalog, { allowDeepseekAsr: true, preferredEngine: 'auto' })?.id, 'deepseek-asr')
    const sentReqs = []
    await transcribeWave(
      { transcribe: async (req) => { sentReqs.push(req); return { ok: true, value: { text: 'bonjour' } } } },
      autoCatalog,
      new Uint8Array([1, 2, 3]),
      undefined,
      { allowDeepseekAsr: true, preferredEngine: 'auto' },
    )
    assert.equal(sentReqs[0].providerId, 'deepseek-asr')

    // 4. playSystemChunk allows non-English Latin voices (fr-FR, de-DE) on Latin replies while still blocking CJK mismatches.
    let lastUtt = null
    globalThis.SpeechSynthesisUtterance = class FakeUtt { constructor(text) { this.text = text; this.lang = ''; this.voice = null } }
    globalThis.window = {
      speechSynthesis: {
        getVoices: () => [
          { voiceURI: 'fr-amelie', name: 'Amelie', lang: 'fr-FR' },
          { voiceURI: 'zh-tingting', name: 'Tingting', lang: 'zh-CN' },
        ],
        speak(u) { lastUtt = u; queueMicrotask(() => u.onend?.()) },
        cancel() {},
      },
    }
    await playSystemChunk('Bonjour, comment allez-vous ?', { voiceURI: 'fr-amelie', keepaliveMs: 0, watchdogMs: 500 })
    assert.equal(lastUtt.voice?.voiceURI, 'fr-amelie', 'fr-FR voice must be used on French replies')
    assert.equal(lastUtt.lang, 'fr-FR')

    await playSystemChunk('Hello world', { voiceURI: 'zh-tingting', keepaliveMs: 0, watchdogMs: 500 })
    assert.equal(lastUtt.voice, null, 'zh-CN voice must still be rejected on English replies')
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.window = prevWin
    if (prevUtt === undefined) delete globalThis.SpeechSynthesisUtterance
    else globalThis.SpeechSynthesisUtterance = prevUtt
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
  }
})

test('R3 regressions: WS relay keeps persistent error/close listeners across post-open & aborted dials, OpenAI PTT error & work-queue deferral, mic-before-ticket, Gemini spaces, and phase-continuous resampling', async () => {
  const { createServer } = await import('node:http')
  const { EventEmitter } = await import('node:events')
  const { WebSocket } = await import('ws')

  // 1. Host WS relay: (a) terminating a connecting upstream on client abort emits async 'error'
  //    without crashing the host; (b) upstream error/close firing synchronously right after 'open'
  //    rejects client upgrade with HTTP 502 instead of upgrading onto a dead upstream.
  let upstreamBehavior = 'abort-async-error'
  let lastUpstream = null
  class EdgeCaseUpstreamWs extends EventEmitter {
    constructor() {
      super()
      this.readyState = 0
      lastUpstream = this
      if (upstreamBehavior === 'post-open-crash') {
        queueMicrotask(() => {
          this.readyState = 1
          this.emit('open')
          // Immediately error & close in the same turn before handleUpgrade microtask resumes.
          this.readyState = 3
          this.emit('error', new Error('coalesced close frame protocol error'))
          this.emit('close', 1002, Buffer.from('protocol error'))
        })
      }
    }
    send() {}
    close(code = 1000) {
      if (this.readyState === 3) return
      this.readyState = 3
      this.emit('close', code, Buffer.from(''))
    }
    terminate() {
      if (this.readyState === 3) return
      this.readyState = 3
      // Mimic ws emitting async handshake-abort error on next tick after terminate().
      queueMicrotask(() => {
        this.emit('error', new Error('WebSocket was closed before the connection was established'))
        this.emit('close', 1006, Buffer.from(''))
      })
    }
  }

  const rt = {
    ctx: {
      connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
      webServer: { registerUpgrade: () => () => {} },
      get: () => undefined,
    },
  }
  const relay = createLiveRealtimeWsRelay(rt, { loadWsImpl: async () => EdgeCaseUpstreamWs })
  const server = createServer()
  server.on('upgrade', (req, socket, head) => { void relay.handleUpgrade(req, socket, head) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  try {
    // (a) Browser aborts while upstream dial is pending -> async error from terminate() is caught safely.
    upstreamBehavior = 'abort-async-error'
    const { ticket: t1 } = relay.mintTicket({ provider: 'openai', model: 'gpt-realtime', secret: 'sk-1' })
    const fakeSock = new EventEmitter()
    fakeSock.destroyed = false
    fakeSock.write = () => {}
    fakeSock.destroy = () => { fakeSock.destroyed = true; fakeSock.emit('close') }
    const p1 = relay.handleUpgrade({
      url: `${LIVE_REALTIME_WS_ROUTE}?ticket=${encodeURIComponent(t1)}`,
      headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}` },
    }, fakeSock, Buffer.alloc(0))
    await tick()
    assert.ok(lastUpstream, 'upstream dial started')
    fakeSock.destroy()
    await p1
    await tick()

    // (b) Upstream fires error+close immediately after 'open' -> client gets HTTP 502 cleanly (no crash, no zombie 101).
    upstreamBehavior = 'post-open-crash'
    const { ticket: t2 } = relay.mintTicket({ provider: 'openai', model: 'gpt-realtime', secret: 'sk-2' })
    const status502 = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${LIVE_REALTIME_WS_ROUTE}?ticket=${encodeURIComponent(t2)}`, {
        headers: { Origin: `http://127.0.0.1:${port}` },
      })
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode))
      ws.on('error', () => {})
    })
    assert.equal(status502, 502)
  } finally {
    relay.dispose()
    await new Promise(resolve => server.close(resolve))
  }

  // 2. OpenAI Realtime: getUserMedia happens BEFORE ticket minting; PTT error exits 'thinking';
  //    queued work announcement waits until user's PTT turn completes; Gemini preserves spaces.
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevWin = globalThis.window
  const prevAudioCtx = globalThis.AudioContext
  const prevWs = globalThis.WebSocket
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const order = []
  const wsInstances = []
  const fakeTrack = { enabled: true, stop() {} }
  let lastProcessor = null
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async () => {
          order.push('getUserMedia')
          return { getTracks: () => [fakeTrack], getAudioTracks: () => [fakeTrack] }
        },
      },
    },
  })
  globalThis.AudioContext = class FakeAudioCtx {
    constructor() { this.sampleRate = 24000; this.currentTime = 0; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() {
      lastProcessor = { connect() {}, disconnect() {}, onaudioprocess: null }
      return lastProcessor
    }
    createBuffer(_ch, len) { return { copyToChannel() {}, duration: len / 24000 } }
    createBufferSource() { return { connect() {}, start() {}, stop() {}, onended: null } }
    close() { return Promise.resolve() }
  }
  globalThis.WebSocket = class FakeWs {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.sent = []
      wsInstances.push(this)
      queueMicrotask(() => { this.readyState = 1; this.onopen?.() })
    }
    send(payload) { this.sent.push(JSON.parse(payload)) }
    close() { this.readyState = 3; this.onclose?.() }
  }
  globalThis.WebSocket.OPEN = 1
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}
  globalThis.window = { location: { protocol: 'http:', host: '127.0.0.1:4123', origin: 'http://127.0.0.1:4123' } }

  try {
    const phases = []
    const session = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b1',
      getTransport: () => 'ws',
      getInputMode: () => 'ptt',
      hasWsRelay: () => true,
      onState: p => phases.push(p),
      actions: {
        createRealtimeSession: async () => {
          order.push('createRealtimeSession')
          return {
            provider: 'openai',
            transport: 'ws',
            protocol: 'ga',
            relayPath: LIVE_REALTIME_WS_ROUTE,
            ticket: 'tkt-order',
            model: 'gpt-realtime',
            instructions: 'Hi',
          }
        },
      },
    })
    await session.start()
    assert.deepEqual(order, ['getUserMedia', 'createRealtimeSession'], 'mic must be acquired before minting 30s WS relay ticket')

    const ws = wsInstances[0]
    const emitPcm = () => {
      const sample = new Float32Array(240).fill(0.25) // 10ms @ 24kHz
      lastProcessor?.onaudioprocess?.({ inputBuffer: { getChannelData: () => sample } })
    }
    // 0-byte PTT tap skips input_audio_buffer.commit and response.create cleanly.
    const sentBeforeEmpty = ws.sent.length
    session.beginPushToTalk()
    session.endPushToTalk()
    assert.equal(ws.sent.slice(sentBeforeEmpty).some(m => m.type === 'input_audio_buffer.commit' || m.type === 'response.create'), false)
    assert.equal(phases.at(-1), 'listening')

    // Short PTT tap error (server-rejected tiny audio buffer) must exit stuck 'thinking' phase back to 'listening'.
    session.beginPushToTalk()
    emitPcm()
    session.endPushToTalk()
    assert.equal(phases.at(-1), 'thinking')
    ws.onmessage({ data: JSON.stringify({ type: 'error', error: { code: 'input_audio_buffer_commit_empty', message: 'Buffer too small' } }) })
    await tick()
    assert.equal(phases.at(-1), 'listening', 'OpenAI error must recover out of thinking')

    // Queued work announcement must NOT interrupt an active PTT hold or pending PTT turn.
    ws.onmessage({ data: JSON.stringify({ type: 'response.created' }) })
    await tick()
    session.notifyWorkEvent('Build succeeded')
    session.beginPushToTalk()
    const sentBeforeCancel = ws.sent.length
    ws.onmessage({ data: JSON.stringify({ type: 'response.cancelled' }) })
    await tick()
    assert.equal(
      ws.sent.slice(sentBeforeCancel).some(m => m.type === 'conversation.item.create'),
      false,
      'work announcement must not drain while user holds PTT',
    )
    emitPcm()
    session.endPushToTalk()
    // User's PTT response starts and finishes -> NOW queued work announcement drains cleanly.
    ws.onmessage({ data: JSON.stringify({ type: 'response.created' }) })
    await tick()
    ws.onmessage({ data: JSON.stringify({ type: 'response.done' }) })
    await tick()
    assert.ok(
      ws.sent.some(m => m.type === 'conversation.item.create' && m.item?.content?.[0]?.text?.includes('Build succeeded')),
      'queued work announcement drains after user PTT response completes',
    )
    session.stop()

    // Gemini Live captions preserve inter-word spaces across incremental chunks.
    const captions = []
    const gem = createRealtimeLiveSession({
      provider: 'gemini',
      sessionId: 'b1',
      hasWsRelay: () => true,
      onCaption: c => captions.push(c),
      actions: {
        createRealtimeSession: async () => ({
          provider: 'gemini',
          transport: 'ws',
          relayPath: LIVE_REALTIME_WS_ROUTE,
          ticket: 'tkt-gem-spaces',
          model: 'gemini-2.5-flash-native-audio-preview-12-2025',
          instructions: 'Hi',
        }),
      },
    })
    await gem.start()
    const gws = wsInstances[1]
    gws.onmessage({ data: JSON.stringify({ setupComplete: {} }) })
    gws.onmessage({ data: JSON.stringify({ serverContent: { outputTranscription: { text: 'Hello ' } } }) })
    gws.onmessage({ data: JSON.stringify({ serverContent: { outputTranscription: { text: 'world' } } }) })
    await tick()
    assert.equal(captions.at(-1)?.text, 'Hello world')
    gem.stop()
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.window = prevWin
    globalThis.AudioContext = prevAudioCtx
    globalThis.WebSocket = prevWs
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
  }

  // 3. Stateful createPcmResampler preserves exact rate without drift across 128-sample AudioWorklet quanta.
  const resampler = createPcmResampler(16000)
  let totalOut = 0
  for (let q = 0; q < 375; q += 1) {
    const block = new Float32Array(128)
    for (let i = 0; i < 128; i += 1) block[i] = Math.sin(((q * 128 + i) / 48000) * 2 * Math.PI * 440)
    totalOut += resampler.push(block, 48000).length
  }
  assert.ok(Math.abs(totalOut - 16000) <= 2, `expected ~16000 resampled samples without drift, got ${totalOut}`)

  // 4. Explicit Auto ASR prefers ready local recognizer without mutating host speech selection.
  const bothReadyCatalog = {
    selection: { mode: 'explicit', providerId: 'deepseek-asr', language: 'auto' },
    providers: [
      { id: 'deepseek-asr' },
      { id: 'sensevoice-local', preparation: { phase: 'ready' } },
    ],
  }
  assert.equal(selectedSpeechProvider(bothReadyCatalog, { allowDeepseekAsr: true, preferredEngine: 'auto' })?.id, 'sensevoice-local')
})

test('R4 regressions: direct OpenAI WebRTC cleans up mic on pre-connect ICE failure/timeout, Gemini PTT sends activityEnd on mute/suspend and defers notifyWorkEvent, and relay mounted flag works without unregister return', async () => {
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevWin = globalThis.window
  const prevAudioCtx = globalThis.AudioContext
  const prevRtc = globalThis.RTCPeerConnection
  const prevWs = globalThis.WebSocket
  const prevAudio = globalThis.Audio
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  let stoppedTracks = 0
  let closedAudioCtx = 0
  const wsInstances = []

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async () => {
          const track = { enabled: true, stop() { stoppedTracks += 1 } }
          return { getTracks: () => [track], getAudioTracks: () => [track] }
        },
      },
    },
  })
  globalThis.Audio = class FakeAudioEl { constructor() { this.muted = false } play() { return Promise.resolve() } pause() {} }
  globalThis.AudioContext = class FakeAudioCtx {
    constructor() { this.sampleRate = 16000; this.currentTime = 0; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null } }
    createBuffer(_ch, len) { return { copyToChannel() {}, duration: len / 24000 } }
    createBufferSource() { return { connect() {}, start() {}, stop() {}, onended: null } }
    close() { closedAudioCtx += 1; return Promise.resolve() }
  }
  globalThis.WebSocket = class FakeWs {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.sent = []
      wsInstances.push(this)
      queueMicrotask(() => { this.readyState = 1; this.onopen?.() })
    }
    send(payload) { this.sent.push(JSON.parse(payload)) }
    close() { this.readyState = 3; this.onclose?.() }
  }
  globalThis.WebSocket.OPEN = 1
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}
  globalThis.window = { location: { protocol: 'http:', host: '127.0.0.1:4123', origin: 'http://127.0.0.1:4123' } }

  try {
    // 1. Direct OpenAI WebRTC (`liveTransport='webrtc'`, no WS fallback): pre-connect ICE 'failed'
    //    must tear down transport, stop microphone tracks, emit 'muted' (NOT wedge in 'connecting'), and show note.
    let createdPeer = null
    globalThis.RTCPeerConnection = class DirectFailPeer {
      constructor() { this.connectionState = 'connecting'; createdPeer = this }
      addTrack() {}
      createDataChannel() { return { readyState: 'connecting', close() {} } }
      async createOffer() { return { type: 'offer', sdp: 'v=0\r\n' } }
      async setLocalDescription() {}
      async setRemoteDescription() {}
      close() {}
    }
    const phases = []
    const notes = []
    const directRtc = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b1',
      getTransport: () => 'webrtc',
      hasWsRelay: () => false,
      connectTimeoutMs: 500,
      onState: p => phases.push(p),
      onNote: n => notes.push(n),
      actions: {
        createRealtimeSession: async () => ({ provider: 'openai', transport: 'webrtc', protocol: 'ga', answerSdp: 'v=0\r\n' }),
      },
    })
    await directRtc.start()
    assert.equal(phases.at(-1), 'connecting')
    createdPeer.connectionState = 'failed'
    createdPeer.onconnectionstatechange?.()
    assert.equal(phases.at(-1), 'muted', 'direct WebRTC pre-connect failure must exit connecting to muted')
    assert.ok(stoppedTracks >= 1, 'microphone track must be stopped on direct WebRTC pre-connect failure')
    assert.ok(closedAudioCtx >= 1, 'AudioContext must be closed on direct WebRTC pre-connect failure')
    assert.ok(notes.some(n => /failed/i.test(n)))
    directRtc.stop()

    // 2. Direct OpenAI WebRTC hanging handshake times out cleanly without leaking microphone.
    const timeoutTracksBefore = stoppedTracks
    const timeoutPhases = []
    const hangingRtc = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b1',
      getTransport: () => 'webrtc',
      hasWsRelay: () => false,
      connectTimeoutMs: 35,
      onState: p => timeoutPhases.push(p),
      actions: {
        createRealtimeSession: async () => ({ provider: 'openai', transport: 'webrtc', protocol: 'ga', answerSdp: 'v=0\r\n' }),
      },
    })
    await hangingRtc.start()
    await new Promise(resolve => setTimeout(resolve, 65))
    assert.equal(timeoutPhases.at(-1), 'muted', 'hanging direct WebRTC must time out to muted')
    assert.ok(stoppedTracks > timeoutTracksBefore, 'microphone track must be stopped on WebRTC connect timeout')
    hangingRtc.stop()

    // 3. Gemini Live PTT: notifyWorkEvent defers while PTT is held, and mute() closes open activityStart with activityEnd.
    const gem = createRealtimeLiveSession({
      provider: 'gemini',
      sessionId: 'b1',
      getInputMode: () => 'ptt',
      hasWsRelay: () => true,
      actions: {
        createRealtimeSession: async () => ({
          provider: 'gemini',
          transport: 'ws',
          relayPath: LIVE_REALTIME_WS_ROUTE,
          ticket: 'tkt-gem-ptt',
          model: 'gemini-2.5-flash-native-audio-preview-12-2025',
          instructions: 'Hi',
        }),
      },
    })
    await gem.start()
    const gws = wsInstances[0]
    gws.onmessage({ data: JSON.stringify({ setupComplete: {} }) })
    await tick()
    assert.equal(gem.beginPushToTalk(), true)
    assert.ok(gws.sent.some(m => m.realtimeInput?.activityStart), 'activityStart sent on PTT press')
    const sentCountBeforeNotify = gws.sent.length
    gem.notifyWorkEvent('Tests passed')
    assert.equal(
      gws.sent.slice(sentCountBeforeNotify).some(m => m.clientContent),
      false,
      'Gemini notifyWorkEvent must defer while PTT is held',
    )
    gem.mute()
    assert.ok(gws.sent.some(m => m.realtimeInput?.activityEnd), 'mute() while holding Gemini PTT must send activityEnd')
    gem.stop()
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.window = prevWin
    globalThis.AudioContext = prevAudioCtx
    globalThis.RTCPeerConnection = prevRtc
    globalThis.WebSocket = prevWs
    globalThis.Audio = prevAudio
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
  }

  // 4. Relay mounted state stays true even if host webServer.registerUpgrade returns undefined.
  let registered = 0
  const noDisposerRelay = createLiveRealtimeWsRelay({
    ctx: {
      webServer: { registerUpgrade: () => { registered += 1; return undefined } },
      get: () => undefined,
    },
  })
  assert.equal(noDisposerRelay.register(), true)
  assert.equal(noDisposerRelay.available(), true)
  assert.equal(registered, 1)
  noDisposerRelay.dispose()
  assert.equal(noDisposerRelay.available(), false)
})

test('R5 P2 polish: Auto ASR pill shows Ready with DeepSeek, system TTS clears stale cloud voice, WS close truncates UTF-8 <= 123B, deterministic OpenAI error skips WS retry, onSelectAsr checks host before save, and bare contenteditable blocks Space PTT', async () => {
  const { runInNewContext } = await import('node:vm')
  const { fileURLToPath } = await import('node:url')
  const { build } = await import('esbuild')
  const { outputFiles } = await build({
    stdin: {
      contents: [
        "export { VoiceSettingsForm, VoiceSettingsPage } from './src/client/voice-settings.js'",
        "export { isInteractiveOrEditableTarget } from './src/client/voice.js'",
      ].join('\n'),
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const hookSlots = []
  const effects = []
  let hookCursor = 0
  const fakeReact = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    createContext: initial => ({ value: initial, Provider: ({ children }) => children }),
    useContext: ctx => ctx.value,
    useCallback: fn => fn,
    useId: () => 'id',
    useSyncExternalStore: (_sub, get) => get(),
    useState(initial) {
      const i = hookCursor++
      if (hookSlots[i] === undefined) hookSlots[i] = { v: typeof initial === 'function' ? initial() : initial }
      const slot = hookSlots[i]
      return [slot.v, v => { slot.v = typeof v === 'function' ? v(slot.v) : v }]
    },
    useRef(initial) {
      const i = hookCursor++
      if (hookSlots[i] === undefined) hookSlots[i] = { current: initial }
      return hookSlots[i]
    },
    useMemo: make => make(),
    useEffect(fn, deps) {
      const i = hookCursor++
      const prev = hookSlots[i]
      const changed = !prev || !deps || !prev.deps || deps.some((d, idx) => d !== prev.deps[idx])
      hookSlots[i] = { deps }
      if (changed) effects.push(fn)
    },
    useLayoutEffect(fn, deps) { return fakeReact.useEffect(fn, deps) },
  }
  const vmMod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: vmMod,
    exports: vmMod.exports,
    Promise,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    require: name => (name === 'react'
      ? fakeReact
      : name === 'react-dom'
        ? { createPortal: node => node }
        : { MarkdownText: () => null }),
  })
  const {
    VoiceSettingsForm: VmVoiceSettingsForm,
    VoiceSettingsPage: VmVoiceSettingsPage,
    isInteractiveOrEditableTarget,
  } = vmMod.exports
  const collectText = (node) => {
    if (node == null || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(collectText).join(' ')
    if (typeof node === 'object') {
      if (typeof node.type === 'function') return collectText(node.type(node.props ?? {}))
      return collectText(node.props?.children)
    }
    return ''
  }

  // 1. Auto ASR status pill reports Ready (not Model not downloaded) when DeepSeek ASR is ready
  //    even if local SenseVoice is still unprepared.
  const autoTree = VmVoiceSettingsForm({
    prefs: resolveVoicePrefs({ voice: { asrEngine: 'auto' } }),
    status: {
      asr: {
        local: { available: true, ready: false, phase: 'unprepared' },
        deepseek: { available: true, configured: true, enabled: true, ready: true },
        openai: { available: true, configured: false },
      },
      tts: { system: { available: true, configured: true }, deepseek: { available: true, configured: true }, openai: { available: true, configured: false } },
      realtime: { wsRelay: true, openai: { configured: false }, gemini: { configured: false } },
    },
    catalog: {
      selection: { mode: 'auto', providerId: null },
      providers: [
        { id: 'sensevoice-local', preparation: { phase: 'unprepared' } },
        { id: 'deepseek-asr' },
      ],
    },
    micDevices: [],
    micDeviceId: '',
    micPerm: null,
    micTesting: false,
    micMeterRef: { current: null },
    micError: '',
    systemVoices: [],
    previewState: 'idle',
    preparingPct: null,
    busy: false,
    onPickMic: () => {},
    onToggleMicTest: () => {},
    onSave: () => {},
    onSelectAsr: () => {},
    onDownloadLocalAsr: () => {},
    onTogglePreview: () => {},
    Section: ({ title, children }) => fakeReact.createElement('section', null, fakeReact.createElement('h3', null, title), children),
    Row: ({ label, hint, children }) => fakeReact.createElement('div', null, fakeReact.createElement('span', null, label), hint, children),
    Segmented: ({ children }) => fakeReact.createElement('div', null, children),
    SelectMenu: ({ value }) => fakeReact.createElement('select', { defaultValue: value }),
  })
  const autoText = collectText(autoTree)
  assert.ok(autoText.includes('Ready'), 'Auto ASR pill must report Ready when DeepSeek ASR is ready')
  assert.ok(!autoText.includes('Model not downloaded'), 'Auto ASR pill must not warn Model not downloaded when DeepSeek ASR is usable')
  assert.ok(!autoText.includes('Set up voice input'), 'Auto ASR should not show contradictory download CTA when already ready')

  // 2. Switching/resetting ttsEngine to system via voice-config clears stale cloud ttsVoice IDs.
  const rtState = { prefs: { voice: { ttsEngine: 'openai', ttsVoice: 'coral' } } }
  const routes = liveVoiceRoutes({
    ctx: { llm: { listConfigurableProviders: () => [] }, get: () => undefined },
    state: rtState,
    load: async () => {},
    save: async () => {},
  })
  await routes['voice-config'].handler({ body: { ttsEngine: 'system' } })
  assert.equal(rtState.prefs.voice?.ttsVoice, undefined, 'switching openai -> system must clear stale coral voice')
  rtState.prefs.voice = { ttsEngine: 'deepseek', ttsVoice: 'stella' }
  await routes['voice-config'].handler({ body: { ttsEngine: null } })
  assert.equal(rtState.prefs.voice?.ttsVoice, undefined, 'resetting deepseek -> null must clear stale stella voice')
  rtState.prefs.voice = { ttsEngine: 'system', ttsVoice: 'com.apple.voice.zh-CN.Tingting' }
  await routes['voice-config'].handler({ body: { ttsRate: 1.2 } })
  assert.equal(rtState.prefs.voice?.ttsVoice, 'com.apple.voice.zh-CN.Tingting', 'unrelated voice-config updates must preserve OS system voice URI')

  // 3. WS relay truncates CJK close reason to <= 123 UTF-8 bytes so RFC 6455 close preserves upstream code/reason.
  const http = await import('node:http')
  const { WebSocket } = await import('ws')
  const { EventEmitter } = await import('node:events')
  let mockUpstream = null
  class FakeUpstreamWs extends EventEmitter {
    constructor() {
      super()
      this.readyState = 1
      mockUpstream = this
      queueMicrotask(() => this.emit('open'))
    }
    send() {}
    close() { this.readyState = 3 }
    terminate() { this.readyState = 3 }
  }
  const server = http.createServer((_req, res) => { res.statusCode = 404; res.end() })
  let upgradeHandler = null
  const relay = createLiveRealtimeWsRelay({
    ctx: {
      webServer: {
        registerUpgrade({ handler }) {
          upgradeHandler = handler
          return () => { upgradeHandler = null }
        },
      },
      get: () => undefined,
    },
  }, { loadWsImpl: async () => FakeUpstreamWs })
  relay.register()
  server.on('upgrade', (req, socket, head) => { void upgradeHandler?.(req, socket, head) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const { ticket } = relay.mintTicket({ provider: 'openai', model: 'gpt-realtime', secret: 'sk-test' })
    const client = new WebSocket(`ws://127.0.0.1:${port}${LIVE_REALTIME_WS_ROUTE}?ticket=${ticket}`, {
      origin: `http://127.0.0.1:${port}`,
    })
    await new Promise((resolve, reject) => { client.once('open', resolve); client.once('error', reject) })
    const closedInfo = new Promise((resolve) => {
      client.once('close', (code, reasonBuf) => resolve({ code, reason: Buffer.from(reasonBuf).toString('utf8') }))
    })
    const longCjkReason = '上游实时语音连接因为配额限制已关闭'.repeat(4) // 64 chars = 192 UTF-8 bytes > 123
    mockUpstream.emit('close', 4001, Buffer.from(longCjkReason, 'utf8'))
    const { code, reason } = await closedInfo
    assert.equal(code, 4001, 'CJK close reason must preserve upstream close code instead of 1006 terminate')
    assert.ok(Buffer.byteLength(reason, 'utf8') <= 123, 'close reason must fit within 123 UTF-8 bytes')
    assert.ok(longCjkReason.startsWith(reason) && reason.length >= 30, 'close reason must truncate cleanly on UTF-8 codepoint boundary')
  } finally {
    relay.dispose()
    await new Promise(resolve => server.close(resolve))
  }

  // 4. OpenAI auto mode does NOT retry Host WS relay after deterministic host signaling errors (missing key / 401).
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevWin = globalThis.window
  const prevAudioCtx = globalThis.AudioContext
  const prevRtc = globalThis.RTCPeerConnection
  const prevAudio = globalThis.Audio
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  let gumCalls = 0
  let createCalls = 0
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async () => {
          gumCalls += 1
          const track = { enabled: true, stop() {} }
          return { getTracks: () => [track], getAudioTracks: () => [track] }
        },
      },
    },
  })
  globalThis.Audio = class FakeAudioEl2 { constructor() { this.muted = false } play() { return Promise.resolve() } pause() {} }
  globalThis.AudioContext = class FakeAudioCtx2 {
    constructor() { this.sampleRate = 16000; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null } }
    close() { return Promise.resolve() }
  }
  globalThis.RTCPeerConnection = class FakeRtcAuthFail {
    addTrack() {}
    createDataChannel() { return { readyState: 'connecting', close() {} } }
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\n' } }
    async setLocalDescription() {}
    close() {}
  }
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}
  globalThis.window = { location: { protocol: 'http:', host: '127.0.0.1:4123', origin: 'http://127.0.0.1:4123' } }
  try {
    const notes = []
    const authFailSession = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b1',
      getTransport: () => 'auto',
      hasWsRelay: () => true,
      onNote: n => notes.push(n),
      actions: {
        createRealtimeSession: async () => {
          createCalls += 1
          throw Object.assign(new Error('OpenAI Realtime session creation failed (HTTP 401)'), { code: 'bot/refused' })
        },
      },
    })
    await authFailSession.start()
    assert.equal(createCalls, 1, 'deterministic 401 signaling error must NOT retry Host WS relay')
    assert.equal(gumCalls, 1, 'deterministic 401 signaling error must NOT re-open microphone')
    assert.ok(notes.some(n => /401/.test(n)))
    authFailSession.stop()
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.window = prevWin
    globalThis.AudioContext = prevAudioCtx
    globalThis.RTCPeerConnection = prevRtc
    globalThis.Audio = prevAudio
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
  }

  // 5. VoiceSettingsPage onSelectAsr does NOT persist prefs.voice.asrEngine when speech.configure fails.
  const walkTree = (node, hit = []) => {
    if (!node || typeof node !== 'object') return hit
    if (Array.isArray(node)) { for (const child of node) walkTree(child, hit); return hit }
    hit.push(node)
    if (node.props?.children) walkTree(node.props.children, hit)
    return hit
  }
  let configCalls = 0
  let configureCalls = 0
  const pageProps = {
    roster: { prefs: { voice: { asrEngine: 'auto' } } },
    actions: {
      voiceStatus: async () => ({
        prefs: { asrEngine: 'auto', ttsEngine: 'system', ttsVoice: '', ttsRate: 1, liveEngine: 'cascade', liveInputMode: 'vad', liveTransport: 'auto', openaiRealtimeVoice: 'verse', geminiRealtimeVoice: 'Aoede' },
        asr: { local: { available: true, ready: true }, deepseek: { available: true, configured: true, enabled: true, ready: true }, openai: { available: true, configured: false } },
        tts: { system: { available: true, configured: true }, deepseek: { available: true, configured: false }, openai: { available: true, configured: false } },
        realtime: { wsRelay: true, openai: { configured: false }, gemini: { configured: false } },
      }),
      setVoiceConfig: async (patch) => { configCalls += 1; return { prefs: patch } },
      speech: () => ({
        catalog: async () => ({
          ok: true,
          value: {
            selection: { mode: 'auto', providerId: null },
            providers: [{ id: 'sensevoice-local', preparation: { phase: 'ready' } }],
          },
        }),
        configure: async () => {
          configureCalls += 1
          return { ok: false, error: { message: 'Speech host busy' } }
        },
      }),
    },
    run: p => p.then(() => true, () => false),
    Section: ({ children }) => fakeReact.createElement('section', null, children),
    Row: ({ children }) => fakeReact.createElement('div', null, children),
    Segmented: ({ children }) => fakeReact.createElement('div', null, children),
    SelectMenu: () => fakeReact.createElement('select', null),
  }
  hookSlots.length = 0
  effects.length = 0
  hookCursor = 0
  const renderPage = () => {
    hookCursor = 0
    const tree = VmVoiceSettingsPage(pageProps)
    while (effects.length > 0) { effects.shift()() }
    return tree
  }
  renderPage()
  await tick()
  const tree1 = renderPage()
  const formNode = walkTree(tree1).find(n => typeof n?.props?.onSelectAsr === 'function')
  assert.ok(formNode, 'VoiceSettingsPage must pass onSelectAsr to VoiceSettingsForm')
  await formNode.props.onSelectAsr('local')
  const tree2 = renderPage()
  assert.equal(configureCalls, 1, 'speech.configure must be attempted first')
  assert.equal(configCalls, 0, 'failed speech.configure must NOT persist asrEngine via setVoiceConfig')
  const alertNode = walkTree(tree2).find(n => n?.props?.role === 'alert')
  assert.ok(String(alertNode?.props?.children?.join?.('') ?? '').includes('Speech host busy'), 'configure error must surface in alert')

  // 6. Bare contenteditable and plaintext-only contenteditable guard Spacebar PTT,
  //    while contenteditable="false" and the Hold-to-talk button itself do not block PTT.
  const makeEl = ({ tagName = 'DIV', attrs = {}, closestMatch = false } = {}) => ({
    tagName,
    getAttribute: name => (Object.hasOwn(attrs, name) ? attrs[name] : null),
    hasAttribute: name => Object.hasOwn(attrs, name),
    closest: selector => (selector === '[data-live-ptt-btn]' ? (Object.hasOwn(attrs, 'data-live-ptt-btn') ? {} : null) : (closestMatch ? {} : null)),
  })
  assert.equal(isInteractiveOrEditableTarget(makeEl({ attrs: { contenteditable: '' } })), true)
  assert.equal(isInteractiveOrEditableTarget(makeEl({ attrs: { contenteditable: 'plaintext-only' } })), true)
  assert.equal(isInteractiveOrEditableTarget(makeEl({ attrs: { contenteditable: 'false' } })), false)
  assert.equal(isInteractiveOrEditableTarget(makeEl({ tagName: 'BUTTON', attrs: { 'data-live-ptt-btn': '' } })), false)
})

test('R6 regressions: bidirectional asrEngine <-> deepseekServices.asr sync, oversized base64 pre-check, omitted getTransport auto fallback, Gemini interrupted work drain, and OpenAI multi-tool call batching', async () => {
  // 1. Bidirectional sync between prefs.voice.asrEngine and prefs.deepseekServices.asr
  const { install: installDeepseekServices } = await import('../src/host/deepseek-services.js')
  const state = { prefs: { voice: { asrEngine: 'deepseek' } } }
  let savedCount = 0
  const rt = {
    ctx: {
      llm: { listConfigurableProviders: () => [] },
      get: () => undefined,
      inject: () => {},
      effect: () => {},
    },
    state,
    teamTools: [],
    load: async () => {},
    save: async () => { savedCount += 1 },
  }
  installDeepseekServices(rt)
  const voiceRoutes = liveVoiceRoutes(rt)

  // Path A: Disabling DeepSeek ASR in DeepSeek Services clears conflicting prefs.voice.asrEngine='deepseek' back to auto.
  await rt.deepseekEndpoint('deepseek-services-config', { asr: false })
  assert.equal(state.prefs.deepseekServices?.asr, false)
  assert.equal(state.prefs.voice?.asrEngine, undefined, 'disabling deepseekServices.asr must clear prefs.voice.asrEngine=deepseek')

  // Path B: Selecting asrEngine='deepseek' via voice-config re-enables deepseekServices.asr when previously false.
  await voiceRoutes['voice-config'].handler({ body: { asrEngine: 'deepseek' } })
  assert.equal(state.prefs.voice?.asrEngine, 'deepseek')
  assert.notEqual(state.prefs.deepseekServices?.asr, false, 'selecting voice.asrEngine=deepseek must clear deepseekServices.asr=false')
  assert.ok(savedCount >= 2)

  // Path B rollback: if rt.save() rejects, both prefs.voice and prefs.deepseekServices roll back cleanly.
  state.prefs = { deepseekServices: { asr: false } }
  rt.save = async () => { throw new Error('disk full') }
  await assert.rejects(
    () => voiceRoutes['voice-config'].handler({ body: { asrEngine: 'deepseek' } }),
    /disk full/,
  )
  assert.equal(state.prefs.voice, undefined)
  assert.equal(state.prefs.deepseekServices?.asr, false)

  // 2. Oversized audioBase64 is rejected BEFORE Buffer decoding without hitting upstream fetch.
  state.prefs = { voice: { asrEngine: 'openai' } }
  let fetchCalled = false
  const asrRoutes = liveVoiceRoutes({
    ctx: {
      llm: { listConfigurableProviders: () => [] },
      get: (name) => (name === 'credentials' ? { resolve: async () => ({ value: 'sk-live', source: 'file' }) } : undefined),
    },
    state,
    teamTools: [],
    load: async () => {},
    save: async () => {},
  }, {
    fetchImpl: async () => { fetchCalled = true; return new Response('{}') },
  })
  const hugeBase64 = 'A'.repeat(11_500_000)
  await assert.rejects(
    () => asrRoutes['voice-transcribe'].handler({ body: { audioBase64: hugeBase64 } }),
    err => err?.code === 'bot/invalid' && /8 MiB/.test(err.message),
  )
  assert.equal(fetchCalled, false)

  // 3. Omitting getTransport defaults to 'auto' consistently across start() and startOpenAiWebRtc(),
  //    falling back to Host WS relay on WebRTC ICE failure; OpenAI parallel multi-tool calls send ONE
  //    response.create after response.done + all tool outputs; Gemini interrupted flushes queued work prompt.
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevWin = globalThis.window
  const prevAudioCtx = globalThis.AudioContext
  const prevRtc = globalThis.RTCPeerConnection
  const prevWs = globalThis.WebSocket
  const prevAudio = globalThis.Audio
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const wsInstances = []
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async () => {
          const track = { enabled: true, stop() {} }
          return { getTracks: () => [track], getAudioTracks: () => [track] }
        },
      },
    },
  })
  globalThis.Audio = class FakeAudioR6 { constructor() { this.muted = false } play() { return Promise.resolve() } pause() {} }
  globalThis.AudioContext = class FakeAudioCtxR6 {
    constructor() { this.sampleRate = 16000; this.currentTime = 0; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null } }
    createBuffer(_ch, len) { return { copyToChannel() {}, duration: len / 24000 } }
    createBufferSource() { return { connect() {}, start() {}, stop() {}, onended: null } }
    close() { return Promise.resolve() }
  }
  globalThis.RTCPeerConnection = class FailingRtcR6 {
    constructor() { this.connectionState = 'connecting' }
    addTrack() {}
    createDataChannel() { return { readyState: 'connecting', close() {} } }
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\n' } }
    async setLocalDescription() {}
    async setRemoteDescription() {
      queueMicrotask(() => {
        this.connectionState = 'failed'
        this.onconnectionstatechange?.()
      })
    }
    close() {}
  }
  globalThis.WebSocket = class FakeWsR6 {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.sent = []
      wsInstances.push(this)
      queueMicrotask(() => { this.readyState = 1; this.onopen?.() })
    }
    send(payload) { this.sent.push(JSON.parse(payload)) }
    close() { this.readyState = 3; this.onclose?.() }
  }
  globalThis.WebSocket.OPEN = 1
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}
  globalThis.window = { location: { protocol: 'http:', host: '127.0.0.1:4123', origin: 'http://127.0.0.1:4123' } }

  try {
    // 3a. Omitted getTransport falls back to WS on ICE failure.
    const transports = []
    let resolveTool2
    const oai = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b1',
      hasWsRelay: () => true,
      connectTimeoutMs: 500,
      actions: {
        createRealtimeSession: async (req) => {
          transports.push(req.transport || 'webrtc')
          if (req.transport === 'ws') {
            return { provider: 'openai', transport: 'ws', protocol: 'ga', relayPath: LIVE_REALTIME_WS_ROUTE, ticket: 'tkt-r6-oai', instructions: 'Hi' }
          }
          return { provider: 'openai', transport: 'webrtc', protocol: 'ga', answerSdp: 'v=0\r\n' }
        },
        send: async () => new Promise(r => { resolveTool2 = r }),
      },
    })
    await oai.start()
    assert.deepEqual(transports, ['webrtc', 'ws'], 'omitted getTransport must await channelReady and fall back to Host WS')
    const oaiWs = wsInstances[0]
    assert.ok(oaiWs)

    // 3b. Two parallel tool calls in one OpenAI response: must NOT send response.create until response.done AND both finish.
    oaiWs.onmessage({ data: JSON.stringify({ type: 'response.created' }) })
    oaiWs.onmessage({ data: JSON.stringify({ type: 'response.function_call_arguments.done', call_id: 'call_a', name: 'read_work_status', arguments: '{}' }) })
    oaiWs.onmessage({ data: JSON.stringify({ type: 'response.function_call_arguments.done', call_id: 'call_b', name: 'dispatch_work', arguments: JSON.stringify({ instruction: 'check logs' }) }) })
    await tick()
    assert.equal(oaiWs.sent.filter(m => m.type === 'conversation.item.create' && m.item?.call_id === 'call_a').length, 1)
    assert.equal(oaiWs.sent.filter(m => m.type === 'response.create').length, 0, 'must not send response.create while response.done and sibling call_b are still pending')
    oaiWs.onmessage({ data: JSON.stringify({ type: 'response.done' }) })
    await tick()
    assert.equal(oaiWs.sent.filter(m => m.type === 'response.create').length, 0, 'must wait for in-flight call_b before response.create')
    resolveTool2()
    await tick()
    assert.equal(oaiWs.sent.filter(m => m.type === 'conversation.item.create' && m.item?.call_id === 'call_b').length, 1)
    assert.equal(oaiWs.sent.filter(m => m.type === 'response.create').length, 1, 'must send exactly ONE response.create after all parallel tool outputs land')
    oai.stop()

    // 3c. Gemini interrupted flushes queued background work prompt when not holding PTT.
    const gem = createRealtimeLiveSession({
      provider: 'gemini',
      sessionId: 'b1',
      hasWsRelay: () => true,
      actions: {
        createRealtimeSession: async () => ({
          provider: 'gemini',
          transport: 'ws',
          relayPath: LIVE_REALTIME_WS_ROUTE,
          ticket: 'tkt-r6-gem',
          model: 'gemini-2.5-flash-native-audio-preview-12-2025',
          instructions: 'Hi',
        }),
      },
    })
    await gem.start()
    const gemWs = wsInstances[1]
    gemWs.onmessage({ data: JSON.stringify({ setupComplete: {} }) })
    gemWs.onmessage({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'Working...' }] } } }) })
    await tick()
    gem.notifyWorkEvent('Deploy finished')
    assert.equal(gemWs.sent.some(m => m.clientContent?.turns?.[0]?.parts?.[0]?.text?.includes('Deploy finished')), false)
    gemWs.onmessage({ data: JSON.stringify({ serverContent: { interrupted: true } }) })
    await tick()
    assert.equal(gemWs.sent.some(m => m.clientContent?.turns?.[0]?.parts?.[0]?.text?.includes('Deploy finished')), true, 'Gemini interrupted must flush queued background work prompt')
    gem.stop()
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.window = prevWin
    globalThis.AudioContext = prevAudioCtx
    globalThis.RTCPeerConnection = prevRtc
    globalThis.WebSocket = prevWs
    globalThis.Audio = prevAudio
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
  }
})

test('R7 regressions: Realtime notifyWorkEvent queues during in-flight bridge tools and response.create RTT, PTT keeps output silenced until cancelled, Windows mic settings CTA reachable, onSelectAsr rolls back on failure, and deepseek-synthesize honors resolveVoicePrefs', async () => {
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevWin = globalThis.window
  const prevAudioCtx = globalThis.AudioContext
  const prevWs = globalThis.WebSocket
  const prevAudio = globalThis.Audio
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const wsInstances = []
  let startedSources = 0
  let lastProcessor = null
  let throwNextSendMatch = null
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async () => {
          const track = { enabled: true, stop() {} }
          return { getTracks: () => [track], getAudioTracks: () => [track] }
        },
      },
    },
  })
  globalThis.Audio = class FakeAudioR7 { constructor() { this.muted = false } play() { return Promise.resolve() } pause() {} }
  globalThis.AudioContext = class FakeAudioCtxR7 {
    constructor() { this.sampleRate = 24000; this.currentTime = 0; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() {
      lastProcessor = { connect() {}, disconnect() {}, onaudioprocess: null }
      return lastProcessor
    }
    createBuffer(_ch, len) { return { copyToChannel() {}, duration: len / 24000 } }
    createBufferSource() { return { connect() {}, start() { startedSources += 1 }, stop() {}, onended: null } }
    close() { return Promise.resolve() }
  }
  globalThis.WebSocket = class FakeWsR7 {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.sent = []
      wsInstances.push(this)
      queueMicrotask(() => { this.readyState = 1; this.onopen?.() })
    }
    send(payload) {
      const parsed = JSON.parse(payload)
      if (throwNextSendMatch && throwNextSendMatch(parsed)) {
        throwNextSendMatch = null
        throw new Error('simulated send failure')
      }
      this.sent.push(parsed)
    }
    close() { this.readyState = 3; this.onclose?.() }
  }
  globalThis.WebSocket.OPEN = 1
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}
  globalThis.window = { location: { protocol: 'http:', host: '127.0.0.1:4123', origin: 'http://127.0.0.1:4123' } }

  try {
    // 1. OpenAI Realtime: notifyWorkEvent queues while bridge tool call is in flight AND
    //    back-to-back notifyWorkEvent calls within one RTT send only ONE response.create.
    let resolveOaiTool
    const oaiPhases = []
    const oai = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b1',
      getTransport: () => 'ws',
      getInputMode: () => 'ptt',
      hasWsRelay: () => true,
      onState: p => oaiPhases.push(p),
      actions: {
        createRealtimeSession: async () => ({
          provider: 'openai',
          transport: 'ws',
          protocol: 'ga',
          relayPath: LIVE_REALTIME_WS_ROUTE,
          ticket: 'tkt-r7-oai',
          instructions: 'Hi',
        }),
        send: async () => new Promise((r) => { resolveOaiTool = r }),
      },
    })
    await oai.start()
    const oaiWs = wsInstances[0]
    const pcm = Buffer.from(new Int16Array([900, -900, 900, -900]).buffer).toString('base64')

    // 1a. Active tool call spanning response.done: notifyWorkEvent must wait for tool output + follow-up response.
    oaiWs.onmessage({ data: JSON.stringify({ type: 'response.created' }) })
    oaiWs.onmessage({ data: JSON.stringify({ type: 'response.function_call_arguments.done', call_id: 'c_tool', name: 'dispatch_work', arguments: JSON.stringify({ instruction: 'run build' }) }) })
    oaiWs.onmessage({ data: JSON.stringify({ type: 'response.done' }) })
    await tick()
    const sentBeforeToolNotify = oaiWs.sent.length
    oai.notifyWorkEvent('Approval requested')
    assert.equal(
      oaiWs.sent.slice(sentBeforeToolNotify).some(m => m.type === 'conversation.item.create' || m.type === 'response.create'),
      false,
      'OpenAI notifyWorkEvent must queue while bridge tool call is in flight even after response.done',
    )
    resolveOaiTool()
    await tick()
    const afterToolMsgs = oaiWs.sent.slice(sentBeforeToolNotify)
    assert.equal(afterToolMsgs.filter(m => m.type === 'conversation.item.create' && m.item?.type === 'function_call_output').length, 1)
    assert.equal(afterToolMsgs.filter(m => m.type === 'conversation.item.create' && m.item?.type === 'message').length, 0, 'work prompt must wait until follow-up tool response finishes')
    assert.equal(afterToolMsgs.filter(m => m.type === 'response.create').length, 1)
    // Another notifyWorkEvent before server sends response.created must also queue (openAiResponsePending === true).
    oai.notifyWorkEvent('Lint finished')
    assert.equal(oaiWs.sent.slice(sentBeforeToolNotify).filter(m => m.type === 'response.create').length, 1)
    oaiWs.onmessage({ data: JSON.stringify({ type: 'response.created' }) })
    oaiWs.onmessage({ data: JSON.stringify({ type: 'response.done' }) })
    await tick()
    const drainedAfterTool = oaiWs.sent.slice(sentBeforeToolNotify).find(m => m.type === 'conversation.item.create' && m.item?.type === 'message')
    assert.ok(drainedAfterTool, 'queued OpenAI work prompts must drain after tool follow-up response finishes')
    const drainedText = drainedAfterTool.item.content[0].text
    assert.ok(drainedText.includes('Approval requested') && drainedText.includes('Lint finished'))
    // Finish that drained response turn cleanly.
    oaiWs.onmessage({ data: JSON.stringify({ type: 'response.created' }) })
    oaiWs.onmessage({ data: JSON.stringify({ type: 'response.done' }) })
    await tick()

    // 1b. Back-to-back notifyWorkEvent within one RTT sends only ONE conversation.item.create + response.create.
    const sentBeforeBurst = oaiWs.sent.length
    oai.notifyWorkEvent('Task A done')
    oai.notifyWorkEvent('Task B done')
    const burstMsgs = oaiWs.sent.slice(sentBeforeBurst)
    assert.equal(burstMsgs.filter(m => m.type === 'conversation.item.create').length, 1, 'second notifyWorkEvent within one RTT must queue')
    assert.equal(burstMsgs.filter(m => m.type === 'response.create').length, 1, 'second notifyWorkEvent within one RTT must not emit concurrent response.create')
    oaiWs.onmessage({ data: JSON.stringify({ type: 'response.created' }) })
    oaiWs.onmessage({ data: JSON.stringify({ type: 'response.done' }) })
    await tick()
    const burstMsgsAfter = oaiWs.sent.slice(sentBeforeBurst)
    assert.equal(burstMsgsAfter.filter(m => m.type === 'conversation.item.create').length, 2)
    assert.ok(burstMsgsAfter[2].item.content[0].text.includes('Task B done'))
    oaiWs.onmessage({ data: JSON.stringify({ type: 'response.created' }) })
    oaiWs.onmessage({ data: JSON.stringify({ type: 'response.done' }) })
    await tick()

    // 1c. Failed function_call_output send still drains queued work prompt without wedging.
    let resolveFailTool
    oai.stop()
    const oaiDrain = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b1',
      getTransport: () => 'ws',
      hasWsRelay: () => true,
      actions: {
        createRealtimeSession: async () => ({
          provider: 'openai',
          transport: 'ws',
          protocol: 'ga',
          relayPath: LIVE_REALTIME_WS_ROUTE,
          ticket: 'tkt-r7-oai-drain',
          instructions: 'Hi',
        }),
        send: async () => new Promise((r) => { resolveFailTool = r }),
      },
    })
    await oaiDrain.start()
    const oaiDrainWs = wsInstances[1]
    oaiDrainWs.onmessage({ data: JSON.stringify({ type: 'response.created' }) })
    oaiDrainWs.onmessage({ data: JSON.stringify({ type: 'response.function_call_arguments.done', call_id: 'c_drop', name: 'dispatch_work', arguments: JSON.stringify({ instruction: 'check' }) }) })
    oaiDrainWs.onmessage({ data: JSON.stringify({ type: 'response.done' }) })
    await tick()
    oaiDrain.notifyWorkEvent('Recovered update')
    throwNextSendMatch = m => m.type === 'conversation.item.create' && m.item?.type === 'function_call_output'
    resolveFailTool()
    await tick()
    assert.ok(
      oaiDrainWs.sent.some(m => m.type === 'conversation.item.create' && m.item?.content?.[0]?.text?.includes('Recovered update')),
      'queued OpenAI work prompt must drain even when tool output send fails without spawning a response',
    )
    oaiDrain.stop()

    // 1d. OpenAI PTT beginPushToTalk keeps openAiOutputSilenced until response.cancelled/response.done
    //     so trailing audio/transcript deltas cannot leak playback or flip phase back to speaking.
    const pttPhases = []
    const oaiPtt = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b1',
      getTransport: () => 'ws',
      getInputMode: () => 'ptt',
      hasWsRelay: () => true,
      onState: p => pttPhases.push(p),
      actions: {
        createRealtimeSession: async () => ({
          provider: 'openai',
          transport: 'ws',
          protocol: 'ga',
          relayPath: LIVE_REALTIME_WS_ROUTE,
          ticket: 'tkt-r7-ptt',
          instructions: 'Hi',
        }),
      },
    })
    await oaiPtt.start()
    const pttWs = wsInstances[2]
    const sourcesBefore = startedSources
    pttWs.onmessage({ data: JSON.stringify({ type: 'response.created' }) })
    await tick()
    assert.equal(oaiPtt.beginPushToTalk(), true)
    assert.ok(pttWs.sent.some(m => m.type === 'response.cancel'))
    // Stale audio & transcript deltas arriving before response.cancelled must be silenced.
    pttWs.onmessage({ data: JSON.stringify({ type: 'response.output_audio.delta', delta: pcm }) })
    pttWs.onmessage({ data: JSON.stringify({ type: 'response.output_audio_transcript.delta', delta: 'stale tail' }) })
    await tick()
    assert.equal(startedSources, sourcesBefore, 'stale audio delta before response.cancelled must stay silenced')
    assert.equal(pttPhases.at(-1), 'hearing', 'stale transcript delta must not flip PTT phase back to speaking')
    pttWs.onmessage({ data: JSON.stringify({ type: 'response.cancelled' }) })
    await tick()
    const sentBeforeEmptyRelease = pttWs.sent.length
    oaiPtt.endPushToTalk()
    assert.equal(
      pttWs.sent.slice(sentBeforeEmptyRelease).some(m => m.type === 'input_audio_buffer.commit' || m.type === 'response.create'),
      false,
      'empty WS PTT release must skip input_audio_buffer.commit and response.create',
    )
    assert.equal(pttPhases.at(-1), 'listening')
    oaiPtt.stop()

    // 2. Gemini Live: notifyWorkEvent queues during in-flight toolCall (even if turnComplete arrives early),
    //    queues while waiting for follow-up turn after toolResponse, and queues back-to-back within one RTT.
    let resolveGemTool
    const gem = createRealtimeLiveSession({
      provider: 'gemini',
      sessionId: 'b1',
      hasWsRelay: () => true,
      actions: {
        createRealtimeSession: async () => ({
          provider: 'gemini',
          transport: 'ws',
          relayPath: LIVE_REALTIME_WS_ROUTE,
          ticket: 'tkt-r7-gem',
          model: 'gemini-2.5-flash-native-audio-preview-12-2025',
          instructions: 'Hi',
        }),
        send: async () => new Promise((r) => { resolveGemTool = r }),
      },
    })
    await gem.start()
    const gemWs = wsInstances[3]
    gemWs.onmessage({ data: JSON.stringify({ setupComplete: {} }) })
    await tick()
    gemWs.onmessage({ data: JSON.stringify({ toolCall: { functionCalls: [{ id: 'g1', name: 'dispatch_work', args: { instruction: 'test' } }] } }) })
    await tick()
    gem.notifyWorkEvent('Gem queued during tool')
    gemWs.onmessage({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()
    assert.equal(gemWs.sent.some(m => m.clientContent), false, 'Gemini must not send clientContent before toolResponse even on early turnComplete')
    resolveGemTool()
    await tick()
    assert.equal(gemWs.sent.filter(m => m.toolResponse).length, 1)
    assert.equal(gemWs.sent.some(m => m.clientContent), false, 'Gemini must keep work prompt queued while awaiting model response to toolResponse')
    gem.notifyWorkEvent('Gem queued after toolResponse')
    assert.equal(gemWs.sent.some(m => m.clientContent), false)
    gemWs.onmessage({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()
    const gemDrained = gemWs.sent.filter(m => m.clientContent)
    assert.equal(gemDrained.length, 1)
    const gemDrainedText = gemDrained[0].clientContent.turns[0].parts[0].text
    assert.ok(gemDrainedText.includes('Gem queued during tool') && gemDrainedText.includes('Gem queued after toolResponse'))
    gemWs.onmessage({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()

    // 2b. Back-to-back notifyWorkEvent within one RTT sends only ONE clientContent.
    const gemClientBefore = gemWs.sent.filter(m => m.clientContent).length
    gem.notifyWorkEvent('Gem A')
    gem.notifyWorkEvent('Gem B')
    assert.equal(gemWs.sent.filter(m => m.clientContent).length, gemClientBefore + 1, 'second Gemini notifyWorkEvent within one RTT must queue')
    gemWs.onmessage({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()
    assert.equal(gemWs.sent.filter(m => m.clientContent).length, gemClientBefore + 2)
    assert.ok(gemWs.sent.filter(m => m.clientContent).at(-1).clientContent.turns[0].parts[0].text.includes('Gem B'))
    gemWs.onmessage({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()

    // 2c. Failed toolResponse send still drains queued work prompt cleanly in finally.
    let resolveGemFailTool
    gem.stop()
    const gemDrain = createRealtimeLiveSession({
      provider: 'gemini',
      sessionId: 'b1',
      hasWsRelay: () => true,
      actions: {
        createRealtimeSession: async () => ({
          provider: 'gemini',
          transport: 'ws',
          relayPath: LIVE_REALTIME_WS_ROUTE,
          ticket: 'tkt-r7-gem-drain',
          model: 'gemini-2.5-flash-native-audio-preview-12-2025',
          instructions: 'Hi',
        }),
        send: async () => new Promise((r) => { resolveGemFailTool = r }),
      },
    })
    await gemDrain.start()
    const gemDrainWs = wsInstances[4]
    gemDrainWs.onmessage({ data: JSON.stringify({ setupComplete: {} }) })
    await tick()
    gemDrainWs.onmessage({ data: JSON.stringify({ toolCall: { functionCalls: [{ id: 'g_drop', name: 'dispatch_work', args: { instruction: 'test' } }] } }) })
    await tick()
    gemDrain.notifyWorkEvent('Gem recovered update')
    throwNextSendMatch = m => Boolean(m.toolResponse)
    resolveGemFailTool()
    await tick()
    assert.ok(
      gemDrainWs.sent.some(m => m.clientContent?.turns?.[0]?.parts?.[0]?.text?.includes('Gem recovered update')),
      'Gemini queued work prompt must drain if toolResponse send fails',
    )
    gemDrain.stop()
    assert.ok(oaiPhases.length > 0)
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.window = prevWin
    globalThis.AudioContext = prevAudioCtx
    globalThis.WebSocket = prevWs
    globalThis.Audio = prevAudio
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
  }

  // 3. VoiceSettingsForm Windows mic settings CTA + VoiceSettingsPage onSelectAsr rollback.
  const { runInNewContext } = await import('node:vm')
  const { fileURLToPath } = await import('node:url')
  const { build } = await import('esbuild')
  const { outputFiles } = await build({
    stdin: {
      contents: "export { VoiceSettingsForm, VoiceSettingsPage } from './src/client/voice-settings.js'",
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const hookSlots = []
  const effects = []
  let hookCursor = 0
  const fakeReact = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    createContext: initial => ({ value: initial, Provider: ({ children }) => children }),
    useContext: ctx => ctx.value,
    useCallback: fn => fn,
    useId: () => 'id',
    useSyncExternalStore: (_sub, get) => get(),
    useState(initial) {
      const i = hookCursor++
      if (hookSlots[i] === undefined) hookSlots[i] = { v: typeof initial === 'function' ? initial() : initial }
      const slot = hookSlots[i]
      return [slot.v, v => { slot.v = typeof v === 'function' ? v(slot.v) : v }]
    },
    useRef(initial) {
      const i = hookCursor++
      if (hookSlots[i] === undefined) hookSlots[i] = { current: initial }
      return hookSlots[i]
    },
    useMemo: make => make(),
    useEffect(fn, deps) {
      const i = hookCursor++
      const prev = hookSlots[i]
      const changed = !prev || !deps || !prev.deps || deps.some((d, idx) => d !== prev.deps[idx])
      hookSlots[i] = { deps }
      if (changed) effects.push(fn)
    },
    useLayoutEffect(fn, deps) { return fakeReact.useEffect(fn, deps) },
  }
  const vmMod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: vmMod,
    exports: vmMod.exports,
    Promise,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    require: name => (name === 'react'
      ? fakeReact
      : name === 'react-dom'
        ? { createPortal: node => node }
        : { MarkdownText: () => null }),
  })
  const collectText = (node) => {
    if (node == null || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(collectText).join(' ')
    if (typeof node === 'object') {
      if (typeof node.type === 'function') return collectText(node.type(node.props ?? {}))
      return collectText(node.props?.children)
    }
    return ''
  }
  const walkTree = (node, hit = []) => {
    if (!node || typeof node !== 'object') return hit
    if (Array.isArray(node)) { for (const child of node) walkTree(child, hit); return hit }
    hit.push(node)
    if (node.props?.children) walkTree(node.props.children, hit)
    return hit
  }

  // 3a. Windows mic permission `{ status: 'unknown', platform: 'win32', canOpenSettings: true }`
  //     surfaces Open system settings when mic test hits blocked error.
  const winTree = vmMod.exports.VoiceSettingsForm({
    prefs: resolveVoicePrefs({}),
    status: null,
    catalog: null,
    micDevices: [],
    micDeviceId: '',
    micPerm: { status: 'unknown', platform: 'win32', canOpenSettings: true },
    micTesting: false,
    micMeterRef: { current: null },
    micError: 'Microphone access is blocked',
    systemVoices: [],
    previewState: 'idle',
    preparingPct: null,
    busy: false,
    onPickMic: () => {},
    onOpenSystemMic: () => {},
    onToggleMicTest: () => {},
    onSave: () => {},
    onSelectAsr: () => {},
    onTogglePreview: () => {},
    Section: ({ children }) => fakeReact.createElement('section', null, children),
    Row: ({ label, hint, children }) => fakeReact.createElement('div', null, label, hint, children),
    Segmented: ({ children }) => fakeReact.createElement('div', null, children),
    SelectMenu: () => fakeReact.createElement('select', null),
  })
  assert.ok(collectText(winTree).includes('Open system settings'), 'Windows blocked mic error must expose Open system settings button')

  // 3b. onSelectAsr('deepseek') never mutates deepseekServices.asr before setVoiceConfig and rolls back explicit speech selection on failure.
  const dsCalls = []
  const configureCalls = []
  const pageProps = {
    roster: { prefs: { voice: { asrEngine: 'local' }, deepseekServices: { asr: false } } },
    actions: {
      voiceStatus: async () => ({
        prefs: { asrEngine: 'local', ttsEngine: 'system', ttsVoice: '', ttsRate: 1, liveEngine: 'cascade', liveInputMode: 'vad', liveTransport: 'auto', openaiRealtimeVoice: 'verse', geminiRealtimeVoice: 'Aoede' },
        asr: { local: { available: true, ready: true }, deepseek: { available: true, configured: true, enabled: false, ready: true }, openai: { available: true, configured: false } },
        tts: { system: { available: true, configured: true }, deepseek: { available: true, configured: false }, openai: { available: true, configured: false } },
        realtime: { wsRelay: true, openai: { configured: false }, gemini: { configured: false } },
      }),
      setDeepseekServices: async (patch) => { dsCalls.push(patch) },
      setVoiceConfig: async () => { throw new Error('persist failed') },
      speech: () => ({
        catalog: async () => ({
          ok: true,
          value: {
            selection: { mode: 'explicit', providerId: 'sensevoice-local', language: 'zh' },
            providers: [
              { id: 'sensevoice-local', location: 'host-local', preparation: { phase: 'ready' } },
              { id: 'deepseek-asr', location: 'cloud' },
            ],
          },
        }),
        configure: async (req) => { configureCalls.push(req); return { ok: true } },
      }),
    },
    run: p => p.then(() => true, () => false),
    Section: ({ children }) => fakeReact.createElement('section', null, children),
    Row: ({ children }) => fakeReact.createElement('div', null, children),
    Segmented: ({ children }) => fakeReact.createElement('div', null, children),
    SelectMenu: () => fakeReact.createElement('select', null),
  }
  const renderPage = () => {
    hookCursor = 0
    const tree = vmMod.exports.VoiceSettingsPage(pageProps)
    while (effects.length > 0) { effects.shift()() }
    return tree
  }
  renderPage()
  await tick()
  const tree1 = renderPage()
  const formNode = walkTree(tree1).find(n => typeof n?.props?.onSelectAsr === 'function')
  await formNode.props.onSelectAsr('deepseek')
  const plain = value => JSON.parse(JSON.stringify(value))
  assert.deepEqual(plain(dsCalls), [], 'onSelectAsr must NOT mutate deepseekServices.asr before setVoiceConfig commits atomically')
  assert.deepEqual(plain(configureCalls), [
    { providerId: 'deepseek-asr', language: 'auto' },
    { providerId: 'sensevoice-local', language: 'zh' },
  ], 'failed setVoiceConfig must roll back explicit speech controller selection')

  // 4. deepseek-synthesize honors resolveVoicePrefs(rt.state.prefs) across desynced prefs fields.
  const { install: installDeepseekServices } = await import('../src/host/deepseek-services.js')
  const wavBuf = new Uint8Array(44 + 8)
  const wavView = new DataView(wavBuf.buffer)
  wavBuf.set([0x52, 0x49, 0x46, 0x46], 0)
  wavView.setUint32(4, 36 + 8, true)
  wavBuf.set([0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20], 8)
  wavView.setUint32(16, 16, true)
  wavView.setUint16(20, 1, true)
  wavView.setUint16(22, 1, true)
  wavView.setUint32(24, 16000, true)
  wavView.setUint32(28, 32000, true)
  wavView.setUint16(32, 2, true)
  wavView.setUint16(34, 16, true)
  wavBuf.set([0x64, 0x61, 0x74, 0x61], 36)
  wavView.setUint32(40, 8, true)
  const prevFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(wavBuf, { status: 200, headers: { 'content-type': 'audio/wav' } })
  try {
    const desyncState = { prefs: { voice: { ttsEngine: 'deepseek', ttsVoice: 'tide' }, deepseekServices: { tts: 'system' } } }
    const desyncRt = {
      ctx: {
        llm: { listConfigurableProviders: () => [] },
        get: (name) => (name === 'credentials'
          ? { describe: async () => ({ configured: true }), resolve: async () => ({ value: 'sk-ds-test', source: 'file' }) }
          : undefined),
        inject: () => {},
        effect: () => {},
      },
      state: desyncState,
      teamTools: [],
      load: async () => {},
      save: async () => {},
    }
    installDeepseekServices(desyncRt)
    const okRes = await desyncRt.deepseekEndpoint('deepseek-synthesize', { text: 'hello' })
    assert.equal(okRes.mediaType, 'audio/wav')

    // Explicit voice.ttsEngine='system' overrides stale deepseekServices.tts='deepseek'.
    desyncState.prefs = { voice: { ttsEngine: 'system' }, deepseekServices: { tts: 'deepseek' } }
    await assert.rejects(
      () => desyncRt.deepseekEndpoint('deepseek-synthesize', { text: 'hello' }),
      /off/,
    )
  } finally {
    globalThis.fetch = prevFetch
  }
})

test('LiveVoicePod restarts Cascade cleanly when asrEngine changes while open', async () => {
  const { runInNewContext } = await import('node:vm')
  const { fileURLToPath } = await import('node:url')
  const { build } = await import('esbuild')
  const { outputFiles } = await build({
    stdin: {
      contents: "export { LiveVoicePod } from './src/client/voice.js'",
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })

  const makeHarness = (catalogFor) => {
    const hookSlots = []
    const pendingEffects = []
    let hookCursor = 0
    const fakeReact = {
      Fragment: Symbol('Fragment'),
      createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
      createContext: initial => ({ value: initial, Provider: ({ children }) => children }),
      useContext: ctx => ctx.value,
      useCallback: fn => fn,
      useId: () => 'id',
      useSyncExternalStore: (_sub, get) => get(),
      useState(initial) {
        const i = hookCursor++
        if (hookSlots[i] === undefined) hookSlots[i] = { v: typeof initial === 'function' ? initial() : initial }
        const slot = hookSlots[i]
        return [slot.v, v => { slot.v = typeof v === 'function' ? v(slot.v) : v }]
      },
      useRef(initial) {
        const i = hookCursor++
        if (hookSlots[i] === undefined) hookSlots[i] = { current: initial }
        return hookSlots[i]
      },
      useMemo: make => make(),
      useEffect(fn, deps) {
        const i = hookCursor++
        const prev = hookSlots[i]
        const changed = !prev?.fn || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, idx) => d !== prev.deps[idx])
        hookSlots[i] = { deps, fn, cleanup: prev?.cleanup, pending: changed }
        if (changed) pendingEffects.push(i)
      },
      useLayoutEffect(fn, deps) {
        return fakeReact.useEffect(fn, deps)
      },
      cloneElement: (el, props, ...children) => ({ ...el, props: { ...el.props, ...props, children } }),
      isValidElement: el => el !== null && typeof el === 'object',
    }

    const streams = []
    const audioContexts = []
    class FakeLiveAudioContext {
      constructor() {
        this.sampleRate = 16000
        this.destination = {}
        this.closed = false
        audioContexts.push(this)
      }
      createMediaStreamSource() { return { connect() {}, disconnect() {} } }
      createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
      createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null } }
      close() { this.closed = true; return Promise.resolve() }
    }

    const vmMod = { exports: {} }
    runInNewContext(outputFiles[0].text, {
      module: vmMod,
      exports: vmMod.exports,
      Promise,
      AbortController,
      AbortSignal,
      setTimeout,
      clearTimeout,
      queueMicrotask,
      performance,
      navigator: {
        mediaDevices: {
          getUserMedia: async () => {
            const track = { enabled: true, stopped: false, stop() { this.stopped = true } }
            const stream = { track, getTracks: () => [track], getAudioTracks: () => [track] }
            streams.push(stream)
            return stream
          },
        },
      },
      window: {
        location: { protocol: 'http:', host: '127.0.0.1:4123', origin: 'http://127.0.0.1:4123' },
        addEventListener() {},
        removeEventListener() {},
      },
      AudioContext: FakeLiveAudioContext,
      requestAnimationFrame: () => 1,
      cancelAnimationFrame() {},
      require: name => (name === 'react'
        ? fakeReact
        : name === 'react-dom'
          ? { createPortal: node => node, flushSync: fn => fn() }
          : { MarkdownText: () => null, writeClipboard: async () => {} }),
    })

    const flushEffects = () => {
      while (pendingEffects.length > 0) {
        const i = pendingEffects.shift()
        const slot = hookSlots[i]
        if (!slot?.pending) continue
        slot.pending = false
        slot.cleanup?.()
        const cleanup = slot.fn()
        slot.cleanup = typeof cleanup === 'function' ? cleanup : null
      }
    }

    const catalogCalls = []
    const speechRemote = {
      catalog: async () => {
        catalogCalls.push(1)
        return { ok: true, value: catalogFor() }
      },
    }
    const actions = {
      transcribeVoice: async () => 'ok',
      voiceStatus: async () => ({ asr: { openai: { configured: true } } }),
      speech: () => speechRemote,
    }
    const render = (voice) => {
      hookCursor = 0
      const tree = vmMod.exports.LiveVoicePod({
        sessionId: 'b1',
        open: true,
        roster: { prefs: { voice } },
        actions,
      })
      flushEffects()
      return tree
    }
    const unmount = () => {
      for (const slot of hookSlots) {
        if (typeof slot?.cleanup === 'function') slot.cleanup()
        if (slot && typeof slot === 'object') slot.cleanup = null
      }
    }
    return { render, unmount, streams, audioContexts, catalogCalls }
  }

  const readyCatalog = () => ({
    selection: { mode: 'explicit', providerId: 'sensevoice-local', language: 'zh' },
    providers: [
      { id: 'sensevoice-local', preparation: { phase: 'ready' } },
      { id: 'deepseek-asr' },
    ],
  })

  // OpenAI -> Local -> Auto: every ASR key change must dispose the old mic/audio graph
  // and start a fresh Cascade session instead of keeping the latched recognizer mode.
  const rotating = makeHarness(readyCatalog)
  rotating.render({ asrEngine: 'openai' })
  await tick()
  assert.equal(rotating.streams.length, 1, 'initial OpenAI Cascade session must open the microphone')
  assert.equal(rotating.catalogCalls.length, 0, 'OpenAI ASR must not probe the plugin speech catalog')

  rotating.render({ asrEngine: 'local' })
  await tick()
  assert.equal(rotating.streams.length, 2, 'switching OpenAI -> Local must restart Cascade')
  assert.equal(rotating.catalogCalls.length, 1, 'restarted Local Cascade session must resolve the speech catalog')
  assert.equal(rotating.streams[0].track.stopped, true, 'old OpenAI microphone track must be stopped')
  assert.equal(rotating.audioContexts[0].closed, true, 'old OpenAI audio context must be closed')
  assert.equal(rotating.streams[1].track.stopped, false, 'new Local microphone track must stay live')

  rotating.render({ asrEngine: 'auto' })
  await tick()
  assert.equal(rotating.streams.length, 3, 'switching Local -> Auto must restart Cascade again')
  assert.equal(rotating.catalogCalls.length, 2, 'restarted Auto Cascade session must re-resolve the speech catalog')
  assert.deepEqual(rotating.streams.map(s => s.track.stopped), [true, true, false], 'only the newest microphone track may remain open')
  rotating.unmount()
  assert.deepEqual(rotating.streams.map(s => s.track.stopped), [true, true, true], 'unmount must not leak the newest microphone track')

  // Setup -> OpenAI: a wedged local-model setup state must be replaced by a fresh OpenAI
  // session when the user switches engines from the pod's Voice settings shortcut.
  const unpreparedCatalog = () => ({
    selection: { mode: 'explicit', providerId: 'sensevoice-local', language: 'zh' },
    providers: [{ id: 'sensevoice-local', preparation: { phase: 'unprepared' } }],
  })
  const recovering = makeHarness(unpreparedCatalog)
  recovering.render({ asrEngine: 'local' })
  await tick()
  assert.equal(recovering.catalogCalls.length, 1)
  assert.equal(recovering.streams.length, 0, 'unprepared Local ASR must stop at setup before opening the microphone')

  recovering.render({ asrEngine: 'openai' })
  await tick()
  assert.equal(recovering.catalogCalls.length, 1, 'switching setup -> OpenAI must not restart the stale speech catalog path')
  assert.equal(recovering.streams.length, 1, 'switching setup -> OpenAI must start a fresh OpenAI Cascade session')
  assert.equal(recovering.streams[0].track.stopped, false)
  recovering.unmount()
  assert.equal(recovering.streams[0].track.stopped, true, 'unmount must dispose the recovered OpenAI microphone track')
})

test('R8 regressions: PTT unmount reset, speechToText without catalog, Auto ASR location/language, onSelectAsr auto rollback, WebRTC 5xx/missing-token relay fallback, Gemini unmute drain & PTT flush', async () => {
  // 1. buildVoiceStatus reports local.available = false when speechToText lacks catalog().
  const routesNoCatalog = liveVoiceRoutes({
    ctx: {
      llm: { listConfigurableProviders: () => [] },
      get: (name) => (name === 'speechToText' ? { snapshot: () => ({}) } : undefined),
    },
    state: { prefs: {} },
    load: async () => {},
    save: async () => {},
  })
  const noCatStatus = await routesNoCatalog['voice-status'].handler({})
  assert.equal(noCatStatus.asr.local.available, false, 'speechToText without catalog() must report local.available = false')
  assert.equal(noCatStatus.asr.local.ready, false)

  // 2. Auto speech provider prefers host-local over preceding ready cloud provider, and
  //    transcribeWave validates language against the chosen provider without mutating selection.
  const cloudFirstCatalog = {
    selection: { mode: 'explicit', providerId: 'other-cloud', language: 'fr' },
    providers: [
      { id: 'other-cloud', location: 'cloud', languages: ['auto', 'en', 'fr'], preparation: { phase: 'ready' } },
      { id: 'sensevoice-local', location: 'host-local', languages: ['auto', 'zh', 'en'], preparation: { phase: 'ready' } },
      { id: 'deepseek-asr', location: 'cloud', languages: ['auto'] },
    ],
    maxAudioBytes: 1_000_000,
    maxDurationSeconds: 60,
  }
  assert.equal(
    selectedSpeechProvider(cloudFirstCatalog, { allowDeepseekAsr: true, preferredEngine: 'auto' })?.id,
    'sensevoice-local',
    'Auto mode must prefer ready host-local recognizer over a preceding ready cloud recognizer',
  )
  assert.equal(
    selectedSpeechProvider({
      ...cloudFirstCatalog,
      providers: [
        { id: 'other-cloud', location: 'cloud', languages: ['auto', 'fr'], preparation: { phase: 'ready' } },
        { id: 'sensevoice-local', location: 'host-local', languages: ['auto', 'zh', 'en'], preparation: { phase: 'unprepared' } },
      ],
    }, { allowDeepseekAsr: true, preferredEngine: 'local' })?.id,
    'sensevoice-local',
    'Local mode must never pick a cloud provider',
  )
  const legacyNoLocationCatalog = {
    selection: { mode: 'auto', providerId: null, language: 'zh' },
    providers: [
      { id: 'deepseek-asr', preparation: { phase: 'ready' } },
      { id: 'sensevoice-local', preparation: { phase: 'ready' } },
    ],
    maxAudioBytes: 1_000_000,
    maxDurationSeconds: 60,
  }
  assert.equal(
    selectedSpeechProvider(legacyNoLocationCatalog, { allowDeepseekAsr: true, preferredEngine: 'auto' })?.id,
    'sensevoice-local',
    'Older catalogs omitting location still fall back to non-DeepSeek ready provider',
  )
  const sentReqs = []
  const mockSpeech = {
    transcribe: async (req) => {
      sentReqs.push(req)
      return { ok: true, value: { text: 'hello' } }
    },
  }
  await transcribeWave(mockSpeech, cloudFirstCatalog, new Uint8Array([1, 2, 3]), undefined, {
    allowDeepseekAsr: true,
    preferredEngine: 'auto',
  })
  assert.equal(sentReqs[0].providerId, 'sensevoice-local')
  assert.equal(sentReqs[0].language, 'auto', 'unsupported shared language fr must fall back to chosen provider default auto')
  assert.equal(cloudFirstCatalog.selection.language, 'fr', 'transcribeWave must not mutate shared catalog selection')

  const noAutoLocalCatalog = {
    selection: { mode: 'explicit', providerId: 'other-cloud', language: 'fr' },
    providers: [
      { id: 'other-cloud', location: 'cloud', languages: ['en', 'fr'], preparation: { phase: 'ready' } },
      { id: 'local-zh', location: 'host-local', languages: ['zh', 'en'], preparation: { phase: 'ready' } },
    ],
    maxAudioBytes: 1_000_000,
    maxDurationSeconds: 60,
  }
  await transcribeWave(mockSpeech, noAutoLocalCatalog, new Uint8Array([1, 2, 3]), undefined, {
    allowDeepseekAsr: true,
    preferredEngine: 'auto',
  })
  assert.equal(sentReqs[1].providerId, 'local-zh')
  assert.equal(sentReqs[1].language, 'zh', 'when chosen provider lacks auto, unsupported language falls back to its first advertised language')
  assert.equal(noAutoLocalCatalog.selection.language, 'fr')

  // 3. Host live-realtime-session marks 5xx & missing-token as wsFallback: true, and 401 as wsFallback: false.
  const makeHostRoutes = (fetchImpl) => liveVoiceRoutes({
    ctx: {
      llm: { listConfigurableProviders: () => [] },
      get: (name) => (name === 'credentials' ? { resolve: async () => ({ value: 'sk-live', source: 'file' }) } : undefined),
    },
    state: { prefs: {} },
    load: async () => {},
    save: async () => {},
  }, { fetchImpl })

  const routes503 = makeHostRoutes(async () => new Response('unavailable', { status: 503 }))
  await assert.rejects(
    () => routes503['live-realtime-session'].handler({ body: { provider: 'openai', sdp: 'v=0\r\n' } }),
    err => err?.code === 'bot/refused' && err?.details?.wsFallback === true && err?.details?.scope === 'webrtc',
    'HTTP 503 on OpenAI client_secrets must allow Auto WS relay fallback',
  )
  const routesNoToken = makeHostRoutes(async () => new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } }))
  await assert.rejects(
    () => routesNoToken['live-realtime-session'].handler({ body: { provider: 'openai', sdp: 'v=0\r\n' } }),
    err => err?.code === 'bot/refused' && err?.details?.wsFallback === true && err?.details?.scope === 'webrtc',
    'Missing ephemeral token must allow Auto WS relay fallback',
  )
  const routes401 = makeHostRoutes(async () => new Response('unauthorized', { status: 401 }))
  await assert.rejects(
    () => routes401['live-realtime-session'].handler({ body: { provider: 'openai', sdp: 'v=0\r\n' } }),
    err => err?.code === 'bot/refused' && err?.details?.wsFallback === false && err?.details?.scope === 'provider',
    'HTTP 401 on OpenAI client_secrets must block Auto WS relay fallback',
  )

  // 4. Client OpenAI Auto mode falls back to Host WS relay on 503 and missing-token (both structured & plain bot/refused).
  //    Also verify Gemini unmute/resume drains stranded pendingGeminiWorkPrompt AND Gemini mute/onSuspend
  //    flushes buffered PCM BEFORE sending activityEnd.
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevWin = globalThis.window
  const prevAudioCtx = globalThis.AudioContext
  const prevRtc = globalThis.RTCPeerConnection
  const prevWs = globalThis.WebSocket
  const prevAudio = globalThis.Audio
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  let lastProcessor = null
  const createdSockets = []
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async () => {
          const track = { enabled: true, stop() {} }
          return { getTracks: () => [track], getAudioTracks: () => [track] }
        },
      },
    },
  })
  globalThis.Audio = class FakeAudioR8 { constructor() { this.muted = false } play() { return Promise.resolve() } pause() {} }
  globalThis.AudioContext = class FakeAudioCtxR8 {
    constructor() { this.sampleRate = 16000; this.currentTime = 0; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() {
      const proc = { connect() {}, disconnect() {}, onaudioprocess: null }
      lastProcessor = proc
      return proc
    }
    close() { return Promise.resolve() }
  }
  globalThis.RTCPeerConnection = class FakeRtcR8 {
    addTrack() {}
    createDataChannel() { return { readyState: 'connecting', close() {} } }
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\n' } }
    async setLocalDescription() {}
    close() {}
  }
  globalThis.WebSocket = class FakeWsR8 {
    constructor(url) {
      this.url = url
      this.readyState = 1
      this.sent = []
      createdSockets.push(this)
      queueMicrotask(() => this.onopen?.())
    }
    send(payload) { this.sent.push(JSON.parse(payload)) }
    close() { this.readyState = 3 }
  }
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}
  globalThis.window = { location: { protocol: 'http:', host: '127.0.0.1:4123', origin: 'http://127.0.0.1:4123' } }
  try {
    for (const [label, err] of [
      ['503-plain', Object.assign(new Error('OpenAI Realtime session creation failed (HTTP 503)'), { code: 'bot/refused' })],
      ['missing-token-plain', Object.assign(new Error('OpenAI Realtime returned no ephemeral session token'), { code: 'bot/refused' })],
      ['503-structured', Object.assign(new Error('OpenAI Realtime session creation failed (HTTP 503)'), { code: 'bot/refused', details: { status: 503, scope: 'webrtc', wsFallback: true } })],
    ]) {
      const requests = []
      const s = createRealtimeLiveSession({
        provider: 'openai',
        sessionId: 'b1',
        getTransport: () => 'auto',
        hasWsRelay: () => true,
        actions: {
          createRealtimeSession: async (body) => {
            requests.push(body)
            if (body.transport === 'ws') {
              return { provider: 'openai', transport: 'ws', protocol: 'ga', relayPath: LIVE_REALTIME_WS_ROUTE, ticket: 't-1', voice: 'verse', instructions: 'hi' }
            }
            throw err
          },
        },
      })
      await s.start()
      assert.equal(requests.length, 2, `${label}: Auto mode must fall back to Host WS relay`)
      assert.equal(requests[1].transport, 'ws', `${label}: second attempt must request transport='ws'`)
      s.stop()
    }

    // 5a. Gemini stranded pendingGeminiWorkPrompt drains on unmute AND on Read Aloud resume.
    const { speechController } = await import('../src/client/speech-playback.js')
    const startGemini = async (inputMode = 'vad') => {
      createdSockets.length = 0
      lastProcessor = null
      const session = createRealtimeLiveSession({
        provider: 'gemini',
        sessionId: 'b1',
        getInputMode: () => inputMode,
        hasWsRelay: () => true,
        actions: {
          createRealtimeSession: async () => ({
            provider: 'gemini',
            transport: 'ws',
            relayPath: LIVE_REALTIME_WS_ROUTE,
            ticket: 't-gem',
            model: 'models/gemini-2.5-flash-native-audio-preview-12-2025',
            voice: 'Aoede',
            instructions: 'hi',
          }),
        },
      })
      await session.start()
      const sock = createdSockets.at(-1)
      sock.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) })
      await tick()
      return { session, sock }
    }

    {
      const { session, sock } = await startGemini('vad')
      // Start a Gemini model turn so notifyWorkEvent queues pendingGeminiWorkPrompt.
      sock.onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'working' }] } } }) })
      await tick()
      session.notifyWorkEvent('Approval needed on screen')
      // Mute before turnComplete arrives.
      session.mute()
      sock.onmessage?.({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
      await tick()
      assert.equal(sock.sent.some(m => m.clientContent), false, 'queued update must wait while muted')
      // Unmute without another user turn: stranded update must drain immediately.
      session.unmute()
      assert.equal(
        sock.sent.some(m => m.clientContent?.turns?.[0]?.parts?.[0]?.text?.includes('Approval needed on screen')),
        true,
        'unmute() must drain queued Gemini work prompt after turn completed while muted',
      )
      session.stop()
    }

    {
      const { session, sock } = await startGemini('vad')
      sock.onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'working' }] } } }) })
      await tick()
      session.notifyWorkEvent('Question waiting for answer')
      // Simulate Read Aloud taking over via speechController.
      const fakeSynthesize = () => new Promise(() => {})
      speechController.toggleMessage({ key: 'msg-r8', text: 'Read aloud', synthesizeSpeech: fakeSynthesize, prefs: { deepseekServices: { tts: 'deepseek' } } })
      sock.onmessage?.({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
      await tick()
      assert.equal(sock.sent.some(m => m.clientContent), false, 'queued update must wait while suspended by Read Aloud')
      // Stop Read Aloud so Live resumes: stranded update must drain immediately.
      speechController.stop()
      assert.equal(
        sock.sent.some(m => m.clientContent?.turns?.[0]?.parts?.[0]?.text?.includes('Question waiting for answer')),
        true,
        'Read Aloud resume must drain queued Gemini work prompt',
      )
      session.stop()
    }

    // 5b. Gemini PTT flush before activityEnd on BOTH mute() and Read Aloud onSuspend().
    for (const trigger of ['mute', 'readAloud']) {
      const { session, sock } = await startGemini('ptt')
      assert.equal(session.beginPushToTalk(), true)
      sock.sent.length = 0
      // Feed 512 samples (32ms @ 16kHz, below the 60ms chunk threshold so it stays buffered).
      const halfChunk = new Float32Array(512).fill(0.25)
      lastProcessor.onaudioprocess({ inputBuffer: { getChannelData: () => halfChunk } })
      assert.equal(sock.sent.length, 0, '32ms of PCM should remain buffered until flush')

      if (trigger === 'mute') {
        session.mute()
      } else {
        const fakeSynthesize = () => new Promise(() => {})
        speechController.toggleMessage({ key: 'msg-r8-ptt', text: 'Read aloud', synthesizeSpeech: fakeSynthesize, prefs: { deepseekServices: { tts: 'deepseek' } } })
      }
      const mediaIdx = sock.sent.findIndex(m => Array.isArray(m.realtimeInput?.mediaChunks))
      const endIdx = sock.sent.findIndex(m => m.realtimeInput?.activityEnd !== undefined)
      assert.ok(mediaIdx >= 0, `${trigger}: final buffered PCM frame must be flushed before closing PTT`)
      assert.ok(endIdx > mediaIdx, `${trigger}: final PCM frame must precede activityEnd`)
      speechController.stop()
      session.stop()
    }
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.window = prevWin
    globalThis.AudioContext = prevAudioCtx
    globalThis.RTCPeerConnection = prevRtc
    globalThis.WebSocket = prevWs
    globalThis.Audio = prevAudio
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
  }

  // 6. VoiceSettingsPage onSelectAsr('deepseek') from mode='auto' rolls back auto mode on
  //    setVoiceConfig failure and on mid-flight unmount without ever enabling deepseekServices.asr.
  const { runInNewContext } = await import('node:vm')
  const { fileURLToPath } = await import('node:url')
  const { build } = await import('esbuild')
  const vsBundle = await build({
    stdin: {
      contents: "export { VoiceSettingsPage } from './src/client/voice-settings.js'",
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const runVsScenario = async ({ configureImpl, setVoiceConfigImpl, unmountMidFlight = false }) => {
    const hookSlots = []
    const effects = []
    let hookCursor = 0
    const fakeReact = {
      Fragment: Symbol('Fragment'),
      createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
      createContext: initial => ({ value: initial, Provider: ({ children }) => children }),
      useContext: ctx => ctx.value,
      useCallback: fn => fn,
      useId: () => 'id',
      useSyncExternalStore: (_sub, get) => get(),
      useState(initial) {
        const i = hookCursor++
        if (hookSlots[i] === undefined) hookSlots[i] = { v: typeof initial === 'function' ? initial() : initial }
        const slot = hookSlots[i]
        return [slot.v, v => { slot.v = typeof v === 'function' ? v(slot.v) : v }]
      },
      useRef(initial) {
        const i = hookCursor++
        if (hookSlots[i] === undefined) hookSlots[i] = { current: initial }
        return hookSlots[i]
      },
      useMemo: make => make(),
      useEffect(fn, deps) {
        const i = hookCursor++
        const prev = hookSlots[i]
        const changed = !prev || !deps || !prev.deps || deps.some((d, idx) => d !== prev.deps[idx])
        hookSlots[i] = { deps, cleanup: prev?.cleanup }
        if (changed) effects.push({ i, fn })
      },
      useLayoutEffect(fn, deps) { return fakeReact.useEffect(fn, deps) },
    }
    const vmMod = { exports: {} }
    runInNewContext(vsBundle.outputFiles[0].text, {
      module: vmMod,
      exports: vmMod.exports,
      Promise,
      AbortController,
      AbortSignal,
      setTimeout,
      clearTimeout,
      require: name => (name === 'react'
        ? fakeReact
        : name === 'react-dom'
          ? { createPortal: node => node }
          : { MarkdownText: () => null }),
    })
    const walk = (node, hit = []) => {
      if (!node || typeof node !== 'object') return hit
      if (Array.isArray(node)) { for (const child of node) walk(child, hit); return hit }
      hit.push(node)
      if (node.props?.children) walk(node.props.children, hit)
      return hit
    }
    const dsCalls = []
    const configCalls = []
    const voiceConfigCalls = []
    let releaseConfigure = null
    const props = {
      roster: { prefs: { voice: { asrEngine: 'auto' }, deepseekServices: { asr: false } } },
      actions: {
        voiceStatus: async () => ({
          prefs: { asrEngine: 'auto', ttsEngine: 'system', ttsVoice: '', ttsRate: 1, liveEngine: 'cascade', liveInputMode: 'vad', liveTransport: 'auto', openaiRealtimeVoice: 'verse', geminiRealtimeVoice: 'Aoede' },
          asr: { local: { available: true, ready: false }, deepseek: { available: true, configured: true, enabled: false, ready: true }, openai: { available: true, configured: false } },
          tts: { system: { available: true, configured: true }, deepseek: { available: true, configured: false }, openai: { available: true, configured: false } },
          realtime: { wsRelay: true, openai: { configured: false }, gemini: { configured: false } },
        }),
        setDeepseekServices: async (patch) => { dsCalls.push(patch) },
        setVoiceConfig: async (patch) => { voiceConfigCalls.push(patch); return setVoiceConfigImpl(patch) },
        speech: () => ({
          catalog: async () => ({
            ok: true,
            value: {
              selection: { mode: 'auto', providerId: null, language: 'auto' },
              providers: [
                { id: 'sensevoice-local', location: 'host-local', preparation: { phase: 'unprepared' } },
                { id: 'deepseek-asr', location: 'cloud' },
              ],
            },
          }),
          configure: async (req) => {
            configCalls.push(req)
            if (unmountMidFlight && configCalls.length === 1) {
              await new Promise((resolve) => { releaseConfigure = resolve })
            }
            return configureImpl(req, configCalls.length)
          },
        }),
      },
      run: p => p.then(() => true, () => false),
      Section: ({ children }) => fakeReact.createElement('section', null, children),
      Row: ({ children }) => fakeReact.createElement('div', null, children),
      Segmented: ({ children }) => fakeReact.createElement('div', null, children),
      SelectMenu: () => fakeReact.createElement('select', null),
    }
    const render = () => {
      hookCursor = 0
      const tree = vmMod.exports.VoiceSettingsPage(props)
      while (effects.length > 0) {
        const { i, fn } = effects.shift()
        const cleanup = fn()
        hookSlots[i].cleanup = typeof cleanup === 'function' ? cleanup : null
      }
      return tree
    }
    const unmount = () => {
      for (const slot of hookSlots) slot?.cleanup?.()
    }
    render()
    await tick()
    const tree = render()
    const formNode = walk(tree).find(n => typeof n?.props?.onSelectAsr === 'function')
    const pending = formNode.props.onSelectAsr('deepseek')
    if (unmountMidFlight) {
      await tick()
      unmount()
      releaseConfigure?.()
    }
    await pending
    return { dsCalls, configCalls, voiceConfigCalls }
  }

  // 6a: speech.configure fails -> deepseekServices.asr untouched, setVoiceConfig not called.
  const rFailCfg = await runVsScenario({
    configureImpl: () => ({ ok: false, error: { message: 'busy' } }),
    setVoiceConfigImpl: () => ({ ok: true }),
  })
  assert.deepEqual(rFailCfg.dsCalls, [])
  assert.deepEqual(rFailCfg.voiceConfigCalls, [])

  // 6b: setVoiceConfig fails after mode='auto' -> rollback tries { mode: 'auto' } then falls back to { providerId: null }.
  const rFailSave = await runVsScenario({
    configureImpl: (req, n) => (n === 2 && req.mode === 'auto' ? { ok: false } : { ok: true }),
    setVoiceConfigImpl: () => { throw new Error('disk full') },
  })
  assert.deepEqual(rFailSave.dsCalls, [])
  assert.deepEqual(JSON.parse(JSON.stringify(rFailSave.configCalls)), [
    { providerId: 'deepseek-asr', language: 'auto' },
    { mode: 'auto', language: 'auto' },
    { providerId: null, language: 'auto' },
  ])

  // 6c: unmount mid-flight -> deepseekServices.asr untouched, setVoiceConfig not called, auto mode rolled back.
  const rUnmount = await runVsScenario({
    configureImpl: () => ({ ok: true }),
    setVoiceConfigImpl: () => ({ ok: true }),
    unmountMidFlight: true,
  })
  assert.deepEqual(rUnmount.dsCalls, [])
  assert.deepEqual(rUnmount.voiceConfigCalls, [])
  assert.deepEqual(JSON.parse(JSON.stringify(rUnmount.configCalls)), [
    { providerId: 'deepseek-asr', language: 'auto' },
    { mode: 'auto', language: 'auto' },
  ])

  // 7. LiveVoicePod resets pttActiveRef/pttActive when phase enters muted/connecting while pointer PTT is held.
  const podBundle = await build({
    stdin: {
      contents: "export { LiveVoicePod } from './src/client/voice.js'",
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const podHooks = []
  const podEffects = []
  let podCursor = 0
  const podReact = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    createContext: initial => ({ value: initial, Provider: ({ children }) => children }),
    useContext: ctx => ctx.value,
    useCallback: fn => fn,
    useId: () => 'id',
    useSyncExternalStore: (_sub, get) => get(),
    useState(initial) {
      const i = podCursor++
      if (podHooks[i] === undefined) podHooks[i] = { v: typeof initial === 'function' ? initial() : initial }
      const slot = podHooks[i]
      return [slot.v, v => { slot.v = typeof v === 'function' ? v(slot.v) : v }]
    },
    useRef(initial) {
      const i = podCursor++
      if (podHooks[i] === undefined) podHooks[i] = { current: initial }
      return podHooks[i]
    },
    useMemo: make => make(),
    useEffect(fn, deps) {
      const i = podCursor++
      const prev = podHooks[i]
      const changed = !prev?.fn || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, idx) => d !== prev.deps[idx])
      podHooks[i] = { deps, fn, cleanup: prev?.cleanup, pending: changed }
      if (changed) podEffects.push(i)
    },
    useLayoutEffect(fn, deps) { return podReact.useEffect(fn, deps) },
    cloneElement: (el, props, ...children) => ({ ...el, props: { ...props, ...props, children } }),
    isValidElement: el => el !== null && typeof el === 'object',
  }
  const podSockets = []
  class PodFakeWs {
    constructor(url) {
      this.url = url
      this.readyState = 1
      this.sent = []
      podSockets.push(this)
      queueMicrotask(() => this.onopen?.())
    }
    send(payload) { this.sent.push(JSON.parse(payload)) }
    close() { this.readyState = 3 }
  }
  const podMod = { exports: {} }
  runInNewContext(podBundle.outputFiles[0].text, {
    module: podMod,
    exports: podMod.exports,
    Promise,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    performance,
    navigator: {
      mediaDevices: {
        getUserMedia: async () => {
          const track = { enabled: true, stop() {} }
          return { getTracks: () => [track], getAudioTracks: () => [track] }
        },
      },
    },
    window: {
      location: { protocol: 'http:', host: '127.0.0.1:4123', origin: 'http://127.0.0.1:4123' },
      addEventListener() {},
      removeEventListener() {},
    },
    Audio: class { constructor() { this.muted = false } play() { return Promise.resolve() } pause() {} },
    AudioContext: class {
      constructor() { this.sampleRate = 16000; this.currentTime = 0; this.destination = {} }
      createMediaStreamSource() { return { connect() {}, disconnect() {} } }
      createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
      createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null } }
      close() { return Promise.resolve() }
    },
    WebSocket: PodFakeWs,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    require: name => (name === 'react'
      ? podReact
      : name === 'react-dom'
        ? { createPortal: node => node, flushSync: fn => fn() }
        : { MarkdownText: () => null, writeClipboard: async () => {} }),
  })
  const walkPod = (node, hit = []) => {
    if (!node || typeof node !== 'object') return hit
    if (Array.isArray(node)) { for (const child of node) walkPod(child, hit); return hit }
    hit.push(node)
    if (node.props?.action) walkPod(node.props.action, hit)
    if (node.props?.panel) walkPod(node.props.panel, hit)
    if (node.props?.children) walkPod(node.props.children, hit)
    return hit
  }
  const podActions = {
    liveRealtimeStatus: async () => ({ wsRelay: true, providers: { openai: { configured: false }, gemini: { configured: true } } }),
    createRealtimeSession: async () => ({
      provider: 'gemini',
      transport: 'ws',
      relayPath: LIVE_REALTIME_WS_ROUTE,
      ticket: 't-pod',
      model: 'models/gemini-2.5-flash-native-audio-preview-12-2025',
      voice: 'Aoede',
      instructions: 'hi',
    }),
  }
  const renderPod = () => {
    podCursor = 0
    const tree = podMod.exports.LiveVoicePod({
      sessionId: 'b1',
      open: true,
      roster: { prefs: { voice: { liveEngine: 'gemini', liveInputMode: 'ptt' } } },
      actions: podActions,
    })
    while (podEffects.length > 0) {
      const i = podEffects.shift()
      const slot = podHooks[i]
      if (!slot?.pending) continue
      slot.pending = false
      slot.cleanup?.()
      const cleanup = slot.fn()
      slot.cleanup = typeof cleanup === 'function' ? cleanup : null
    }
    return tree
  }
  renderPod()
  await tick()
  renderPod()
  await tick()
  const sock1 = podSockets.at(-1)
  sock1.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) })
  await tick()
  const treeListening = renderPod()
  const pttBtn1 = walkPod(treeListening).find(n => n?.props && Object.hasOwn(n.props, 'data-live-ptt-btn'))
  assert.ok(pttBtn1, 'PTT button must render while listening in PTT mode')
  // Press PTT button with pointer (no pointerUp will fire because disconnect unmounts the button).
  pttBtn1.props.onPointerDown({ stopPropagation() {}, pointerId: 1, currentTarget: {} })
  assert.equal(sock1.sent.some(m => m.realtimeInput?.activityStart !== undefined), true, 'initial PTT press must send activityStart')

  // Simulate abrupt socket disconnect -> phase enters 'muted' and unmounts PTT button.
  sock1.onclose?.()
  await tick()
  const treeMuted = renderPod()
  assert.equal(walkPod(treeMuted).find(n => n?.props && Object.hasOwn(n.props, 'data-live-ptt-btn')), undefined, 'PTT button unmounts on disconnect')

  // Reconnect via Unmute button -> new socket connects -> PTT must NOT be stuck from prior unmount.
  const unmuteBtn = walkPod(treeMuted).find(n => n?.props?.['aria-label'] === 'Unmute microphone')
  assert.ok(unmuteBtn, 'Unmute button must be rendered when muted')
  unmuteBtn.props.onClick({ stopPropagation() {} })
  await tick()
  const sock2 = podSockets.at(-1)
  assert.notEqual(sock2, sock1, 'unmuting after disconnect must establish a fresh socket')
  sock2.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) })
  await tick()
  const treeReconnected = renderPod()
  const pttBtn2 = walkPod(treeReconnected).find(n => n?.props && Object.hasOwn(n.props, 'data-live-ptt-btn'))
  assert.ok(pttBtn2, 'PTT button must return after reconnect')
  assert.equal(pttBtn2.props['aria-pressed'], false, 'PTT button must NOT stay pressed after disconnect unmount')
  pttBtn2.props.onPointerDown({ stopPropagation() {}, pointerId: 2, currentTarget: {} })
  assert.equal(sock2.sent.some(m => m.realtimeInput?.activityStart !== undefined), true, 'PTT press after reconnect must NOT be blocked by stuck pttActiveRef')
  for (const slot of podHooks) slot?.cleanup?.()
})

test('P1-06: liveVoiceRoutes cross-provider isolation reads nativeAuth.env (array & string) + defaultApiKeyEnv and checks GOOGLE_GEMINI_BASE_URL', async () => {
  const makeRt = ({ providers = [], settings = [], creds = {}, env = {} } = {}) => ({
    ctx: {
      llm: { listConfigurableProviders: () => providers },
      get: (name) => {
        if (name === 'credentials') {
          return {
            describe: async k => {
              const v = creds[k]
              if (!v) return { configured: false }
              return typeof v === 'string' ? { configured: true, source: 'file' } : { configured: true, ...v }
            },
            resolve: async k => {
              const v = creds[k]
              if (!v) return undefined
              return typeof v === 'string' ? { value: v, source: 'file' } : v
            },
          }
        }
        if (name === 'settings') return { describe: () => settings }
        if (name === 'launchEnvironment') return { get: k => (k in env ? { value: env[k] } : undefined) }
        return undefined
      },
    },
    botOf: () => ({ id: 'b1', name: 'Coder' }),
    selfOf: id => id,
    load: async () => {},
  })

  // 1. Third-party gateway declaring nativeAuth.env as an array blocks OPENAI_API_KEY even without profile.apiKeyEnv or defaultApiKeyEnv.
  const nativeArrayBlocked = liveVoiceRoutes(makeRt({
    providers: [{
      provider: 'corp-openai-proxy',
      settingsNs: 'llm',
      settingsPath: ['corp'],
      nativeAuth: { env: ['OPENAI_API_KEY'] },
      defaultBaseURL: 'https://corp-proxy.example.com/v1',
    }],
    creds: { OPENAI_API_KEY: 'sk-corp-gw' },
  }))
  const arrayStatus = await nativeArrayBlocked['live-realtime-status'].handler({})
  assert.equal(arrayStatus.providers.openai.configured, false)
  assert.match(arrayStatus.providers.openai.reason, /corp-openai-proxy/)

  // 2. Third-party gateway declaring nativeAuth.env as a string blocks GEMINI_API_KEY while leaving unshared GOOGLE_API_KEY usable.
  const nativeStringBlocked = liveVoiceRoutes(makeRt({
    providers: [{
      provider: 'corp-gemini-proxy',
      settingsNs: 'llm',
      settingsPath: ['corpGem'],
      nativeAuth: { env: 'GEMINI_API_KEY' },
      defaultBaseURL: 'https://gemini-proxy.example.com/v1',
    }],
    creds: { GEMINI_API_KEY: 'gm-corp-gw' },
  }))
  const stringStatus = await nativeStringBlocked['live-realtime-status'].handler({})
  assert.equal(stringStatus.providers.gemini.configured, false)

  // 3. Third-party gateway declaring defaultApiKeyEnv also stays blocked.
  const defaultEnvBlocked = liveVoiceRoutes(makeRt({
    providers: [{
      provider: 'legacy-gw',
      settingsNs: 'llm',
      settingsPath: ['legacy'],
      defaultApiKeyEnv: 'OPENAI_API_KEY',
      defaultBaseURL: 'https://legacy-gw.example.com/v1',
    }],
    creds: { OPENAI_API_KEY: 'sk-legacy-gw' },
  }))
  assert.equal((await defaultEnvBlocked['live-realtime-status'].handler({})).providers.openai.configured, false)

  // 4. GOOGLE_GEMINI_BASE_URL env blocks Gemini Realtime even when no provider entry declares baseURLEnv.
  const googleBaseBlocked = liveVoiceRoutes(makeRt({
    creds: { GEMINI_API_KEY: { value: 'gm-gw-env', source: 'env' }, GOOGLE_API_KEY: { value: 'gg-gw-env', source: 'env' } },
    env: { GOOGLE_GEMINI_BASE_URL: 'https://gemini-gw.corp.example/v1beta' },
  }))
  const googleBaseStatus = await googleBaseBlocked['live-realtime-status'].handler({})
  assert.equal(googleBaseStatus.providers.gemini.configured, false)
  assert.match(googleBaseStatus.providers.gemini.reason, /GOOGLE_GEMINI_BASE_URL/)
})

test('P1-07: collectWorkspaceContext enforces Bot and Private Bot isolation across fileTabs, rightPanel, and POSIX/Windows workDirs', () => {
  const roster = {
    bots: [
      { id: 'bot-a', sessionId: 'bot-a:part2', parts: ['bot-a', 'bot-a:part2'], name: 'Public', workDir: '/work/public' },
      { id: 'bot-priv', sessionId: 'bot-priv', name: 'Private', private: true, workDir: '/work/private', extraDirs: ['/vault/secrets'] },
      { id: 'bot-win-priv', sessionId: 'bot-win-priv', name: 'WinPriv', private: true, workDir: 'C:\\Users\\Alice\\PrivateBot' },
      { id: 'bot-unc-priv', sessionId: 'bot-unc-priv', name: 'UncPriv', private: true, workDir: '\\\\Server\\Share\\PrivDir' },
    ],
    byId: {
      'bot-a': { id: 'bot-a', sessionId: 'bot-a:part2', parts: ['bot-a', 'bot-a:part2'], name: 'Public', workDir: '/work/public' },
      'bot-a:part2': { id: 'bot-a', sessionId: 'bot-a:part2', parts: ['bot-a', 'bot-a:part2'], name: 'Public', workDir: '/work/public' },
      'bot-priv': { id: 'bot-priv', sessionId: 'bot-priv', name: 'Private', private: true, workDir: '/work/private', extraDirs: ['/vault/secrets'] },
      'bot-win-priv': { id: 'bot-win-priv', sessionId: 'bot-win-priv', name: 'WinPriv', private: true, workDir: 'C:\\Users\\Alice\\PrivateBot' },
      'bot-unc-priv': { id: 'bot-unc-priv', sessionId: 'bot-unc-priv', name: 'UncPriv', private: true, workDir: '\\\\Server\\Share\\PrivDir' },
    },
  }

  // 1. fileTabs: ui.details pointing at Private Bot must NEVER leak its fileTab or browser page into Public Bot's live session.
  const leakedFileTab = collectWorkspaceContext({
    sessionId: 'bot-a:part2',
    roster,
    ui: {
      details: 'bot-priv',
      view: 'office',
      fileTab: 'office\u0000ws\u0000payroll.xlsx',
      fileTabs: {
        'bot-priv': [{ key: 'office\u0000ws\u0000payroll.xlsx', app: 'office', displayPath: '/work/private/payroll.xlsx' }],
      },
    },
    panelVisible: true,
  })
  assert.equal(leakedFileTab, null)

  // Same Bot's own fileTab (via part rollover id) still works, including when ui.details is boolean true.
  const ownFileTab = collectWorkspaceContext({
    sessionId: 'bot-a:part2',
    roster,
    ui: {
      details: 'bot-a',
      view: 'office',
      fileTab: 'office\u0000ws\u0000readme.md',
      fileTabs: {
        'bot-a': [{ key: 'office\u0000ws\u0000readme.md', app: 'office', displayPath: '/work/public/readme.md' }],
      },
    },
    panelVisible: true,
  })
  assert.equal(ownFileTab?.filePath, '/work/public/readme.md')

  const boolDetailsFileTab = collectWorkspaceContext({
    sessionId: 'bot-a:part2',
    roster,
    ui: {
      details: true,
      view: 'files',
      fileTab: 'k1',
      fileTabs: {
        'bot-a': [{ key: 'k1', app: 'files', path: '/work/public/a.js' }],
      },
    },
  })
  assert.equal(boolDetailsFileTab?.filePath, '/work/public/a.js')
  assert.equal(boolDetailsFileTab?.tab, 'files')

  // 2. Desktop rightPanel: entry.botId / entry.sessionId belonging to another Bot is rejected.
  const foreignBotEntry = collectWorkspaceContext({
    sessionId: 'bot-a:part2',
    roster,
    ui: {
      details: 'bot-a',
      view: 'workspace',
      rightPanel: {
        tab: 'preview:/shared/notes.md',
        previews: {
          'preview:/shared/notes.md': { path: '/shared/notes.md', botId: 'bot-priv', sessionId: 'bot-priv', line: 5 },
        },
      },
    },
    panelVisible: true,
  })
  assert.equal(foreignBotEntry, null)

  const foreignSessionFallback = collectWorkspaceContext({
    sessionId: 'bot-a:part2',
    roster,
    ui: {
      details: 'bot-a',
      view: 'workspace',
      rightPanel: {
        tab: 'preview',
        file: '/shared/notes.md',
        fileSessionId: 'bot-priv',
      },
    },
    panelVisible: true,
  })
  assert.equal(foreignSessionFallback, null)

  // 3. Desktop rightPanel: file inside another Private Bot's workDir or extraDirs (even without botId/sessionId) is rejected.
  for (const blocked of [
    { path: '/work/private/secret.txt' },
    { path: '/work/public/../private/secret.txt' },
    { path: 'sub/secret.txt', root: '/work/private' },
    { path: '/vault/secrets/keys.json' },
    { path: 'C:\\Users\\Alice\\PrivateBot\\diary.md' },
    { path: 'c:/users/alice/privatebot/sub/diary.md' },
    { path: '\\\\?\\C:\\Users\\Alice\\PrivateBot\\diary.md' },
    { path: '\\\\server\\share\\privdir\\notes.txt' },
  ]) {
    const res = collectWorkspaceContext({
      sessionId: 'bot-a:part2',
      roster,
      ui: {
        details: 'bot-a',
        view: 'workspace',
        rightPanel: {
          tab: 'preview:p1',
          previews: { 'preview:p1': { ...blocked, line: 3 } },
        },
      },
      panelVisible: true,
    })
    assert.equal(res, null, `must reject private path ${JSON.stringify(blocked)}`)
  }

  // 4. Sibling path prefix boundary must NOT false-positive on POSIX or Windows.
  for (const allowedPath of ['/work/private-other/public.md', 'C:\\Users\\Alice\\PrivateBot2\\ok.md']) {
    const res = collectWorkspaceContext({
      sessionId: 'bot-a:part2',
      roster,
      ui: {
        details: 'bot-a',
        view: 'workspace',
        rightPanel: {
          tab: 'preview:p1',
          previews: { 'preview:p1': { path: allowedPath, line: 7, botId: 'bot-a' } },
        },
      },
      panelVisible: true,
    })
    assert.equal(res?.filePath, allowedPath, `sibling prefix ${allowedPath} must stay allowed`)
  }

  // 5. Private Bot's OWN Live voice session CAN see its own workDir, while still rejecting another Private Bot's workDir.
  const ownPrivate = collectWorkspaceContext({
    sessionId: 'bot-priv',
    roster,
    ui: {
      details: 'bot-priv',
      view: 'workspace',
      rightPanel: {
        tab: 'preview:p1',
        previews: { 'preview:p1': { path: '/work/private/own.md', botId: 'bot-priv', line: 10 } },
      },
    },
    panelVisible: true,
  })
  assert.equal(ownPrivate?.filePath, '/work/private/own.md')

  const crossPrivate = collectWorkspaceContext({
    sessionId: 'bot-priv',
    roster,
    ui: {
      details: 'bot-priv',
      view: 'workspace',
      rightPanel: {
        tab: 'preview:p1',
        previews: { 'preview:p1': { path: 'C:\\Users\\Alice\\PrivateBot\\other.md', line: 2 } },
      },
    },
    panelVisible: true,
  })
  assert.equal(crossPrivate, null)

  // 6. Relative preview & fileTab paths with root:null resolve against owning Bot workDir
  //    and fail closed when no base root can be resolved while any other Private Bot exists.
  const nestedRoster = {
    bots: [
      { id: 'bot-pub', sessionId: 'bot-pub', name: 'Pub', workDir: '/work' },
      { id: 'bot-noroot', sessionId: 'bot-noroot', name: 'NoRoot' },
      { id: 'bot-priv', sessionId: 'bot-priv', name: 'Priv', private: true, workDir: '/work/private' },
    ],
    byId: {
      'bot-pub': { id: 'bot-pub', sessionId: 'bot-pub', name: 'Pub', workDir: '/work' },
      'bot-noroot': { id: 'bot-noroot', sessionId: 'bot-noroot', name: 'NoRoot' },
      'bot-priv': { id: 'bot-priv', sessionId: 'bot-priv', name: 'Priv', private: true, workDir: '/work/private' },
    },
  }
  const relNestedBlocked = collectWorkspaceContext({
    sessionId: 'bot-pub',
    roster: nestedRoster,
    ui: {
      details: 'bot-pub',
      view: 'workspace',
      rightPanel: {
        tab: 'preview:rel1',
        previews: { 'preview:rel1': { path: 'private/secret.md', root: null, botId: 'bot-pub', sessionId: 'bot-pub' } },
      },
    },
    panelVisible: true,
  })
  assert.equal(relNestedBlocked, null, 'relative path under parent workDir pointing into nested Private Bot workDir must be blocked')

  const relTraversalBlocked = collectWorkspaceContext({
    sessionId: 'bot-a:part2',
    roster,
    ui: {
      details: 'bot-a',
      view: 'workspace',
      rightPanel: {
        tab: 'preview:rel2',
        previews: { 'preview:rel2': { path: '../private/secret.md', root: null, botId: 'bot-a', sessionId: 'bot-a' } },
      },
    },
    panelVisible: true,
  })
  assert.equal(relTraversalBlocked, null, 'relative ../ traversal into Private Bot workDir with root:null must be blocked')

  const relFileTabBlocked = collectWorkspaceContext({
    sessionId: 'bot-a:part2',
    roster,
    ui: {
      details: 'bot-a',
      view: 'files',
      fileTab: 'k-rel',
      fileTabs: {
        'bot-a': [{ key: 'k-rel', app: 'files', path: '../private/secret.md', root: null }],
      },
    },
    panelVisible: true,
  })
  assert.equal(relFileTabBlocked, null, 'fileTabs relative traversal into Private Bot workDir with root:null must be blocked')

  const relSafeAllowed = collectWorkspaceContext({
    sessionId: 'bot-a:part2',
    roster,
    ui: {
      details: 'bot-a',
      view: 'workspace',
      rightPanel: {
        tab: 'preview:rel-ok',
        previews: { 'preview:rel-ok': { path: 'src/app.js', root: null, botId: 'bot-a', sessionId: 'bot-a' } },
      },
    },
    panelVisible: true,
  })
  assert.equal(relSafeAllowed?.filePath, 'src/app.js', 'safe relative path inside target workDir stays allowed')

  const relNoRootFailClosed = collectWorkspaceContext({
    sessionId: 'bot-noroot',
    roster: nestedRoster,
    ui: {
      details: 'bot-noroot',
      view: 'workspace',
      rightPanel: {
        tab: 'preview:rel-unknown',
        previews: { 'preview:rel-unknown': { path: 'notes.md', root: null, botId: 'bot-noroot', sessionId: 'bot-noroot' } },
      },
    },
    panelVisible: true,
  })
  assert.equal(relNoRootFailClosed, null, 'relative path with unresolvable null root must fail closed when a Private Bot exists')

  // 7. fileTabs owner enforcement: mismatched explicit botId/sessionId inside own bucket is rejected,
  //    and legacy entries lacking botId/sessionId fail closed when ui.details has no explicit panel owner.
  const foreignTabInOwnBucket = collectWorkspaceContext({
    sessionId: 'bot-a:part2',
    roster,
    ui: {
      details: 'bot-a',
      view: 'files',
      fileTab: 'k-foreign',
      fileTabs: {
        'bot-a': [{ key: 'k-foreign', app: 'files', path: '/shared/doc.md', sessionId: 'bot-priv' }],
      },
    },
    panelVisible: true,
  })
  assert.equal(foreignTabInOwnBucket, null, 'fileTabs entry carrying foreign sessionId must be rejected')

  const unattributedDetailsTab = collectWorkspaceContext({
    sessionId: 'bot-a:part2',
    roster,
    ui: {
      view: 'files',
      fileTab: 'k-legacy',
      fileTabs: {
        'bot-a': [{ key: 'k-legacy', app: 'files', path: '/work/public/a.js' }],
      },
    },
    panelVisible: true,
  })
  assert.equal(unattributedDetailsTab, null, 'fileTabs entry lacking owner fields must fail closed when ui.details is unattributed')
})

test('P1-23: shared stripLiveVoiceHeader strips Live voice headers across host displayItems, previewText, roomItems, and omits shifted mentionRefs', async (t) => {
  assert.strictEqual(stripLiveVoiceHeader, sharedStripLiveVoiceHeader)
  const header = formatLiveContextHeader({
    active: true,
    workspace: { filePath: '/repo/src/app.js', line: 42 },
  })
  assert.equal(LIVE_VOICE_HEADER_RE.test(header), true)
  assert.equal(sharedStripLiveVoiceHeader(`${header}Check @Chief please`), 'Check @Chief please')

  // Host roomItems() strips Live voice header and drops stale mentionRefs while keeping normal mentionRefs intact.
  const { items } = roomItems([
    {
      seq: 1,
      time: 100,
      type: 'user/message',
      data: {
        source: { kind: 'user' },
        content: [{ type: 'text', text: `${header}Hi @Chief` }],
      },
    },
    {
      seq: 2,
      time: 200,
      type: 'user/message',
      data: {
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'Plain @Chief' }],
      },
    },
  ], () => [], 1, seq => [{ start: seq === 1 ? header.length + 3 : 6, end: seq === 1 ? header.length + 9 : 12, botId: 'b1' }])
  assert.equal(items[0].text, 'Hi @Chief')
  assert.equal(items[0].mentionRefs, undefined, 'shifted mentionRefs must be omitted when header is stripped')
  assert.equal(items[1].text, 'Plain @Chief')
  assert.deepEqual(items[1].mentionRefs, [{ start: 6, end: 12, botId: 'b1' }])

  // Full host parts.js displayItems / chat / earlier / chatTail previewText integration.
  const home = mkdtempSync(join(tmpdir(), 'dsb-live-hdr-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: { b1: { id: 'b1', sessionId: 'b1-p2', segments: [{ sessionId: 'b1-p1', endedAt: 1500 }], name: 'Chief', role: 'Lead', instructions: '', createdAt: 1 } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const ctx = fakeContext()
  ctx.workspaceRegistry = { get: () => undefined, list: () => [] }
  const pagesBySession = {
    'b1-p1': [{
      event: {
        seq: 1,
        time: 1000,
        type: 'user/message',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: `${header}Earlier @Chief question` }] },
      },
    }],
    'b1-p2': [{
      event: {
        seq: 1,
        time: 2000,
        type: 'user/message',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: `${header}Current voice prompt` }] },
      },
    }],
  }
  ctx.sessionController = {
    page: async ({ address }) => ({ records: pagesBySession[address.sessionId] ?? [], hasMore: false }),
  }
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (route) => { ctx.route = route; return register(route) }
  const rt = apply(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  const callApi = async (endpoint, payload) => (await (await ctx.route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))).json())

  const chatRes = await callApi('chat', { botId: 'b1' })
  assert.equal(chatRes.ok, true)
  const currentUser = chatRes.value.items.find(i => i.kind === 'user')
  assert.equal(currentUser?.text, 'Current voice prompt')
  assert.equal(currentUser?.text.includes('[Live voice'), false)

  const earlierRes = await callApi('earlier', { sessionId: 'b1-p2' })
  assert.equal(earlierRes.ok, true)
  const earlierUser = earlierRes.value.items.find(i => i.kind === 'user')
  assert.equal(earlierUser?.text, 'Earlier @Chief question')
  assert.equal(earlierUser?.mentionRefs, undefined)

  // chatTail / previewText must also strip the Live voice header.
  rt.chatTail('b1-p2')
  for (let i = 0; i < 40 && !rt.chatTail('b1-p2'); i += 1) await tick()
  assert.equal(rt.chatTail('b1-p2')?.preview, 'Current voice prompt')
})

test('P1-24: streaming TTS strips unclosed images/tables, recovers on shrunk cleaned text, and settled message reads missed tail via spokenSoFar()', async () => {
  // 1. plainSpeakableText strips unclosed trailing images & table rows while preserving inline pipes.
  assert.equal(plainSpeakableText('Intro.\n![Arch diagram](https://example.com/a.png'), 'Intro.')
  assert.equal(plainSpeakableText('Intro.\n![Arch'), 'Intro.')
  assert.equal(plainSpeakableText('Summary:\n| Col A. | Col B'), 'Summary:')
  assert.equal(plainSpeakableText('Summary:\n  | Col A. | Col B'), 'Summary:')
  assert.equal(plainSpeakableText('Use A | B in bash.'), 'Use A B in bash.')

  // 2. Streaming Markdown image closing mid-stream emits NO '!' noise and never swallows following sentences.
  const imgSplitter = createSentenceSplitter({ limit: 800, minChars: 4 })
  assert.deepEqual(imgSplitter.push('Here is the result.\n![Diagram!](https://example.com/a.png'), ['Here is the result.'])
  assert.deepEqual(imgSplitter.push('Here is the result.\n![Diagram!](https://example.com/a.png)\nAll tests passed!'), ['All tests passed!'])
  assert.deepEqual(imgSplitter.flush(), [])
  assert.equal(imgSplitter.spokenSoFar(), 'Here is the result. All tests passed!')

  // 3. Streaming Markdown table closing mid-stream emits NO 'Col A.' noise and never swallows following sentences.
  const tblSplitter = createSentenceSplitter({ limit: 800, minChars: 4 })
  assert.deepEqual(tblSplitter.push('Summary ready.\n| Col A. | Col B'), ['Summary ready.'])
  assert.deepEqual(tblSplitter.push('Summary ready.\n| Col A. | Col B |\n|---|---|\n| 1 | 2 |\nEverything looks green. '), ['Everything looks green.'])
  assert.deepEqual(tblSplitter.flush(), [])
  assert.equal(tblSplitter.spokenSoFar(), 'Summary ready. Everything looks green.')

  // 4. Shrinking cleaned text (multi-line unclosed image closing later) never locks out subsequent sentences.
  const shrinkSplitter = createSentenceSplitter({ limit: 800, minChars: 4 })
  assert.deepEqual(shrinkSplitter.push('Intro.\n![Line one.\nLine two'), ['Intro.', '!', '[Line one.'])
  // Image closes with no next sentence yet -> cleaned shrinks back to ['Intro.'].
  assert.deepEqual(shrinkSplitter.push('Intro.\n![Line one.\nLine two](https://example.com/x.png)'), [])
  // Next sentence arrives -> MUST emit instead of being permanently silenced!
  assert.deepEqual(shrinkSplitter.push('Intro.\n![Line one.\nLine two](https://example.com/x.png)\nFinal verdict!'), ['Final verdict!'])
  assert.deepEqual(shrinkSplitter.flush(), [])

  // 5. Cascade session: phase==='end' uses splitter.spokenSoFar(), does NOT double-speak multi-paragraph/CJK replies,
  //    AND reads any sentence missed before stream end when settled message arrives.
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp
  class FakeRecognition { start() {} stop() {} abort() {} }
  globalThis.window = { SpeechRecognition: FakeRecognition }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const streamListeners = new Set()
    const spoken = []
    const session = createCascadeLiveSession({
      sessionId: 'b-p124',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => false,
    })
    const emit = (ev, data) => { for (const fn of streamListeners) fn(ev, data) }
    await session.start()

    // Multi-paragraph & CJK stream must NOT double-speak on settled message.
    emit('stream', { sessionId: 'b-p124', attemptId: 'cjk-1', phase: 'start' })
    emit('stream', { sessionId: 'b-p124', attemptId: 'cjk-1', text: '第一句。\n\n第二句。' })
    emit('stream', { sessionId: 'b-p124', attemptId: 'cjk-1', phase: 'end' })
    await tick()
    assert.deepEqual(spoken, ['第一句。', '第二句。'])
    emit('message', { sessionId: 'b-p124', item: { kind: 'bot', seq: 10, text: '第一句。\n\n第二句。' } })
    await tick()
    assert.deepEqual(spoken, ['第一句。', '第二句。'], 'settled multi-paragraph CJK reply must not double-speak')
    while (FakeAudio.all.some(a => !a.paused)) {
      FakeAudio.all.find(a => !a.paused)?.end()
      await tick()
    }

    // Stream truncated before an unclosed image closed: phase==='end' records only spokenSoFar() ('Intro.'),
    // so settled message reads the missing 'After image.' cleanly.
    spoken.length = 0
    emit('stream', { sessionId: 'b-p124', attemptId: 'img-1', phase: 'start' })
    emit('stream', { sessionId: 'b-p124', attemptId: 'img-1', text: 'Intro.\n![chart](https://x/a.png' })
    emit('stream', { sessionId: 'b-p124', attemptId: 'img-1', phase: 'end' })
    await tick()
    assert.deepEqual(spoken, ['Intro.'])
    emit('message', { sessionId: 'b-p124', item: { kind: 'bot', seq: 11, text: 'Intro.\n![chart](https://x/a.png)\nAfter image.' } })
    await tick()
    assert.deepEqual(spoken, ['Intro.', 'After image.'])

    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('P1-25: Realtime session enforces connect/setupComplete timeouts, tears down on dc.onclose/onerror, wraps send errors, and falls back in peer.ontrack', async () => {
  setupAudioEnv()
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevWin = globalThis.window
  const prevAudioCtx = globalThis.AudioContext
  const prevRtc = globalThis.RTCPeerConnection
  const prevWs = globalThis.WebSocket
  const prevMediaStream = globalThis.MediaStream
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp
  globalThis.window = {}
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  const stoppedTracks = []
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      mediaDevices: {
        getUserMedia: async () => {
          const track = { enabled: true, stopped: false, stop() { this.stopped = true; stoppedTracks.push(this) } }
          return { getTracks: () => [track], getAudioTracks: () => [track] }
        },
      },
    },
    configurable: true,
  })
  let startedAudioSources = 0
  globalThis.AudioContext = class FakeAudioCtx {
    constructor() { this.sampleRate = 16000; this.currentTime = 0; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null } }
    createBuffer(_ch, len, rate) { return { duration: len / rate, getChannelData: () => new Float32Array(len), copyToChannel() {} } }
    createBufferSource() {
      return {
        buffer: null,
        onended: null,
        connect() {},
        start() { startedAudioSources += 1 },
        stop() {},
      }
    }
    close() { return Promise.resolve() }
  }
  globalThis.MediaStream = class FakeMediaStream {
    constructor(tracks) { this.tracks = tracks }
  }

  let lastPc = null
  let lastDc = null
  globalThis.RTCPeerConnection = class FakeRtc {
    constructor() { this.connectionState = 'connecting'; this.closed = false; lastPc = this }
    addTrack() {}
    createDataChannel() {
      lastDc = {
        readyState: 'connecting',
        sent: [],
        send(payload) { this.sent.push(JSON.parse(payload)) },
        close() { this.readyState = 'closed' },
      }
      return lastDc
    }
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\noffer' } }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    close() { this.closed = true; this.connectionState = 'closed' }
  }

  let lastWs = null
  class FakeWs {
    static OPEN = 1
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.sent = []
      this.closed = false
      lastWs = this
    }
    send(payload) { this.sent.push(JSON.parse(payload)) }
    close() { this.closed = true; this.readyState = 3 }
  }
  globalThis.WebSocket = FakeWs

  try {
    // 1. OpenAI WebRTC connection timeout when dc.onopen never fires.
    const oaiTimeoutPhases = []
    const oaiTimeoutNotes = []
    const tracksBefore1 = stoppedTracks.length
    const oaiTimeout = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b-rt',
      connectTimeoutMs: 35,
      actions: {
        createRealtimeSession: async () => ({ provider: 'openai', answerSdp: 'v=0\r\nanswer', instructions: 'Hi' }),
        send: async () => {},
      },
      onState: p => oaiTimeoutPhases.push(p),
      onNote: n => oaiTimeoutNotes.push(n),
    })
    await oaiTimeout.start()
    assert.equal(oaiTimeoutPhases.at(-1), 'connecting')
    await new Promise(resolve => setTimeout(resolve, 65))
    assert.equal(oaiTimeoutPhases.at(-1), 'muted')
    assert.match(oaiTimeoutNotes.at(-1) ?? '', /timed out/i)
    assert.equal(lastPc.closed, true)
    assert.equal(stoppedTracks.length, tracksBefore1 + 1, 'mic track must be released on OpenAI timeout')
    oaiTimeout.stop()

    // 2. OpenAI dc.onclose & dc.onerror cleanly tear down, peer.ontrack falls back to MediaStream([track]) + play().catch(),
    //    and throwing dc.send in bridge tools / notifyWorkEvent never throws unhandled exceptions.
    const oaiPhases = []
    const oaiNotes = []
    const oaiLive = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b-rt',
      connectTimeoutMs: 500,
      actions: {
        createRealtimeSession: async () => ({ provider: 'openai', answerSdp: 'v=0\r\nanswer', instructions: 'Hi' }),
        send: async () => {},
      },
      onState: p => oaiPhases.push(p),
      onNote: n => oaiNotes.push(n),
    })
    await oaiLive.start()
    const audioEl = FakeAudio.all.at(-1)
    let playCalled = 0
    audioEl.play = () => { playCalled += 1; return Promise.reject(new Error('autoplay blocked')) }
    const fakeRemoteTrack = { kind: 'audio', id: 'remote-track-1' }
    lastPc.ontrack({ streams: [], track: fakeRemoteTrack })
    assert.ok(audioEl.srcObject instanceof globalThis.MediaStream)
    assert.deepEqual(audioEl.srcObject.tracks, [fakeRemoteTrack])
    assert.equal(playCalled, 1)

    lastDc.readyState = 'open'
    lastDc.onopen()
    assert.equal(oaiPhases.at(-1), 'listening')

    // Throwing dc.send in notifyWorkEvent and bridge tool response must be caught safely.
    lastDc.send = () => { throw new Error('InvalidStateError: RTCDataChannel.readyState is not open') }
    assert.doesNotThrow(() => oaiLive.notifyWorkEvent('Build finished'))
    lastDc.onmessage({
      data: JSON.stringify({
        type: 'response.function_call_arguments.done',
        name: 'read_work_status',
        call_id: 'c-err',
        arguments: '{}',
      }),
    })
    await tick()
    assert.equal(oaiPhases.at(-1), 'listening', 'phase must recover from thinking when dc.send throws')

    // dc.onclose tears down cleanly and transitions to muted instead of leaving fake listening state.
    const tracksBeforeDrop = stoppedTracks.length
    lastDc.onclose()
    assert.equal(oaiPhases.at(-1), 'muted')
    assert.match(oaiNotes.at(-1) ?? '', /disconnected/i)
    assert.equal(stoppedTracks.length, tracksBeforeDrop + 1)
    oaiLive.stop()

    // dc.onerror also tears down cleanly.
    const errPhases = []
    const errNotes = []
    const oaiErr = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b-rt',
      connectTimeoutMs: 500,
      actions: {
        createRealtimeSession: async () => ({ provider: 'openai', answerSdp: 'v=0\r\nanswer', instructions: 'Hi' }),
        send: async () => {},
      },
      onState: p => errPhases.push(p),
      onNote: n => errNotes.push(n),
    })
    await oaiErr.start()
    lastDc.readyState = 'open'
    lastDc.onopen()
    assert.equal(errPhases.at(-1), 'listening')
    lastDc.onerror(new Error('channel error'))
    assert.equal(errPhases.at(-1), 'muted')
    assert.match(errNotes.at(-1) ?? '', /error/i)
    oaiErr.stop()

    // 3. Gemini Live WebSocket timeout on socket.onopen AND on missing msg.setupComplete.
    const gemOpenPhases = []
    const gemOpenNotes = []
    const tracksBeforeGem1 = stoppedTracks.length
    const gemOpenTimeout = createRealtimeLiveSession({
      provider: 'gemini',
      sessionId: 'b-rt',
      connectTimeoutMs: 35,
      actions: { createRealtimeSession: async () => ({ provider: 'gemini', token: 'tok', instructions: 'Hi' }) },
      onState: p => gemOpenPhases.push(p),
      onNote: n => gemOpenNotes.push(n),
    })
    await gemOpenTimeout.start()
    assert.equal(gemOpenPhases.at(-1), 'muted')
    assert.match(gemOpenNotes.at(-1) ?? '', /timed out/i)
    assert.equal(lastWs.closed, true)
    assert.equal(stoppedTracks.length, tracksBeforeGem1 + 1, 'mic released on Gemini open timeout')
    gemOpenTimeout.stop()

    const gemSetupPhases = []
    const gemSetupNotes = []
    const tracksBeforeGem2 = stoppedTracks.length
    const gemSetupTimeout = createRealtimeLiveSession({
      provider: 'gemini',
      sessionId: 'b-rt',
      connectTimeoutMs: 35,
      actions: { createRealtimeSession: async () => ({ provider: 'gemini', token: 'tok', instructions: 'Hi' }) },
      onState: p => gemSetupPhases.push(p),
      onNote: n => gemSetupNotes.push(n),
    })
    const startPromise = gemSetupTimeout.start()
    await tick()
    lastWs.readyState = FakeWs.OPEN
    lastWs.onopen()
    await startPromise
    assert.equal(gemSetupPhases.at(-1), 'connecting')
    await new Promise(resolve => setTimeout(resolve, 65))
    assert.equal(gemSetupPhases.at(-1), 'muted')
    assert.match(gemSetupNotes.at(-1) ?? '', /timed out/i)
    assert.equal(lastWs.closed, true)
    assert.equal(stoppedTracks.length, tracksBeforeGem2 + 1, 'mic released on Gemini setupComplete timeout')
    gemSetupTimeout.stop()

    // 4. Gemini notifyWorkEvent sends over numeric WebSocket.OPEN (1), resets silencedGeminiTurn,
    //    and safely catches ws.send errors in notifyWorkEvent & toolCall.
    const gemSendPhases = []
    const gemCaptions = []
    const gemSend = createRealtimeLiveSession({
      provider: 'gemini',
      sessionId: 'b-rt',
      connectTimeoutMs: 500,
      actions: { createRealtimeSession: async () => ({ provider: 'gemini', token: 'tok', instructions: 'Hi' }) },
      onState: p => gemSendPhases.push(p),
      onCaption: c => gemCaptions.push(c),
    })
    const gemStartP = gemSend.start()
    await tick()
    lastWs.readyState = FakeWs.OPEN
    lastWs.onopen()
    await gemStartP
    lastWs.onmessage({ data: JSON.stringify({ setupComplete: {} }) })
    await tick()
    assert.equal(gemSendPhases.at(-1), 'listening')

    // Interrupt an in-flight Gemini turn (sets silencedGeminiTurn=true while geminiTurnInFlight=true),
    // verify notifyWorkEvent sends over numeric readyState=1 WITHOUT eagerly unsilencing the draining
    // old turn, and verify audio/captions resume once Gemini emits interrupted (or turnComplete).
    const pcmChunk = Buffer.from(new Int16Array([1000, -1000, 500, -500]).buffer).toString('base64')
    lastWs.onmessage({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'Part 1', inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(gemCaptions.length, 1)
    const audioAfterPart1 = startedAudioSources
    assert.ok(audioAfterPart1 >= 1, 'initial Gemini audio chunk plays')
    gemSend.interrupt()
    lastWs.onmessage({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'Suppressed part', inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(gemCaptions.length, 1, 'interrupted Gemini turn stays silenced before notifyWorkEvent')
    assert.equal(startedAudioSources, audioAfterPart1)

    const sentBeforeNotify = lastWs.sent.length
    gemSend.notifyWorkEvent('Build succeeded')
    assert.equal(lastWs.sent.length, sentBeforeNotify, 'notifyWorkEvent defers while interrupted Gemini turn is still draining')

    // Trailing audio & caption from the already-interrupted in-flight turn MUST STILL be dropped!
    lastWs.onmessage({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'Trailing old turn', inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(gemCaptions.length, 1, 'notifyWorkEvent must not eagerly unsilence a draining interrupted Gemini turn')
    assert.equal(startedAudioSources, audioAfterPart1, 'trailing audio from draining old turn must stay silenced')

    // Once Gemini emits serverContent.interrupted, silence clears, deferred work prompt flushes over numeric readyState=1, and the new turn plays normally.
    lastWs.onmessage({ data: JSON.stringify({ serverContent: { interrupted: true } }) })
    await tick()
    assert.equal(lastWs.sent.length, sentBeforeNotify + 1, 'deferred notifyWorkEvent flushes on interrupted when ws.readyState === WebSocket.OPEN (1)')
    const notifyPayload = lastWs.sent.at(-1)
    assert.match(notifyPayload?.clientContent?.turns?.[0]?.parts?.[0]?.text ?? '', /Build succeeded/)
    assert.equal(notifyPayload?.clientContent?.turnComplete, true)
    lastWs.onmessage({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'Build is green!', inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(gemCaptions.at(-1)?.text, 'Build is green!')
    assert.equal(startedAudioSources, audioAfterPart1 + 1, 'new turn audio plays after interrupted clears silence')

    // Also verify the turnComplete path clears silence and flushes deferred notifyWorkEvent.
    const sentBeforeTurnCompleteNotify = lastWs.sent.length
    gemSend.interrupt()
    gemSend.notifyWorkEvent('Tests green')
    lastWs.onmessage({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'Draining before turnComplete' }] } } }) })
    await tick()
    assert.equal(gemCaptions.at(-1)?.text, 'Build is green!')
    lastWs.onmessage({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()
    assert.equal(lastWs.sent.length, sentBeforeTurnCompleteNotify + 1, 'deferred notifyWorkEvent flushes on turnComplete')
    assert.match(lastWs.sent.at(-1)?.clientContent?.turns?.[0]?.parts?.[0]?.text ?? '', /Tests green/)
    lastWs.onmessage({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'All tests green!' }] } } }) })
    await tick()
    assert.equal(gemCaptions.at(-1)?.text, 'All tests green!')
    lastWs.onmessage({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()

    // Throwing ws.send when readyState === WebSocket.OPEN (1) is actually attempted and safely caught.
    let wsSendAttempts = 0
    lastWs.send = () => {
      wsSendAttempts += 1
      throw new Error('WebSocket is already in CLOSING or CLOSED state')
    }
    assert.doesNotThrow(() => gemSend.notifyWorkEvent('Tests finished'))
    assert.equal(wsSendAttempts, 1, 'notifyWorkEvent must invoke ws.send under numeric WebSocket.OPEN')
    lastWs.onmessage({ data: JSON.stringify({ toolCall: { functionCalls: [{ id: 'f1', name: 'read_work_status', args: {} }] } }) })
    await tick()
    assert.equal(wsSendAttempts, 2, 'toolResponse must invoke ws.send under numeric WebSocket.OPEN')
    assert.equal(gemSendPhases.at(-1), 'listening')
    gemSend.stop()
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.window = prevWin
    globalThis.AudioContext = prevAudioCtx
    globalThis.RTCPeerConnection = prevRtc
    globalThis.WebSocket = prevWs
    if (prevMediaStream === undefined) delete globalThis.MediaStream
    else globalThis.MediaStream = prevMediaStream
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('P2-19: Cascade clears stale zero-text replySilenced on user message & syncRunning(false) and drops post-TTS tail echo within 1000ms', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  const prevPerfNow = performance.now
  delete globalThis.dsBotApp

  let fakeNow = 50_000
  performance.now = () => fakeNow
  const recognizers = []
  class FakeRecognition {
    constructor() { recognizers.push(this) }
    start() {} stop() {} abort() {}
  }
  globalThis.window = { SpeechRecognition: FakeRecognition }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const streamListeners = new Set()
    const spoken = []
    const sent = []
    const session = createCascadeLiveSession({
      sessionId: 'b-p219',
      actions: {
        send: async (_sid, text) => { sent.push(text) },
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => false,
    })
    const emit = (ev, data) => { for (const fn of streamListeners) fn(ev, data) }
    await session.start()

    // 1. Interrupt zero-text stream -> stream end -> incoming kind==='user' clears stale replySilenced so non-streamed bot reply speaks.
    emit('stream', { sessionId: 'b-p219', attemptId: 'z1', phase: 'start' })
    session.interrupt()
    emit('stream', { sessionId: 'b-p219', attemptId: 'z1', phase: 'end' })
    emit('message', { sessionId: 'b-p219', item: { kind: 'user', seq: 1, text: 'Hello again' } })
    emit('message', { sessionId: 'b-p219', item: { kind: 'bot', seq: 2, text: 'Non-streamed answer one.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Non-streamed answer one.')
    FakeAudio.all.at(-1).end()
    await tick()

    // 2. Interrupt zero-text stream -> stream end -> syncRunning(false) MUST keep
    //    replySilenced intact so the interrupted turn's trailing settled message is
    //    swallowed, and then a fresh user turn clears it for the next reply.
    session.syncRunning(true)
    emit('stream', { sessionId: 'b-p219', attemptId: 'z2', phase: 'start' })
    session.interrupt()
    emit('stream', { sessionId: 'b-p219', attemptId: 'z2', phase: 'end' })
    session.syncRunning(false)
    emit('message', { sessionId: 'b-p219', item: { kind: 'bot', seq: 3, text: 'Interrupted z2 trailing reply.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Non-streamed answer one.', 'trailing settled message of interrupted zero-text stream must stay silenced across syncRunning(false)')

    emit('message', { sessionId: 'b-p219', item: { kind: 'user', seq: 4, text: 'Run tests' } })
    emit('message', { sessionId: 'b-p219', item: { kind: 'bot', seq: 5, text: 'The unit tests passed cleanly.' } })
    await tick()
    assert.equal(spoken.at(-1), 'The unit tests passed cleanly.')
    // TTS finishes at fakeNow = 50_000 -> phase returns to 'listening' (so fromBargeIn will be false!).
    FakeAudio.all.at(-1).end()
    await tick()

    // 3. Tail echo 300ms after TTS ended (phase is 'listening', fromBargeIn=false) MUST be dropped by isLikelyEcho.
    fakeNow += 300
    recognizers[0].onresult({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: 'unit tests passed cleanly' } }],
    })
    await tick()
    assert.equal(sent.length, 0, 'tail echo within 1000ms after TTS end must be dropped')

    // Distinct user speech within 1000ms still passes through immediately.
    fakeNow += 200
    recognizers[0].onresult({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: 'Now check deployment logs' } }],
    })
    await tick()
    assert.deepEqual(sent, ['Now check deployment logs'])

    // Replay another TTS and wait >1000ms after TTS end: intentional user repeat passes through.
    emit('message', { sessionId: 'b-p219', item: { kind: 'bot', seq: 4, text: 'Deployment logs are clean.' } })
    await tick()
    FakeAudio.all.at(-1).end()
    await tick()
    fakeNow += 1500
    recognizers[0].onresult({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: 'Deployment logs are clean' } }],
    })
    await tick()
    assert.deepEqual(sent, ['Now check deployment logs', 'Deployment logs are clean'])

    session.stop()
  } finally {
    performance.now = prevPerfNow
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('R2 P1-1: createSentenceSplitter spokenSoFar() stays canonical and skips punctuation-only tails across extensions and link rewrites', async () => {
  // 1. Extending punctuation ('Really?' -> 'Really?!', 'Wait..' -> 'Wait...', 'Hello!' -> 'Hello!?"')
  //    never emits bare punctuation to TTS and keeps spokenSoFar() aligned with canonical splitSpeech.
  const s1 = createSentenceSplitter({ limit: 800, minChars: 4 })
  assert.deepEqual(s1.push('Really?'), ['Really?'])
  assert.deepEqual(s1.push('Really?!'), [])
  assert.deepEqual(s1.push('Really?! Next sentence. '), ['Next sentence.'])
  assert.deepEqual(s1.flush(), [])
  assert.equal(s1.spokenSoFar(), 'Really?! Next sentence.')

  const s2 = createSentenceSplitter({ limit: 800, minChars: 4 })
  assert.deepEqual(s2.push('Wait..'), ['Wait..'])
  assert.deepEqual(s2.push('Wait...'), [])
  assert.deepEqual(s2.push('Wait... Done!'), ['Done!'])
  assert.deepEqual(s2.flush(), [])
  assert.equal(s2.spokenSoFar(), 'Wait... Done!')

  const s3 = createSentenceSplitter({ limit: 800, minChars: 4 })
  assert.deepEqual(s3.push('Hello!'), ['Hello!'])
  assert.deepEqual(s3.push('Hello!?" Next. '), ['Next.'])
  assert.deepEqual(s3.flush(), [])
  assert.equal(s3.spokenSoFar(), 'Hello!?" Next.')

  // 2. Completing a Markdown link mid-stream rewrites '[' out of the earlier chunk while
  //    keeping spokenSoFar() canonical ('See Fig. 1 Done.') so Cascade does not replay.
  const s4 = createSentenceSplitter({ limit: 800, minChars: 4 })
  assert.deepEqual(s4.push('See [Fig. '), ['See [Fig.'])
  assert.deepEqual(s4.push('See [Fig. 1](https://example.com) Done. '), ['1 Done.'])
  assert.deepEqual(s4.flush(), [])
  assert.equal(s4.spokenSoFar(), 'See Fig. 1 Done.')

  // 3. End-to-end Cascade session: streaming punctuation extensions and link completions
  //    followed by settled messages MUST NOT replay from sentence 0 or speak bare punctuation.
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp
  class FakeRecognition { start() {} stop() {} abort() {} }
  globalThis.window = { SpeechRecognition: FakeRecognition }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const streamListeners = new Set()
    const spoken = []
    const session = createCascadeLiveSession({
      sessionId: 'b-r2p1-tts',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => false,
    })
    const emit = (ev, data) => { for (const fn of streamListeners) fn(ev, data) }
    await session.start()

    emit('stream', { sessionId: 'b-r2p1-tts', attemptId: 'ext-1', phase: 'start' })
    emit('stream', { sessionId: 'b-r2p1-tts', attemptId: 'ext-1', text: 'Wait..' })
    emit('stream', { sessionId: 'b-r2p1-tts', attemptId: 'ext-1', text: 'Wait...' })
    emit('stream', { sessionId: 'b-r2p1-tts', attemptId: 'ext-1', text: 'Wait... Really?' })
    emit('stream', { sessionId: 'b-r2p1-tts', attemptId: 'ext-1', text: 'Wait... Really?!' })
    emit('stream', { sessionId: 'b-r2p1-tts', attemptId: 'ext-1', phase: 'end' })
    await tick()
    assert.deepEqual(spoken, ['Wait..', 'Really?'], 'bare punctuation tails must never be sent to TTS')
    emit('message', { sessionId: 'b-r2p1-tts', item: { kind: 'bot', seq: 20, text: 'Wait... Really?!' } })
    await tick()
    assert.deepEqual(spoken, ['Wait..', 'Really?'], 'settled punctuation-extended reply must not replay')
    while (FakeAudio.all.some(a => !a.paused)) {
      FakeAudio.all.find(a => !a.paused)?.end()
      await tick()
    }

    spoken.length = 0
    emit('stream', { sessionId: 'b-r2p1-tts', attemptId: 'lnk-1', phase: 'start' })
    emit('stream', { sessionId: 'b-r2p1-tts', attemptId: 'lnk-1', text: 'See [Fig. ' })
    emit('stream', { sessionId: 'b-r2p1-tts', attemptId: 'lnk-1', text: 'See [Fig. 1](https://example.com) Done.' })
    emit('stream', { sessionId: 'b-r2p1-tts', attemptId: 'lnk-1', phase: 'end' })
    await tick()
    assert.deepEqual(spoken, ['See [Fig.', '1 Done.'])
    emit('message', { sessionId: 'b-r2p1-tts', item: { kind: 'bot', seq: 21, text: 'See [Fig. 1](https://example.com) Done.' } })
    await tick()
    assert.deepEqual(spoken, ['See [Fig.', '1 Done.'], 'settled link-rewritten reply must not replay from sentence 0')

    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('R2 P1-2: collectWorkspaceContext enforces fail-closed DOM selection isolation across Bots, Private Bots, dialogs, and unowned regions', () => {
  const matchesSimple = (el, rawSel) => {
    const sel = rawSel.trim()
    if (!sel) return false
    const tokens = sel.match(/(?:^[a-zA-Z0-9-]+|\.[a-zA-Z0-9_-]+|\[[^\]]+\])/g)
    if (!tokens || tokens.join('') !== sel) return false
    for (const tok of tokens) {
      if (tok.startsWith('.')) {
        if (!el.classes.has(tok.slice(1))) return false
      } else if (tok.startsWith('[')) {
        const inner = tok.slice(1, -1)
        const eq = inner.indexOf('=')
        if (eq === -1) {
          if (!(inner in el.attrs) || el.attrs[inner] === null || el.attrs[inner] === undefined) return false
        } else {
          const k = inner.slice(0, eq)
          const v = inner.slice(eq + 1).replace(/^["']|["']$/g, '')
          if (el.attrs[k] !== v) return false
        }
      } else if (el.tag !== tok.toLowerCase()) {
        return false
      }
    }
    return true
  }
  const makeEl = ({ tag = 'div', classes = [], attrs = {}, parent = null } = {}) => {
    const el = {
      tag: tag.toLowerCase(),
      classes: new Set(classes),
      attrs: { ...attrs },
      parentElement: parent,
      children: [],
      getAttribute(name) { return name in this.attrs ? this.attrs[name] : null },
      closest(selector) {
        const parts = selector.split(',')
        let cur = this
        while (cur) {
          if (parts.some(p => matchesSimple(cur, p))) return cur
          cur = cur.parentElement
        }
        return null
      },
      querySelector(selector) {
        const parts = selector.split(',')
        const stack = [...this.children]
        while (stack.length > 0) {
          const node = stack.shift()
          if (parts.some(p => matchesSimple(node, p))) return node
          stack.push(...node.children)
        }
        return null
      },
    }
    if (parent) parent.children.push(el)
    return el
  }

  const roster = {
    bots: [
      { id: 'bot-pub', name: 'Public', sessionId: 'bot-pub:part2', parts: ['bot-pub:part1', 'bot-pub:part2'], private: false, workDir: '/work/public' },
      { id: 'bot-priv', name: 'Secret', sessionId: 'bot-priv:part1', parts: ['bot-priv:part1'], private: true, workDir: '/work/private-vault' },
    ],
    byId: {},
  }
  for (const b of roster.bots) {
    roster.byId[b.id] = b
    for (const p of b.parts) roster.byId[p] = b
  }

  const prevWin = globalThis.window
  let curSel = null
  globalThis.window = { getSelection: () => curSel }
  const setSel = (text, anchorNode, focusNode = anchorNode) => {
    curSel = { isCollapsed: false, anchorNode, focusNode, toString: () => text }
  }

  try {
    // 1. Foreign right panel (ui.details = 'bot-priv' while Live targets 'bot-pub') -> selection BLOCKED.
    const foreignPanel = makeEl({ tag: 'aside', classes: ['bt-panel'], attrs: { 'data-bt-subject': 'bot-priv' } })
    const foreignPanelText = { parentElement: makeEl({ parent: foreignPanel }) }
    setSel('TOP SECRET TOKEN', foreignPanelText)
    const r1 = collectWorkspaceContext({
      sessionId: 'bot-pub:part2',
      roster,
      ui: { details: 'bot-priv', view: 'workspace', rightPanel: { tab: 'preview:1', previews: { 'preview:1': { path: '/work/private-vault/key.txt', botId: 'bot-priv' } } } },
    })
    assert.equal(r1, null)

    // 2. Private Bot preview inside desktop rightPanel (even with ui.details = true) -> selection BLOCKED.
    const sharedPanel = makeEl({ tag: 'aside', classes: ['bt-panel'], attrs: { 'data-bt-subject': 'bot-pub' } })
    const privPane = makeEl({ classes: ['dsb-ws-pane'], attrs: { 'data-preview-tab': 'preview:priv', 'data-bt-bot': 'bot-priv' }, parent: sharedPanel })
    const privPaneText = { parentElement: makeEl({ parent: privPane }) }
    setSel('private salary sheet', privPaneText)
    const r2 = collectWorkspaceContext({
      sessionId: 'bot-pub:part2',
      roster,
      ui: {
        details: true,
        view: 'workspace',
        rightPanel: {
          tab: 'preview:priv',
          previews: { 'preview:priv': { path: '/work/private-vault/payroll.csv', botId: 'bot-priv' } },
        },
      },
    })
    assert.equal(r2, null)

    // 3. Own right panel with allowed preview -> selection CAPTURED.
    const ownPane = makeEl({ classes: ['dsb-ws-pane'], attrs: { 'data-preview-tab': 'preview:pub', 'data-bt-bot': 'bot-pub' }, parent: sharedPanel })
    const ownPaneText = { parentElement: makeEl({ parent: ownPane }) }
    setSel('const ok = true', ownPaneText)
    const r3 = collectWorkspaceContext({
      sessionId: 'bot-pub:part2',
      roster,
      ui: {
        details: 'bot-pub',
        view: 'workspace',
        rightPanel: {
          tab: 'preview:pub',
          previews: { 'preview:pub': { path: '/work/public/index.js', botId: 'bot-pub' } },
        },
      },
    })
    assert.equal(r3?.selection, 'const ok = true')

    // 4. Folded/hidden panel (panelVisible=false or [hidden]) -> selection BLOCKED.
    const r4 = collectWorkspaceContext({
      sessionId: 'bot-pub:part2',
      roster,
      panelVisible: false,
      ui: { details: 'bot-pub', view: 'workspace', rightPanel: { tab: 'preview:pub', previews: { 'preview:pub': { path: '/work/public/index.js', botId: 'bot-pub' } } } },
    })
    assert.equal(r4, null)

    const hiddenPane = makeEl({ classes: ['dsb-ws-pane'], attrs: { hidden: '' }, parent: sharedPanel })
    setSel('hidden preview text', { parentElement: hiddenPane })
    const r4b = collectWorkspaceContext({
      sessionId: 'bot-pub:part2',
      roster,
      ui: { details: 'bot-pub', view: 'workspace', rightPanel: { tab: 'files' } },
    })
    assert.equal(r4b?.selection, undefined)

    // 5. Foreign Bot chat pane (.dsb-chat[data-bt-session="bot-priv"]) -> selection BLOCKED.
    const foreignChat = makeEl({ classes: ['dsb-chat'], attrs: { 'data-bt-session': 'bot-priv:part1' } })
    const foreignMsg = makeEl({ attrs: { 'data-bt-message-session': 'bot-priv:part1' }, parent: foreignChat })
    setSel('confidential private chat', { parentElement: foreignMsg })
    const r5 = collectWorkspaceContext({ sessionId: 'bot-pub:part2', roster, ui: { details: null } })
    assert.equal(r5, null)

    // 6. Own desktop chat pane (including rolled-over part1 message while targeting part2) -> selection CAPTURED
    //    even while right panel is showing another Bot (panelMatchesTarget = false suppresses panel fields only).
    const ownChat = makeEl({ classes: ['dsb-chat'], attrs: { 'data-bt-session': 'bot-pub:part2' } })
    const ownMsg = makeEl({ attrs: { 'data-bt-message-session': 'bot-pub:part1' }, parent: ownChat })
    setSel('TypeError: undefined', { parentElement: ownMsg })
    const r6 = collectWorkspaceContext({
      sessionId: 'bot-pub:part2',
      roster,
      ui: { details: 'bot-priv', view: 'workspace', rightPanel: { tab: 'preview:1', previews: { 'preview:1': { path: '/work/private-vault/a.txt', botId: 'bot-priv' } } } },
    })
    assert.equal(r6?.filePath, undefined)
    assert.equal(r6?.selection, 'TypeError: undefined')

    // 7. DSH Web plugin [data-bt-slot="main.conversation"] resolves owner via .bt-head[data-bt-session].
    const dshConvForeign = makeEl({ attrs: { 'data-bt-slot': 'main.conversation' } })
    makeEl({ classes: ['bt-head'], attrs: { 'data-bt-session': 'bot-priv:part1' }, parent: dshConvForeign })
    const dshForeignBody = makeEl({ parent: dshConvForeign })
    setSel('foreign dsh message', { parentElement: dshForeignBody })
    assert.equal(collectWorkspaceContext({ sessionId: 'bot-pub:part2', roster, ui: { details: null } }), null)

    const dshConvOwn = makeEl({ attrs: { 'data-bt-slot': 'main.conversation' } })
    makeEl({ classes: ['bt-head'], attrs: { 'data-bt-session': 'bot-pub:part2' }, parent: dshConvOwn })
    const dshOwnBody = makeEl({ parent: dshConvOwn })
    setSel('own dsh message', { parentElement: dshOwnBody })
    assert.equal(collectWorkspaceContext({ sessionId: 'bot-pub:part2', roster, ui: { details: null } })?.selection, 'own dsh message')

    // 8. Settings dialog, sidebar, secret span, unowned div, and cross-region drag -> ALL BLOCKED.
    const dialog = makeEl({ attrs: { role: 'dialog' } })
    setSel('sk-live-secret-api-key', { parentElement: makeEl({ parent: dialog }) })
    assert.equal(collectWorkspaceContext({ sessionId: 'bot-pub:part2', roster, ui: { details: null } }), null)

    const sidebar = makeEl({ classes: ['bt-side'] })
    setSel('Secret Bot preview', { parentElement: makeEl({ parent: sidebar }) })
    assert.equal(collectWorkspaceContext({ sessionId: 'bot-pub:part2', roster, ui: { details: null } }), null)

    const secretSpan = makeEl({ classes: ['dsb-secret'], parent: ownMsg })
    setSel('ghp_secretToken1234', { parentElement: secretSpan })
    assert.equal(collectWorkspaceContext({ sessionId: 'bot-pub:part2', roster, ui: { details: null } }), null)

    const unownedDiv = makeEl({ tag: 'div' })
    setSel('random page chrome', { parentElement: unownedDiv })
    assert.equal(collectWorkspaceContext({ sessionId: 'bot-pub:part2', roster, ui: { details: null } }), null)

    // Cross-region selection (anchor in own chat, focus in sidebar) -> BLOCKED.
    setSel('spanning selection', { parentElement: ownMsg }, { parentElement: sidebar })
    assert.equal(collectWorkspaceContext({ sessionId: 'bot-pub:part2', roster, ui: { details: null } }), null)
  } finally {
    globalThis.window = prevWin
  }
})

test('R2 P2: stopPlayback() does not overwrite lastSpokeAt past utteranceStart while cloud TTS is loading, preserving ECHO_TAIL_MS', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevAudioCtx = globalThis.AudioContext
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  const prevPerfNow = performance.now
  delete globalThis.dsBotApp

  let audioCallback = null
  const track = { enabled: true, stop() {} }
  Object.defineProperty(globalThis, 'navigator', {
    value: { language: 'en-US', mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) } },
    configurable: true,
  })
  globalThis.AudioContext = class FakeAudioCtx {
    constructor() { this.sampleRate = 16000; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() {
      const node = { connect() {}, disconnect() {} }
      Object.defineProperty(node, 'onaudioprocess', {
        set(fn) { audioCallback = fn },
        get() { return audioCallback },
      })
      return node
    }
    close() { return Promise.resolve() }
  }
  globalThis.window = { AudioContext: globalThis.AudioContext }
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  let fakeNow = 50_000
  let driftOnRead = 0
  performance.now = () => {
    const val = fakeNow + driftOnRead
    if (driftOnRead > 0) driftOnRead += 1
    return val
  }

  try {
    const streamListeners = new Set()
    const sent = []
    let nextTranscript = ''
    let synthCount = 0
    let resolvePendingSynth = null

    const session = createCascadeLiveSession({
      sessionId: 'b-r2p2',
      actions: {
        speech: () => ({
          catalog: async () => ({
            ok: true,
            value: {
              selection: { mode: 'auto', providerId: 'local' },
              providers: [{ id: 'local', preparation: { phase: 'ready' } }],
              maxDurationSeconds: 60,
            },
          }),
          transcribe: async () => ({ ok: true, value: { text: nextTranscript } }),
        }),
        send: async (_sid, text) => { sent.push(text) },
        synthesizeSpeech: () => {
          synthCount += 1
          if (synthCount === 1) return Promise.resolve(clip())
          return new Promise((resolve) => { resolvePendingSynth = () => resolve(clip()) })
        },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella', asr: false } }),
      getRunning: () => false,
    })
    const emit = (ev, data) => { for (const fn of streamListeners) fn(ev, data) }
    await session.start()
    await tick()
    assert.ok(audioCallback, 'audio capture callback registered')

    const pushFrame = (amp) => {
      const buf = new Float32Array(1024).fill(amp)
      audioCallback({ inputBuffer: { getChannelData: () => buf } })
    }

    // 1. Play and finish Turn 1 cloud TTS at t = 50_000 -> phase returns to 'listening', lastSpokeAt = 50_000.
    emit('message', { sessionId: 'b-r2p2', item: { kind: 'bot', seq: 1, text: 'The release build passed cleanly.' } })
    await tick()
    assert.equal(FakeAudio.all.length, 1)
    FakeAudio.all[0].end()
    await tick()

    // 2. At t = 50_150, Turn 2 enters cloud TTS 'loading' (unresolved synthesizeSpeech; isBusy()=true, isPlaying()=false).
    fakeNow = 50_150
    emit('message', { sessionId: 'b-r2p2', item: { kind: 'bot', seq: 2, text: 'Checking next step now.' } })
    await tick()
    assert.equal(synthCount, 2)
    assert.equal(FakeAudio.all.length, 1, 'Turn 2 is still in cloud TTS loading, not playing yet')

    // 3. At t = 50_300 (300ms after Turn 1 ended, within ECHO_TAIL_MS=1000), VAD triggers while
    //    performance.now() drifts forward (+1ms per call) between stepVad and stopPlayback.
    //    Echo tail of Turn 1 MUST still be dropped!
    nextTranscript = 'release build passed cleanly'
    fakeNow = 50_300
    driftOnRead = 1
    for (let i = 0; i < 6; i += 1) { fakeNow += 40; pushFrame(0.25) }
    driftOnRead = 0
    for (let i = 0; i < 25; i += 1) { fakeNow += 80; pushFrame(0.001) }
    await tick()
    await tick()
    assert.equal(sent.length, 0, 'Turn 1 echo tail during Turn 2 cloud TTS loading must be dropped by ECHO_TAIL_MS')

    // 4. Distinct user speech in the same flow passes through normally.
    resolvePendingSynth?.()
    nextTranscript = 'Deploy to staging now'
    fakeNow += 200
    for (let i = 0; i < 6; i += 1) { fakeNow += 40; pushFrame(0.25) }
    for (let i = 0; i < 25; i += 1) { fakeNow += 80; pushFrame(0.001) }
    await tick()
    await tick()
    assert.deepEqual(sent, ['Deploy to staging now'])

    session.stop()
  } finally {
    performance.now = prevPerfNow
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.AudioContext = prevAudioCtx
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('R3 P1-1: collectWorkspaceContext rejects range selections spanning inline .dsb-secret or blocked descendants while allowing non-intersecting siblings', () => {
  const matchesSimple = (el, rawSel) => {
    const sel = rawSel.trim()
    if (!sel) return false
    const tokens = sel.match(/(?:^[a-zA-Z0-9-]+|\.[a-zA-Z0-9_-]+|\[[^\]]+\])/g)
    if (!tokens || tokens.join('') !== sel) return false
    for (const tok of tokens) {
      if (tok.startsWith('.')) {
        if (!el.classes.has(tok.slice(1))) return false
      } else if (tok.startsWith('[')) {
        const inner = tok.slice(1, -1)
        const eq = inner.indexOf('=')
        if (eq === -1) {
          if (!(inner in el.attrs) || el.attrs[inner] === null || el.attrs[inner] === undefined) return false
        } else {
          const k = inner.slice(0, eq)
          const v = inner.slice(eq + 1).replace(/^["']|["']$/g, '')
          if (el.attrs[k] !== v) return false
        }
      } else if (el.tag !== tok.toLowerCase()) {
        return false
      }
    }
    return true
  }
  const makeEl = ({ tag = 'div', classes = [], attrs = {}, parent = null } = {}) => {
    const el = {
      tag: tag.toLowerCase(),
      classes: new Set(classes),
      attrs: { ...attrs },
      parentElement: parent,
      children: [],
      getAttribute(name) { return name in this.attrs ? this.attrs[name] : null },
      closest(selector) {
        const parts = selector.split(',')
        let cur = this
        while (cur) {
          if (parts.some(p => matchesSimple(cur, p))) return cur
          cur = cur.parentElement
        }
        return null
      },
      querySelector(selector) {
        const parts = selector.split(',')
        const stack = [...this.children]
        while (stack.length > 0) {
          const node = stack.shift()
          if (parts.some(p => matchesSimple(node, p))) return node
          stack.push(...node.children)
        }
        return null
      },
      querySelectorAll(selector) {
        const parts = selector.split(',')
        const out = []
        const stack = [...this.children]
        while (stack.length > 0) {
          const node = stack.shift()
          if (parts.some(p => matchesSimple(node, p))) out.push(node)
          stack.push(...node.children)
        }
        return out
      },
    }
    if (parent) parent.children.push(el)
    return el
  }

  const roster = {
    bots: [
      { id: 'bot-pub', name: 'Public', sessionId: 'bot-pub:part1', parts: ['bot-pub:part1'], private: false, workDir: '/work/public' },
      { id: 'bot-priv', name: 'Secret', sessionId: 'bot-priv:part1', parts: ['bot-priv:part1'], private: true, workDir: '/work/private' },
    ],
    byId: {},
  }
  for (const b of roster.bots) {
    roster.byId[b.id] = b
    for (const p of b.parts) roster.byId[p] = b
  }

  const ownChat = makeEl({ classes: ['dsb-chat'], attrs: { 'data-bt-session': 'bot-pub:part1' } })
  const ownMsg = makeEl({ attrs: { 'data-bt-message-session': 'bot-pub:part1' }, parent: ownChat })
  const ubody = makeEl({ classes: ['bt-ubody'], parent: ownMsg })
  const secretSpan = makeEl({ tag: 'span', classes: ['dsb-secret', 'is-revealed'], parent: ubody })
  const ariaHiddenSpan = makeEl({ tag: 'span', attrs: { 'aria-hidden': 'true' }, parent: ubody })
  const beforeText = { parentElement: ubody }
  const afterText = { parentElement: ubody }

  const prevWin = globalThis.window
  let curSel = null
  globalThis.window = { getSelection: () => curSel }

  try {
    // 1. Sentence selection spanning inline revealed .dsb-secret (anchor & focus on surrounding text nodes inside .bt-ubody) -> REJECTED.
    curSel = {
      isCollapsed: false,
      anchorNode: beforeText,
      focusNode: afterText,
      rangeCount: 1,
      getRangeAt: () => ({
        startContainer: beforeText,
        endContainer: afterText,
        commonAncestorContainer: ubody,
        intersectsNode: node => node === secretSpan,
      }),
      toString: () => 'Use key sk-live-secret-1234 to connect',
    }
    assert.equal(collectWorkspaceContext({ sessionId: 'bot-pub:part1', roster, ui: { details: null } }), null)

    // 2. Selection spanning an [aria-hidden="true"] descendant inside .bt-ubody -> REJECTED.
    curSel = {
      isCollapsed: false,
      anchorNode: beforeText,
      focusNode: afterText,
      rangeCount: 1,
      getRangeAt: () => ({
        startContainer: beforeText,
        endContainer: afterText,
        commonAncestorContainer: ubody,
        intersectsNode: node => node === ariaHiddenSpan,
      }),
      toString: () => 'Text spanning hidden decorative node',
    }
    assert.equal(collectWorkspaceContext({ sessionId: 'bot-pub:part1', roster, ui: { details: null } }), null)

    // 3. Partial DOM without intersectsNode: cloneContents() catches the spanned .dsb-secret -> REJECTED.
    const clonedFragWithSecret = makeEl({ tag: 'div' })
    makeEl({ tag: 'span', classes: ['dsb-secret'], parent: clonedFragWithSecret })
    curSel = {
      isCollapsed: false,
      anchorNode: beforeText,
      focusNode: afterText,
      rangeCount: 1,
      getRangeAt: () => ({
        startContainer: beforeText,
        endContainer: afterText,
        commonAncestorContainer: ubody,
        cloneContents: () => clonedFragWithSecret,
      }),
      toString: () => 'Use key sk-live-secret-1234 to connect',
    }
    assert.equal(collectWorkspaceContext({ sessionId: 'bot-pub:part1', roster, ui: { details: null } }), null)

    // 4. Normal selection NEXT TO (NOT intersecting) .dsb-secret inside the same .bt-ubody -> ALLOWED!
    const cleanFrag = makeEl({ tag: 'div' })
    curSel = {
      isCollapsed: false,
      anchorNode: beforeText,
      focusNode: beforeText,
      rangeCount: 1,
      getRangeAt: () => ({
        startContainer: beforeText,
        endContainer: beforeText,
        commonAncestorContainer: ubody,
        intersectsNode: () => false,
        cloneContents: () => cleanFrag,
      }),
      toString: () => 'Error: connection refused',
    }
    assert.equal(
      collectWorkspaceContext({ sessionId: 'bot-pub:part1', roster, ui: { details: null } })?.selection,
      'Error: connection refused',
    )

    // 5. Partial DOM with cloneContents() only (no intersectsNode) and non-intersecting selection -> ALLOWED!
    curSel = {
      isCollapsed: false,
      anchorNode: beforeText,
      focusNode: beforeText,
      rangeCount: 1,
      getRangeAt: () => ({
        startContainer: beforeText,
        endContainer: beforeText,
        commonAncestorContainer: ubody,
        cloneContents: () => cleanFrag,
      }),
      toString: () => 'Error: connection refused',
    }
    assert.equal(
      collectWorkspaceContext({ sessionId: 'bot-pub:part1', roster, ui: { details: null } })?.selection,
      'Error: connection refused',
    )

    // 6. Multi-range selection where range 0 is own chat and range 1 is foreign Bot chat -> REJECTED.
    const foreignChat = makeEl({ classes: ['dsb-chat'], attrs: { 'data-bt-session': 'bot-priv:part1' } })
    const foreignText = { parentElement: makeEl({ attrs: { 'data-bt-message-session': 'bot-priv:part1' }, parent: foreignChat }) }
    curSel = {
      isCollapsed: false,
      anchorNode: beforeText,
      focusNode: beforeText,
      rangeCount: 2,
      getRangeAt: i => (i === 0
        ? { startContainer: beforeText, endContainer: beforeText, commonAncestorContainer: ubody, intersectsNode: () => false }
        : { startContainer: foreignText, endContainer: foreignText, commonAncestorContainer: foreignChat, intersectsNode: () => false }),
      toString: () => 'Public text + Private secret',
    }
    assert.equal(collectWorkspaceContext({ sessionId: 'bot-pub:part1', roster, ui: { details: null } }), null)
  } finally {
    globalThis.window = prevWin
  }
})

test('R3 P2: Cascade syncRunning(false) keeps zero-text interrupted silence intact until settled message, new user message, or fresh attemptId', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const recognizers = []
  class FakeRecognition {
    constructor() { recognizers.push(this) }
    start() {} stop() {} abort() {}
  }
  globalThis.window = { SpeechRecognition: FakeRecognition }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  const makeHarness = async (sid) => {
    const streamListeners = new Set()
    const spoken = []
    const recBefore = recognizers.length
    const session = createCascadeLiveSession({
      sessionId: sid,
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => false,
    })
    const emit = (ev, data) => { for (const fn of streamListeners) fn(ev, data) }
    await session.start()
    const rec = recognizers[recBefore]
    const speakUser = async (text) => {
      rec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: text } }] })
      await tick()
    }
    return { session, emit, spoken, speakUser }
  }

  try {
    // 1. Explicit interrupt() on zero-text stream -> stream end -> syncRunning(false) ->
    //    trailing settled message of interrupted attempt MUST be swallowed.
    {
      const { session, emit, spoken } = await makeHarness('b-r3-int')
      session.syncRunning(true)
      emit('stream', { sessionId: 'b-r3-int', attemptId: 'z1', phase: 'start' })
      session.interrupt()
      emit('stream', { sessionId: 'b-r3-int', attemptId: 'z1', phase: 'end' })
      session.syncRunning(false)
      emit('message', { sessionId: 'b-r3-int', item: { kind: 'bot', seq: 11, text: 'Stale interrupted reply.' } })
      await tick()
      assert.deepEqual(spoken, [], 'trailing settled message after syncRunning(false) must be swallowed')
      session.stop()
    }

    // 2. Steered zero-text stream -> stream end sets pendingZeroTextSilence -> syncRunning(false)
    //    fires BEFORE stale settled message -> stale settled message MUST still be swallowed.
    {
      const { session, emit, spoken, speakUser } = await makeHarness('b-r3-steer')
      session.syncRunning(true)
      emit('stream', { sessionId: 'b-r3-steer', attemptId: 'A', phase: 'start' })
      await speakUser('Stop that')
      emit('stream', { sessionId: 'b-r3-steer', attemptId: 'A', phase: 'end' })
      session.syncRunning(false)
      emit('message', { sessionId: 'b-r3-steer', item: { kind: 'bot', seq: 21, text: 'Stale steered reply A.' } })
      await tick()
      assert.deepEqual(spoken, [], 'pendingZeroTextSilence must survive syncRunning(false) until settled A arrives')
      // Fresh attempt B speaks cleanly afterward.
      emit('stream', { sessionId: 'b-r3-steer', attemptId: 'B', phase: 'start' })
      emit('message', { sessionId: 'b-r3-steer', item: { kind: 'bot', seq: 22, text: 'Fresh reply B.' } })
      await tick()
      assert.deepEqual(spoken, ['Fresh reply B.'])
      session.stop()
    }

    // 3. Interrupted zero-text stream that never emits a settled message -> syncRunning(false) ->
    //    later new user message clears silence latch so subsequent non-streamed reply speaks.
    {
      const { session, emit, spoken } = await makeHarness('b-r3-usr')
      session.syncRunning(true)
      emit('stream', { sessionId: 'b-r3-usr', attemptId: 'z2', phase: 'start' })
      session.interrupt()
      emit('stream', { sessionId: 'b-r3-usr', attemptId: 'z2', phase: 'end' })
      session.syncRunning(false)
      emit('message', { sessionId: 'b-r3-usr', item: { kind: 'user', seq: 30, text: 'New question' } })
      emit('message', { sessionId: 'b-r3-usr', item: { kind: 'bot', seq: 31, text: 'New non-streamed answer.' } })
      await tick()
      assert.deepEqual(spoken, ['New non-streamed answer.'])
      session.stop()
    }

    // 4. Interrupted zero-text stream that never emits a settled message -> syncRunning(false) ->
    //    fresh stream-start(B) clears silence latch so B speaks cleanly.
    {
      const { session, emit, spoken } = await makeHarness('b-r3-att')
      session.syncRunning(true)
      emit('stream', { sessionId: 'b-r3-att', attemptId: 'z3', phase: 'start' })
      session.interrupt()
      emit('stream', { sessionId: 'b-r3-att', attemptId: 'z3', phase: 'end' })
      session.syncRunning(false)
      emit('stream', { sessionId: 'b-r3-att', attemptId: 'B', phase: 'start' })
      emit('message', { sessionId: 'b-r3-att', item: { kind: 'bot', seq: 41, text: 'Fresh streamed attempt B.' } })
      await tick()
      assert.deepEqual(spoken, ['Fresh streamed attempt B.'])
      session.stop()
    }

    // 5. Interrupted stream WITH cover text -> syncRunning(false) clears replySilenced while
    //    silencedCoverText still swallows the trailing covered reply.
    {
      const { session, emit, spoken } = await makeHarness('b-r3-cov')
      session.syncRunning(true)
      emit('stream', { sessionId: 'b-r3-cov', attemptId: 'c1', phase: 'start' })
      emit('stream', { sessionId: 'b-r3-cov', attemptId: 'c1', text: 'This partial sentence was already started.' })
      await tick()
      spoken.length = 0
      session.interrupt()
      emit('stream', { sessionId: 'b-r3-cov', attemptId: 'c1', phase: 'end' })
      session.syncRunning(false)
      emit('message', { sessionId: 'b-r3-cov', item: { kind: 'bot', seq: 51, text: 'This partial sentence was already started. And finished.' } })
      await tick()
      assert.deepEqual(spoken, [], 'trailing covered reply must still be swallowed via silencedCoverText')
      session.stop()
    }

    // 6. Devin R3 P1: stream-start(A) -> submitSpoken(steer) -> stream-end(A) -> user-message(steer) -> settled-message(A)
    //    swallows stale A and speaks B via ALL 3 correlation paths (feed-stamped attemptId, seq causality, and retired (turn, step)).
    {
      // 6a. Via feed.js / client/index.js correlated attemptId on settled bot item:
      const { session, emit, spoken, speakUser } = await makeHarness('b-r3-race-att')
      emit('stream', { sessionId: 'b-r3-race-att', attemptId: 'A', phase: 'start' })
      await speakUser('Switch to plan B')
      emit('stream', { sessionId: 'b-r3-race-att', attemptId: 'A', phase: 'end' })
      emit('message', { sessionId: 'b-r3-race-att', item: { kind: 'user', seq: 100, text: 'Switch to plan B' } })
      emit('message', { sessionId: 'b-r3-race-att', item: { kind: 'bot', seq: 101, attemptId: 'A', text: 'Stale reply A.' } })
      await tick()
      assert.deepEqual(spoken, [], 'stale A carrying correlated attemptId must be swallowed after steer user/message')
      emit('stream', { sessionId: 'b-r3-race-att', attemptId: 'B', phase: 'start' })
      emit('message', { sessionId: 'b-r3-race-att', item: { kind: 'bot', seq: 102, attemptId: 'B', text: 'Fresh plan B.' } })
      await tick()
      assert.deepEqual(spoken, ['Fresh plan B.'])
      session.stop()
    }
    {
      // 6b. Via seq causality (msgSeq < lastUserMessageSeq) when settled A lacks attemptId:
      const { session, emit, spoken, speakUser } = await makeHarness('b-r3-race-seq')
      emit('stream', { sessionId: 'b-r3-race-seq', attemptId: 'A', phase: 'start' })
      await speakUser('Switch to plan B')
      emit('stream', { sessionId: 'b-r3-race-seq', attemptId: 'A', phase: 'end' })
      emit('message', { sessionId: 'b-r3-race-seq', item: { kind: 'user', seq: 100, text: 'Switch to plan B' } })
      emit('message', { sessionId: 'b-r3-race-seq', item: { kind: 'bot', seq: 99, text: 'Out-of-order stale reply A.' } })
      await tick()
      assert.deepEqual(spoken, [], 'stale A with seq < lastUserMessageSeq must be swallowed')
      emit('message', { sessionId: 'b-r3-race-seq', item: { kind: 'bot', seq: 101, text: 'Post-steer reply B.' } })
      await tick()
      assert.deepEqual(spoken, ['Post-steer reply B.'])
      session.stop()
    }
    {
      // 6c. Via retired (turn, step) correlation when settled A lacks attemptId and arrives after steer user/message:
      const { session, emit, spoken, speakUser } = await makeHarness('b-r3-race-turn')
      emit('stream', { sessionId: 'b-r3-race-turn', attemptId: 'A', phase: 'start', turn: 5, step: 1 })
      await speakUser('Switch to plan B')
      emit('stream', { sessionId: 'b-r3-race-turn', attemptId: 'A', phase: 'end', turn: 5, step: 1 })
      emit('message', { sessionId: 'b-r3-race-turn', item: { kind: 'user', seq: 200, turn: 5, text: 'Switch to plan B' } })
      emit('message', { sessionId: 'b-r3-race-turn', item: { kind: 'bot', seq: 201, turn: 5, step: 1, text: 'Stale step-1 reply A.' } })
      await tick()
      assert.deepEqual(spoken, [], 'stale A matching retired (turn, step) must be swallowed')
      emit('message', { sessionId: 'b-r3-race-turn', item: { kind: 'bot', seq: 202, turn: 5, step: 2, text: 'Post-steer step-2 reply B.' } })
      await tick()
      assert.deepEqual(spoken, ['Post-steer step-2 reply B.'])
      session.stop()
    }
    {
      // 6d. End-to-end host feed.js -> Cascade Live: feed correlates attemptId across steer user/message race.
      const home = mkdtempSync(join(tmpdir(), 'ds-bot-live-r3-'))
      const team = {
        version: 1,
        mainBotIds: ['m1'],
        revision: 1,
        bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1 } },
        rooms: {},
        exchanges: [],
        exchangeTurns: {},
        questions: {},
      }
      writeFileSync(join(home, 'state.json'), JSON.stringify(team))
      const ctx = fakeContext()
      const routes = {}
      const origReg = ctx.connection.fetch.register
      ctx.connection.fetch.register = (options) => { routes[options.path] = options; return origReg(options) }
      const rt = apply(ctx, { home })
      try {
        await routes['/api/bot'].fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint: 'state', payload: {} }) }))
        const spoken = []
        const recBefore = recognizers.length
        const session = createCascadeLiveSession({
          sessionId: 'm1',
          actions: {
            send: async () => {},
            synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
            watchStream: (_sid, fn) => rt.subscribeFeed((ev, data) => { if (data?.sessionId === 'm1') fn(ev, data) }),
          },
          getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
          getRunning: () => true,
        })
        await session.start()
        const rec = recognizers[recBefore]
        const emitFeedStream = (frame) => {
          for (const listener of ctx.listeners.get('agent/assistant-stream') ?? []) {
            if (listener.length < 2) listener({ agent: { id: 'm1' }, frame })
          }
        }
        const onSessionEvent = (ctx.listeners.get('session/event') ?? []).find(fn => String(fn).includes("publish('message'"))
        assert.ok(onSessionEvent, 'feed.js session/event listener registered')

        emitFeedStream({ type: 'start', attemptId: 'e2e-A', turn: 1, step: 1 })
        rec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Switch to B' } }] })
        await tick()
        emitFeedStream({ type: 'end', attemptId: 'e2e-A', outcome: { kind: 'committed', eventType: 'assistant/message', seq: 50 } })
        onSessionEvent({ id: 'm1' }, { type: 'user/message', seq: 51, time: 100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Switch to B' }] } })
        onSessionEvent({ id: 'm1' }, { type: 'assistant/message', seq: 50, time: 101, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Stale reply from A.' }] } } })
        await tick()
        assert.deepEqual(spoken, [], 'end-to-end feed.js -> Cascade must swallow stale A after steer user/message commit')

        emitFeedStream({ type: 'start', attemptId: 'e2e-B', turn: 1, step: 2 })
        emitFeedStream({ type: 'end', attemptId: 'e2e-B', outcome: { kind: 'committed', eventType: 'assistant/message', seq: 52 } })
        onSessionEvent({ id: 'm1' }, { type: 'assistant/message', seq: 52, time: 102, data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: 'Fresh reply from B.' }] } } })
        await tick()
        assert.deepEqual(spoken, ['Fresh reply from B.'])
        session.stop()
      } finally {
        await ctx.dispose()
        rmSync(home, { recursive: true, force: true, maxRetries: 5 })
      }
    }
    {
      // 7. R4 P2-A: feed.js forwards turn/step on stream start/end, feeding Cascade retiredTurnMatch even without item.attemptId.
      const home = mkdtempSync(join(tmpdir(), 'ds-bot-live-r4-turn-'))
      const team = {
        version: 1,
        mainBotIds: ['m1'],
        revision: 1,
        bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1 } },
        rooms: {},
        exchanges: [],
        exchangeTurns: {},
        questions: {},
      }
      writeFileSync(join(home, 'state.json'), JSON.stringify(team))
      const ctx = fakeContext()
      const routes = {}
      const origReg = ctx.connection.fetch.register
      ctx.connection.fetch.register = (options) => { routes[options.path] = options; return origReg(options) }
      const rt = apply(ctx, { home })
      try {
        await routes['/api/bot'].fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint: 'state', payload: {} }) }))
        const spoken = []
        const recBefore = recognizers.length
        const session = createCascadeLiveSession({
          sessionId: 'm1',
          actions: {
            send: async () => {},
            synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
            watchStream: (_sid, fn) => rt.subscribeFeed((ev, data) => {
              if (data?.sessionId !== 'm1') return
              // Strip attemptId from settled message to prove feed.js stream turn/step alone triggers retiredTurnMatch!
              if (ev === 'message' && data.item?.kind === 'bot') {
                const { attemptId: _omit, ...rest } = data.item
                fn(ev, { ...data, item: rest })
                return
              }
              fn(ev, data)
            }),
          },
          getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
          getRunning: () => true,
        })
        await session.start()
        const rec = recognizers[recBefore]
        const emitFeedStream = (frame) => {
          for (const listener of ctx.listeners.get('agent/assistant-stream') ?? []) {
            if (listener.length < 2) listener({ agent: { id: 'm1' }, frame })
          }
        }
        const onSessionEvent = (ctx.listeners.get('session/event') ?? []).find(fn => String(fn).includes("publish('message'"))
        emitFeedStream({ type: 'start', attemptId: 'turn-A', turn: 7, step: 1 })
        rec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Switch to B' } }] })
        await tick()
        emitFeedStream({ type: 'end', attemptId: 'turn-A' })
        onSessionEvent({ id: 'm1' }, { type: 'user/message', seq: 70, time: 100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Switch to B' }] } })
        onSessionEvent({ id: 'm1' }, { type: 'assistant/message', seq: 71, time: 101, data: { turn: 7, step: 1, message: { content: [{ type: 'text', text: 'Stale step-1 A.' }] } } })
        await tick()
        assert.deepEqual(spoken, [], 'feed.js stream turn/step must feed Cascade retiredTurnMatch')

        onSessionEvent({ id: 'm1' }, { type: 'assistant/message', seq: 72, time: 102, data: { turn: 7, step: 2, message: { content: [{ type: 'text', text: 'Fresh step-2 B.' }] } } })
        await tick()
        assert.deepEqual(spoken, ['Fresh step-2 B.'])
        session.stop()
      } finally {
        await ctx.dispose()
        rmSync(home, { recursive: true, force: true, maxRetries: 5 })
      }
    }
    {
      // 8. R4 P2-B: pendingZeroTextSilence armed by stream-end(a1) AFTER user/message(seq: 300)
      //    must NOT swallow a subsequent non-streamed Turn 2 bot reply (seq: 301 > 300),
      //    while Turn 1's own earlier user/message(seq: 10) must NOT prematurely unsilence Turn 1's seq: 11.
      const { session, emit, spoken, speakUser } = await makeHarness('b-r4-zts')
      emit('message', { sessionId: 'b-r4-zts', item: { kind: 'user', seq: 10, text: 'Turn 1 prompt' } })
      emit('stream', { sessionId: 'b-r4-zts', attemptId: 'a0', phase: 'start' })
      await speakUser('Interrupt Turn 1')
      emit('stream', { sessionId: 'b-r4-zts', attemptId: 'a0', phase: 'end' })
      // Before the new steer user/message commits, Turn 1's own settled reply (seq: 11 > 10) must STILL be swallowed!
      emit('message', { sessionId: 'b-r4-zts', item: { kind: 'bot', seq: 11, text: 'Stale Turn 1 before steer commit.' } })
      await tick()
      assert.deepEqual(spoken, [], 'Turn 1 user/message seq: 10 must not clear pendingZeroTextSilence for Turn 1 seq: 11')

      // Now test user/message(seq: 300) arriving BEFORE stream-end(a1, zero text):
      // an unattributed same-turn/turnless reply (seq: 301) MUST fail closed (feed.js strips
      // attemptId via afterUserMessage), while a provably newer Turn 2 reply (turn: 2) speaks cleanly!
      emit('stream', { sessionId: 'b-r4-zts', attemptId: 'a1', phase: 'start', turn: 1, step: 0 })
      await speakUser('Switch to non-streamed Turn 2')
      emit('message', { sessionId: 'b-r4-zts', item: { kind: 'user', seq: 300, text: 'Switch to non-streamed Turn 2' } })
      emit('stream', { sessionId: 'b-r4-zts', attemptId: 'a1', phase: 'end', turn: 1, step: 0 })
      emit('message', { sessionId: 'b-r4-zts', item: { kind: 'bot', seq: 301, turn: 2, step: 0, text: 'Non-streamed Turn 2 answer.' } })
      await tick()
      assert.deepEqual(spoken, ['Non-streamed Turn 2 answer.'], 'provably newer non-streamed Turn 2 after steer user/message must not be swallowed')
      session.stop()
    }
    {
      // 9. R5 P1: End-to-end host feed.js -> Cascade Live:
      //    (a) Same-turn mid-work steer after uncommitted stream end (failed/cancelled/aborted AND
      //        agent/status:'idle' dropWriting without outcome) followed by same-turn user/message +
      //        non-streamed same-turn assistant/message MUST NOT inherit retired attemptId and MUST be spoken.
      //    (b) Ended attempt WITH matching committedSeq === seq STILL resolves attemptId after user/message
      //        and is swallowed cleanly.
      const home = mkdtempSync(join(tmpdir(), 'ds-bot-live-r5-p1-'))
      const team = {
        version: 1,
        mainBotIds: ['m1'],
        revision: 1,
        bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1 } },
        rooms: {},
        exchanges: [],
        exchangeTurns: {},
        questions: {},
      }
      writeFileSync(join(home, 'state.json'), JSON.stringify(team))
      const ctx = fakeContext()
      const routes = {}
      const origReg = ctx.connection.fetch.register
      ctx.connection.fetch.register = (options) => { routes[options.path] = options; return origReg(options) }
      const rt = apply(ctx, { home })
      try {
        await routes['/api/bot'].fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint: 'state', payload: {} }) }))
        const spoken = []
        const seenBotItems = []
        const recBefore = recognizers.length
        const session = createCascadeLiveSession({
          sessionId: 'm1',
          actions: {
            send: async () => {},
            synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
            watchStream: (_sid, fn) => rt.subscribeFeed((ev, data) => {
              if (data?.sessionId !== 'm1') return
              if (ev === 'message' && data.item?.kind === 'bot') seenBotItems.push(data.item)
              fn(ev, data)
            }),
          },
          getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
          getRunning: () => true,
        })
        await session.start()
        const rec = recognizers[recBefore]
        const emitFeedStream = (frame) => {
          for (const listener of ctx.listeners.get('agent/assistant-stream') ?? []) {
            if (listener.length < 2) listener({ agent: { id: 'm1' }, frame })
          }
        }
        const emitIdle = () => {
          for (const listener of ctx.listeners.get('agent/status') ?? []) {
            if (listener.length < 2) listener({ agent: { id: 'm1' }, status: 'idle' })
          }
        }
        const onSessionEvent = (ctx.listeners.get('session/event') ?? []).find(fn => String(fn).includes("publish('message'"))

        // (a1) failed / cancelled / aborted stream end -> same-turn steer user/message -> same-turn non-streamed bot reply speaks!
        for (const [idx, kind] of ['failed', 'cancelled', 'aborted'].entries()) {
          const turn = 20 + idx
          const baseSeq = 200 + idx * 10
          emitFeedStream({ type: 'start', attemptId: `r5-${kind}`, turn, step: 1 })
          rec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: `Steer ${kind}` } }] })
          await tick()
          emitFeedStream({ type: 'end', attemptId: `r5-${kind}`, outcome: { kind } })
          onSessionEvent({ id: 'm1' }, { type: 'user/message', seq: baseSeq, time: baseSeq, data: { source: { kind: 'user' }, content: [{ type: 'text', text: `Steer ${kind}` }] } })
          onSessionEvent({ id: 'm1' }, { type: 'assistant/message', seq: baseSeq + 1, time: baseSeq + 1, data: { turn, step: 2, message: { content: [{ type: 'text', text: `Spoken after ${kind}.` }] } } })
          await tick()
          assert.equal(seenBotItems.at(-1)?.attemptId, undefined, `feed must not tag post-steer reply with ${kind} attemptId`)
          assert.equal(spoken.at(-1), `Spoken after ${kind}.`, `post-steer reply after ${kind} must be spoken`)
          FakeAudio.all.at(-1)?.end()
          await tick()
        }

        // (a2) dropWriting via agent/status:'idle' (no end outcome) -> same-turn user/message -> same-turn non-streamed bot reply speaks!
        emitFeedStream({ type: 'start', attemptId: 'r5-drop', turn: 30, step: 1 })
        rec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Steer after drop' } }] })
        await tick()
        emitIdle()
        onSessionEvent({ id: 'm1' }, { type: 'user/message', seq: 300, time: 300, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Steer after drop' }] } })
        onSessionEvent({ id: 'm1' }, { type: 'assistant/message', seq: 301, time: 301, data: { turn: 30, step: 2, message: { content: [{ type: 'text', text: 'Spoken after drop.' }] } } })
        await tick()
        assert.equal(seenBotItems.at(-1)?.attemptId, undefined, 'feed must not tag post-user same-turn reply after dropWriting')
        assert.equal(spoken.at(-1), 'Spoken after drop.', 'same-turn reply after dropWriting + user/message must be spoken')
        FakeAudio.all.at(-1)?.end()
        await tick()

        // (b) Ended attempt WITH matching committedSeq === seq STILL resolves attemptId after user/message and is swallowed!
        const spokenCountBeforeLate = spoken.length
        emitFeedStream({ type: 'start', attemptId: 'r5-late-commit', turn: 31, step: 1 })
        rec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Steer late commit' } }] })
        await tick()
        emitFeedStream({ type: 'end', attemptId: 'r5-late-commit', outcome: { kind: 'committed', eventType: 'assistant/message', seq: 310 } })
        onSessionEvent({ id: 'm1' }, { type: 'user/message', seq: 311, time: 311, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Steer late commit' }] } })
        onSessionEvent({ id: 'm1' }, { type: 'assistant/message', seq: 310, time: 312, data: { turn: 31, step: 1, message: { content: [{ type: 'text', text: 'Late committed stale reply.' }] } } })
        await tick()
        assert.equal(seenBotItems.at(-1)?.attemptId, 'r5-late-commit', 'matching committedSeq must still resolve attemptId after user/message')
        assert.equal(spoken.length, spokenCountBeforeLate, 'late committed stale reply must be swallowed by Cascade')

        // (c) R6 P1-1 end-to-end: overlapping active attempts A & B in feed.js -> A settles while B is active ->
        //     feed.js fails closed (attemptId: undefined, NOT B!), attaches turn/step, and Cascade swallows A while B speaks!
        const spokenBeforeOverlap = spoken.length
        emitFeedStream({ type: 'start', attemptId: 'r6-ov-a', turn: 32, step: 1 })
        rec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Steer overlap' } }] })
        await tick()
        emitFeedStream({ type: 'start', attemptId: 'r6-ov-b', turn: 32, step: 1 })
        onSessionEvent({ id: 'm1' }, { type: 'assistant/message', seq: 320, time: 320, data: { turn: 32, step: 1, message: { content: [{ type: 'text', text: 'Replaced overlap reply A.' }] } } })
        await tick()
        assert.equal(seenBotItems.at(-1)?.attemptId, undefined, 'overlapping compatible attempts must not misattribute A to B')
        assert.equal(seenBotItems.at(-1)?.step, 1, 'feed must attach step onto bot message for retiredTurnMatch')
        assert.equal(spoken.length, spokenBeforeOverlap, 'Cascade must swallow stale overlap reply A instead of speaking it as B')
        emitFeedStream({ type: 'end', attemptId: 'r6-ov-a', outcome: { kind: 'abandoned' } })
        emitFeedStream({ type: 'chunk', attemptId: 'r6-ov-b', chunk: { type: 'text-delta', text: 'Fresh overlap reply B.' } })
        emitFeedStream({ type: 'end', attemptId: 'r6-ov-b', outcome: { kind: 'committed', eventType: 'assistant/message', seq: 321 } })
        await tick()
        assert.equal(spoken.at(-1), 'Fresh overlap reply B.', 'new attempt B must still speak cleanly after A is swallowed')
        FakeAudio.all.at(-1)?.end()
        await tick()
        session.stop()
      } finally {
        await ctx.dispose()
        rmSync(home, { recursive: true, force: true, maxRetries: 5 })
      }
    }
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('R4 P1: collectWorkspaceContext fails closed on unattributed rightPanel previews for both filePath and DOM selection', () => {
  const roster = {
    bots: [
      { id: 'bot-pub', name: 'Public', sessionId: 'bot-pub', private: false, workDir: '/work/public' },
      { id: 'bot-priv', name: 'Private', sessionId: 'bot-priv', private: true, workDir: '/work/private' },
    ],
    byId: {
      'bot-pub': { id: 'bot-pub', name: 'Public', sessionId: 'bot-pub', private: false, workDir: '/work/public' },
      'bot-priv': { id: 'bot-priv', name: 'Private', sessionId: 'bot-priv', private: true, workDir: '/work/private' },
    },
  }
  const makeNode = (chain) => {
    const nodes = chain.map(item => ({ ...item, ref: { getAttribute: name => item.attrs?.[name] ?? null } }))
    const el = {
      getAttribute: name => nodes[0]?.attrs?.[name] ?? null,
      closest: (sel) => {
        const parts = sel.split(',').map(s => s.trim())
        for (const item of nodes) {
          if (parts.some(p => item.matches?.includes(p) || (p.startsWith('.') && item.classes?.includes(p.slice(1))))) {
            return item.ref
          }
        }
        return null
      },
    }
    return { parentElement: el }
  }
  const prevWin = globalThis.window
  const unownedPaneNode = makeNode([
    { classes: ['dsb-ws-pane'], matches: ['.dsb-ws-pane[data-preview-tab]'], attrs: { 'data-preview-tab': 'preview:/outside/external.md' } },
    { classes: ['dsb-ws-body'], attrs: { 'data-bt-session': 'bot-pub' } },
    { classes: ['bt-panel'], attrs: { 'data-bt-subject': 'bot-pub' } },
  ])
  globalThis.window = {
    getSelection: () => ({
      isCollapsed: false,
      anchorNode: unownedPaneNode,
      focusNode: unownedPaneNode,
      toString: () => 'Selected secret text from unowned outside preview',
    }),
  }
  try {
    // 1. Legacy unattributed preview entry (missing botId & sessionId) outside Private Bot's workDir ->
    //    MUST fail closed: omit BOTH filePath AND DOM selection!
    const unowned = collectWorkspaceContext({
      sessionId: 'bot-pub',
      roster,
      ui: {
        details: 'bot-pub',
        view: 'workspace',
        rightPanel: {
          tab: 'preview:/outside/external.md',
          previews: {
            'preview:/outside/external.md': { path: '/outside/external.md', line: 12 },
          },
        },
      },
      panelVisible: true,
    })
    assert.equal(unowned, null, 'unattributed preview must fail closed for both filePath and selection')

    // 2. Same preview pane when NOT in rightPanel.previews and lacking data-bt-session/data-bt-bot -> fail closed!
    const orphanPane = collectWorkspaceContext({
      sessionId: 'bot-pub',
      roster,
      ui: {
        details: 'bot-pub',
        view: 'workspace',
        rightPanel: { tab: 'files', previews: {} },
      },
      panelVisible: true,
    })
    assert.equal(orphanPane?.selection, undefined, 'unattributed preview DOM pane must not leak selection')

    // 3. Properly attributed preview owned by bot-pub succeeds for both filePath and selection.
    const ownedPaneNode = makeNode([
      { classes: ['dsb-ws-pane'], matches: ['.dsb-ws-pane[data-preview-tab]'], attrs: { 'data-preview-tab': 'preview:/outside/external.md', 'data-bt-session': 'bot-pub', 'data-bt-bot': 'bot-pub' } },
      { classes: ['dsb-ws-body'], attrs: { 'data-bt-session': 'bot-pub' } },
      { classes: ['bt-panel'], attrs: { 'data-bt-subject': 'bot-pub' } },
    ])
    globalThis.window = {
      getSelection: () => ({
        isCollapsed: false,
        anchorNode: ownedPaneNode,
        focusNode: ownedPaneNode,
        toString: () => 'Owned preview excerpt',
      }),
    }
    const owned = collectWorkspaceContext({
      sessionId: 'bot-pub',
      roster,
      ui: {
        details: 'bot-pub',
        view: 'workspace',
        rightPanel: {
          tab: 'preview:/outside/external.md',
          previews: {
            'preview:/outside/external.md': { path: '/outside/external.md', line: 12, sessionId: 'bot-pub', botId: 'bot-pub' },
          },
        },
      },
      panelVisible: true,
    })
    assert.equal(owned?.filePath, '/outside/external.md')
    assert.equal(owned?.selection, 'Owned preview excerpt')

    // 4. R6 P2-4: Desktop boolean ui.details === true (detailsId === null) derives panel owner
    //    from ui.rightPanel?.sessionId ?? ui.subject and fails closed on cross-Bot mismatch!
    const genericPanelNode = makeNode([
      { classes: ['dsb-files-view'] },
      { classes: ['bt-panel'] },
    ])
    globalThis.window = {
      getSelection: () => ({
        isCollapsed: false,
        anchorNode: genericPanelNode,
        focusNode: genericPanelNode,
        toString: () => 'Private Bot files tab snippet',
      }),
    }
    const crossByRpSession = collectWorkspaceContext({
      sessionId: 'bot-pub',
      roster,
      browserPages: { 'bot-pub': { url: 'https://pub.example', title: 'Pub' } },
      ui: {
        details: true,
        view: 'workspace',
        rightPanel: { tab: 'browser', sessionId: 'bot-priv' },
      },
      panelVisible: true,
    })
    assert.equal(crossByRpSession, null, 'ui.details===true with cross-Bot rightPanel.sessionId must fail closed for tab, browserUrl, and selection')

    const crossBySubject = collectWorkspaceContext({
      sessionId: 'bot-pub',
      roster,
      ui: {
        details: true,
        subject: 'bot-priv',
        view: 'workspace',
        rightPanel: { tab: 'files' },
      },
      panelVisible: true,
    })
    assert.equal(crossBySubject, null, 'ui.details===true with cross-Bot ui.subject must fail closed for tab and selection')

    const sameBySubject = collectWorkspaceContext({
      sessionId: 'bot-pub',
      roster,
      ui: {
        details: true,
        subject: 'bot-pub',
        view: 'workspace',
        rightPanel: { tab: 'files' },
      },
      panelVisible: true,
    })
    assert.equal(sameBySubject?.tab, 'files')
    assert.equal(sameBySubject?.selection, 'Private Bot files tab snippet')
  } finally {
    globalThis.window = prevWin
  }
})

test('R6 P1-2 & P2: zero-text steer silence survives steer user/message commit and echo rejection preserves active transcribing phase', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevAudioCtx = globalThis.AudioContext
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const recognizers = []
  class FakeRecognition {
    constructor() { recognizers.push(this) }
    start() {} stop() {} abort() {}
  }
  globalThis.window = { SpeechRecognition: FakeRecognition }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const streamListeners = new Set()
    const spoken = []
    const session = createCascadeLiveSession({
      sessionId: 'b-r6',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => true,
    })
    const emit = (ev, data) => { for (const fn of streamListeners) fn(ev, data) }
    await session.start()
    const rec = recognizers[0]

    // Case 1: Zero-text steered attempt A (turn 40, step 1) -> end(A) BEFORE user(seq: 400) ->
    //         unattributed stale bot message (seq: 401 > 400, turn: 40, NO step, NO attemptId)
    //         MUST stay silenced by pendingZeroTextSilence (NOT wiped by steer user/message!).
    emit('stream', { sessionId: 'b-r6', attemptId: 'r6-a1', phase: 'start', turn: 40, step: 1 })
    rec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Actually check staging' } }] })
    await tick()
    emit('stream', { sessionId: 'b-r6', attemptId: 'r6-a1', phase: 'end', turn: 40, step: 1 })
    emit('message', { sessionId: 'b-r6', item: { kind: 'user', seq: 400, text: 'Actually check staging' } })
    emit('message', { sessionId: 'b-r6', item: { kind: 'bot', seq: 401, turn: 40, text: 'Stale turn 40 answer without step.' } })
    await tick()
    assert.equal(spoken.length, 0, 'stale same-turn unattributed reply after steer user/message must be swallowed')
    // Genuine next-turn reply speaks cleanly afterward.
    emit('message', { sessionId: 'b-r6', item: { kind: 'bot', seq: 402, turn: 41, step: 1, text: 'Staging is healthy.' } })
    await tick()
    assert.deepEqual(spoken, ['Staging is healthy.'])
    FakeAudio.all.at(-1).end()
    await tick()

    // Case 2: Zero-text steered attempt A (turn 42, step 1) -> end(A) -> user(seq: 420) ->
    //         stale unattributed bot message with NO turn/step/attemptId (seq: 421) MUST fail closed!
    emit('stream', { sessionId: 'b-r6', attemptId: 'r6-a2', phase: 'start', turn: 42, step: 1 })
    rec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Switch to prod' } }] })
    await tick()
    emit('stream', { sessionId: 'b-r6', attemptId: 'r6-a2', phase: 'end', turn: 42, step: 1 })
    emit('message', { sessionId: 'b-r6', item: { kind: 'user', seq: 420, text: 'Switch to prod' } })
    emit('message', { sessionId: 'b-r6', item: { kind: 'bot', seq: 421, text: 'Unproven reply with no turn metadata.' } })
    await tick()
    assert.equal(spoken.length, 1, 'unattributed reply lacking turn metadata must fail closed after retired turned attempt')
    // New streaming attempt B unblocks and speaks cleanly.
    emit('stream', { sessionId: 'b-r6', attemptId: 'r6-b2', phase: 'start', turn: 43, step: 1 })
    emit('stream', { sessionId: 'b-r6', attemptId: 'r6-b2', text: 'Prod is ready.' })
    emit('stream', { sessionId: 'b-r6', attemptId: 'r6-b2', phase: 'end', turn: 43, step: 1 })
    await tick()
    assert.equal(spoken.at(-1), 'Prod is ready.')
    FakeAudio.all.at(-1).end()
    await tick()

    // Case 3: Zero-text steered attempt A (no turn metadata) -> end(A) -> user(NO seq) ->
    //         stale bot(NO seq, NO attemptId) MUST stay silenced (steer user/message without seq must not clear debt!).
    emit('stream', { sessionId: 'b-r6', attemptId: 'r6-a3', phase: 'start' })
    rec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Hold on' } }] })
    await tick()
    emit('stream', { sessionId: 'b-r6', attemptId: 'r6-a3', phase: 'end' })
    emit('message', { sessionId: 'b-r6', item: { kind: 'user', text: 'Hold on' } })
    emit('message', { sessionId: 'b-r6', item: { kind: 'bot', text: 'Stale reply without seq.' } })
    await tick()
    assert.equal(spoken.length, 2, 'stale reply without seq must stay silenced across seq-less steer user/message')
    emit('message', { sessionId: 'b-r6', item: { kind: 'bot', text: 'Fresh answer after silence consumed.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Fresh answer after silence consumed.')
    FakeAudio.all.at(-1).end()
    await tick()

    // Case 4: Zero-text steered attempt A (turn 44, step 1) -> end(A) -> user(seq: 440) ->
    //         provably newer non-streamed reply (turn 45, step 1) STILL speaks cleanly!
    emit('stream', { sessionId: 'b-r6', attemptId: 'r6-a4', phase: 'start', turn: 44, step: 1 })
    rec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Next question' } }] })
    await tick()
    emit('stream', { sessionId: 'b-r6', attemptId: 'r6-a4', phase: 'end', turn: 44, step: 1 })
    emit('message', { sessionId: 'b-r6', item: { kind: 'user', seq: 440, text: 'Next question' } })
    emit('message', { sessionId: 'b-r6', item: { kind: 'bot', seq: 441, turn: 45, step: 1, text: 'Turn forty five answer.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Turn forty five answer.')
    FakeAudio.all.at(-1).end()
    await tick()

    // Case 4b: Turn-bearing stream frame WITHOUT `step` (`retiredStep === null`) MUST fail closed
    //          for any unattributed same-turn message (even carrying `step: 1` with seq > steer),
    //          while a strictly newer turn (`turn: 47`) still speaks cleanly.
    const countBeforeNoStep = spoken.length
    emit('stream', { sessionId: 'b-r6', attemptId: 'r6-a4b', phase: 'start', turn: 46 })
    rec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Check logs instead' } }] })
    await tick()
    emit('stream', { sessionId: 'b-r6', attemptId: 'r6-a4b', phase: 'end', turn: 46 })
    emit('message', { sessionId: 'b-r6', item: { kind: 'user', seq: 460, text: 'Check logs instead' } })
    emit('message', { sessionId: 'b-r6', item: { kind: 'bot', seq: 461, turn: 46, step: 1, text: 'Ambiguous same-turn reply.' } })
    await tick()
    assert.equal(spoken.length, countBeforeNoStep, 'same-turn unattributed reply must fail closed when retiredStep is null')
    emit('message', { sessionId: 'b-r6', item: { kind: 'bot', seq: 462, turn: 47, step: 1, text: 'Logs look clean.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Logs look clean.')
    FakeAudio.all.at(-1).end()
    await tick()

    const countBeforeStepless = spoken.length
    emit('stream', { sessionId: 'b-r6', attemptId: 'r6-a4c', phase: 'start', turn: 47 })
    rec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Wait on that' } }] })
    await tick()
    emit('stream', { sessionId: 'b-r6', attemptId: 'r6-a4c', phase: 'end', turn: 47 })
    emit('message', { sessionId: 'b-r6', item: { kind: 'user', seq: 470, text: 'Wait on that' } })
    emit('message', { sessionId: 'b-r6', item: { kind: 'bot', seq: 471, turn: 47, text: 'Stepless same-turn reply.' } })
    await tick()
    assert.equal(spoken.length, countBeforeStepless, 'stepless same-turn unattributed reply must still fail closed')
    session.stop()

    // Case 5 (Antigravity P2): Echo rejection in submitSpoken must NOT drop 'transcribing'
    //         while a second recorded utterance is still transcribing (activeTranscribes.size > 1).
    let audioCb = null
    const track = { enabled: true, stop() {} }
    Object.defineProperty(globalThis, 'navigator', {
      value: { language: 'en-US', mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) } },
      configurable: true,
    })
    globalThis.AudioContext = class FakeAudioCtxEcho {
      constructor() { this.sampleRate = 16000; this.destination = {} }
      createMediaStreamSource() { return { connect() {}, disconnect() {} } }
      createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
      createScriptProcessor() {
        const node = { connect() {}, disconnect() {} }
        Object.defineProperty(node, 'onaudioprocess', { set(fn) { audioCb = fn }, get() { return audioCb } })
        return node
      }
      close() { return Promise.resolve() }
    }
    globalThis.window = { AudioContext: globalThis.AudioContext }
    let resolveU1, resolveU2
    let asrCount = 0
    const echoPhases = []
    const echoListeners = new Set()
    const echoSession = createCascadeLiveSession({
      sessionId: 'b-r6-echo',
      actions: {
        speech: () => ({
          catalog: async () => ({
            ok: true,
            value: {
              selection: { mode: 'auto', providerId: 'local' },
              providers: [{ id: 'local', preparation: { phase: 'ready' } }],
              maxDurationSeconds: 60,
            },
          }),
          transcribe: () => {
            asrCount += 1
            if (asrCount === 1) return new Promise(r => { resolveU1 = r })
            return new Promise(r => { resolveU2 = r })
          },
        }),
        send: async () => {},
        synthesizeSpeech: async () => clip(),
        watchStream: (_sid, fn) => { echoListeners.add(fn); return () => echoListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella', asr: false } }),
      getRunning: () => false,
      onState: p => echoPhases.push(p),
    })
    await echoSession.start()
    await tick()
    for (const fn of echoListeners) fn('message', { sessionId: 'b-r6-echo', item: { kind: 'bot', seq: 1, text: 'The deployment finished cleanly.' } })
    await tick()
    const pushEcho = (amp) => {
      const buf = new Float32Array(1024).fill(amp)
      audioCb({ inputBuffer: { getChannelData: () => buf } })
    }
    const prevPerf = performance.now
    let fakeNow = 20_000
    performance.now = () => fakeNow
    try {
      // U1 interrupts speaking (barge-in echo) -> enters transcribing (activeTranscribes size = 1).
      for (let i = 0; i < 6; i += 1) { fakeNow += 60; pushEcho(0.25) }
      for (let i = 0; i < 25; i += 1) { fakeNow += 80; pushEcho(0.001) }
      // U2 finishes recording before U1 resolves -> activeTranscribes size = 2, phase = 'transcribing'.
      for (let i = 0; i < 6; i += 1) { fakeNow += 60; pushEcho(0.25) }
      for (let i = 0; i < 25; i += 1) { fakeNow += 80; pushEcho(0.001) }
    } finally {
      performance.now = prevPerf
    }
    assert.equal(echoPhases.at(-1), 'transcribing')
    // U1 resolves with echo text while U2 is STILL transcribing -> phase MUST remain 'transcribing'!
    resolveU1({ ok: true, value: { text: 'deployment finished cleanly' } })
    await tick()
    await tick()
    assert.equal(echoPhases.at(-1), 'transcribing', 'echo rejection must keep transcribing phase while U2 is still in flight')
    resolveU2({ ok: true, value: { text: 'Open the report' } })
    await tick()
    await tick()
    assert.equal(echoPhases.at(-1), 'thinking')
    echoSession.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.AudioContext = prevAudioCtx
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('R6 P1-3: Gemini Live mute/suspend/interrupt during toolCall bridge or pre-first-frame window silences subsequent audio', async () => {
  setupAudioEnv()
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevAudioCtx = globalThis.AudioContext
  const prevWs = globalThis.WebSocket
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const track = { enabled: true, stop() {} }
  Object.defineProperty(globalThis, 'navigator', {
    value: { language: 'en-US', mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) } },
    configurable: true,
  })
  let startedSources = 0
  globalThis.AudioContext = class FakeAudioCtxGem {
    constructor() { this.sampleRate = 24000; this.currentTime = 0; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() { return { connect() {}, disconnect() {} } }
    createBuffer(_ch, len) { return { duration: len / 24000, copyToChannel() {} } }
    createBufferSource() { return { connect() {}, start() { startedSources += 1 }, stop() {} } }
    close() { return Promise.resolve() }
  }
  const sockets = []
  globalThis.WebSocket = class FakeWsGem {
    constructor() { this.readyState = 1; this.sent = []; sockets.push(this) }
    send(d) { this.sent.push(JSON.parse(d)) }
    close() { this.readyState = 3 }
  }
  globalThis.WebSocket.OPEN = 1
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    let resolveTool = null
    const captions = []
    const phases = []
    const session = createRealtimeLiveSession({
      provider: 'gemini',
      sessionId: 'b-gem-tool',
      actions: {
        createRealtimeSession: async () => ({ token: 'tok', wsUrl: 'wss://example.test/ws', instructions: 'hi' }),
        send: () => new Promise(r => { resolveTool = r }),
      },
      onState: p => phases.push(p),
      onCaption: c => captions.push(c),
    })
    const pending = session.start()
    await tick()
    sockets[0].onopen?.()
    await pending
    sockets[0].onmessage?.({ data: JSON.stringify({ setupComplete: {} }) })
    await tick()

    const pcmChunk = Buffer.from(new Int16Array([1000, -1000, 1000, -1000]).buffer).toString('base64')

    // (a) interrupt() DURING pending toolCall bridge latches silence across toolResponse -> post-tool modelTurn!
    sockets[0].onmessage?.({ data: JSON.stringify({ toolCall: { functionCalls: [{ id: 'tc-1', name: 'dispatch_work', args: { instruction: 'run tests' } }] } }) })
    await tick()
    assert.equal(phases.at(-1), 'thinking')
    session.interrupt()
    assert.equal(phases.at(-1), 'listening')
    resolveTool({ ok: true })
    await tick()
    await tick()
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'Post-tool suppressed', inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(startedSources, 0, 'interrupt during toolCall must silence post-tool audio')
    assert.equal(captions.length, 0, 'interrupt during toolCall must silence post-tool captions')
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()
    // Next turn plays normally.
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'Fresh turn 1', inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(startedSources, 1)
    assert.equal(captions.at(-1)?.text, 'Fresh turn 1')
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()

    // (b) mute() during pending toolCall -> unmute() before tool finishes -> post-tool audio STILL silenced until turnComplete!
    sockets[0].onmessage?.({ data: JSON.stringify({ toolCall: { functionCalls: [{ id: 'tc-2', name: 'dispatch_work', args: { instruction: 'deploy' } }] } }) })
    await tick()
    session.mute()
    session.unmute()
    resolveTool({ ok: true })
    await tick()
    await tick()
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'Suppressed after mute/unmute', inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(startedSources, 1, 'mute during toolCall must stay latched across toolResponse even after unmute')
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()

    // (c) Pre-first-frame window after toolResponse: Read Aloud suspend + resume BEFORE first audio chunk ->
    //     post-tool audio stays silenced until turnComplete, then next turn plays normally!
    sockets[0].onmessage?.({ data: JSON.stringify({ toolCall: { functionCalls: [{ id: 'tc-3', name: 'dispatch_work', args: { instruction: 'check' } }] } }) })
    await tick()
    resolveTool({ ok: true })
    await tick()
    await tick()
    speechController.toggleMessage({
      key: 'm:gem-pre-frame-suspend',
      text: 'Read aloud interrupts.',
      prefs: { deepseekServices: { tts: 'deepseek', voice: 'stella' } },
      synthesizeSpeech: async () => clip(),
    })
    await tick()
    FakeAudio.all.at(-1).end()
    await tick()
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'Suppressed pre-frame', inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(startedSources, 1, 'Read Aloud suspend during pre-first-frame window must silence post-tool audio')
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'Fresh turn 2', inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(startedSources, 2)
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()

    // (d) Pre-first-frame window after notifyWorkEvent(): interrupt() before first audio frame silences incoming audio!
    session.notifyWorkEvent('CI finished')
    session.interrupt()
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'Suppressed work announcement', inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(startedSources, 2, 'interrupt right after notifyWorkEvent must silence pre-first-frame audio')
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()

    // (e) modelTurn arriving while muted drops audio/caption AND latches silence across mid-turn unmute!
    session.mute()
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'While muted part 1', inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(startedSources, 2)
    assert.equal(captions.at(-1)?.text, 'Fresh turn 2')
    session.unmute()
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'While muted part 2', inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(startedSources, 2, 'mid-turn unmute must not leak tail half of a turn that started while muted')
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'After unmute new turn', inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(startedSources, 3)
    assert.equal(captions.at(-1)?.text, 'After unmute new turn')

    // (f) R7 P1: Stale toolCall promise from disconnected session #1 resolving AFTER session #2
    //     starts its own toolCall (even with the same call id) MUST NOT corrupt session #2's
    //     geminiToolCallsInFlight counter or delete session #2's pendingGeminiToolCalls entry!
    const resolvers = []
    const sReconnect = createRealtimeLiveSession({
      provider: 'gemini',
      sessionId: 'b-gem-reconnect',
      actions: {
        createRealtimeSession: async () => ({ token: 'tok', wsUrl: 'wss://example.test/ws', instructions: 'hi' }),
        send: () => new Promise(r => { resolvers.push(r) }),
      },
      onState: p => phases.push(p),
      onCaption: c => captions.push(c),
    })
    const start1 = sReconnect.start()
    await tick()
    const ws1 = sockets.at(-1)
    ws1.onopen?.()
    await start1
    ws1.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) })
    await tick()
    // Session #1 starts toolCall with id 'shared-call-id' (remains pending).
    ws1.onmessage?.({ data: JSON.stringify({ toolCall: { functionCalls: [{ id: 'shared-call-id', name: 'dispatch_work', args: { instruction: 'old work' } }] } }) })
    await tick()
    assert.equal(resolvers.length, 1)
    // Session #1 disconnects -> reconnect as session #2 via unmute().
    ws1.onclose?.()
    await tick()
    sReconnect.unmute()
    await tick()
    const ws2 = sockets.at(-1)
    assert.notEqual(ws2, ws1)
    ws2.onopen?.()
    await tick()
    ws2.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) })
    await tick()
    // Session #2 starts its own toolCall with the SAME id 'shared-call-id'.
    ws2.onmessage?.({ data: JSON.stringify({ toolCall: { functionCalls: [{ id: 'shared-call-id', name: 'dispatch_work', args: { instruction: 'new work' } }] } }) })
    await tick()
    assert.equal(resolvers.length, 2)
    const sentBeforeStale = ws2.sent.length
    // Stale promise #1 resolves while session #2's toolCall is still in flight!
    resolvers[0]({ ok: true })
    await tick()
    await tick()
    assert.equal(ws2.sent.length, sentBeforeStale, 'stale session #1 toolCall must not send on session #2')
    // Interrupt session #2 while toolCall #2 is in flight -> MUST still latch silence (proving geminiToolCallsInFlight > 0)!
    sReconnect.interrupt()
    // Now session #2's own toolCall resolves -> MUST still send toolResponse for 'shared-call-id'!
    resolvers[1]({ ok: true })
    await tick()
    await tick()
    assert.equal(ws2.sent.length, sentBeforeStale + 1, 'session #2 toolResponse must NOT be dropped by stale session #1 cleanup')
    assert.equal(ws2.sent.at(-1)?.toolResponse?.functionResponses?.[0]?.id, 'shared-call-id')
    // Post-tool audio from interrupted session #2 MUST stay silenced!
    const audioBeforePostTool = startedSources
    ws2.onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'Interrupted s2 audio', inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(startedSources, audioBeforePostTool, 'session #2 interrupt during toolCall must stay latched after stale session #1 promise settled')
    sReconnect.stop()
    session.stop()
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.AudioContext = prevAudioCtx
    globalThis.WebSocket = prevWs
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('R7 P2: Cascade start() idempotent restart resets sawSteerUserMessage and pendingZeroTextMeta', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const recognizers = []
  class FakeRecognitionRestart {
    constructor() { recognizers.push(this) }
    start() {} stop() {} abort() {}
  }
  globalThis.window = { SpeechRecognition: FakeRecognitionRestart }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const streamListeners = new Set()
    const spoken = []
    const session = createCascadeLiveSession({
      sessionId: 'b-r7-restart',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => true,
    })
    const emit = (ev, data) => { for (const fn of streamListeners) fn(ev, data) }

    await session.start()
    // Leave sawSteerUserMessage = true and pendingZeroTextMeta = { turn: 50, step: 1 } before restart.
    emit('stream', { sessionId: 'b-r7-restart', attemptId: 'r7-old', phase: 'start', turn: 50, step: 1 })
    recognizers.at(-1).onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Old steer' } }] })
    await tick()
    emit('stream', { sessionId: 'b-r7-restart', attemptId: 'r7-old', phase: 'end', turn: 50, step: 1 })
    emit('message', { sessionId: 'b-r7-restart', item: { kind: 'user', seq: 500, text: 'Old steer' } })

    // Idempotent restart via start() without stop() MUST reset sawSteerUserMessage and pendingZeroTextMeta.
    await session.start()
    emit('stream', { sessionId: 'b-r7-restart', attemptId: 'r7-new', phase: 'start', turn: 60, step: 1 })
    recognizers.at(-1).onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Fresh steer' } }] })
    await tick()
    emit('stream', { sessionId: 'b-r7-restart', attemptId: 'r7-new', phase: 'end', turn: 60, step: 1 })
    // If sawSteerUserMessage had leaked from before restart, this steer user/message would prematurely clear silence!
    emit('message', { sessionId: 'b-r7-restart', item: { kind: 'user', seq: 600, text: 'Fresh steer' } })
    emit('message', { sessionId: 'b-r7-restart', item: { kind: 'bot', seq: 601, turn: 60, text: 'Stale turn 60 reply.' } })
    await tick()
    assert.equal(spoken.length, 0, 'steer user/message after idempotent start() must not prematurely clear zero-text silence')
    emit('message', { sessionId: 'b-r7-restart', item: { kind: 'bot', seq: 602, turn: 61, step: 1, text: 'Turn 61 reply.' } })
    await tick()
    assert.deepEqual(spoken, ['Turn 61 reply.'])
    FakeAudio.all.at(-1)?.end()
    await tick()
    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('R8 P1: retiredAttempts and silencedCoverText heuristics never swallow explicitly attributed non-retired attempts', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const recognizers = []
  class FakeRecognitionR8 {
    constructor() { recognizers.push(this) }
    start() {} stop() {} abort() {}
  }
  globalThis.window = { SpeechRecognition: FakeRecognitionR8 }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const streamListeners = new Set()
    const spoken = []
    const session = createCascadeLiveSession({
      sessionId: 'b-r8-attr',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => true,
    })
    const emit = (ev, data) => { for (const fn of streamListeners) fn(ev, data) }
    await session.start()

    // (a1) Attempt 'a1' on (turn: 1, step: 0) is retired and aborts without settling ->
    //      non-streamed retry attempt 'a2' on the SAME (turn: 1, step: 0) with explicit attemptId: 'a2'
    //      delivers multi-block assistant/message -> ALL blocks MUST be spoken!
    emit('stream', { sessionId: 'b-r8-attr', attemptId: 'a1', phase: 'start', turn: 1, step: 0 })
    emit('stream', { sessionId: 'b-r8-attr', attemptId: 'a1', text: 'Aborted draft on turn one.' })
    session.interrupt()
    emit('stream', { sessionId: 'b-r8-attr', attemptId: 'a1', phase: 'end', turn: 1, step: 0 })
    emit('message', { sessionId: 'b-r8-attr', item: { kind: 'bot', seq: 10, block: 0, turn: 1, step: 0, attemptId: 'a2', text: 'Retry block zero.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Retry block zero.', 'explicit non-retired attemptId a2 on same (turn, step) must not be swallowed by retired a1')
    FakeAudio.all.at(-1).end()
    await tick()
    emit('message', { sessionId: 'b-r8-attr', item: { kind: 'bot', seq: 10, block: 1, turn: 1, step: 0, attemptId: 'a2', text: 'Retry block one.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Retry block one.', 'block 1 of explicit non-retired attemptId a2 must also be spoken')
    FakeAudio.all.at(-1).end()
    await tick()

    // (a2) Attempt 'a3' on (turn: 2, step: 0) is retired -> retry attempt 'a4' on SAME (turn: 2, step: 0)
    //      streams block 0 and then commits block 0 (draining streamedCoverText) + unstreamed block 1 ->
    //      block 1 with explicit attemptId: 'a4' MUST NOT be dropped by retired 'a3' on (turn: 2, step: 0)!
    emit('stream', { sessionId: 'b-r8-attr', attemptId: 'a3', phase: 'start', turn: 2, step: 0 })
    recognizers.at(-1).onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Retry cleanly' } }] })
    await tick()
    emit('stream', { sessionId: 'b-r8-attr', attemptId: 'a3', phase: 'end', turn: 2, step: 0 })
    emit('stream', { sessionId: 'b-r8-attr', attemptId: 'a4', phase: 'start', turn: 2, step: 0 })
    emit('stream', { sessionId: 'b-r8-attr', attemptId: 'a4', text: 'Streamed block zero.' })
    emit('stream', { sessionId: 'b-r8-attr', attemptId: 'a4', phase: 'end', turn: 2, step: 0 })
    await tick()
    assert.equal(spoken.at(-1), 'Streamed block zero.')
    FakeAudio.all.at(-1).end()
    await tick()
    // Block 0 drains streamedCoverText.
    emit('message', { sessionId: 'b-r8-attr', item: { kind: 'bot', seq: 20, block: 0, turn: 2, step: 0, attemptId: 'a4', text: 'Streamed block zero.' } })
    await tick()
    // Block 1 was unstreamed and arrives with explicit attemptId: 'a4' (streamedCoverText is now empty!).
    emit('message', { sessionId: 'b-r8-attr', item: { kind: 'bot', seq: 20, block: 1, turn: 2, step: 0, attemptId: 'a4', text: 'Unstreamed block one.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Unstreamed block one.', 'block 1 of streamed attempt a4 must not be dropped by retired a3 heuristic')
    FakeAudio.all.at(-1).end()
    await tick()

    // (b) Later turn with explicit non-retired attemptId 'a6' repeating >=12 chars of an earlier
    //     retired attempt 'a5' (and active silencedCoverText from 'a5') MUST speak and NOT be suppressed,
    //     while an UNATTRIBUTED (attemptId: undefined) duplicate of 'a5' IS still suppressed!
    const repeatedText = 'The deployment completed with zero errors on staging.'
    emit('stream', { sessionId: 'b-r8-attr', attemptId: 'a5', phase: 'start', turn: 3, step: 0 })
    emit('stream', { sessionId: 'b-r8-attr', attemptId: 'a5', text: repeatedText })
    await tick()
    FakeAudio.all.at(-1)?.end()
    await tick()
    session.interrupt()
    emit('stream', { sessionId: 'b-r8-attr', attemptId: 'a5', phase: 'end', turn: 3, step: 0 })
    // User asks again -> non-streamed reply from NEW attempt 'a6' repeats the exact same text!
    emit('message', { sessionId: 'b-r8-attr', item: { kind: 'user', seq: 30, text: 'Repeat that' } })
    const countBeforeA6 = spoken.length
    emit('message', { sessionId: 'b-r8-attr', item: { kind: 'bot', seq: 31, turn: 4, step: 0, attemptId: 'a6', text: repeatedText } })
    await tick()
    assert.equal(spoken.length, countBeforeA6 + 1, 'explicit non-retired attemptId a6 repeating retired text must speak')
    assert.equal(spoken.at(-1), repeatedText)
    FakeAudio.all.at(-1).end()
    await tick()

    // Control: unattributed (no attemptId) stale reply matching retired 'a5' IS still swallowed!
    const countBeforeUnattr = spoken.length
    emit('message', { sessionId: 'b-r8-attr', item: { kind: 'bot', seq: 32, turn: 3, step: 0, text: repeatedText } })
    await tick()
    assert.equal(spoken.length, countBeforeUnattr, 'unattributed stale reply matching retired a5 must still be swallowed')

    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('R9 P1-1, P1-2, P2-1, P2-2: multi-block pre-end dedup, recordingUtterance stream capture, multi-owner panel check, and strict live header regex', async () => {
  // P2-2: speech-playback plainSpeakableText preserves ordinary [Live ...] lines while stripping [Live voice · ...].
  assert.equal(plainSpeakableText('[Live demo]\nReady'), '[Live demo]\nReady')
  assert.equal(plainSpeakableText('[Live update]\nDone'), '[Live update]\nDone')
  assert.equal(plainSpeakableText('[LIVE]\nNow playing'), '[LIVE]\nNow playing')
  assert.equal(plainSpeakableText('[Live voice · speak short]\nReady'), 'Ready')

  // P2-1: context-collector validates EVERY non-null panel owner (detailsId, rightPanel.sessionId, subject)
  //       instead of letting matching ui.details shadow a mismatched rightPanel.sessionId or ui.subject.
  const roster = {
    bots: [
      { id: 'bot-pub', name: 'Public', sessionId: 'bot-pub', private: false, workDir: '/work/public' },
      { id: 'bot-priv', name: 'Private', sessionId: 'bot-priv', private: true, workDir: '/work/private' },
    ],
    byId: {
      'bot-pub': { id: 'bot-pub', name: 'Public', sessionId: 'bot-pub', private: false, workDir: '/work/public' },
      'bot-priv': { id: 'bot-priv', name: 'Private', sessionId: 'bot-priv', private: true, workDir: '/work/private' },
    },
  }
  const shadowedRightPanel = collectWorkspaceContext({
    sessionId: 'bot-pub',
    roster,
    browserPages: { 'bot-pub': { url: 'https://pub.example', title: 'Pub' } },
    ui: {
      details: 'bot-pub',
      view: 'workspace',
      rightPanel: { tab: 'files', sessionId: 'bot-priv' },
    },
    panelVisible: true,
  })
  assert.equal(shadowedRightPanel, null, 'mismatched rightPanel.sessionId must fail closed even when ui.details matches sessionId')

  const shadowedSubject = collectWorkspaceContext({
    sessionId: 'bot-pub',
    roster,
    ui: {
      details: 'bot-pub',
      subject: 'bot-priv',
      view: 'workspace',
      rightPanel: { tab: 'files' },
    },
    panelVisible: true,
  })
  assert.equal(shadowedSubject, null, 'mismatched ui.subject must fail closed even when ui.details matches sessionId')

  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevAudioCtx = globalThis.AudioContext
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const recognizers = []
  class FakeRecognitionR9 {
    constructor() { recognizers.push(this) }
    start() {} stop() {} abort() {}
  }
  globalThis.window = { SpeechRecognition: FakeRecognitionR9 }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    // P1-1: Multi-block assistant/message arriving BEFORE stream phase:'end' must speak block 1 ONCE (not twice!)
    //       and still speak any unspoken tail on block 1 without re-speaking already-spoken sentences.
    const streamListeners = new Set()
    const spoken = []
    const session = createCascadeLiveSession({
      sessionId: 'b-r9-mb',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => true,
    })
    const emit = (ev, data) => { for (const fn of streamListeners) fn(ev, data) }
    await session.start()

    // (a1) Both blocks streamed completely before block 0 & block 1 settle ahead of phase:'end'.
    emit('stream', { sessionId: 'b-r9-mb', attemptId: 'mb-1', phase: 'start', turn: 1, step: 0 })
    emit('stream', { sessionId: 'b-r9-mb', attemptId: 'mb-1', text: 'Block zero complete. Block one complete. ' })
    await tick()
    assert.deepEqual(spoken, ['Block zero complete.', 'Block one complete.'])
    FakeAudio.all.at(-1).end()
    await tick()
    FakeAudio.all.at(-1).end()
    await tick()
    emit('message', { sessionId: 'b-r9-mb', item: { kind: 'bot', seq: 10, block: 0, turn: 1, step: 0, attemptId: 'mb-1', text: 'Block zero complete.' } })
    emit('message', { sessionId: 'b-r9-mb', item: { kind: 'bot', seq: 10, block: 1, turn: 1, step: 0, attemptId: 'mb-1', text: 'Block one complete.' } })
    emit('stream', { sessionId: 'b-r9-mb', attemptId: 'mb-1', phase: 'end', turn: 1, step: 0 })
    await tick()
    assert.deepEqual(spoken, ['Block zero complete.', 'Block one complete.'], 'block 1 arriving before stream end must NOT be double-spoken')

    // (a2) Block 0 and first sentence of block 1 streamed; trailing sentence of block 1 unstreamed;
    //      block 0 & block 1 arrive BEFORE phase:'end' -> only the unspoken tail speaks!
    emit('stream', { sessionId: 'b-r9-mb', attemptId: 'mb-2', phase: 'start', turn: 2, step: 0 })
    emit('stream', { sessionId: 'b-r9-mb', attemptId: 'mb-2', text: 'Part A ready. Part B started. ' })
    await tick()
    assert.deepEqual(spoken.slice(-2), ['Part A ready.', 'Part B started.'])
    FakeAudio.all.at(-1).end()
    await tick()
    FakeAudio.all.at(-1).end()
    await tick()
    emit('message', { sessionId: 'b-r9-mb', item: { kind: 'bot', seq: 20, block: 0, turn: 2, step: 0, attemptId: 'mb-2', text: 'Part A ready.' } })
    emit('message', { sessionId: 'b-r9-mb', item: { kind: 'bot', seq: 20, block: 1, turn: 2, step: 0, attemptId: 'mb-2', text: 'Part B started. Part B finished!' } })
    emit('stream', { sessionId: 'b-r9-mb', attemptId: 'mb-2', phase: 'end', turn: 2, step: 0 })
    await tick()
    assert.equal(spoken.at(-1), 'Part B finished!', 'unspoken tail of block 1 must speak once without re-speaking Part B started')
    assert.equal(spoken.filter(s => s.includes('Part B started.')).length, 1)
    FakeAudio.all.at(-1).end()
    await tick()
    session.stop()

    // P1-2: Stream chunks arriving during recordingUtterance === true must update lastStreamRaw,
    //       and submitSpoken must retire activeAttemptId even when streamInFlight flipped false on end
    //       during recordingUtterance, so Turn 1 never leaks AND pendingZeroTextSilence is NOT falsely armed.
    let audioCb = null
    const track = { enabled: true, stop() {} }
    Object.defineProperty(globalThis, 'navigator', {
      value: { language: 'en-US', mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) } },
      configurable: true,
    })
    globalThis.AudioContext = class FakeAudioCtxRec {
      constructor() { this.sampleRate = 16000; this.destination = {} }
      createMediaStreamSource() { return { connect() {}, disconnect() {} } }
      createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
      createScriptProcessor() {
        const node = { connect() {}, disconnect() {} }
        Object.defineProperty(node, 'onaudioprocess', { set(fn) { audioCb = fn }, get() { return audioCb } })
        return node
      }
      close() { return Promise.resolve() }
    }
    globalThis.window = { AudioContext: globalThis.AudioContext }

    const recListeners = new Set()
    const recSpoken = []
    let nextAsrText = 'Check the new build'
    const recSession = createCascadeLiveSession({
      sessionId: 'b-r9-rec',
      actions: {
        speech: () => ({
          catalog: async () => ({
            ok: true,
            value: {
              selection: { mode: 'auto', providerId: 'local' },
              providers: [{ id: 'local', preparation: { phase: 'ready' } }],
              maxDurationSeconds: 60,
            },
          }),
          transcribe: async () => ({ ok: true, value: { text: nextAsrText } }),
        }),
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { recSpoken.push(text); return clip() },
        watchStream: (_sid, fn) => { recListeners.add(fn); return () => recListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella', asr: false } }),
      getRunning: () => true,
    })
    const emitRec = (ev, data) => { for (const fn of recListeners) fn(ev, data) }
    await recSession.start()
    await tick()

    const pushRec = (amp) => {
      const buf = new Float32Array(1024).fill(amp)
      audioCb({ inputBuffer: { getChannelData: () => buf } })
    }
    const prevPerf = performance.now
    let fakeNow = 30_000
    performance.now = () => fakeNow
    try {
      // (b1) att-rec-1 starts, user begins speaking (recordingUtterance=true), chunks + end arrive
      //      DURING recordingUtterance, then user finishes speaking -> submitSpoken retires att-rec-1
      //      with cover populated so BOTH attributed & unattributed stale messages are swallowed!
      emitRec('stream', { sessionId: 'b-r9-rec', attemptId: 'att-rec-1', phase: 'start', turn: 10, step: 0 })
      for (let i = 0; i < 6; i += 1) { fakeNow += 60; pushRec(0.25) }
      // Now recordingUtterance === true!
      emitRec('stream', { sessionId: 'b-r9-rec', attemptId: 'att-rec-1', text: 'Stale pre-steer answer during recording.' })
      emitRec('stream', { sessionId: 'b-r9-rec', attemptId: 'att-rec-1', phase: 'end', turn: 10, step: 0 })
      // User finishes speaking -> ASR resolves -> submitSpoken runs!
      for (let i = 0; i < 25; i += 1) { fakeNow += 80; pushRec(0.001) }
    } finally {
      performance.now = prevPerf
    }
    await tick()
    await tick()
    // Unattributed settled message from att-rec-1 arrives after submitSpoken -> MUST be swallowed via captured cover!
    emitRec('message', { sessionId: 'b-r9-rec', item: { kind: 'bot', seq: 100, text: 'Stale pre-steer answer during recording.' } })
    await tick()
    assert.equal(recSpoken.length, 0, 'stale pre-steer reply streamed during recordingUtterance must be retired and swallowed')
    // Non-streamed Turn 2 reply speaks cleanly afterward!
    emitRec('message', { sessionId: 'b-r9-rec', item: { kind: 'bot', seq: 101, turn: 11, step: 0, text: 'New build is green.' } })
    await tick()
    assert.deepEqual(recSpoken, ['New build is green.'])
    FakeAudio.all.at(-1).end()
    await tick()

    // (b2) att-rec-2 streams chunks during recordingUtterance WITHOUT ending yet; submitSpoken runs
    //      with cover populated -> when att-rec-2 ends afterward, pendingZeroTextSilence is NOT armed
    //      so a non-streamed Turn 3 reply speaks even if att-rec-2 never emits a settled message!
    performance.now = () => fakeNow
    try {
      emitRec('stream', { sessionId: 'b-r9-rec', attemptId: 'att-rec-2', phase: 'start', turn: 12, step: 0 })
      for (let i = 0; i < 6; i += 1) { fakeNow += 60; pushRec(0.25) }
      emitRec('stream', { sessionId: 'b-r9-rec', attemptId: 'att-rec-2', text: 'Aborted reply streamed while user spoke.' })
      nextAsrText = 'Skip that and check staging'
      for (let i = 0; i < 25; i += 1) { fakeNow += 80; pushRec(0.001) }
    } finally {
      performance.now = prevPerf
    }
    await tick()
    await tick()
    emitRec('stream', { sessionId: 'b-r9-rec', attemptId: 'att-rec-2', phase: 'end', turn: 12, step: 0 })
    // att-rec-2 never commits a settled message; non-streamed Turn 3 arrives without seq/turn ->
    // MUST speak because att-rec-2 had non-empty cover and did NOT falsely arm pendingZeroTextSilence!
    emitRec('message', { sessionId: 'b-r9-rec', item: { kind: 'bot', text: 'Staging looks healthy.' } })
    await tick()
    assert.equal(recSpoken.at(-1), 'Staging looks healthy.', 'captured cover during recordingUtterance must prevent false pendingZeroTextSilence')
    FakeAudio.all.at(-1).end()
    await tick()
    recSession.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.AudioContext = prevAudioCtx
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('klarkxy fixes: decoupled activeAttemptId on leftover cover, Gemini toolCallCancellation release, inline code image syntax, privateArchives, benign aria-hidden, and subagent scroll ownership', async () => {
  // 1. speech-playback: inline code `![alt]` and prose `![alt] ...` are NOT truncated, while
  //    real mid-stream unclosed images still strip cleanly.
  assert.equal(plainSpeakableText('Use `![alt]` to add an image.'), 'Use ![alt] to add an image.')
  assert.equal(plainSpeakableText('Use ![alt] to add an image.'), 'Use ![alt] to add an image.')
  assert.equal(plainSpeakableText('Check `![img](https://example.com/a.png)` syntax.'), 'Check ![img](https://example.com/a.png) syntax.')
  assert.equal(plainSpeakableText('Intro.\n![Arch'), 'Intro.')
  assert.equal(plainSpeakableText('Intro.\n![Arch diagram]'), 'Intro.')
  assert.equal(plainSpeakableText('Intro.\n![Arch diagram](https://example.com/a.png'), 'Intro.')

  // 2. context-collector: roster.privateArchives blocks deleted private Bot directories,
  //    benign aria-hidden code-preview line numbers / KaTeX / SVG do not kill selections,
  //    hidden aria-hidden parents & .dsb-secret stay blocked, and [data-bt-scroll data-bt-session]
  //    keeps subagent bubbles and thinking/tool rows consistent.
  const matchesSimple = (el, rawSel) => {
    const sel = rawSel.trim()
    if (!sel) return false
    const tokens = sel.match(/(?:^[a-zA-Z0-9-]+|\.[a-zA-Z0-9_-]+|\[[^\]]+\])/g)
    if (!tokens || tokens.join('') !== sel) return false
    for (const tok of tokens) {
      if (tok.startsWith('.')) { if (!el.classes.has(tok.slice(1))) return false }
      else if (tok.startsWith('[')) {
        const inner = tok.slice(1, -1)
        const eq = inner.indexOf('=')
        if (eq === -1) { if (!(inner in el.attrs) || el.attrs[inner] == null) return false }
        else {
          const k = inner.slice(0, eq)
          const v = inner.slice(eq + 1).replace(/^["']|["']$/g, '')
          if (el.attrs[k] !== v) return false
        }
      } else if (el.tag !== tok.toLowerCase()) return false
    }
    return true
  }
  const makeEl = ({ tag = 'div', classes = [], attrs = {}, parent = null } = {}) => {
    const el = {
      tag: tag.toLowerCase(),
      classes: new Set(classes),
      attrs: { ...attrs },
      parentElement: parent,
      children: [],
      getAttribute(name) { return name in this.attrs ? this.attrs[name] : null },
      closest(selector) {
        const parts = selector.split(',')
        let cur = this
        while (cur) {
          if (parts.some(p => matchesSimple(cur, p))) return cur
          cur = cur.parentElement
        }
        return null
      },
      querySelector(selector) {
        const parts = selector.split(',')
        const stack = [...this.children]
        while (stack.length > 0) {
          const node = stack.shift()
          if (parts.some(p => matchesSimple(node, p))) return node
          stack.push(...node.children)
        }
        return null
      },
      querySelectorAll(selector) {
        const parts = selector.split(',')
        const out = []
        const stack = [...this.children]
        while (stack.length > 0) {
          const node = stack.shift()
          if (parts.some(p => matchesSimple(node, p))) out.push(node)
          stack.push(...node.children)
        }
        return out
      },
    }
    if (parent) parent.children.push(el)
    return el
  }

  const roster = {
    bots: [{ id: 'bot-pub', name: 'Public', sessionId: 'bot-pub', private: false, workDir: '/work/public' }],
    byId: { 'bot-pub': { id: 'bot-pub', name: 'Public', sessionId: 'bot-pub', private: false, workDir: '/work/public' } },
    privateArchives: [{ id: 'bot-deleted-priv', name: 'Deleted Private', workDir: '/work/deleted-private' }],
  }

  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevAudioCtx = globalThis.AudioContext
  const prevWs = globalThis.WebSocket
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  try {
    // 2a. Deleted Private Bot workDir in roster.privateArchives MUST be blocked even on owned preview entry!
    globalThis.window = {}
    const archivedLeak = collectWorkspaceContext({
      sessionId: 'bot-pub',
      roster,
      ui: {
        details: 'bot-pub',
        view: 'workspace',
        rightPanel: {
          tab: 'preview:/work/deleted-private/secret.md',
          previews: {
            'preview:/work/deleted-private/secret.md': {
              path: '/work/deleted-private/secret.md',
              sessionId: 'bot-pub',
              botId: 'bot-pub',
            },
          },
        },
      },
      panelVisible: true,
    })
    assert.equal(archivedLeak, null, 'roster.privateArchives workDir must never leak into another Bot Live context')

    // 2b. Multi-line code selection spanning aria-hidden="true" .dsb-pv-ln gutter cell IS ALLOWED,
    //     while a hidden parent aria-hidden="true" wrapper around .dsb-pv-ln IS REJECTED!
    const panel = makeEl({ classes: ['bt-panel'], attrs: { 'data-bt-subject': 'bot-pub' } })
    const wsBody = makeEl({ classes: ['dsb-ws-body'], attrs: { 'data-bt-session': 'bot-pub' }, parent: panel })
    const previewPane = makeEl({
      classes: ['dsb-ws-pane'],
      attrs: { 'data-preview-tab': 'preview:/work/public/app.js', 'data-bt-session': 'bot-pub', 'data-bt-bot': 'bot-pub' },
      parent: wsBody,
    })
    const table = makeEl({ tag: 'table', parent: previewPane })
    const line1 = makeEl({ tag: 'td', classes: ['dsb-pv-code'], parent: table })
    const lineNum2 = makeEl({ tag: 'td', classes: ['dsb-pv-ln'], attrs: { 'aria-hidden': 'true' }, parent: table })
    const line2 = makeEl({ tag: 'td', classes: ['dsb-pv-code'], parent: table })
    const makeRange = (start, end, common, intersecting) => ({
      startContainer: { parentElement: start },
      endContainer: { parentElement: end },
      commonAncestorContainer: common,
      intersectsNode: node => intersecting.includes(node),
      cloneContents: () => ({
        querySelectorAll: sel => intersecting.filter(n => sel.split(',').some(p => matchesSimple(n, p))),
      }),
    })
    globalThis.window = {
      getSelection: () => ({
        isCollapsed: false,
        anchorNode: { parentElement: line1 },
        focusNode: { parentElement: line2 },
        rangeCount: 1,
        getRangeAt: () => makeRange(line1, line2, table, [lineNum2]),
        toString: () => 'const a = 1\nconst b = 2',
      }),
    }
    const multiLineCode = collectWorkspaceContext({
      sessionId: 'bot-pub',
      roster,
      ui: {
        details: 'bot-pub',
        view: 'workspace',
        rightPanel: {
          tab: 'preview:/work/public/app.js',
          previews: { 'preview:/work/public/app.js': { path: '/work/public/app.js', sessionId: 'bot-pub', botId: 'bot-pub' } },
        },
      },
      panelVisible: true,
    })
    assert.equal(multiLineCode?.selection, 'const a = 1 const b = 2', 'multi-line code selection across aria-hidden .dsb-pv-ln must be allowed')

    // .dsb-secret inside .katex-html MUST still be blocked!
    const chat = makeEl({ classes: ['dsb-chat'], attrs: { 'data-bt-session': 'bot-pub' } })
    const msg = makeEl({ attrs: { 'data-bt-message-session': 'bot-pub' }, parent: chat })
    const katex = makeEl({ tag: 'span', classes: ['katex-html'], attrs: { 'aria-hidden': 'true' }, parent: msg })
    const secretInKatex = makeEl({ tag: 'span', classes: ['dsb-secret'], parent: katex })
    globalThis.window = {
      getSelection: () => ({
        isCollapsed: false,
        anchorNode: { parentElement: msg },
        focusNode: { parentElement: msg },
        rangeCount: 1,
        getRangeAt: () => makeRange(msg, msg, msg, [katex, secretInKatex]),
        toString: () => 'Equation sk-secret-token',
      }),
    }
    assert.equal(collectWorkspaceContext({ sessionId: 'bot-pub', roster, ui: { details: null }, panelVisible: false }), null, '.dsb-secret inside .katex-html must stay blocked')

    // 2c. Subagent view: [data-bt-scroll data-bt-session="sub-s1"] inside parent [data-bt-center]
    //     whose .bt-head has data-bt-session="bot-pub" rejects BOTH subagent chat bubbles AND thinking/tool rows!
    const center = makeEl({ attrs: { 'data-bt-center': '' } })
    makeEl({ classes: ['bt-head'], attrs: { 'data-bt-session': 'bot-pub' }, parent: center })
    const subScroll = makeEl({ classes: ['dsb-scroll'], attrs: { 'data-bt-scroll': '', 'data-bt-session': 'sub-s1' }, parent: center })
    const subBubble = makeEl({ attrs: { 'data-bt-message-session': 'sub-s1' }, parent: subScroll })
    const subToolRow = makeEl({ classes: ['dsb-tool-out'], parent: subScroll })
    for (const [label, el] of [['subagent bubble', subBubble], ['subagent tool/thinking row', subToolRow]]) {
      globalThis.window = {
        getSelection: () => ({
          isCollapsed: false,
          anchorNode: { parentElement: el },
          focusNode: { parentElement: el },
          toString: () => `Selected text from ${label}`,
        }),
      }
      assert.equal(
        collectWorkspaceContext({ sessionId: 'bot-pub', roster, ui: { details: null }, panelVisible: false }),
        null,
        `${label} inside subagent scroll container must be consistently rejected`,
      )
    }

    // 3. cascade-session: decoupled activeAttemptId when settled block 0 arrives before phase:'end'
    //    with non-empty leftover cover (e.g. host stripped streamed tool tags): next tool step
    //    starting while block 0 is STILL playing MUST NOT call stopPlayback() and cut off speech!
    setupAudioEnv()
    const recognizers = []
    class FakeRecKlarkxy {
      constructor() { recognizers.push(this) }
      start() {} stop() {} abort() {}
    }
    globalThis.window = { SpeechRecognition: FakeRecKlarkxy }
    Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
    globalThis.requestAnimationFrame = () => 1
    globalThis.cancelAnimationFrame = () => {}

    const cascadeListeners = new Set()
    const cascadeSpoken = []
    const cascade = createCascadeLiveSession({
      sessionId: 'b-klarkxy',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { cascadeSpoken.push(text); return clip() },
        watchStream: (_sid, fn) => { cascadeListeners.add(fn); return () => cascadeListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => true,
    })
    const emitC = (ev, data) => { for (const fn of cascadeListeners) fn(ev, data) }
    await cascade.start()

    emitC('stream', { sessionId: 'b-klarkxy', attemptId: 'step-1', phase: 'start', turn: 1, step: 0 })
    // Stream emits valid spoken sentence + leaked markup paragraph that host strips from settled text.
    emitC('stream', { sessionId: 'b-klarkxy', attemptId: 'step-1', text: 'I will check that.\n\nLeaked tool marker.' })
    await tick()
    const firstClip = FakeAudio.all.at(-1)
    assert.ok(firstClip, 'first spoken clip started')
    assert.equal(firstClip.paused, false, 'first spoken clip is still playing')
    // Host delivers settled block 0 (stripped of leaked marker) BEFORE phase:'end' -> leftover is non-empty!
    emitC('message', { sessionId: 'b-klarkxy', item: { kind: 'bot', seq: 10, block: 0, turn: 1, step: 0, attemptId: 'step-1', text: 'I will check that.' } })
    emitC('stream', { sessionId: 'b-klarkxy', attemptId: 'step-1', phase: 'end', turn: 1, step: 0 })
    // Tool step 2 starts IMMEDIATELY while firstClip is STILL PLAYING!
    emitC('stream', { sessionId: 'b-klarkxy', attemptId: 'step-2', phase: 'start', turn: 1, step: 1 })
    assert.equal(firstClip.paused, false, 'next tool step MUST NOT abort still-playing speech from settled step-1')
    firstClip.end()
    await tick()
    emitC('stream', { sessionId: 'b-klarkxy', attemptId: 'step-2', text: 'All checks passed.' })
    emitC('stream', { sessionId: 'b-klarkxy', attemptId: 'step-2', phase: 'end', turn: 1, step: 1 })
    await tick()
    assert.equal(cascadeSpoken.at(-1), 'All checks passed.')
    FakeAudio.all.at(-1)?.end()
    await tick()
    cascade.stop()

    // 4. realtime-session: toolCallCancellation releases activeGeminiToolCalls immediately so
    //    silencedGeminiTurn clears and subsequent Gemini replies play even while the cancelled
    //    local bridge Promise is still pending!
    const track = { enabled: true, stop() {} }
    Object.defineProperty(globalThis, 'navigator', {
      value: { language: 'en-US', mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) } },
      configurable: true,
    })
    let startedSources = 0
    globalThis.AudioContext = class FakeAudioCtxCancel {
      constructor() { this.sampleRate = 24000; this.currentTime = 0; this.destination = {} }
      createMediaStreamSource() { return { connect() {}, disconnect() {} } }
      createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
      createScriptProcessor() { return { connect() {}, disconnect() {} } }
      createBuffer(_ch, len) { return { duration: len / 24000, copyToChannel() {} } }
      createBufferSource() { return { connect() {}, start() { startedSources += 1 }, stop() {} } }
      close() { return Promise.resolve() }
    }
    const sockets = []
    globalThis.WebSocket = class FakeWsCancel {
      constructor() { this.readyState = 1; this.sent = []; sockets.push(this) }
      send(d) { this.sent.push(JSON.parse(d)) }
      close() { this.readyState = 3 }
    }
    globalThis.WebSocket.OPEN = 1

    let resolveCancelledTool = null
    const gemCaptions = []
    const gemPhases = []
    const gem = createRealtimeLiveSession({
      provider: 'gemini',
      sessionId: 'b-gem-cancel',
      actions: {
        createRealtimeSession: async () => ({ token: 'tok', wsUrl: 'wss://example.test/ws', instructions: 'hi' }),
        send: () => new Promise(r => { resolveCancelledTool = r }),
      },
      onState: p => gemPhases.push(p),
      onCaption: c => gemCaptions.push(c),
    })
    const gemStart = gem.start()
    await tick()
    sockets[0].onopen?.()
    await gemStart
    sockets[0].onmessage?.({ data: JSON.stringify({ setupComplete: {} }) })
    await tick()

    const pcmChunk = Buffer.from(new Int16Array([1000, -1000, 1000, -1000]).buffer).toString('base64')
    sockets[0].onmessage?.({ data: JSON.stringify({ toolCall: { functionCalls: [{ id: 'tc-cancel', name: 'dispatch_work', args: { instruction: 'long task' } }] } }) })
    await tick()
    assert.equal(gemPhases.at(-1), 'thinking')
    // Mute -> unmute latches silencedGeminiTurn while tool call is pending.
    gem.mute()
    gem.unmute()
    // Gemini cancels tc-cancel and interrupts old turn while bridge Promise is STILL pending!
    sockets[0].onmessage?.({ data: JSON.stringify({ toolCallCancellation: { ids: ['tc-cancel'] } }) })
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { interrupted: true } }) })
    await tick()
    assert.equal(gemPhases.at(-1), 'listening')
    // New reply arrives BEFORE the cancelled bridge Promise settles -> MUST play audio + caption!
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'New reply after cancel', inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(startedSources, 1, 'audio must play immediately after toolCallCancellation even while cancelled bridge Promise is pending')
    assert.equal(gemCaptions.at(-1)?.text, 'New reply after cancel')
    // When the stale cancelled bridge Promise finally resolves, it must NOT send a stale toolResponse.
    const sentBeforeStaleResolve = sockets[0].sent.length
    resolveCancelledTool({ ok: true })
    await tick()
    await tick()
    assert.equal(sockets[0].sent.length, sentBeforeStaleResolve, 'cancelled bridge Promise must not send stale toolResponse')
    gem.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.AudioContext = prevAudioCtx
    globalThis.WebSocket = prevWs
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('Cascade syncRunning(false) clears replySilenced when a retired silenced attempt received cover chunks before aborting without settlement', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const recognizers = []
  class FakeRecognition { constructor() { recognizers.push(this) } start() {} stop() {} abort() {} }
  globalThis.window = { SpeechRecognition: FakeRecognition }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const streamListeners = new Set()
    const spoken = []
    let running = true
    const session = createCascadeLiveSession({
      sessionId: 'b-cov',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => running,
    })
    const emit = (ev, data) => { for (const fn of streamListeners) fn(ev, data) }
    await session.start()
    session.syncRunning(true)

    // Attempt starts with zero text -> user interrupts (Stop speaking) -> late retired chunk
    // arrives with cover text -> stream aborts cleanly without a settled bot message.
    emit('stream', { sessionId: 'b-cov', attemptId: 'att-int-cov', phase: 'start', turn: 1 })
    session.interrupt()
    emit('stream', { sessionId: 'b-cov', attemptId: 'att-int-cov', text: 'Interrupted draft text that never settled.' })
    emit('stream', { sessionId: 'b-cov', attemptId: 'att-int-cov', phase: 'end', turn: 1 })
    running = false
    session.syncRunning(false)
    await tick()

    // Because silencedCoverText / retired cover was populated, syncRunning(false) released
    // replySilenced: a fresh non-streamed reply speaks cleanly, while a late settled copy of
    // att-int-cov itself would still be caught by retiredAttempts.
    emit('message', { sessionId: 'b-cov', item: { kind: 'bot', seq: 50, text: 'Fresh non-streamed follow-up.' } })
    await tick()
    assert.deepEqual(spoken, ['Fresh non-streamed follow-up.'])

    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('Cascade silently retires lastEndedAttempt when next attempt starts (phase:start or delta-only) before prior settled message arrives', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const recognizers = []
  class FakeRecognition { constructor() { recognizers.push(this) } start() {} stop() {} abort() {} }
  globalThis.window = { SpeechRecognition: FakeRecognition }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const streamListeners = new Set()
    const spoken = []
    const session = createCascadeLiveSession({
      sessionId: 'b-ooo',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => true,
    })
    const emit = (ev, data) => { for (const fn of streamListeners) fn(ev, data) }
    await session.start()

    // 1. phase:'start' for Attempt B arrives after Attempt A phase:'end' and BEFORE Attempt A settles:
    //    Attempt A's tail audio must NOT be cut off, and Attempt A's late settled message must NOT replay!
    emit('stream', { sessionId: 'b-ooo', attemptId: 'ooo-a1', phase: 'start', turn: 1, step: 0 })
    emit('stream', { sessionId: 'b-ooo', attemptId: 'ooo-a1', text: 'First step complete.' })
    emit('stream', { sessionId: 'b-ooo', attemptId: 'ooo-a1', phase: 'end', turn: 1, step: 0 })
    await tick()
    assert.deepEqual(spoken, ['First step complete.'])
    const firstClip = FakeAudio.all.at(-1)
    assert.equal(firstClip.paused, false, 'Attempt A tail clip is playing')

    emit('stream', { sessionId: 'b-ooo', attemptId: 'ooo-b1', phase: 'start', turn: 1, step: 1 })
    assert.equal(firstClip.paused, false, 'next attempt phase:start after clean end must NOT stopPlayback on Attempt A tail')
    // Attempt A's settled message arrives late (even without attemptId, via retired cover/turn, AND with attemptId).
    emit('message', { sessionId: 'b-ooo', item: { kind: 'bot', seq: 10, turn: 1, step: 0, attemptId: 'ooo-a1', text: 'First step complete.' } })
    await tick()
    assert.deepEqual(spoken, ['First step complete.'], 'late settled message for Attempt A must NOT be spoken a second time')

    emit('stream', { sessionId: 'b-ooo', attemptId: 'ooo-b1', text: 'Second step complete.' })
    emit('stream', { sessionId: 'b-ooo', attemptId: 'ooo-b1', phase: 'end', turn: 1, step: 1 })
    firstClip.end()
    await tick()
    assert.deepEqual(spoken, ['First step complete.', 'Second step complete.'])
    FakeAudio.all.at(-1).end()
    await tick()

    // 2. Delta-only Attempt C arrives after Attempt B phase:'end' and BEFORE Attempt B settles:
    //    Attempt B is silently retired, Attempt C binds activeAttemptId, and B's late settled message is deduplicated.
    emit('stream', { sessionId: 'b-ooo', attemptId: 'ooo-c1', turn: 1, step: 2, text: 'Third step complete. Still working' })
    await tick()
    emit('message', { sessionId: 'b-ooo', item: { kind: 'bot', seq: 11, turn: 1, step: 1, text: 'Second step complete.' } })
    await tick()
    assert.deepEqual(spoken, ['First step complete.', 'Second step complete.', 'Third step complete.'])
    // User interrupts during delta-only Attempt C -> must retire Attempt C (not B) so C's settled message is silenced.
    session.interrupt()
    emit('message', { sessionId: 'b-ooo', item: { kind: 'bot', seq: 12, turn: 1, step: 2, attemptId: 'ooo-c1', text: 'Third step complete. Still working.' } })
    await tick()
    assert.deepEqual(spoken, ['First step complete.', 'Second step complete.', 'Third step complete.'])

    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('OpenAI Realtime bridge tool completion sends function_call_output but skips response.create while muted or suspended', async () => {
  const prevWin = globalThis.window
  const prevDoc = globalThis.document
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevAudioCtx = globalThis.AudioContext
  const prevRtc = globalThis.RTCPeerConnection
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const sentEvents = []
  let dcRef = null
  const track = { enabled: true, stop() {} }

  class FakePeerConnection {
    constructor() {
      this.connectionState = 'connected'
      this.iceConnectionState = 'connected'
    }
    addTrack() {}
    createDataChannel() {
      dcRef = {
        readyState: 'open',
        send(raw) { sentEvents.push(JSON.parse(raw)) },
        close() { this.readyState = 'closed' },
      }
      return dcRef
    }
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\noffer' } }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    close() {}
  }

  globalThis.AudioContext = class FakeAudioCtxOai {
    constructor() { this.sampleRate = 16000; this.currentTime = 0; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} } }
    createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null } }
    close() { return Promise.resolve() }
  }
  globalThis.RTCPeerConnection = FakePeerConnection
  globalThis.document = { createElement: () => ({ autoplay: true, playsInline: true, muted: false, srcObject: null, play: () => Promise.resolve() }) }
  globalThis.window = { AudioContext: globalThis.AudioContext }
  Object.defineProperty(globalThis, 'navigator', {
    value: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) } },
    configurable: true,
  })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    let resolveTool
    const phases = []
    const session = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b-oai-mute',
      actions: {
        createRealtimeSession: async () => ({ provider: 'openai', answerSdp: 'v=0\r\nanswer', model: 'gpt-4o-realtime-preview' }),
        send: async () => new Promise(resolve => { resolveTool = resolve }),
      },
      onState: p => phases.push(p),
    })

    await session.start()
    dcRef.onopen?.()
    await tick()

    // Model invokes dispatch_work bridge tool; user mutes before it resolves.
    dcRef.onmessage?.({
      data: JSON.stringify({
        type: 'response.function_call_arguments.done',
        call_id: 'call-muted-1',
        name: 'dispatch_work',
        arguments: JSON.stringify({ instruction: 'Run build' }),
      }),
    })
    await tick()
    sentEvents.length = 0
    session.mute()
    const afterMuteCount = sentEvents.length

    resolveTool()
    await tick()
    await tick()
    const postResolve = sentEvents.slice(afterMuteCount)
    assert.equal(postResolve.some(e => e.type === 'conversation.item.create' && e.item?.type === 'function_call_output' && e.item?.call_id === 'call-muted-1'), true, 'function_call_output must still be sent for protocol validity')
    assert.equal(postResolve.some(e => e.type === 'response.create'), false, 'response.create must NOT be sent while muted')
    assert.equal(phases.at(-1), 'muted')

    // Unmute, then suspend via Read Aloud: an in-flight OpenAI function_call_arguments.done
    // must NOT flicker phase to 'thinking' while suspendedByReadAloud is true.
    session.unmute()
    await tick()
    speechController.toggleMessage({
      key: 'oai-ra-suspend',
      text: 'Reading message aloud.',
      prefs: { deepseekServices: { tts: 'deepseek', voice: 'stella' } },
      synthesizeSpeech: () => new Promise(() => {}),
    })
    const phasesBeforeSuspendTool = phases.length
    dcRef.onmessage?.({
      data: JSON.stringify({
        type: 'response.function_call_arguments.done',
        call_id: 'call-suspended-1',
        name: 'dispatch_work',
        arguments: JSON.stringify({ instruction: 'Status check' }),
      }),
    })
    await tick()
    assert.equal(phases.slice(phasesBeforeSuspendTool).includes('thinking'), false, 'OpenAI tool call must not transition phase to thinking while suspended by Read Aloud')
    resolveTool?.()
    await tick()
    speechController.stop()

    session.stop()
  } finally {
    globalThis.window = prevWin
    globalThis.document = prevDoc
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.AudioContext = prevAudioCtx
    globalThis.RTCPeerConnection = prevRtc
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('Cascade retired stream phase:end clears activeAttemptId so next attempt phase:start does not cut off interim work announcement', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const recognizers = []
  class FakeRecognition { constructor() { recognizers.push(this) } start() {} stop() {} abort() {} }
  globalThis.window = { SpeechRecognition: FakeRecognition }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const streamListeners = new Set()
    const spoken = []
    const session = createCascadeLiveSession({
      sessionId: 'b-ann',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => true,
    })
    const emit = (ev, data) => { for (const fn of streamListeners) fn(ev, data) }
    await session.start()

    // 1. Attempt a1 starts -> user interrupts (retiring a1 while activeAttemptId === 'a1') -> a1 emits phase:'end'.
    emit('stream', { sessionId: 'b-ann', attemptId: 'ann-a1', phase: 'start', turn: 1, step: 0 })
    emit('stream', { sessionId: 'b-ann', attemptId: 'ann-a1', text: 'Interrupted sentence.' })
    session.interrupt()
    emit('stream', { sessionId: 'b-ann', attemptId: 'ann-a1', phase: 'end', turn: 1, step: 0 })
    await tick()

    // 2. An interim verbal work announcement begins playing before Attempt a2 starts.
    session.notifyWorkEvent('Worker finished indexing.')
    await tick()
    assert.deepEqual(spoken, ['Worker finished indexing.'])
    const annClip = FakeAudio.all.at(-1)
    assert.equal(annClip.paused, false, 'interim work announcement is playing')

    // 3. Attempt a2 emits phase:'start' -> MUST NOT see stale activeAttemptId='ann-a1' or call stopPlayback()!
    emit('stream', { sessionId: 'b-ann', attemptId: 'ann-a2', phase: 'start', turn: 2, step: 0 })
    assert.equal(annClip.paused, false, 'new attempt phase:start after retired attempt end must NOT cut off interim announcement')

    annClip.end()
    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('Cascade interrupting, muting, or Read-Aloud-suspending a zero-text step does not swallow strictly newer non-streamed replies', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  class FakeRecognition { start() {} stop() {} abort() {} }
  globalThis.window = { SpeechRecognition: FakeRecognition }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    for (const trigger of ['interrupt', 'mute', 'suspend']) {
      const streamListeners = new Set()
      const spoken = []
      const session = createCascadeLiveSession({
        sessionId: `b-zts-${trigger}`,
        actions: {
          send: async () => {},
          synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
          watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
        },
        getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
        getRunning: () => true,
      })
      const emit = (ev, data) => { for (const fn of streamListeners) fn(ev, data) }
      await session.start()

      // 1. Turn 1 Step 0 starts streaming with zero text (e.g. tool-call step), then user
      //    interrupts / mutes / plays Read Aloud, and Step 0 ends with zero text.
      emit('stream', { sessionId: `b-zts-${trigger}`, attemptId: 'att-0', phase: 'start', turn: 1, step: 0 })
      if (trigger === 'interrupt') {
        session.interrupt()
      } else if (trigger === 'mute') {
        session.mute()
      } else {
        speechController.toggleMessage({
          key: `m:zts-${trigger}`,
          text: 'Read aloud interrupts.',
          prefs: { deepseekServices: { tts: 'deepseek', voice: 'stella' } },
          synthesizeSpeech: async () => clip(),
        })
        await tick()
      }
      emit('stream', { sessionId: `b-zts-${trigger}`, attemptId: 'att-0', phase: 'end', turn: 1, step: 0 })
      session.syncRunning(false)
      if (trigger === 'mute') session.unmute()
      if (trigger === 'suspend') {
        FakeAudio.all.at(-1)?.end()
        await tick()
      }
      await tick()

      // 2. Real reply arrives non-streamed (attemptId omitted) on Turn 1 Step 1 -> MUST speak!
      emit('message', {
        sessionId: `b-zts-${trigger}`,
        item: { kind: 'bot', seq: 12, turn: 1, step: 1, text: 'Build succeeded with zero errors.' },
      })
      await tick()
      assert.deepEqual(
        spoken,
        ['Build succeeded with zero errors.'],
        `${trigger}: strictly newer non-streamed (turn:1, step:1) reply must be spoken`,
      )
      while (FakeAudio.all.some(a => !a.paused)) {
        FakeAudio.all.find(a => !a.paused)?.end()
        await tick()
      }

      // 3. Same-turn/same-step stale settled message (turn: 2, step: 0) after interrupting zero-text
      //    step (turn: 2, step: 0) MUST still be swallowed, while Turn 3 Step 0 speaks!
      spoken.length = 0
      emit('stream', { sessionId: `b-zts-${trigger}`, attemptId: 'att-t2', phase: 'start', turn: 2, step: 0 })
      session.interrupt()
      emit('stream', { sessionId: `b-zts-${trigger}`, attemptId: 'att-t2', phase: 'end', turn: 2, step: 0 })
      emit('message', {
        sessionId: `b-zts-${trigger}`,
        item: { kind: 'bot', seq: 20, turn: 2, step: 0, text: 'Stale interrupted step zero.' },
      })
      await tick()
      assert.deepEqual(spoken, [], `${trigger}: stale (turn:2, step:0) settled reply must stay swallowed`)

      emit('stream', { sessionId: `b-zts-${trigger}`, attemptId: 'att-t2b', phase: 'start', turn: 2, step: 1 })
      session.interrupt()
      emit('stream', { sessionId: `b-zts-${trigger}`, attemptId: 'att-t2b', phase: 'end', turn: 2, step: 1 })
      emit('message', {
        sessionId: `b-zts-${trigger}`,
        item: { kind: 'bot', seq: 25, turn: 3, step: 0, text: 'Next turn update ready.' },
      })
      await tick()
      assert.deepEqual(
        spoken,
        ['Next turn update ready.'],
        `${trigger}: strictly newer non-streamed (turn:3, step:0) reply must be spoken`,
      )

      // 4. Even if phase:'end' was dropped before a newer (turn, step) non-streamed reply arrives,
      //    strictly newer (turn, step) must not be swallowed by replySilenced.
      spoken.length = 0
      emit('stream', { sessionId: `b-zts-${trigger}`, attemptId: 'att-no-end', phase: 'start', turn: 4, step: 0 })
      session.interrupt()
      emit('message', {
        sessionId: `b-zts-${trigger}`,
        item: { kind: 'bot', seq: 30, turn: 4, step: 1, text: 'Recovered without stream end.' },
      })
      await tick()
      assert.deepEqual(
        spoken,
        ['Recovered without stream end.'],
        `${trigger}: strictly newer (turn:4, step:1) reply must speak even when prior attempt missed phase:end`,
      )

      session.stop()
    }
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('Cascade post-TTS echo window never drops short confirmations or multi-second replies while keeping active barge-in echo suppression', async () => {
  // Unit assertions on tailOnly vs barge-in mode.
  assert.equal(isLikelyEcho('Yes', 'Say yes to continue.'), true, 'barge-in mode catches short active bleed')
  assert.equal(isLikelyEcho('Yes', 'Say yes to continue.', { tailOnly: true }), false, 'post-TTS tail must never drop short "Yes" confirmation')
  assert.equal(isLikelyEcho('Restart the server', 'Should I restart the server?', { tailOnly: true }), false, 'post-TTS tail must never drop 3-word confirmation even when it matches the end of the prompt')
  assert.equal(isLikelyEcho('Restart the server', 'Should I restart the server now?', { tailOnly: true }), false, 'post-TTS tail must never drop interior phrase "Restart the server"')
  assert.equal(isLikelyEcho('重启服务器吧', '要重启服务器吧？', { tailOnly: true }), false, 'post-TTS tail must never drop short 6-char CJK confirmation')
  assert.equal(isLikelyEcho('unit tests passed cleanly', 'The unit tests passed cleanly.', { tailOnly: true }), true, 'post-TTS tail still drops substantive 4-word trailing echo')
  assert.equal(isLikelyEcho('权限校验的问题修好了', '刚才的权限校验的问题修好了。', { tailOnly: true }), true, 'post-TTS tail still drops substantive >=8-char CJK trailing echo')

  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  const prevPerfNow = performance.now
  delete globalThis.dsBotApp

  let fakeNow = 80_000
  performance.now = () => fakeNow
  const recognizers = []
  class FakeRecognition {
    constructor() { recognizers.push(this) }
    start() {} stop() {} abort() {}
  }
  globalThis.window = { SpeechRecognition: FakeRecognition }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const streamListeners = new Set()
    const sent = []
    const session = createCascadeLiveSession({
      sessionId: 'b-echo-tail',
      actions: {
        send: async (_sid, text) => { sent.push(text) },
        synthesizeSpeech: async () => clip(),
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => false,
    })
    const emit = (ev, data) => { for (const fn of streamListeners) fn(ev, data) }
    await session.start()

    // (a) Bot asks "Say yes to continue.", TTS ends -> user says "Yes" 300ms later -> MUST submit!
    emit('message', { sessionId: 'b-echo-tail', item: { kind: 'bot', seq: 1, text: 'Say yes to continue.' } })
    await tick()
    FakeAudio.all.at(-1).end()
    await tick()
    fakeNow += 300
    recognizers[0].onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Yes' } }] })
    await tick()
    assert.deepEqual(sent, ['Yes'], 'short confirmation "Yes" 300ms after TTS end must be submitted')

    // (b) Bot asks "Should I restart the server now?", TTS ends -> user starts at T+200ms and
    //     finishes at T+2500ms saying "Restart the server" -> MUST submit!
    emit('message', { sessionId: 'b-echo-tail', item: { kind: 'bot', seq: 2, text: 'Should I restart the server now?' } })
    await tick()
    FakeAudio.all.at(-1).end()
    await tick()
    fakeNow += 200
    recognizers[0].onresult({ resultIndex: 0, results: [{ isFinal: false, 0: { transcript: 'Restart' } }] })
    fakeNow += 2300
    recognizers[0].onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Restart the server' } }] })
    await tick()
    assert.deepEqual(sent, ['Yes', 'Restart the server'], 'multi-second user reply starting at T+200ms and finishing at T+2500ms must be submitted')

    // (c) Even a quick 400ms "Restart the server" after "Should I restart the server now?" must submit.
    emit('message', { sessionId: 'b-echo-tail', item: { kind: 'bot', seq: 3, text: 'Should I restart the server now?' } })
    await tick()
    FakeAudio.all.at(-1).end()
    await tick()
    fakeNow += 400
    recognizers[0].onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Restart the server' } }] })
    await tick()
    assert.deepEqual(sent, ['Yes', 'Restart the server', 'Restart the server'])

    // (d) Active playback barge-in echo while TTS is speaking MUST still be suppressed.
    emit('message', { sessionId: 'b-echo-tail', item: { kind: 'bot', seq: 4, text: 'Should I restart the server now?' } })
    await tick()
    // TTS clip is still actively playing (phase === 'speaking')!
    recognizers[0].onresult({ resultIndex: 0, results: [{ isFinal: false, 0: { transcript: 'restart the' } }] })
    recognizers[0].onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'restart the server' } }] })
    await tick()
    assert.equal(sent.length, 3, 'active playback barge-in echo must still be suppressed')

    session.stop()
  } finally {
    performance.now = prevPerfNow
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('Cascade clears stale streamedCoverText on new user turns and keeps cover-only dedup for normally-ended attempts', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  class FakeRecognition { start() {} stop() {} abort() {} }
  globalThis.window = { SpeechRecognition: FakeRecognition }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const streamListeners = new Set()
    const spoken = []
    const session = createCascadeLiveSession({
      sessionId: 'b-cover-dedup',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => false,
    })
    const emit = (ev, data) => { for (const fn of streamListeners) fn(ev, data) }
    await session.start()

    // (a) Turn 1 streams & emits phase:'end', then is abandoned without a settled assistant/message.
    //     Turn 2 user message clears stale streamedCoverText so Turn 2's identical non-streamed reply speaks!
    emit('stream', { sessionId: 'b-cover-dedup', attemptId: 'ab-1', phase: 'start', turn: 1, step: 0 })
    emit('stream', { sessionId: 'b-cover-dedup', attemptId: 'ab-1', text: 'All checks passed cleanly.' })
    emit('stream', { sessionId: 'b-cover-dedup', attemptId: 'ab-1', phase: 'end', turn: 1, step: 0 })
    await tick()
    assert.deepEqual(spoken, ['All checks passed cleanly.'])
    FakeAudio.all.at(-1).end()
    await tick()

    emit('message', { sessionId: 'b-cover-dedup', item: { kind: 'user', seq: 2, text: 'Re-run checks' } })
    emit('message', { sessionId: 'b-cover-dedup', item: { kind: 'bot', seq: 3, text: 'All checks passed cleanly.' } })
    await tick()
    assert.deepEqual(spoken, ['All checks passed cleanly.', 'All checks passed cleanly.'], 'non-streamed Turn 2 reply must not be swallowed by abandoned Turn 1 streamedCoverText')
    FakeAudio.all.at(-1).end()
    await tick()

    // (b) Normally-ended Attempt A (stream truncated before unclosed image finished) followed by
    //     Attempt B phase:'start' BEFORE Attempt A's settled assistant/message arrives:
    //     Attempt A's already-spoken prefix is deduplicated while its unspoken tail IS spoken,
    //     and Attempt B's live stream continues undisturbed!
    spoken.length = 0
    emit('stream', { sessionId: 'b-cover-dedup', attemptId: 'norm-A', phase: 'start', turn: 3, step: 0 })
    emit('stream', { sessionId: 'b-cover-dedup', attemptId: 'norm-A', text: 'Intro sentence.\n![chart](https://x/a.png' })
    emit('stream', { sessionId: 'b-cover-dedup', attemptId: 'norm-A', phase: 'end', turn: 3, step: 0 })
    await tick()
    assert.deepEqual(spoken, ['Intro sentence.'])

    emit('stream', { sessionId: 'b-cover-dedup', attemptId: 'norm-B', phase: 'start', turn: 3, step: 1 })
    emit('message', {
      sessionId: 'b-cover-dedup',
      item: { kind: 'bot', seq: 10, attemptId: 'norm-A', text: 'Intro sentence.\n![chart](https://x/a.png)\nUnspoken final verdict.' },
    })
    await tick()
    assert.deepEqual(spoken, ['Intro sentence.', 'Unspoken final verdict.'], 'normally-ended Attempt A must still speak unspoken tail without replaying already-spoken prefix')

    emit('stream', { sessionId: 'b-cover-dedup', attemptId: 'norm-B', text: 'Follow-up step complete.' })
    emit('stream', { sessionId: 'b-cover-dedup', attemptId: 'norm-B', phase: 'end', turn: 3, step: 1 })
    while (FakeAudio.all.some(a => !a.paused)) {
      FakeAudio.all.find(a => !a.paused)?.end()
      await tick()
    }
    await tick()
    assert.deepEqual(spoken, ['Intro sentence.', 'Unspoken final verdict.', 'Follow-up step complete.'])

    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('collectWorkspaceContext blocks tilde and macOS /private aliases in isOtherPrivatePath and resolves extra-folder workspaceTag', async () => {
  const { createHash } = await import('node:crypto')
  const tagOf = p => createHash('sha256').update(p).digest('hex').slice(0, 24)
  const extraTag = tagOf('/shared')
  const unknownTag = tagOf('/removed-folder')

  const macHome = ['', 'Users', 'example'].join('/')
  const roster = {
    bots: [
      { id: 'bot-pub', sessionId: 'bot-pub', name: 'Public', workDir: `${macHome}/public`, extraDirs: ['/shared'] },
      { id: 'bot-priv-home', sessionId: 'bot-priv-home', name: 'PrivHome', private: true, workDir: `${macHome}/priv-bot` },
      { id: 'bot-priv-tmp', sessionId: 'bot-priv-tmp', name: 'PrivTmp', private: true, workDir: '/private/tmp/priv-vault' },
      { id: 'bot-priv-var', sessionId: 'bot-priv-var', name: 'PrivVar', private: true, workDir: '/private/var/priv-data' },
      { id: 'bot-priv-extra', sessionId: 'bot-priv-extra', name: 'PrivExtra', private: true, workDir: '/shared/private' },
      { id: 'bot-priv-win', sessionId: 'bot-priv-win', name: 'PrivWin', private: true, workDir: 'C:\\Users\\Alice\\WinPriv' },
    ],
    byId: {},
    privateArchives: [
      { id: 'arch-1', workDir: `${macHome}/archived-priv` },
    ],
  }
  for (const b of roster.bots) roster.byId[b.id] = b

  // 1. macOS /tmp <-> /private/tmp and /var <-> /private/var aliases must be blocked!
  for (const aliasPath of ['/tmp/priv-vault/secret.md', '/var/priv-data/key.txt']) {
    const ctx = collectWorkspaceContext({
      sessionId: 'bot-pub',
      roster,
      ui: {
        details: true,
        view: 'workspace',
        rightPanel: {
          tab: 'preview:1',
          previews: { 'preview:1': { path: aliasPath, botId: 'bot-pub', sessionId: 'bot-pub' } },
        },
      },
      panelVisible: true,
    })
    assert.equal(ctx?.filePath, undefined, `${aliasPath} must be blocked via macOS /private alias normalization`)
  }

  // 2. Tilde paths matching active Private Bot, Windows Private Bot, or privateArchives must be blocked,
  //    while ~/public/readme.md remains allowed.
  for (const badTilde of ['~/priv-bot/secret.md', '~/public/../priv-bot/secret.md', '~/archived-priv/old.md', '~\\WinPriv\\secret.txt', '~/../../priv-bot/x.md']) {
    const ctx = collectWorkspaceContext({
      sessionId: 'bot-pub',
      roster,
      ui: {
        details: true,
        view: 'workspace',
        rightPanel: {
          tab: 'preview:1',
          previews: { 'preview:1': { path: badTilde, botId: 'bot-pub', sessionId: 'bot-pub' } },
        },
      },
      panelVisible: true,
    })
    assert.equal(ctx?.filePath, undefined, `${badTilde} must be blocked by tilde private-path check`)
  }
  const allowedTilde = collectWorkspaceContext({
    sessionId: 'bot-pub',
    roster,
    ui: {
      details: true,
      view: 'workspace',
      rightPanel: {
        tab: 'preview:1',
        previews: { 'preview:1': { path: '~/public/readme.md', botId: 'bot-pub', sessionId: 'bot-pub' } },
      },
    },
    panelVisible: true,
  })
  assert.equal(allowedTilde.filePath, '~/public/readme.md')

  // Unresolvable tilde path when no home dir exists in roster must fail closed if any private bot exists.
  const noHomeRoster = {
    bots: [
      { id: 'p1', sessionId: 'p1', name: 'Pub', workDir: '/srv/pub' },
      { id: 'p2', sessionId: 'p2', name: 'Priv', private: true, workDir: '/srv/priv' },
    ],
    byId: {
      p1: { id: 'p1', sessionId: 'p1', name: 'Pub', workDir: '/srv/pub' },
      p2: { id: 'p2', sessionId: 'p2', name: 'Priv', private: true, workDir: '/srv/priv' },
    },
  }
  const unresolvedTilde = collectWorkspaceContext({
    sessionId: 'p1',
    roster: noHomeRoster,
    ui: {
      details: true,
      view: 'workspace',
      rightPanel: {
        tab: 'preview:1',
        previews: { 'preview:1': { path: '~/anything.md', botId: 'p1', sessionId: 'p1' } },
      },
    },
    panelVisible: true,
  })
  assert.equal(unresolvedTilde?.filePath, undefined, 'unresolvable tilde path must fail closed when another Private Bot exists')

  // 3. Reader/Canvas extra-folder workspaceTag resolves to matching extraDir ('/shared'):
  //    - 'private/secret.md' inside '/shared' resolves to '/shared/private/secret.md' -> BLOCKED!
  //    - 'docs/guide.md' inside '/shared' resolves to '/shared/docs/guide.md' -> ALLOWED!
  //    - unknown 24-hex workspaceTag with relative path fails closed -> BLOCKED!
  const blockedExtra = collectWorkspaceContext({
    sessionId: 'bot-pub',
    roster,
    ui: {
      details: 'bot-pub',
      view: 'reader',
      fileTab: `reader\u0000${extraTag}\u0000private/secret.md`,
      fileTabs: {
        'bot-pub': [{ key: `reader\u0000${extraTag}\u0000private/secret.md`, app: 'reader', workspaceTag: extraTag, displayPath: 'private/secret.md', sessionId: 'bot-pub' }],
      },
    },
    panelVisible: true,
  })
  assert.equal(blockedExtra?.filePath, undefined, 'extra-folder file resolving inside Private Bot workDir must be blocked')

  const allowedExtra = collectWorkspaceContext({
    sessionId: 'bot-pub',
    roster,
    ui: {
      details: 'bot-pub',
      view: 'reader',
      fileTab: `reader\u0000${extraTag}\u0000docs/guide.md`,
      fileTabs: {
        'bot-pub': [{ key: `reader\u0000${extraTag}\u0000docs/guide.md`, app: 'reader', workspaceTag: extraTag, displayPath: 'docs/guide.md', sessionId: 'bot-pub' }],
      },
    },
    panelVisible: true,
  })
  assert.equal(allowedExtra?.filePath, 'docs/guide.md')

  const blockedUnknownTag = collectWorkspaceContext({
    sessionId: 'bot-pub',
    roster,
    ui: {
      details: 'bot-pub',
      view: 'reader',
      fileTab: `reader\u0000${unknownTag}\u0000secret.md`,
      fileTabs: {
        'bot-pub': [{ key: `reader\u0000${unknownTag}\u0000secret.md`, app: 'reader', workspaceTag: unknownTag, displayPath: 'secret.md', sessionId: 'bot-pub' }],
      },
    },
    panelVisible: true,
  })
  assert.equal(blockedUnknownTag?.filePath, undefined, 'unmatched 24-hex workspaceTag must fail closed against private bots')
})

test('Cascade browser SpeechRecognition unmute InvalidStateError retry passes ignoreInitialMuted: true', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  let startCalls = 0
  class FlakyRecognition {
    start() {
      startCalls += 1
      if (startCalls === 2) {
        const err = new Error('recognition has already started')
        err.name = 'InvalidStateError'
        throw err
      }
    }
    stop() {}
    abort() {}
  }
  globalThis.window = { SpeechRecognition: FlakyRecognition }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const phases = []
    const session = createCascadeLiveSession({
      sessionId: 'b-unmute-retry',
      actions: {
        send: async () => {},
        synthesizeSpeech: async () => clip(),
        watchStream: () => () => {},
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getInitialMuted: () => true,
      getRunning: () => false,
      onState: p => phases.push(p),
    })
    await session.start()
    assert.equal(phases.at(-1), 'muted')

    session.unmute()
    await tick()
    assert.equal(phases.at(-1), 'listening')

    session.mute()
    assert.equal(phases.at(-1), 'muted')

    // Second start() throws InvalidStateError -> unmute retry must pass ignoreInitialMuted: true
    // and reach 'listening' instead of silently re-muting!
    session.unmute()
    await tick()
    assert.equal(startCalls, 3)
    assert.equal(phases.at(-1), 'listening', 'unmute retry after InvalidStateError must stay listening even when getInitialMuted() returns true')

    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('Cascade preserves armed pendingZeroTextSilence across submitSpoken, arms zero-text debt after running=false, and guards endedAttemptCovers against conflicting turn/step and short covers', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const recognizers = []
  class FakeRecognition {
    constructor() { recognizers.push(this) }
    start() {} stop() {} abort() {}
  }
  globalThis.window = { SpeechRecognition: FakeRecognition }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const streamListeners = new Set()
    const spoken = []
    const session = createCascadeLiveSession({
      sessionId: 'b-r15-p1',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => false,
    })
    const emit = (ev, data) => { for (const fn of streamListeners) fn(ev, data) }
    await session.start()

    // P1-1: Interrupted zero-text attempt ends BEFORE submitSpoken runs -> submitSpoken MUST preserve
    //       pendingZeroTextSilence so the interrupted attempt's delayed settled message stays swallowed!
    emit('stream', { sessionId: 'b-r15-p1', attemptId: 'z-early', phase: 'start', turn: 1, step: 0 })
    session.interrupt()
    emit('stream', { sessionId: 'b-r15-p1', attemptId: 'z-early', phase: 'end', turn: 1, step: 0 })
    // Now user speaks a fresh turn via SpeechRecognition (calls submitSpoken while streamInFlight=false, replySilenced=false, pendingZeroTextSilence=true).
    recognizers[0].onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Check deployment status' } }] })
    await tick()
    emit('message', { sessionId: 'b-r15-p1', item: { kind: 'user', seq: 10, turn: 2, text: 'Check deployment status' } })
    // Delayed unattributed settled message from interrupted Turn 1 Step 0 arrives AFTER submitSpoken & user/message.
    emit('message', { sessionId: 'b-r15-p1', item: { kind: 'bot', seq: 11, turn: 1, step: 0, text: 'Stale Turn 1 reply.' } })
    await tick()
    assert.deepEqual(spoken, [], 'submitSpoken must preserve already-armed pendingZeroTextSilence')
    // Real Turn 2 reply arrives -> MUST speak!
    emit('message', { sessionId: 'b-r15-p1', item: { kind: 'bot', seq: 12, turn: 2, step: 0, text: 'Deployment is healthy.' } })
    await tick()
    assert.deepEqual(spoken, ['Deployment is healthy.'])
    FakeAudio.all.at(-1).end()
    await tick()

    // P1-2: endedAttemptCovers must reject conflicting (turn, step) AND short (<12 char) cover tokens like "OK".
    spoken.length = 0
    emit('stream', { sessionId: 'b-r15-p1', attemptId: 'short-A', phase: 'start', turn: 3, step: 0 })
    emit('stream', { sessionId: 'b-r15-p1', attemptId: 'short-A', text: 'OK.' })
    emit('stream', { sessionId: 'b-r15-p1', attemptId: 'short-A', phase: 'end', turn: 3, step: 0 })
    await tick()
    assert.deepEqual(spoken, ['OK.'])
    FakeAudio.all.at(-1).end()
    await tick()
    // Next attempt starts before short-A settles -> short-A moves to endedAttemptCovers with turn:3, step:0, cover:'OK.'
    emit('stream', { sessionId: 'b-r15-p1', attemptId: 'short-B', phase: 'start', turn: 3, step: 1 })
    // Unattributed settled message for (turn: 3, step: 1) starting with "OK." must NOT be hijacked by short-A!
    emit('message', { sessionId: 'b-r15-p1', item: { kind: 'bot', seq: 20, turn: 3, step: 1, text: 'OK. Starting deployment now.' } })
    await tick()
    assert.deepEqual(spoken, ['OK.', 'OK.', 'Starting deployment now.'], 'conflicting (turn, step) must not be hijacked by endedAttemptCovers')
    while (FakeAudio.all.some(a => !a.paused)) {
      FakeAudio.all.find(a => !a.paused)?.end()
      await tick()
    }

    // Also on turnless feed, a short (<12 char) ended cover "OK." must NOT hijack a longer unrelated reply "OK. All done."
    spoken.length = 0
    emit('stream', { sessionId: 'b-r15-p1', attemptId: 'tl-A', phase: 'start' })
    emit('stream', { sessionId: 'b-r15-p1', attemptId: 'tl-A', text: 'OK.' })
    emit('stream', { sessionId: 'b-r15-p1', attemptId: 'tl-A', phase: 'end' })
    await tick()
    FakeAudio.all.at(-1).end()
    await tick()
    emit('stream', { sessionId: 'b-r15-p1', attemptId: 'tl-B', phase: 'start' })
    emit('message', { sessionId: 'b-r15-p1', item: { kind: 'bot', seq: 21, text: 'OK. All services restarted cleanly.' } })
    await tick()
    assert.deepEqual(spoken, ['OK.', 'OK.', 'All services restarted cleanly.'], 'short <12-char cover must not prefix-match a longer unrelated reply')
    while (FakeAudio.all.some(a => !a.paused)) {
      FakeAudio.all.find(a => !a.paused)?.end()
      await tick()
    }

    // P1-3: Zero-text interrupted attempt gets syncRunning(false) BEFORE phase:'end' -> steer's own
    //       user/message arrives -> must arm pendingZeroTextSilence before clearing replySilenced so
    //       the interrupted attempt's delayed settled message is STILL swallowed!
    spoken.length = 0
    session.syncRunning(true)
    emit('stream', { sessionId: 'b-r15-p1', attemptId: 'run-zero', phase: 'start', turn: 5, step: 0 })
    recognizers[0].onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Wait, check staging instead' } }] })
    await tick()
    // running flips false BEFORE stream phase:'end' arrives.
    session.syncRunning(false)
    // Steer's own committed user/message arrives while streamInFlight === false and replySilenced === true.
    emit('message', { sessionId: 'b-r15-p1', item: { kind: 'user', seq: 30, turn: 6, text: 'Wait, check staging instead' } })
    // Interrupted zero-text attempt's unattributed settled message arrives (turnless or turn 5 step 0) -> MUST be swallowed!
    emit('message', { sessionId: 'b-r15-p1', item: { kind: 'bot', seq: 31, text: 'Stale pre-steer answer that must stay silent.' } })
    await tick()
    assert.deepEqual(spoken, [], 'user/message after running=false must arm pendingZeroTextSilence before clearing replySilenced')
    // Real steered Turn 6 reply arrives -> MUST speak!
    emit('message', { sessionId: 'b-r15-p1', item: { kind: 'bot', seq: 32, turn: 6, step: 0, text: 'Staging checks look green.' } })
    await tick()
    assert.deepEqual(spoken, ['Staging checks look green.'])

    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('collectWorkspaceContext uses rp.fileResolvedRoot on legacy rp.file fallback to block Private Bot paths', () => {
  const roster = {
    bots: [
      { id: 'bot-pub', sessionId: 'bot-pub', name: 'Public', workDir: '/work/public' },
      { id: 'bot-priv', sessionId: 'bot-priv', name: 'Private', private: true, workDir: '/shared/private' },
    ],
    byId: {
      'bot-pub': { id: 'bot-pub', sessionId: 'bot-pub', name: 'Public', workDir: '/work/public' },
      'bot-priv': { id: 'bot-priv', sessionId: 'bot-priv', name: 'Private', private: true, workDir: '/shared/private' },
    },
  }
  const blocked = collectWorkspaceContext({
    sessionId: 'bot-pub',
    roster,
    ui: {
      details: true,
      view: 'workspace',
      rightPanel: {
        tab: 'preview',
        file: 'private/secret.md',
        fileSessionId: 'bot-pub',
        fileBotId: 'bot-pub',
        fileRoot: null,
        fileResolvedRoot: '/shared',
      },
    },
    panelVisible: true,
  })
  assert.equal(blocked?.filePath, undefined, 'rp.file fallback must use fileResolvedRoot so /shared/private/secret.md is blocked')
})

test('Cascade matchedEndedId does not splice stale tail into active newer attempt or replay muted prior attempt', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  class FakeRecNoSplice {
    start() {} stop() {} abort() {}
  }
  globalThis.window = { SpeechRecognition: FakeRecNoSplice }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const streamListeners = new Set()
    const spoken = []
    const phases = []
    const session = createCascadeLiveSession({
      sessionId: 'b-nosplice',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => true,
      onState: (p) => phases.push(p),
      onCaption: () => {},
      onNote: () => {},
      onLevel: () => {},
    })
    const emit = (event, data) => { for (const fn of streamListeners) fn(event, data) }
    await session.start()
    await tick()

    // 1) Attempt A ends with an unspoken tail; Attempt B starts AND begins streaming sentences.
    //    Delayed settled message for Attempt A must NOT splice behind Attempt B or call q.finish().
    emit('stream', { sessionId: 'b-nosplice', attemptId: 'att-A', phase: 'start', turn: 1, step: 0 })
    emit('stream', { sessionId: 'b-nosplice', attemptId: 'att-A', text: 'Step one intro.\n![img](https://x/p.png' })
    emit('stream', { sessionId: 'b-nosplice', attemptId: 'att-A', phase: 'end', turn: 1, step: 0 })
    await tick()
    assert.deepEqual(spoken, ['Step one intro.'])
    FakeAudio.all.at(-1).end()
    await tick()

    emit('stream', { sessionId: 'b-nosplice', attemptId: 'att-B', phase: 'start', turn: 1, step: 1 })
    emit('stream', { sessionId: 'b-nosplice', attemptId: 'att-B', text: 'Step two live first sentence. ' })
    await tick()
    assert.deepEqual(spoken, ['Step one intro.', 'Step two live first sentence.'])

    // Delayed multi-block settled message for Attempt A arrives mid-stream of Attempt B:
    emit('message', {
      sessionId: 'b-nosplice',
      item: { kind: 'bot', seq: 10, block: 0, turn: 1, step: 0, attemptId: 'att-A', text: 'Step one intro.\n![img](https://x/p.png)\nStale step one tail.' },
    })
    emit('message', {
      sessionId: 'b-nosplice',
      item: { kind: 'bot', seq: 10, block: 1, turn: 1, step: 0, attemptId: 'att-A', text: 'Stale step one second block.' },
    })
    await tick()
    assert.deepEqual(spoken, ['Step one intro.', 'Step two live first sentence.'], 'stale Attempt A tail/blocks must not splice into active Attempt B')

    // Finish Attempt B's first clip -> pause before Attempt B's next sentence -> Attempt B streams second sentence cleanly.
    FakeAudio.all.at(-1).end()
    await tick()
    emit('stream', { sessionId: 'b-nosplice', attemptId: 'att-B', text: 'Step two live first sentence. Step two second sentence.' })
    emit('stream', { sessionId: 'b-nosplice', attemptId: 'att-B', phase: 'end', turn: 1, step: 1 })
    await tick()
    assert.deepEqual(spoken, ['Step one intro.', 'Step two live first sentence.', 'Step two second sentence.'])
    while (FakeAudio.all.some(a => !a.paused)) {
      FakeAudio.all.find(a => !a.paused)?.end()
      await tick()
    }
    emit('message', { sessionId: 'b-nosplice', item: { kind: 'bot', seq: 11, turn: 1, step: 1, attemptId: 'att-B', text: 'Step two live first sentence. Step two second sentence.' } })
    await tick()

    // 2) Attempt M runs while muted and ends; Attempt N starts, user unmutes, Attempt M settles:
    //    muted Attempt M must NOT replay its full body.
    spoken.length = 0
    session.mute()
    emit('stream', { sessionId: 'b-nosplice', attemptId: 'att-M', phase: 'start', turn: 2, step: 0 })
    emit('stream', { sessionId: 'b-nosplice', attemptId: 'att-M', text: 'Muted reply body.' })
    emit('stream', { sessionId: 'b-nosplice', attemptId: 'att-M', phase: 'end', turn: 2, step: 0 })
    emit('stream', { sessionId: 'b-nosplice', attemptId: 'att-N', phase: 'start', turn: 2, step: 1 })
    session.unmute()
    emit('message', { sessionId: 'b-nosplice', item: { kind: 'bot', seq: 20, block: 0, turn: 2, step: 0, attemptId: 'att-M', text: 'Muted reply body.' } })
    emit('message', { sessionId: 'b-nosplice', item: { kind: 'bot', seq: 20, block: 1, turn: 2, step: 0, attemptId: 'att-M', text: 'Muted reply extra block.' } })
    await tick()
    assert.deepEqual(spoken, [], 'attempt that ended while muted must not replay after unmute')

    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('collectWorkspaceContext blocks tilde Private Bot workDir against absolute paths, tilde displayPath on fileTabs, and allows detached benign aria-hidden math selections', () => {
  const roster = {
    bots: [
      { id: 'bot-pub', sessionId: 'bot-pub', name: 'Public', workDir: '/home/user/public' },
      { id: 'bot-priv', sessionId: 'bot-priv', name: 'Private', private: true, workDir: '~/private-work' },
    ],
    byId: {
      'bot-pub': { id: 'bot-pub', sessionId: 'bot-pub', name: 'Public', workDir: '/home/user/public' },
      'bot-priv': { id: 'bot-priv', sessionId: 'bot-priv', name: 'Private', private: true, workDir: '~/private-work' },
    },
  }

  // 1) Absolute filePath inside tilde-prefixed Private Bot workDir is blocked; sibling public file is allowed.
  const blockedAbs = collectWorkspaceContext({
    sessionId: 'bot-pub',
    roster,
    ui: {
      details: true,
      view: 'workspace',
      rightPanel: {
        tab: 'preview',
        previews: {
          preview: { path: '/home/user/private-work/secret.md', botId: 'bot-pub', sessionId: 'bot-pub' },
        },
      },
    },
    panelVisible: true,
  })
  assert.equal(blockedAbs?.filePath, undefined, 'absolute path inside ~/private-work must be blocked')

  const allowedPublic = collectWorkspaceContext({
    sessionId: 'bot-pub',
    roster,
    ui: {
      details: true,
      view: 'workspace',
      rightPanel: {
        tab: 'preview',
        previews: {
          preview: { path: '/home/user/public/readme.md', botId: 'bot-pub', sessionId: 'bot-pub' },
        },
      },
    },
    panelVisible: true,
  })
  assert.equal(allowedPublic?.filePath, '/home/user/public/readme.md')

  // 2) ui.fileTabs tilde displayPath into Private Bot dir is blocked even when rawPath is absolute public.
  const rosterAbsPriv = {
    bots: [
      { id: 'bot-pub', sessionId: 'bot-pub', name: 'Public', workDir: '/home/user/public' },
      { id: 'bot-priv', sessionId: 'bot-priv', name: 'Private', private: true, workDir: '/home/user/private' },
    ],
    byId: {
      'bot-pub': { id: 'bot-pub', sessionId: 'bot-pub', name: 'Public', workDir: '/home/user/public' },
      'bot-priv': { id: 'bot-priv', sessionId: 'bot-priv', name: 'Private', private: true, workDir: '/home/user/private' },
    },
  }
  const blockedTildeDisplay = collectWorkspaceContext({
    sessionId: 'bot-pub',
    roster: rosterAbsPriv,
    ui: {
      details: 'bot-pub',
      view: 'reader',
      fileTab: 'tab-1',
      fileTabs: {
        'bot-pub': [{
          key: 'tab-1',
          app: 'reader',
          botId: 'bot-pub',
          sessionId: 'bot-pub',
          path: '/work/public/ok.md',
          displayPath: '~/private/secret.md',
        }],
      },
    },
    panelVisible: true,
  })
  assert.equal(blockedTildeDisplay?.filePath, undefined, 'tilde displayPath into Private Bot dir must be blocked even when rawPath is absolute')

  // 3) Detached cloneContents() fragment inside live .katex-html allows benign nested aria-hidden
  //    while still blocking .dsb-secret inside .katex-html.
  const prevWin = globalThis.window
  const makeNode = (selectors, parent = null, attrs = {}) => ({
    parentElement: parent,
    parentNode: parent,
    getAttribute: (name) => attrs[name] ?? null,
    matches: (sel) => sel.split(',').some(s => selectors.includes(s.trim())),
    closest(sel) {
      let cur = this
      while (cur) {
        if (cur.matches(sel)) return cur
        cur = cur.parentElement
      }
      return null
    },
  })
  try {
    const chat = makeNode(['.dsb-chat'], null, { 'data-bt-session': 'bot-pub' })
    const katex = makeNode(['.katex-html', '[aria-hidden="true"]'], chat)
    const innerSpan = makeNode(['[aria-hidden="true"]'], katex)
    const detachedAriaHidden = makeNode(['[aria-hidden="true"]'], null)
    const detachedSecret = makeNode(['.dsb-secret'], null)

    globalThis.window = {
      getSelection: () => ({
        isCollapsed: false,
        toString: () => 'x^2 + y^2',
        anchorNode: innerSpan,
        focusNode: innerSpan,
        rangeCount: 1,
        getRangeAt: () => ({
          startContainer: innerSpan,
          endContainer: innerSpan,
          commonAncestorContainer: katex,
          cloneContents: () => ({ querySelectorAll: () => [detachedAriaHidden] }),
        }),
      }),
    }
    const mathCtx = collectWorkspaceContext({ sessionId: 'bot-pub', roster: rosterAbsPriv, ui: { details: false }, panelVisible: false })
    assert.equal(mathCtx?.selection, 'x^2 + y^2', 'benign detached aria-hidden inside live .katex-html must be allowed')

    globalThis.window = {
      getSelection: () => ({
        isCollapsed: false,
        toString: () => 'top-secret-token',
        anchorNode: innerSpan,
        focusNode: innerSpan,
        rangeCount: 1,
        getRangeAt: () => ({
          startContainer: innerSpan,
          endContainer: innerSpan,
          commonAncestorContainer: katex,
          cloneContents: () => ({ querySelectorAll: () => [detachedAriaHidden, detachedSecret] }),
        }),
      }),
    }
    const secretInKatex = collectWorkspaceContext({ sessionId: 'bot-pub', roster: rosterAbsPriv, ui: { details: false }, panelVisible: false })
    assert.equal(secretInKatex, null, '.dsb-secret inside .katex-html must still be blocked')
  } finally {
    globalThis.window = prevWin
  }
})

test('createSentenceSplitter holds back unclosed relative markdown link without replaying on close', () => {
  const splitter = createSentenceSplitter({ limit: 800, minChars: 4 })
  const c1 = splitter.push('Open [API](v1/docs. ', { cumulative: true })
  assert.deepEqual(c1, [], 'unclosed relative markdown link with dot must not emit prematurely')
  const c2 = splitter.push('Open [API](v1/docs. html) now. Next sentence.', { cumulative: true })
  const c3 = splitter.flush()
  assert.deepEqual([...c2, ...c3], ['Open API now.', 'Next sentence.'], 'closing relative link must speak cleanly once with zero replay')
})

test('Cascade announcement TTS failure emits error note once and matchesLiveTarget covers room parts', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp
  class FakeRecNoteOnce { start() {} stop() {} abort() {} }
  globalThis.window = { SpeechRecognition: FakeRecNoteOnce }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}
  try {
    const notes = []
    const session = createCascadeLiveSession({
      sessionId: 'b-note-once',
      actions: {
        send: async () => {},
        synthesizeSpeech: async () => { throw new Error('tts down') },
        watchStream: () => () => {},
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => false,
      onNote: (msg) => notes.push(msg),
    })
    await session.start()
    await tick()
    session.notifyWorkEvent('Approval waiting on screen.')
    await tick()
    await tick()
    assert.deepEqual(notes, ["Couldn't read the reply"], 'announcement TTS failure must emit onNote exactly once')
    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }

  // matchesLiveTarget recognizes rolled room parts via findRosterRoom fallback.
  const roomRoster = {
    bots: [],
    rooms: [{ id: 'room-1', sessionId: 'room-1-main', parts: ['room-1-p1'], ownParts: ['room-1-own'], workDir: '/work/room' }],
  }
  const ctx = collectWorkspaceContext({
    sessionId: 'room-1-p1',
    roster: roomRoster,
    ui: {
      details: 'room-1',
      view: 'workspace',
      rightPanel: {
        tab: 'preview',
        sessionId: 'room-1-own',
        previews: {
          preview: { path: '/work/room/spec.md', sessionId: 'room-1-main' },
        },
      },
    },
    panelVisible: true,
  })
  assert.equal(ctx?.filePath, '/work/room/spec.md')
})

test('Cascade fails closed on unattributed post-user turnless replies (zero-text & endedAttemptCovers) and preserves splitter across early settled block before phase:end', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp
  const recognizers = []
  class FakeRecStrict {
    constructor() { recognizers.push(this) }
    start() {} stop() {} abort() {}
  }
  globalThis.window = { SpeechRecognition: FakeRecStrict }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}
  try {
    const listeners = new Set()
    const spoken = []
    const phases = []
    let running = false
    const session = createCascadeLiveSession({
      sessionId: 'b-strict',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { listeners.add(fn); return () => listeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => running,
      onState: p => phases.push(p),
    })
    const emit = (ev, data) => { for (const fn of listeners) fn(ev, data) }
    await session.start()
    const rec = recognizers[0]

    // 1. Helium P1: turnless zero-text steered attempt A -> end -> user(seq=5) -> delayed
    //    unattributed assistant/message(seq=6) (feed.js stripped attemptId via afterUserMessage)
    //    MUST stay silenced; a fresh streaming attempt B unblocks and speaks cleanly.
    running = true
    emit('stream', { sessionId: 'b-strict', attemptId: 'z-a', phase: 'start' })
    rec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Wait stop' } }] })
    await tick()
    emit('stream', { sessionId: 'b-strict', attemptId: 'z-a', phase: 'end' })
    emit('message', { sessionId: 'b-strict', item: { kind: 'user', seq: 5, text: 'Wait stop' } })
    emit('message', { sessionId: 'b-strict', item: { kind: 'bot', seq: 6, text: 'Old interrupted answer must stay silent.' } })
    await tick()
    assert.deepEqual(spoken, [], 'interrupted zero-text attempt arriving at seq > steerUserMessageSeq without attemptId/turn must stay silent')

    // 2. Parallel endedAttemptCovers case: normally-ended spoken attempt (>=12 chars) ->
    //    user(seq=15) -> delayed unattributed turnless assistant/message(seq=16) MUST NOT re-speak!
    const longMsg = 'Deployment completed cleanly on production servers.'
    emit('stream', { sessionId: 'b-strict', attemptId: 'norm-a', phase: 'start' })
    emit('stream', { sessionId: 'b-strict', attemptId: 'norm-a', text: longMsg })
    emit('stream', { sessionId: 'b-strict', attemptId: 'norm-a', phase: 'end' })
    await tick()
    assert.deepEqual(spoken, [longMsg])
    FakeAudio.all.at(-1)?.end()
    await tick()
    emit('message', { sessionId: 'b-strict', item: { kind: 'user', seq: 15, text: 'Thanks' } })
    emit('message', { sessionId: 'b-strict', item: { kind: 'bot', seq: 16, text: longMsg } })
    await tick()
    assert.deepEqual(spoken, [longMsg], 'delayed unattributed turnless settled message matching already-spoken cover must not replay after user boundary')

    // 3. Helium P2: early settled assistant/message block 0 arriving BEFORE phase:'end' MUST NOT
    //    reset splitter or activeReplyTurn so subsequent cumulative chunks for the same attemptId
    //    never replay sentence 0, and phase:'end' still settles the queue cleanly.
    spoken.length = 0
    running = false
    emit('stream', { sessionId: 'b-strict', attemptId: 'early-1', phase: 'start', turn: 10, step: 0 })
    emit('stream', { sessionId: 'b-strict', attemptId: 'early-1', text: 'First sentence. Second sentence is still' })
    await tick()
    assert.deepEqual(spoken, ['First sentence.'])
    emit('message', { sessionId: 'b-strict', item: { kind: 'bot', seq: 20, block: 0, turn: 10, step: 0, attemptId: 'early-1', text: 'First sentence.' } })
    await tick()
    // Subsequent cumulative chunk for same attemptId before phase:'end':
    emit('stream', { sessionId: 'b-strict', attemptId: 'early-1', text: 'First sentence. Second sentence is still streaming and done.' })
    emit('stream', { sessionId: 'b-strict', attemptId: 'early-1', phase: 'end', turn: 10, step: 0 })
    await tick()
    assert.deepEqual(spoken, ['First sentence.', 'Second sentence is still streaming and done.'], 'subsequent cumulative chunk after early block 0 must NOT replay sentence 0')
    FakeAudio.all.at(-1)?.end()
    await tick()
    await tick()
    FakeAudio.all.at(-1)?.end()
    await tick()
    await tick()
    assert.equal(phases.at(-1), 'listening', 'phase:end after early settled block must settle queue back to listening')

    // 4. Neon P1: Early-settled English reply ending in '.' without trailing space (held back by
    //    splitter) arriving BEFORE phase:'end' must flush the held tail without leaving stale
    //    streamedCoverText (no ghost replySilenced after mute/interrupt/Read Aloud) AND without
    //    detaching activeAttemptId (subsequent SSE replay/cumulative chunk must NOT replay sentence 0).
    spoken.length = 0
    running = false
    emit('stream', { sessionId: 'b-strict', attemptId: 'eng-1', phase: 'start', turn: 20, step: 0 })
    emit('stream', { sessionId: 'b-strict', attemptId: 'eng-1', text: 'I checked the logs. Everything looks healthy.' })
    await tick()
    assert.deepEqual(spoken, ['I checked the logs.'], 'trailing sentence ending in period without space is held back during stream')
    emit('message', { sessionId: 'b-strict', item: { kind: 'bot', seq: 30, turn: 20, step: 0, attemptId: 'eng-1', text: 'I checked the logs. Everything looks healthy.' } })
    await tick()
    assert.deepEqual(spoken, ['I checked the logs.', 'Everything looks healthy.'], 'early settled message flushes held-back tail')
    // Duplicate SSE replay / cumulative chunk arriving before phase:'end' must NOT replay sentence 0!
    emit('stream', { sessionId: 'b-strict', attemptId: 'eng-1', phase: 'start', turn: 20, step: 0 })
    emit('stream', { sessionId: 'b-strict', attemptId: 'eng-1', text: 'I checked the logs. Everything looks healthy.' })
    emit('stream', { sessionId: 'b-strict', attemptId: 'eng-1', phase: 'end', turn: 20, step: 0 })
    await tick()
    assert.deepEqual(spoken, ['I checked the logs.', 'Everything looks healthy.'], 'late SSE replay before phase:end must not replay sentence 0')
    FakeAudio.all.at(-1)?.end()
    await tick()
    await tick()
    FakeAudio.all.at(-1)?.end()
    await tick()
    await tick()
    assert.equal(phases.at(-1), 'listening')
    // User interrupts/mutes after the finished turn while running is false: MUST NOT arm ghost replySilenced!
    session.interrupt()
    emit('message', { sessionId: 'b-strict', item: { kind: 'bot', seq: 31, text: 'Scheduled summary arrived cleanly.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Scheduled summary arrived cleanly.', 'finished early-settled turn must not leave ghost streamedCoverText that silences next non-streamed reply')
    FakeAudio.all.at(-1)?.end()
    await tick()

    // 5. Helium P2: Early-settled attempt ending with endedUnspoken (e.g. muted before phase:'end')
    //    must clean up earlySettled*/activeReplyTurn/splitter so subsequent turns stay clean.
    spoken.length = 0
    emit('stream', { sessionId: 'b-strict', attemptId: 'early-unspoken', phase: 'start', turn: 21, step: 0 })
    emit('stream', { sessionId: 'b-strict', attemptId: 'early-unspoken', text: 'Alpha sentence. Beta tail' })
    await tick()
    emit('message', { sessionId: 'b-strict', item: { kind: 'bot', seq: 40, block: 0, turn: 21, step: 0, attemptId: 'early-unspoken', text: 'Alpha sentence.' } })
    session.mute()
    emit('stream', { sessionId: 'b-strict', attemptId: 'early-unspoken', phase: 'end', turn: 21, step: 0 })
    session.unmute()
    emit('message', { sessionId: 'b-strict', item: { kind: 'bot', seq: 41, turn: 22, step: 0, attemptId: 'fresh-22', text: 'Clean message after muted early-settled attempt.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Clean message after muted early-settled attempt.')
    FakeAudio.all.at(-1)?.end()
    await tick()

    session.stop()

    // 6. Helium P1: turnTtsFailed followed by phase:'end' (which moves failed attemptId 'a1' to
    //    lastEndedAttempt and clears activeAttemptId) must NOT swallow a distinct non-streamed 'a2'.
    const ttsListeners = new Set()
    const ttsSpoken = []
    let failFirstTts = true
    const ttsSession = createCascadeLiveSession({
      sessionId: 'b-tts-fail',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => {
          if (failFirstTts) {
            failFirstTts = false
            throw new Error('tts failed on a1')
          }
          ttsSpoken.push(text)
          return clip()
        },
        watchStream: (_sid, fn) => { ttsListeners.add(fn); return () => ttsListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => false,
    })
    const emitTts = (ev, data) => { for (const fn of ttsListeners) fn(ev, data) }
    await ttsSession.start()
    emitTts('stream', { sessionId: 'b-tts-fail', attemptId: 'fail-a1', phase: 'start', turn: 1, step: 0 })
    emitTts('stream', { sessionId: 'b-tts-fail', attemptId: 'fail-a1', text: 'Failing first attempt. ' })
    await tick()
    await tick()
    emitTts('stream', { sessionId: 'b-tts-fail', attemptId: 'fail-a1', phase: 'end', turn: 1, step: 0 })
    emitTts('message', { sessionId: 'b-tts-fail', item: { kind: 'bot', seq: 50, turn: 2, step: 0, attemptId: 'fresh-a2', text: 'Distinct non-streamed reply after TTS failure.' } })
    await tick()
    assert.deepEqual(ttsSpoken, ['Distinct non-streamed reply after TTS failure.'], 'turnTtsFailed from ended fail-a1 must not swallow distinct non-streamed fresh-a2')
    FakeAudio.all.at(-1)?.end()
    await tick()
    ttsSession.stop()

    // 7. Neon P1: Early-settled Attempt A superseded by Attempt B -> late `phase:'end'` or late
    //    cumulative chunk for Attempt A (as well as `phase:'end'` for an unrelated pre-existing
    //    attempt) MUST NOT flush, replay, or retire Attempt B!
    const overlapListeners = new Set()
    const overlapSpoken = []
    const overlapSession = createCascadeLiveSession({
      sessionId: 'b-overlap-guard',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { overlapSpoken.push(text); return clip() },
        watchStream: (_sid, fn) => { overlapListeners.add(fn); return () => overlapListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => false,
    })
    const emitOv = (ev, data) => { for (const fn of overlapListeners) fn(ev, data) }
    await overlapSession.start()

    // Attempt A streams and settles early BEFORE its own phase:'end'
    emitOv('stream', { sessionId: 'b-overlap-guard', attemptId: 'ov-a', phase: 'start', turn: 1, step: 0 })
    emitOv('stream', { sessionId: 'b-overlap-guard', attemptId: 'ov-a', text: 'Attempt A done. ' })
    await tick()
    emitOv('message', { sessionId: 'b-overlap-guard', item: { kind: 'bot', seq: 100, turn: 1, step: 0, attemptId: 'ov-a', text: 'Attempt A done.' } })
    await tick()
    assert.deepEqual(overlapSpoken, ['Attempt A done.'])

    // Attempt B starts BEFORE Attempt A's delayed chunk/end arrives
    emitOv('stream', { sessionId: 'b-overlap-guard', attemptId: 'ov-b', phase: 'start', turn: 1, step: 1 })
    emitOv('stream', { sessionId: 'b-overlap-guard', attemptId: 'ov-b', text: 'Here is the real answer. And more' })
    await tick()
    assert.deepEqual(overlapSpoken, ['Attempt A done.', 'Here is the real answer.'])

    // Stale Attempt A cumulative chunk + delayed phase:'end' + unrelated pre-existing phase:'end'
    emitOv('stream', { sessionId: 'b-overlap-guard', attemptId: 'ov-a', text: 'Attempt A done. ' })
    emitOv('stream', { sessionId: 'b-overlap-guard', attemptId: 'ov-a', phase: 'end', turn: 1, step: 0 })
    emitOv('stream', { sessionId: 'b-overlap-guard', attemptId: 'pre-existing-old', phase: 'end', turn: 0, step: 0 })
    await tick()
    assert.deepEqual(overlapSpoken, ['Attempt A done.', 'Here is the real answer.'], 'stale Attempt A frames and unrelated phase:end must not flush or retire Attempt B')

    // Attempt B continues and finishes cleanly with ZERO sentence-0 replay!
    emitOv('stream', { sessionId: 'b-overlap-guard', attemptId: 'ov-b', text: 'Here is the real answer. And more details follow.' })
    emitOv('stream', { sessionId: 'b-overlap-guard', attemptId: 'ov-b', phase: 'end', turn: 1, step: 1 })
    FakeAudio.all.at(-1)?.end()
    await tick()
    await tick()
    assert.deepEqual(overlapSpoken, ['Attempt A done.', 'Here is the real answer.', 'And more details follow.'], 'Attempt B must continue seamlessly without replaying sentence 0 or being retired')
    overlapSession.stop()

    // 8. Helium P1: Zero-text attempt interrupted + syncRunning(false) without settled message
    //    must release coverless silence debt after settle grace instead of permanently swallowing
    //    a subsequent non-streamed / unattributed reply.
    const zListeners = new Set()
    const zSpoken = []
    let zRunning = true
    const zSession = createCascadeLiveSession({
      sessionId: 'b-zero-grace',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { zSpoken.push(text); return clip() },
        watchStream: (_sid, fn) => { zListeners.add(fn); return () => zListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => zRunning,
    })
    const emitZ = (ev, data) => { for (const fn of zListeners) fn(ev, data) }
    await zSession.start()

    emitZ('stream', { sessionId: 'b-zero-grace', attemptId: 'z-1', phase: 'start' })
    zSession.interrupt()
    emitZ('stream', { sessionId: 'b-zero-grace', attemptId: 'z-1', phase: 'end' })
    zRunning = false
    zSession.syncRunning(false)
    // Wait past ZERO_TEXT_SETTLE_GRACE_MS (1500ms) with no settled message arriving for aborted z-1
    await new Promise(r => setTimeout(r, 1_650))
    emitZ('message', { sessionId: 'b-zero-grace', item: { kind: 'bot', seq: 201, text: 'Recovered non-streamed reply after zero-text abort.' } })
    await tick()
    assert.deepEqual(zSpoken, ['Recovered non-streamed reply after zero-text abort.'], 'coverless zero-text silence must release after settle grace when aborted attempt never commits a message')
    FakeAudio.all.at(-1)?.end()
    await tick()

    // 9. Neon P1 Path B: Brand-new post-idle spoken turn within the 1500ms grace window
    //    (getRunning() === false) must clear dead coverless grace debt instead of propagating
    //    it as a steer and swallowing the new turn's non-streamed reply.
    zSpoken.length = 0
    zRunning = true
    emitZ('stream', { sessionId: 'b-zero-grace', attemptId: 'z-2', phase: 'start' })
    zSession.interrupt()
    emitZ('stream', { sessionId: 'b-zero-grace', attemptId: 'z-2', phase: 'end' })
    zRunning = false
    zSession.syncRunning(false)
    // Immediately speak a brand-new post-idle turn BEFORE 1500ms elapses:
    const zRec = recognizers.at(-1)
    zRec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Brand new post-idle question' } }] })
    await tick()
    zRunning = true
    emitZ('message', { sessionId: 'b-zero-grace', item: { kind: 'user', seq: 210, text: 'Brand new post-idle question' } })
    emitZ('message', { sessionId: 'b-zero-grace', item: { kind: 'bot', seq: 211, text: 'Fresh non-streamed answer for new turn.' } })
    await tick()
    assert.deepEqual(zSpoken, ['Fresh non-streamed answer for new turn.'], 'brand-new post-idle turn within 1500ms grace must not swallow its own non-streamed reply')
    FakeAudio.all.at(-1)?.end()
    await tick()
    zSession.stop()

    // 10. Neon P2: createSentenceSplitter preserves monotonic baselineChunks when unclosed
    //     Markdown temporarily shrinks clean text or complete chunks to empty.
    const mdSplitter = createSentenceSplitter()
    assert.deepEqual(mdSplitter.push('[Build passed! ', { cumulative: true }), ['[Build passed!'])
    assert.deepEqual(mdSplitter.push('[Build passed! ](https://example.com/1', { cumulative: true }), [])
    assert.deepEqual(mdSplitter.push('[Build passed! ](https://example.com/1) Done. ', { cumulative: true }), ['Done.'])

    // 11. Neon P1 & P2: Browser fallback direct-final echo during 'speaking' and
    //     interim-then-blank-final during 'hearing' must recover cleanly to 'listening'
    //     (unblocking queued announcements), and multiple finals serialize via submitChain.
    const bfListeners = new Set()
    const bfPhases = []
    const bfSpoken = []
    const bfSends = []
    let releaseFirstSend = null
    const bfSession = createCascadeLiveSession({
      sessionId: 'b-browser-fallback-recover',
      actions: {
        send: async (_sid, text) => {
          bfSends.push(`start:${text}`)
          if (text === 'First serialized utterance') {
            await new Promise(resolve => { releaseFirstSend = resolve })
          }
          bfSends.push(`end:${text}`)
        },
        synthesizeSpeech: async ({ text }) => { bfSpoken.push(text); return clip() },
        watchStream: (_sid, fn) => { bfListeners.add(fn); return () => bfListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => false,
      onState: (p) => bfPhases.push(p),
    })
    const emitBf = (ev, data) => { for (const fn of bfListeners) fn(ev, data) }
    await bfSession.start()
    const bfRec = recognizers.at(-1)

    // Bot starts speaking a sentence so phase === 'speaking' and spokenWindow is populated.
    emitBf('message', { sessionId: 'b-browser-fallback-recover', item: { kind: 'bot', seq: 301, text: 'The deployment finished cleanly.' } })
    await tick()
    assert.equal(bfPhases.at(-1), 'speaking')

    // Direct isFinal echo (no preceding interim) arrives during 'speaking':
    // must NOT cut off active Bot speech, reject the echo, and flush queued announcements once speech ends.
    bfSession.notifyWorkEvent('Task update ready.')
    bfRec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'The deployment finished cleanly' } }] })
    await tick()
    await tick()
    assert.equal(bfSends.length, 0, 'direct-final echo must not call actions.send')
    assert.equal(bfPhases.at(-1), 'speaking', 'direct-final echo without interim barge-in must not interrupt active Bot playback')
    FakeAudio.all.at(-1)?.end()
    await tick()
    await tick()
    assert.ok(bfSpoken.includes('Task update ready.'), 'finishing Bot speech after direct-final echo must flush queued work announcements')
    FakeAudio.all.at(-1)?.end()
    await tick()
    assert.equal(bfPhases.at(-1), 'listening')

    // Interim barge-in during 'speaking' followed by an echo final must recover to 'listening' and flush announcements.
    emitBf('message', { sessionId: 'b-browser-fallback-recover', item: { kind: 'bot', seq: 302, text: 'The cache rebuild completed.' } })
    await tick()
    assert.equal(bfPhases.at(-1), 'speaking')
    bfSession.notifyWorkEvent('Backup check ready.')
    bfRec.onresult({ resultIndex: 0, results: [{ isFinal: false, 0: { transcript: 'The cache' } }] })
    assert.equal(bfPhases.at(-1), 'hearing')
    bfRec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'The cache rebuild completed' } }] })
    await tick()
    await tick()
    assert.equal(bfSends.length, 0, 'interim barge-in echo final must not call actions.send')
    assert.ok(bfSpoken.includes('Backup check ready.'), 'recovering from barge-in echo must flush queued work announcements')
    FakeAudio.all.at(-1)?.end()
    await tick()
    assert.equal(bfPhases.at(-1), 'listening')

    // Interim puts phase in 'hearing', then blank final arrives: must recover out of 'hearing'.
    bfRec.onresult({ resultIndex: 0, results: [{ isFinal: false, 0: { transcript: 'um' } }] })
    assert.equal(bfPhases.at(-1), 'hearing')
    bfRec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: '   ' } }] })
    await tick()
    assert.equal(bfPhases.at(-1), 'listening', 'blank final after interim must recover out of hearing')

    // Two isFinal items in one SpeechRecognitionEvent must serialize strictly in order.
    bfRec.onresult({
      resultIndex: 0,
      results: [
        { isFinal: true, 0: { transcript: 'First serialized utterance' } },
        { isFinal: true, 0: { transcript: 'Second serialized utterance' } },
      ],
    })
    await tick()
    assert.deepEqual(bfSends, ['start:First serialized utterance'], 'second final must wait for first submitSpoken on submitChain')
    releaseFirstSend?.()
    await tick()
    await tick()
    assert.deepEqual(bfSends, [
      'start:First serialized utterance',
      'end:First serialized utterance',
      'start:Second serialized utterance',
      'end:Second serialized utterance',
    ])
    bfSession.stop()

    // 12. Neon P1 & P2: flushAnnouncement() must NOT splice background announcements into an
    //     active streaming reply when TTS momentarily drains between sentences during a pause,
    //     and early-settled stream end with remaining streamedCoverText must record lastEndedAttempt.
    const annListeners = new Set()
    const annSpoken = []
    let annRunning = true
    const annSession = createCascadeLiveSession({
      sessionId: 'b-announce-streaming-guard',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { annSpoken.push(text); return clip() },
        watchStream: (_sid, fn) => { annListeners.add(fn); return () => annListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => annRunning,
    })
    const emitAnn = (ev, data) => { for (const fn of annListeners) fn(ev, data) }
    await annSession.start()

    // Start streaming Attempt A, emit Sentence 1, queue a work reminder, then let Sentence 1 finish
    // BEFORE Sentence 2 arrives (TTS queue drains while streamInFlight && activeReplyTurn are true).
    emitAnn('stream', { sessionId: 'b-announce-streaming-guard', phase: 'start', attemptId: 'att-ann-1', turn: 1, step: 0 })
    emitAnn('stream', { sessionId: 'b-announce-streaming-guard', attemptId: 'att-ann-1', turn: 1, step: 0, text: 'First sentence of reply. Second ' })
    await tick()
    assert.deepEqual(annSpoken, ['First sentence of reply.'])
    annSession.notifyWorkEvent('Background build finished.')
    FakeAudio.all.at(-1)?.end()
    await tick()
    await tick()
    assert.deepEqual(annSpoken, ['First sentence of reply.'], 'queued announcement must NOT splice mid-stream between sentences')

    // Finish Attempt A stream and settle; once Sentence 2 finishes playing, the queued reminder flushes cleanly.
    emitAnn('stream', { sessionId: 'b-announce-streaming-guard', attemptId: 'att-ann-1', turn: 1, step: 0, text: 'First sentence of reply. Second sentence done.' })
    emitAnn('stream', { sessionId: 'b-announce-streaming-guard', phase: 'end', attemptId: 'att-ann-1', turn: 1, step: 0 })
    emitAnn('message', { sessionId: 'b-announce-streaming-guard', item: { kind: 'bot', seq: 401, attemptId: 'att-ann-1', turn: 1, step: 0, text: 'First sentence of reply. Second sentence done.' } })
    await tick()
    assert.deepEqual(annSpoken, ['First sentence of reply.', 'Second sentence done.'])
    annRunning = false
    FakeAudio.all.at(-1)?.end()
    await tick()
    await tick()
    assert.deepEqual(annSpoken, ['First sentence of reply.', 'Second sentence done.', 'Background build finished.'], 'queued announcement must flush cleanly after streaming reply finishes')
    FakeAudio.all.at(-1)?.end()
    await tick()

    // Early-settled Block 0 before phase:'end' leaves Block 1 in streamedCoverText; when Attempt 2
    // starts before Block 1 settles, lastEndedAttempt transfers Block 1's cover so Block 1 does not replay.
    annSpoken.length = 0
    annRunning = true
    emitAnn('stream', { sessionId: 'b-announce-streaming-guard', phase: 'start', attemptId: 'att-early-1', turn: 2, step: 0 })
    emitAnn('stream', { sessionId: 'b-announce-streaming-guard', attemptId: 'att-early-1', turn: 2, step: 0, text: 'Block zero finished. Block one already streamed.' })
    await tick()
    emitAnn('message', { sessionId: 'b-announce-streaming-guard', item: { kind: 'bot', seq: 402, attemptId: 'att-early-1', turn: 2, step: 0, text: 'Block zero finished.' } })
    emitAnn('stream', { sessionId: 'b-announce-streaming-guard', phase: 'end', attemptId: 'att-early-1', turn: 2, step: 0 })
    // Drain audio from Attempt 1 before Attempt 2 starts:
    FakeAudio.all.at(-1)?.end()
    await tick()
    FakeAudio.all.at(-1)?.end()
    await tick()
    const spokenAfterEarly = annSpoken.length
    emitAnn('stream', { sessionId: 'b-announce-streaming-guard', phase: 'start', attemptId: 'att-early-2', turn: 2, step: 1 })
    emitAnn('message', { sessionId: 'b-announce-streaming-guard', item: { kind: 'bot', seq: 402, attemptId: 'att-early-1', turn: 2, step: 0, text: 'Block one already streamed.' } })
    await tick()
    assert.equal(annSpoken.length, spokenAfterEarly, 'delayed Block 1 from early-settled attempt must deduplicate via lastEndedAttempt/endedAttemptCovers instead of replaying')
    annSession.stop()

    // 13. R7 Neon P1-1 & P1-2:
    //     (a) An aborted/uncommitted streamed reply whose `phase:'end'` is NOT followed by a settled
    //         `assistant/message` must settle `speechQueue` so `pump()` exits and `notifyWorkEvent()`
    //         announcements are never permanently wedged; a partial stream that later DOES deliver a
    //         settled message with an unspoken tail must still speak that unspoken tail cleanly.
    //     (b) Interrupting playback after Block 0 of a streamed multi-block message settles must
    //         suppress Block 1 via `silencedMessageSeqs` (or cover-only on seq-less feeds) WITHOUT
    //         latching unattributed `replySilenced = true` that would swallow the next non-streamed reply.
    const r7Listeners = new Set()
    const r7Spoken = []
    const r7Phases = []
    let r7Running = true
    const r7Session = createCascadeLiveSession({
      sessionId: 'b-r7-cascade-fixes',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { r7Spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { r7Listeners.add(fn); return () => r7Listeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => r7Running,
      onState: p => r7Phases.push(p),
    })
    const emitR7 = (ev, data) => { for (const fn of r7Listeners) fn(ev, data) }
    await r7Session.start()

    // (a1) Aborted/uncommitted stream: phase:'end' with NO subsequent assistant/message, syncRunning(false)
    //      arrives while TTS is still speaking -> once clip ends, queue settles and queued notice speaks.
    r7Session.syncRunning(true)
    emitR7('stream', { sessionId: 'b-r7-cascade-fixes', phase: 'start', attemptId: 'att-r7-abort', turn: 1, step: 0 })
    emitR7('stream', { sessionId: 'b-r7-cascade-fixes', attemptId: 'att-r7-abort', turn: 1, step: 0, text: 'Partial streamed answer before abort.' })
    emitR7('stream', { sessionId: 'b-r7-cascade-fixes', phase: 'end', attemptId: 'att-r7-abort', turn: 1, step: 0 })
    await tick()
    assert.deepEqual(r7Spoken, ['Partial streamed answer before abort.'])
    r7Running = false
    r7Session.syncRunning(false)
    r7Session.notifyWorkEvent('Approval needed for tool.')
    await tick()
    assert.deepEqual(r7Spoken, ['Partial streamed answer before abort.'], 'announcement waits while partial reply is speaking')
    FakeAudio.all.at(-1)?.end()
    await tick()
    await tick()
    assert.deepEqual(r7Spoken, ['Partial streamed answer before abort.', 'Approval needed for tool.'], 'uncommitted streamed reply must settle queue so notifyWorkEvent flushes cleanly')
    FakeAudio.all.at(-1)?.end()
    await tick()
    assert.equal(r7Phases.at(-1), 'listening')

    // (a2) Partial stream ends early, finishes speaking, THEN settled message arrives with unspoken tail:
    //      re-opening the settled queue via enqueue() must still speak the unspoken suffix.
    r7Spoken.length = 0
    r7Running = true
    r7Session.syncRunning(true)
    emitR7('stream', { sessionId: 'b-r7-cascade-fixes', phase: 'start', attemptId: 'att-r7-partial', turn: 2, step: 0 })
    emitR7('stream', { sessionId: 'b-r7-cascade-fixes', attemptId: 'att-r7-partial', turn: 2, step: 0, text: 'First sentence streamed.' })
    emitR7('stream', { sessionId: 'b-r7-cascade-fixes', phase: 'end', attemptId: 'att-r7-partial', turn: 2, step: 0 })
    await tick()
    assert.deepEqual(r7Spoken, ['First sentence streamed.'])
    FakeAudio.all.at(-1)?.end()
    await tick()
    await tick()
    emitR7('message', { sessionId: 'b-r7-cascade-fixes', item: { kind: 'bot', seq: 505, attemptId: 'att-r7-partial', turn: 2, step: 0, text: 'First sentence streamed. Second unspoken sentence.' } })
    await tick()
    assert.deepEqual(r7Spoken, ['First sentence streamed.', 'Second unspoken sentence.'], 'unspoken tail arriving after settled phase:end must still be spoken')
    r7Running = false
    r7Session.syncRunning(false)
    FakeAudio.all.at(-1)?.end()
    await tick()

    // (b1) Streamed multi-block reply (seq 510, Block 0 + Block 1): phase:'end' -> Block 0 settles ->
    //      interrupt() during Block 0 playback -> Block 1 (seq 510) suppressed, next unrelated non-streamed
    //      proactive reply (seq 511, no attemptId) MUST be spoken.
    r7Spoken.length = 0
    r7Running = true
    r7Session.syncRunning(true)
    emitR7('stream', { sessionId: 'b-r7-cascade-fixes', phase: 'start', attemptId: 'att-r7-multi', turn: 3, step: 0 })
    emitR7('stream', { sessionId: 'b-r7-cascade-fixes', attemptId: 'att-r7-multi', turn: 3, step: 0, text: 'Block zero text here. Block one text follows right after.' })
    emitR7('stream', { sessionId: 'b-r7-cascade-fixes', phase: 'end', attemptId: 'att-r7-multi', turn: 3, step: 0 })
    emitR7('message', { sessionId: 'b-r7-cascade-fixes', item: { kind: 'bot', seq: 510, block: 0, attemptId: 'att-r7-multi', turn: 3, step: 0, text: 'Block zero text here.' } })
    await tick()
    r7Running = false
    r7Session.syncRunning(false)
    r7Session.interrupt()
    await tick()
    const spokenAtInterrupt = r7Spoken.length
    emitR7('message', { sessionId: 'b-r7-cascade-fixes', item: { kind: 'bot', seq: 510, block: 1, attemptId: 'att-r7-multi', turn: 3, step: 0, text: 'Block one text follows right after.' } })
    await tick()
    assert.equal(r7Spoken.length, spokenAtInterrupt, 'Block 1 of interrupted seq 510 must remain suppressed')
    emitR7('message', { sessionId: 'b-r7-cascade-fixes', item: { kind: 'bot', seq: 511, text: 'Scheduled reminder arrived cleanly.' } })
    await tick()
    assert.equal(r7Spoken.at(-1), 'Scheduled reminder arrived cleanly.', 'interrupt after Block 0 settlement must not swallow the next unrelated non-streamed bot reply')
    FakeAudio.all.at(-1)?.end()
    await tick()

    // (b2) Seq-less feed variant: interrupt after Block 0 settlement still suppresses matching Block 1 via
    //      silencedCoverText while allowing an unrelated non-streamed reply to play.
    r7Spoken.length = 0
    r7Running = true
    r7Session.syncRunning(true)
    emitR7('stream', { sessionId: 'b-r7-cascade-fixes', phase: 'start', attemptId: 'att-r7-seqless', turn: 4, step: 0 })
    emitR7('stream', { sessionId: 'b-r7-cascade-fixes', attemptId: 'att-r7-seqless', turn: 4, step: 0, text: 'Seqless block zero done. Seqless block one trailing content.' })
    emitR7('stream', { sessionId: 'b-r7-cascade-fixes', phase: 'end', attemptId: 'att-r7-seqless', turn: 4, step: 0 })
    emitR7('message', { sessionId: 'b-r7-cascade-fixes', item: { kind: 'bot', attemptId: 'att-r7-seqless', turn: 4, step: 0, text: 'Seqless block zero done.' } })
    await tick()
    r7Running = false
    r7Session.syncRunning(false)
    r7Session.interrupt()
    await tick()
    const spokenAtSeqlessInterrupt = r7Spoken.length
    emitR7('message', { sessionId: 'b-r7-cascade-fixes', item: { kind: 'bot', text: 'Seqless block one trailing content.' } })
    await tick()
    assert.equal(r7Spoken.length, spokenAtSeqlessInterrupt, 'matching Block 1 on seq-less feed must still be suppressed via cover')
    emitR7('message', { sessionId: 'b-r7-cascade-fixes', item: { kind: 'bot', text: 'Unrelated seqless proactive update.' } })
    await tick()
    assert.equal(r7Spoken.at(-1), 'Unrelated seqless proactive update.', 'unrelated seq-less non-streamed reply must not be swallowed')
    FakeAudio.all.at(-1)?.end()
    await tick()

    // (c) R8 Neon P2-2: delayed settled bot message carrying an unrecognized/pre-mount foreign
    //     attemptId arriving while a newer attempt is actively streaming must NOT reset splitter
    //     or cause already-spoken sentences to replay.
    r7Spoken.length = 0
    r7Running = true
    r7Session.syncRunning(true)
    emitR7('stream', { sessionId: 'b-r7-cascade-fixes', phase: 'start', attemptId: 'att-r8-live', turn: 5, step: 0 })
    emitR7('stream', { sessionId: 'b-r7-cascade-fixes', attemptId: 'att-r8-live', turn: 5, step: 0, text: 'Active sentence one. Still ' })
    await tick()
    assert.deepEqual(r7Spoken, ['Active sentence one.'])
    emitR7('message', { sessionId: 'b-r7-cascade-fixes', item: { kind: 'bot', seq: 520, attemptId: 'att-r8-premount', turn: 4, step: 9, text: 'Stale premount message.' } })
    await tick()
    emitR7('stream', { sessionId: 'b-r7-cascade-fixes', attemptId: 'att-r8-live', turn: 5, step: 0, text: 'Active sentence one. Still streaming sentence two.' })
    emitR7('stream', { sessionId: 'b-r7-cascade-fixes', phase: 'end', attemptId: 'att-r8-live', turn: 5, step: 0 })
    await tick()
    assert.deepEqual(r7Spoken, ['Active sentence one.', 'Still streaming sentence two.'], 'foreign pre-mount attemptId settled message must not reset active splitter or replay sentence one')
    FakeAudio.all.at(-1)?.end()
    await tick()
    r7Session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('R8 P2: unowned panel DOM selection fails closed with ui.details===true, audio-engine checks window globals, and Realtime tolerates transient disconnect and unmute-while-connecting', async () => {
  // 1. context-collector: unowned .bt-panel selection fails closed even when ui.details === true.
  const panelEl = {
    getAttribute: () => null,
    closest: sel => (sel === '.bt-panel' ? panelEl : null),
  }
  const textNode = {
    nodeType: 3,
    parentElement: {
      getAttribute: () => null,
      closest: sel => (sel === '.bt-panel' ? panelEl : null),
    },
  }
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevAudioCtx = globalThis.AudioContext
  const prevPc = globalThis.RTCPeerConnection
  const prevFetch = globalThis.fetch
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  const prevDshDesktop = globalThis.dshDesktop
  delete globalThis.dsBotApp
  delete globalThis.dshDesktop
  try {
    globalThis.document = {
      getSelection: () => ({
        toString: () => 'Unowned panel secret snippet',
        anchorNode: textNode,
        focusNode: textNode,
        rangeCount: 0,
      }),
    }
    const ctx = collectWorkspaceContext({
      sessionId: 'bot-pub',
      roster: {
        bots: [{ id: 'bot-pub', sessionId: 'bot-pub', name: 'Pub', workDir: '/work/pub' }],
        byId: { 'bot-pub': { id: 'bot-pub', sessionId: 'bot-pub', name: 'Pub', workDir: '/work/pub' } },
      },
      ui: { details: true, view: 'workspace' },
      panelVisible: true,
    })
    assert.equal(ctx?.selection, undefined, 'unowned panel selection must fail closed even when ui.details === true')

    // 2. audio-engine: window.dsBotApp alone skips AudioWorklet blob addModule.
    let workletAttempts = 0
    globalThis.window = { dsBotApp: { version: '0.5.0' } }
    Object.defineProperty(globalThis, 'navigator', {
      value: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ enabled: true, stop() {} }], getAudioTracks: () => [{ enabled: true, stop() {} }] }) } },
      configurable: true,
    })
    globalThis.AudioContext = class FakeAudioCtxDesktopCheck {
      constructor() {
        this.sampleRate = 24000
        this.state = 'running'
        this.destination = {}
        this.audioWorklet = { addModule: async () => { workletAttempts += 1 } }
      }
      createMediaStreamSource() { return { connect() {}, disconnect() {} } }
      createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
      createScriptProcessor() { return { connect() {}, disconnect() {} } }
      close() { return Promise.resolve() }
    }
    const cap = await openLiveAudioCapture({ preRollMs: 0 })
    cap.close()
    assert.equal(workletAttempts, 0, 'window.dsBotApp must skip AudioWorklet blob: addModule just like globalThis.dsBotApp')

    // 3. OpenAI Realtime: unmute() during connecting does not restart handshake, and transient
    //    WebRTC 'disconnected' recovers when 'connected' arrives within grace window (and tears down if not).
    setupAudioEnv()
    globalThis.requestAnimationFrame = () => 1
    globalThis.cancelAnimationFrame = () => {}
    let createCalls = 0
    let resolveSession = null
    let lastPc = null
    let lastDc = null
    globalThis.RTCPeerConnection = class FakePcGrace {
      constructor() { this.connectionState = 'new'; this.iceGatheringState = 'complete'; this.localDescription = { sdp: 'v=0' }; lastPc = this }
      addTrack() {}
      createDataChannel() { lastDc = { readyState: 'connecting', send() {}, close() {} }; return lastDc }
      async createOffer() { return { type: 'offer', sdp: 'v=0' } }
      async setLocalDescription() {}
      async setRemoteDescription() {}
      close() { this.connectionState = 'closed' }
    }
    globalThis.fetch = async () => ({ ok: true, text: async () => 'v=0\r\nanswer' })
    const phases = []
    const rt = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b-r8-rt',
      disconnectGraceMs: 40,
      actions: {
        createRealtimeSession: () => {
          createCalls += 1
          return new Promise((resolve) => { resolveSession = resolve })
        },
        send: async () => {},
      },
      onState: p => phases.push(p),
    })
    const startPromise = rt.start()
    await tick()
    assert.equal(phases.at(-1), 'connecting')
    assert.equal(createCalls, 1)
    rt.unmute()
    await tick()
    assert.equal(createCalls, 1, 'unmute() during connecting must not abort and restart the handshake')
    resolveSession({ provider: 'openai', answerSdp: 'v=0\r\nanswer', instructions: 'Hi' })
    await startPromise
    lastDc.readyState = 'open'
    lastDc.onopen()
    assert.equal(phases.at(-1), 'listening')

    // Transient disconnect that recovers within grace period stays alive.
    lastPc.connectionState = 'disconnected'
    lastPc.onconnectionstatechange()
    await new Promise(r => setTimeout(r, 15))
    assert.equal(phases.at(-1), 'listening', 'transient WebRTC disconnect must not tear down immediately')
    lastPc.connectionState = 'connected'
    lastPc.onconnectionstatechange()
    await new Promise(r => setTimeout(r, 50))
    assert.equal(phases.at(-1), 'listening', 'recovering to connected must cancel disconnect grace timer')

    // Persistent disconnect past grace period tears down cleanly.
    lastPc.connectionState = 'disconnected'
    lastPc.onconnectionstatechange()
    await new Promise(r => setTimeout(r, 65))
    assert.equal(phases.at(-1), 'muted', 'sustained WebRTC disconnect past grace window must tear down cleanly')
    rt.stop()
  } finally {
    globalThis.document = prevDoc
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.AudioContext = prevAudioCtx
    globalThis.RTCPeerConnection = prevPc
    globalThis.fetch = prevFetch
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
    if (prevDshDesktop !== undefined) globalThis.dshDesktop = prevDshDesktop
  }
})
